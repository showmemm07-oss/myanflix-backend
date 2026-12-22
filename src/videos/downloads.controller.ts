import {
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IsIn, IsUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { PrismaService } from '../prisma/prisma.service';
import { MinioService } from '../common/storage/minio.service';
import { isHiddenFromViewers } from './videos.service';
import { OfflinePackageService } from './offline-package.service';

const QUALITIES = ['1080p', '720p', '480p', '360p'];

class DownloadRequest {
  @IsUUID() deviceId!: string;
  @IsIn(QUALITIES) quality!: string;
}

@Controller('downloads')
export class DownloadsController {
  constructor(
    private readonly db: PrismaService,
    private readonly config: ConfigService,
    private readonly packages: OfflinePackageService,
    private readonly storage: MinioService,
  ) {}

  @Get('me')
  async list(@CurrentUser() user: AuthenticatedUser) {
    const items = await this.db.offlineDownload.findMany({
      where: {
        userId: user.id,
        OR: [{ pendingUntil: null }, { pendingUntil: { gt: new Date() } }],
      },
      select: {
        movieId: true,
        deviceId: true,
        createdAt: true,
        movie: { select: { title: true } },
      },
      orderBy: { createdAt: 'desc' },
    });
    return {
      items,
      limit: this.config.get<number>('OFFLINE_DOWNLOAD_LIMIT') ?? 10,
    };
  }

  @Delete(':movieId/:deviceId')
  async remove(
    @CurrentUser() user: AuthenticatedUser,
    @Param('movieId', ParseUUIDPipe) movieId: string,
    @Param('deviceId', ParseUUIDPipe) deviceId: string,
  ) {
    await this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      await tx.offlineDownload.deleteMany({
        where: { userId: user.id, movieId, deviceId },
      });
    });
    return { removed: true };
  }

  /** Qualities the app can save for this title, with their real sizes. */
  @Get(':movieId/options')
  async options(@Param('movieId', ParseUUIDPipe) movieId: string) {
    const { playlistFor } = await this.playableVideo(movieId);
    const qualities = await Promise.all(
      QUALITIES.map(async (quality) => {
        const playlist = playlistFor(quality);
        if (!playlist) return null;
        const files = await this.storage.listObjects(
          playlist.slice(0, playlist.lastIndexOf('/') + 1),
        );
        const bytes = files.reduce((sum, file) => sum + (file.size ?? 0), 0);
        return { quality, bytes };
      }),
    );
    return { qualities: qualities.filter((item) => item !== null) };
  }

  /**
   * For downloaders that save the streaming files themselves and encrypt them
   * on the device, so there is no MP4 to build or hand out: the app, and the
   * website, which asks with `?lock=1` for locked pieces and their key.
   */
  @Post(':movieId/grant')
  async grant(
    @CurrentUser() user: AuthenticatedUser,
    @Param('movieId', ParseUUIDPipe) movieId: string,
    @Body() dto: DownloadRequest,
    @Query('lock') lock?: string,
  ) {
    const { video, playlistFor } = await this.playableVideo(movieId);
    const playlist = playlistFor(dto.quality);
    if (!playlist) throw new NotFoundException('Quality unavailable');
    const expiresAt = await this.reserve(user.id, movieId, dto.deviceId, null);
    // Only when asked: the app saves pieces as they come and cannot unlock them.
    const locked = lock === '1';
    return {
      url: this.storage.signedPlaybackUrl(playlist, {
        tier: '1080p',
        expiresAt,
        locked,
      }),
      ...(locked && { key: this.storage.watchKeyFor(movieId) }),
      expiresAt,
      // Changes when the title's video is replaced.
      version: createHash('sha256').update(playlist).digest('hex').slice(0, 16),
      subtitles: video.subtitles.map((track) => ({
        language: track.language,
        label: track.label,
        format: track.format,
        isDefault: track.isDefault,
        url: this.storage.signedPlaybackUrl(track.objectKey),
      })),
    };
  }

  @Post(':movieId')
  async request(
    @CurrentUser() user: AuthenticatedUser,
    @Param('movieId', ParseUUIDPipe) movieId: string,
    @Body() dto: DownloadRequest,
  ) {
    const { deviceId, quality } = dto;
    const { video, playlistFor } = await this.playableVideo(movieId);
    const playlist = playlistFor(quality);
    if (!playlist) throw new NotFoundException('Quality unavailable');
    const expiresAt = await this.reserve(
      user.id,
      movieId,
      deviceId,
      new Date(Date.now() + 60 * 60_000),
    );
    const product = await this.packages.prepare({
      videoId: video.id,
      movieId,
      playlist,
      tracks: video.subtitles.map(
        ({ id, objectKey, format, label, language }) => ({
          id,
          objectKey,
          format,
          label,
          language,
        }),
      ),
    });
    // Packaging runs outside database locks. A removal may have freed the
    // slot in the meantime, so check it before issuing a fresh signed URL.
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE`;
      const reserved = await tx.offlineDownload.findUnique({
        where: {
          userId_movieId_deviceId: { userId: user.id, movieId, deviceId },
        },
      });
      if (
        !reserved ||
        (reserved.pendingUntil &&
          reserved.pendingUntil.getTime() <= Date.now()) ||
        expiresAt.getTime() <= Date.now()
      )
        throw new ConflictException(
          'Download reservation is no longer active.',
        );
      if (product.state === 'preparing') return { ...product, expiresAt };
      const current = await tx.userSubscription.findFirst({
        where: { userId: user.id, expiresAt: { gt: new Date() } },
        orderBy: { expiresAt: 'desc' },
        select: { expiresAt: true },
      });
      if (!current) throw new ForbiddenException('Premium required');
      if (reserved.pendingUntil)
        await tx.offlineDownload.updateMany({
          where: { userId: user.id, movieId, deviceId },
          data: { pendingUntil: null },
        });
      return {
        state: 'ready',
        expiresAt: current.expiresAt,
        bytes: product.bytes,
        version: product.version,
        // The stored file is scrambled. It is `lockedUrl`, not `url`, so an
        // older client fails instead of saving bytes it cannot play.
        lockedUrl: this.storage.offlineUrl(product.key, current.expiresAt),
        lockKey: product.lockKey,
      };
    });
  }

  /** The ready video behind a visible title, and its per-quality playlists. */
  private async playableVideo(movieId: string) {
    const movie = await this.db.movie.findUnique({
      where: { id: movieId },
      select: {
        status: true,
        seriesId: true,
        series: { select: { status: true } },
        videos: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: { subtitles: { orderBy: { id: 'asc' } } },
        },
      },
    });
    if (!movie || isHiddenFromViewers(movie)) throw new NotFoundException();
    const video = movie.videos[0];
    const master = video?.hlsMasterPath;
    if (
      !video ||
      video.status !== 'READY' ||
      !master ||
      !Array.isArray(video.renditions)
    )
      throw new NotFoundException();
    const renditions = video.renditions;
    const playlistFor = (quality: string) => {
      const playlist =
        master.slice(0, master.lastIndexOf('/') + 1) + quality + '/index.m3u8';
      return renditions.some(
        (r) =>
          r &&
          typeof r === 'object' &&
          'playlistPath' in r &&
          r.playlistPath === playlist,
      )
        ? playlist
        : null;
    };
    return { video, playlistFor };
  }

  /**
   * Takes or keeps one of the account's download slots and returns when its
   * Premium ends. `pendingUntil` lets an unfinished MP4 request lapse; null
   * holds the slot until the customer removes the download.
   */
  private reserve(
    userId: string,
    movieId: string,
    deviceId: string,
    pendingUntil: Date | null,
  ) {
    return this.db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
      const subscription = await tx.userSubscription.findFirst({
        where: { userId, expiresAt: { gt: new Date() } },
        orderBy: { expiresAt: 'desc' },
        select: { expiresAt: true },
      });
      if (!subscription) throw new ForbiddenException('Premium required');
      const identity = { userId, movieId, deviceId };
      const existing = await tx.offlineDownload.findUnique({
        where: { userId_movieId_deviceId: identity },
      });
      if (existing?.pendingUntil) {
        await tx.offlineDownload.updateMany({
          where: identity,
          data: { pendingUntil },
        });
      }
      if (!existing) {
        await tx.offlineDownload.deleteMany({
          where: { userId, pendingUntil: { lte: new Date() } },
        });
        const used = await tx.offlineDownload.count({ where: { userId } });
        if (used >= (this.config.get<number>('OFFLINE_DOWNLOAD_LIMIT') ?? 10))
          throw new ConflictException('Download limit reached');
        await tx.offlineDownload.create({
          data: { ...identity, pendingUntil },
        });
      }
      return subscription.expiresAt;
    });
  }
}
