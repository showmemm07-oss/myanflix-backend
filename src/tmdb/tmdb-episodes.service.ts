import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { movieSnapshot } from '../audit/audit-snapshots';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { MinioService } from '../common/storage/minio.service';
import {
  ImageStoreService,
  imageUploadByteLimit,
} from '../images/image-store.service';
import { CATALOG_INCLUDE } from '../movies/movies.service';
import { PrismaService } from '../prisma/prisma.service';
import { tmdbFailureException, tmdbNotConfigured } from './tmdb-errors';
import { TmdbImageFetcher } from './tmdb-image.fetcher';
import type { TmdbImageKind } from './tmdb-image-url';
import type { TmdbSeasonEpisode } from './tmdb-payload';
import { episodesRunKey, TmdbRunRegistry } from './tmdb-runs';
import { TmdbClient } from './tmdb.client';

/** How many episodes have their picture fetched at once. */
const EPISODE_CONCURRENCY = 4;
/** Movie.description's own limit (CreateMovieDto). */
const DESCRIPTION_MAX = 4000;

/** POST /tmdb/series/:id/episodes. */
export interface TmdbEpisodesReport {
  /** False when the show is not linked to TMDB, so there was nothing to ask. */
  linked: boolean;
  pictures: number;
  descriptions: number;
  /** Episodes that needed a picture and have none. */
  missing: number;
}

interface TmdbPicture {
  path: string;
  buffer: Buffer;
}

/**
 * The episodes' share of TMDB: a still picture and the English text for each
 * episode that has none. Matching is by season and episode number. An episode
 * TMDB has no still for gets its own copy of the show's banner — a copy,
 * because deleting an episode removes its picture from storage. A picture or
 * text a person set is never replaced.
 */
@Injectable()
export class TmdbEpisodesService {
  private readonly logger = new Logger(TmdbEpisodesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly client: TmdbClient,
    private readonly images: TmdbImageFetcher,
    private readonly imageStore: ImageStoreService,
    private readonly minioService: MinioService,
    private readonly audit: AuditService,
    private readonly runs: TmdbRunRegistry,
  ) {}

  async fillEpisodes(
    seriesId: string,
    user: AuthenticatedUser,
  ): Promise<TmdbEpisodesReport> {
    if (!this.client.isEnabled) throw tmdbNotConfigured();
    return this.runs.exclusive(episodesRunKey(seriesId), () =>
      this.run(seriesId, user),
    );
  }

  private async run(
    seriesId: string,
    user: AuthenticatedUser,
  ): Promise<TmdbEpisodesReport> {
    const report = { linked: true, pictures: 0, descriptions: 0, missing: 0 };
    const series = await this.prisma.series.findUnique({
      where: { id: seriesId },
      select: { tmdbId: true },
    });
    if (!series) throw new NotFoundException('Series not found');
    const tmdbId = series.tmdbId;
    if (tmdbId === null) return { ...report, linked: false };

    const episodes = (
      await this.prisma.movie.findMany({
        where: { seriesId },
        include: CATALOG_INCLUDE,
        orderBy: [{ seasonNumber: 'asc' }, { episodeNumber: 'asc' }],
      })
    ).filter(
      (episode) =>
        episode.seasonNumber !== null &&
        episode.episodeNumber !== null &&
        (needsPicture(episode) || episode.description === ''),
    );
    if (episodes.length === 0) return report;

    const seasons = new Map<number, TmdbSeasonEpisode[]>();
    for (const number of new Set(episodes.map((e) => e.seasonNumber!))) {
      const answer = await this.client.tvSeason(tmdbId, number);
      // A season TMDB does not have leaves its episodes to the banner.
      if (!answer.ok && answer.reason !== 'not_found') {
        throw tmdbFailureException(answer.reason);
      }
      seasons.set(number, answer.ok ? answer.data : []);
    }

    let banner: Promise<TmdbPicture | null> | null = null;
    const showBanner = () => (banner ??= this.fetchBanner(tmdbId));

    const waiting = [...episodes];
    const worker = async () => {
      for (;;) {
        const episode = waiting.shift();
        if (!episode) return;
        const match = seasons
          .get(episode.seasonNumber!)
          ?.find((row) => row.episodeNumber === episode.episodeNumber);

        if (needsPicture(episode)) {
          let url: string | null = null;
          const still = match?.stillPath
            ? await this.fetchPicture('still', match.stillPath)
            : null;
          const picture = still ?? (await showBanner());
          if (picture) url = await this.store(picture, user);
          if (url && (await this.setIfEmpty(episode.id, { posterUrl: url }))) {
            report.pictures++;
          } else {
            if (url) await this.remove(url);
            report.missing++;
          }
        }

        const text = match?.overview.trim().slice(0, DESCRIPTION_MAX);
        if (episode.description === '' && text) {
          if (await this.setIfEmpty(episode.id, { description: text })) {
            report.descriptions++;
          }
        }

        const after = await this.prisma.movie.findUnique({
          where: { id: episode.id },
          include: CATALOG_INCLUDE,
        });
        if (after) {
          await this.audit.record({
            action: 'movie.update',
            actor: user,
            target: { type: 'movie', id: after.id, label: after.title },
            before: movieSnapshot(episode),
            after: movieSnapshot(after),
            metadata: { source: 'tmdb', seriesId },
          });
        }
      }
    };
    await Promise.all(
      Array.from(
        { length: Math.min(EPISODE_CONCURRENCY, waiting.length) },
        worker,
      ),
    );
    return report;
  }

  /** Writes only while the column is still empty: a person's edit wins. */
  private async setIfEmpty(
    id: string,
    data: { posterUrl: string } | { description: string },
  ): Promise<boolean> {
    const where =
      'posterUrl' in data ? { id, posterUrl: null } : { id, description: '' };
    const { count } = await this.prisma.movie.updateMany({ where, data });
    return count > 0;
  }

  private async fetchBanner(tmdbId: number): Promise<TmdbPicture | null> {
    const details = await this.client.tvDetails(tmdbId);
    if (!details.ok || !details.data.backdropPath) return null;
    return this.fetchPicture('backdrop', details.data.backdropPath);
  }

  private async fetchPicture(
    kind: TmdbImageKind,
    path: string,
  ): Promise<TmdbPicture | null> {
    const fetched = await this.images.fetch(
      kind,
      path,
      imageUploadByteLimit('movie'),
    );
    return fetched.ok ? { path, buffer: fetched.buffer } : null;
  }

  /** Through the image store, like every picture: its checks, resize and audit row. */
  private async store(
    picture: TmdbPicture,
    user: AuthenticatedUser,
  ): Promise<string | null> {
    try {
      return await this.imageStore.save(
        'movie',
        picture.path.slice(1),
        picture.buffer,
        user,
        { source: 'tmdb', sourceRef: picture.path },
      );
    } catch (error) {
      this.logger.warn(
        `Could not store the TMDB picture ${picture.path}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return null;
    }
  }

  /** Best-effort removal of a stored picture nothing points at. */
  private async remove(url: string): Promise<void> {
    const key = this.minioService.keyFromPublicUrl(url);
    if (!key) return;
    try {
      await this.minioService.deleteObject(key);
    } catch (error) {
      this.logger.warn(
        `Failed to delete the unused TMDB image ${key}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
}

function needsPicture(episode: {
  posterUrl: string | null;
  coverUrl: string | null;
  thumbnailUrl: string | null;
}): boolean {
  return !episode.posterUrl && !episode.coverUrl && !episode.thumbnailUrl;
}
