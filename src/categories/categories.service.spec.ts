import { NotFoundException } from '@nestjs/common';
import { CategoriesService } from './categories.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuditService } from '../audit/audit.service';
import { MovieStatus, Role, SeriesStatus } from '../generated/prisma/client';

const ROW = {
  id: 'cat-1',
  name: 'Sci-Fi',
  description: null,
  _count: { movies: 2, series: 1 },
};

describe('CategoriesService title counts', () => {
  const findMany = jest.fn();
  const findUnique = jest.fn();
  const service = new CategoriesService(
    { category: { findMany, findUnique } } as unknown as PrismaService,
    {} as AuditService,
  );

  beforeEach(() => {
    findMany.mockReset().mockResolvedValue([ROW]);
    findUnique.mockReset().mockResolvedValue(ROW);
  });

  const counted = (mock: jest.Mock) =>
    (mock.mock.calls[0] as [{ include: { _count: { select: unknown } } }])[0]
      .include._count.select;

  it('counts series beside movies', async () => {
    const carried = {
      id: 'cat-1',
      name: 'Sci-Fi',
      description: null,
      movieCount: 2,
      seriesCount: 1,
    };
    await expect(service.findAll(Role.USER)).resolves.toEqual([carried]);
    await expect(service.findByIdOrThrow('cat-1', Role.USER)).resolves.toEqual(
      carried,
    );
  });

  it('counts only published titles for a regular user, never an episode', async () => {
    await service.findAll(Role.USER);
    expect(counted(findMany)).toEqual({
      movies: { where: { seriesId: null, status: MovieStatus.PUBLISHED } },
      series: { where: { status: SeriesStatus.PUBLISHED } },
    });
  });

  it('counts every standalone title for staff', async () => {
    await service.findByIdOrThrow('cat-1', Role.ADMIN);
    expect(counted(findUnique)).toEqual({
      movies: { where: { seriesId: null } },
      series: { where: {} },
    });
  });

  it('is a 404 for a category that is not there', async () => {
    findUnique.mockResolvedValue(null);
    await expect(service.findByIdOrThrow('nope', Role.USER)).rejects.toThrow(
      NotFoundException,
    );
  });
});
