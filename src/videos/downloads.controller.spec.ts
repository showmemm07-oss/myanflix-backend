import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../prisma/prisma.service';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { MinioService } from '../common/storage/minio.service';
import { OfflinePackageService } from './offline-package.service';
import { DownloadsController } from './downloads.controller';

it('does not issue a new URL after removal during package preparation', async () => {
  let reserved = true;
  const tx = {
    $queryRaw: jest.fn(),
    offlineDownload: {
      findUnique: jest.fn(() => (reserved ? {} : null)),
      deleteMany: jest.fn(() => {
        reserved = false;
      }),
    },
    userSubscription: {
      findFirst: () => ({ expiresAt: new Date(Date.now() + 60_000) }),
    },
  };
  const user = { id: 'user' } as AuthenticatedUser;
  const offlineUrl = jest.fn();
  const prepare = jest.fn();
  const moduleRef = await Test.createTestingModule({
    controllers: [DownloadsController],
    providers: [
      { provide: ConfigService, useValue: {} },
      {
        provide: PrismaService,
        useValue: {
          $transaction: (run: (client: typeof tx) => unknown) => run(tx),
          movie: {
            findUnique: () => ({
              status: 'PUBLISHED',
              seriesId: null,
              videos: [
                {
                  id: 'video',
                  status: 'READY',
                  hlsMasterPath: 'v/master.m3u8',
                  renditions: [{ playlistPath: 'v/720p/index.m3u8' }],
                  subtitles: [],
                },
              ],
            }),
          },
        },
      },
      { provide: OfflinePackageService, useValue: { prepare } },
      { provide: MinioService, useValue: { offlineUrl } },
    ],
  }).compile();
  const controller = moduleRef.get(DownloadsController);
  prepare.mockImplementation(async () => {
    await controller.remove(user, 'movie', 'device');
    return { state: 'ready', key: 'object' };
  });
  await expect(
    controller.request(user, 'movie', { deviceId: 'device', quality: '720p' }),
  ).rejects.toMatchObject({ status: 409 });
  expect(offlineUrl).not.toHaveBeenCalled();
  await moduleRef.close();
});

it('hands the website a locked link and its key, never a plain `url`', async () => {
  const expiresAt = new Date(Date.now() + 60_000);
  const reserved = { pendingUntil: null };
  const tx = {
    $queryRaw: jest.fn(),
    offlineDownload: { findUnique: () => reserved },
    userSubscription: { findFirst: () => ({ expiresAt }) },
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [DownloadsController],
    providers: [
      { provide: ConfigService, useValue: {} },
      {
        provide: PrismaService,
        useValue: {
          $transaction: (run: (client: typeof tx) => unknown) => run(tx),
          movie: {
            findUnique: () => ({
              status: 'PUBLISHED',
              seriesId: null,
              videos: [
                {
                  id: 'video',
                  status: 'READY',
                  hlsMasterPath: 'v/master.m3u8',
                  renditions: [{ playlistPath: 'v/720p/index.m3u8' }],
                  subtitles: [],
                },
              ],
            }),
          },
        },
      },
      {
        provide: OfflinePackageService,
        useValue: {
          prepare: () => ({
            state: 'ready',
            key: 'object',
            bytes: 10,
            version: 'v1',
            lockKey: 'the-key',
          }),
        },
      },
      {
        provide: MinioService,
        useValue: { offlineUrl: (key: string) => `signed:${key}` },
      },
    ],
  }).compile();
  const reply = await moduleRef
    .get(DownloadsController)
    .request({ id: 'user' } as AuthenticatedUser, 'movie', {
      deviceId: 'device',
      quality: '720p',
    });
  expect(reply).toEqual({
    state: 'ready',
    expiresAt,
    bytes: 10,
    version: 'v1',
    lockedUrl: 'signed:object',
    lockKey: 'the-key',
  });
  await moduleRef.close();
});

