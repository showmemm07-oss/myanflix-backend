import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { TmdbEpisodesService } from './tmdb-episodes.service';
import { TmdbRunRegistry } from './tmdb-runs';

const STAFF = { id: 'staff-1' } as AuthenticatedUser;

function episode(
  id: string,
  seasonNumber: number,
  episodeNumber: number,
  extra = {},
) {
  return {
    id,
    title: id,
    seriesId: 'show-1',
    seasonNumber,
    episodeNumber,
    description: '',
    posterUrl: null,
    coverUrl: null,
    thumbnailUrl: null,
    categories: [],
    actors: [],
    ...extra,
  };
}

function setup(
  episodes: ReturnType<typeof episode>[],
  tmdbId: number | null = 66732,
) {
  const prisma = {
    series: { findUnique: jest.fn().mockResolvedValue({ tmdbId }) },
    movie: {
      findMany: jest.fn().mockResolvedValue(episodes),
      findUnique: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const client = {
    isEnabled: true,
    tvSeason: jest.fn().mockResolvedValue({
      ok: true,
      data: [
        {
          episodeNumber: 1,
          overview: ' A boy goes missing. ',
          stillPath: '/still1.jpg',
        },
      ],
    }),
    tvDetails: jest
      .fn()
      .mockResolvedValue({ ok: true, data: { backdropPath: '/banner.jpg' } }),
  };
  const images = {
    fetch: jest
      .fn()
      .mockImplementation((_kind: string, path: string) =>
        Promise.resolve({ ok: true, buffer: Buffer.from(path) }),
      ),
  };
  let saved = 0;
  const imageStore = {
    save: jest
      .fn()
      .mockImplementation(() =>
        Promise.resolve(`http://cdn/images/movie/tmdb-${++saved}.jpg`),
      ),
  };
  const minio = {
    keyFromPublicUrl: jest.fn((url: string) => url),
    deleteObject: jest.fn(),
  };
  const audit = { record: jest.fn() };
  const service = new TmdbEpisodesService(
    prisma as never,
    client as never,
    images as never,
    imageStore as never,
    minio as never,
    audit as never,
    new TmdbRunRegistry(),
  );
  return { service, prisma, client, images, imageStore, minio };
}

describe('TmdbEpisodesService', () => {
  it('gives an episode its own still and English text', async () => {
    const { service, prisma, client } = setup([episode('e1', 1, 1)]);

    await expect(service.fillEpisodes('show-1', STAFF)).resolves.toEqual({
      linked: true,
      pictures: 1,
      descriptions: 1,
      missing: 0,
    });
    expect(client.tvSeason).toHaveBeenCalledWith(66732, 1);
    expect(client.tvDetails).not.toHaveBeenCalled();
    expect(prisma.movie.updateMany).toHaveBeenCalledWith({
      where: { id: 'e1', posterUrl: null },
      data: { posterUrl: 'http://cdn/images/movie/tmdb-1.jpg' },
    });
    expect(prisma.movie.updateMany).toHaveBeenCalledWith({
      where: { id: 'e1', description: '' },
      data: { description: 'A boy goes missing.' },
    });
  });

  it('copies the banner for episodes TMDB has no still for — one download, one file each', async () => {
    const { service, client, images, imageStore } = setup([
      episode('e7', 1, 7),
      episode('e8', 1, 8),
    ]);

    const report = await service.fillEpisodes('show-1', STAFF);

    expect(report).toEqual({
      linked: true,
      pictures: 2,
      descriptions: 0,
      missing: 0,
    });
    expect(client.tvDetails).toHaveBeenCalledTimes(1);
    expect(images.fetch).toHaveBeenCalledTimes(1);
    expect(imageStore.save).toHaveBeenCalledTimes(2);
  });

  it('leaves a picture and text a person set alone', async () => {
    const { service, imageStore, prisma } = setup([
      episode('e1', 1, 1, { thumbnailUrl: 'mine.jpg', description: 'Mine' }),
    ]);

    await service.fillEpisodes('show-1', STAFF);

    expect(imageStore.save).not.toHaveBeenCalled();
    expect(prisma.movie.updateMany).not.toHaveBeenCalled();
  });

  it('removes the stored file when someone added a picture meanwhile', async () => {
    const { service, prisma, minio } = setup([
      episode('e1', 1, 1, { description: 'x' }),
    ]);
    prisma.movie.updateMany.mockResolvedValue({ count: 0 });

    const report = await service.fillEpisodes('show-1', STAFF);

    expect(report.missing).toBe(1);
    expect(minio.deleteObject).toHaveBeenCalledWith(
      'http://cdn/images/movie/tmdb-1.jpg',
    );
  });

  it('asks TMDB nothing for a show that is not linked', async () => {
    const { service, client } = setup([episode('e1', 1, 1)], null);

    await expect(service.fillEpisodes('show-1', STAFF)).resolves.toMatchObject({
      linked: false,
    });
    expect(client.tvSeason).not.toHaveBeenCalled();
  });

  it('reports TMDB being unreachable instead of using the banner', async () => {
    const { service, client, imageStore } = setup([episode('e1', 1, 1)]);
    client.tvSeason.mockResolvedValue({ ok: false, reason: 'unreachable' });

    await expect(service.fillEpisodes('show-1', STAFF)).rejects.toMatchObject({
      status: 502,
    });
    expect(imageStore.save).not.toHaveBeenCalled();
  });
});