describe('app downloads', () => {
  const movie = {
    status: 'PUBLISHED',
    seriesId: null,
    videos: [
      {
        id: 'video',
        status: 'READY',
        hlsMasterPath: 'videos/m/hls/master.m3u8',
        renditions: [{ playlistPath: 'videos/m/hls/720p/index.m3u8' }],
        subtitles: [
          {
            objectKey: 'subtitles/video/my.vtt',
            language: 'my',
            label: 'Myanmar',
            format: 'VTT',
            isDefault: true,
          },
        ],
      },
    ],
  };
  const user = { id: 'user' } as AuthenticatedUser;
  const expiresAt = new Date(Date.now() + 60_000);

  async function setup(options: { premium?: boolean; used?: number } = {}) {
    const tx = {
      $queryRaw: jest.fn(),
      offlineDownload: {
        findUnique: jest.fn(() => null),
        deleteMany: jest.fn(),
        updateMany: jest.fn(),
        count: jest.fn(() => options.used ?? 0),
        create: jest.fn(),
      },
      userSubscription: {
        findFirst: () => (options.premium === false ? null : { expiresAt }),
      },
    };
    const storage = {
      signedPlaybackUrl: jest.fn((key: string) => `signed:${key}`),
      listObjects: jest.fn(() => [{ size: 100 }, { size: 23 }]),
      watchKeyFor: jest.fn((movieId: string) => `key:${movieId}`),
    };
    const prepare = jest.fn();
    const moduleRef = await Test.createTestingModule({
      controllers: [DownloadsController],
      providers: [
        { provide: ConfigService, useValue: { get: () => 10 } },
        {
          provide: PrismaService,
          useValue: {
            $transaction: (run: (client: typeof tx) => unknown) => run(tx),
            movie: { findUnique: () => movie },
          },
        },
        { provide: OfflinePackageService, useValue: { prepare } },
        { provide: MinioService, useValue: storage },
      ],
    }).compile();
    return {
      controller: moduleRef.get(DownloadsController),
      tx,
      storage,
      prepare,
    };
  }

  it('lists only the qualities that exist, with their sizes', async () => {
    const { controller, storage } = await setup();
    await expect(controller.options('movie')).resolves.toEqual({
      qualities: [{ quality: '720p', bytes: 123 }],
    });
    expect(storage.listObjects).toHaveBeenCalledWith('videos/m/hls/720p/');
  });

  it('holds a slot and returns signed streaming links without building an MP4', async () => {
    const { controller, tx, prepare, storage } = await setup();
    const grant = await controller.grant(user, 'movie', {
      deviceId: 'device',
      quality: '720p',
    });
    expect(grant).toMatchObject({
      url: 'signed:videos/m/hls/720p/index.m3u8',
      expiresAt,
      subtitles: [{ language: 'my', url: 'signed:subtitles/video/my.vtt' }],
    });
    expect(tx.offlineDownload.create).toHaveBeenCalledWith({
      data: {
        userId: 'user',
        movieId: 'movie',
        deviceId: 'device',
        pendingUntil: null,
      },
    });
    expect(prepare).not.toHaveBeenCalled();
    // The app saves pieces as they come, so its links stay plain.
    expect(grant).not.toHaveProperty('key');
    expect(storage.signedPlaybackUrl).toHaveBeenCalledWith(
      'videos/m/hls/720p/index.m3u8',
      { tier: '1080p', expiresAt, locked: false },
    );
  });

  it('signs a locked link and hands over its key when asked', async () => {
    const { controller, storage } = await setup();
    const grant = await controller.grant(
      user,
      'movie',
      { deviceId: 'device', quality: '720p' },
      '1',
    );
    expect(grant.key).toBe('key:movie');
    expect(storage.signedPlaybackUrl).toHaveBeenCalledWith(
      'videos/m/hls/720p/index.m3u8',
      { tier: '1080p', expiresAt, locked: true },
    );
  });

  it.each([
    ['without Premium', { premium: false }, '720p', 403],
    ['past the download limit', { used: 10 }, '720p', 409],
    ['for a quality the title lacks', {}, '1080p', 404],
  ])('signs nothing %s', async (_, options, quality, status) => {
    const { controller, storage } = await setup(options);
    await expect(
      controller.grant(user, 'movie', { deviceId: 'device', quality }),
    ).rejects.toMatchObject({ status });
    expect(storage.signedPlaybackUrl).not.toHaveBeenCalled();
  });
});
