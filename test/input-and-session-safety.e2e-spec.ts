import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/prisma.service';
import { Role } from '../src/generated/prisma/client';
import { REFRESH_REUSE_GRACE_MS } from '../src/auth/auth.service';

/**
 * Against the real test database: text with a zero byte is refused instead of
 * failing inside Postgres, a list sent as the whole body is refused instead of
 * failing in the handler, and a used refresh token that comes back ends the
 * sign-in it belongs to.
 */
describe('Input and session safety (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  const username = `safety_${randomUUID().slice(0, 8)}`;
  const password = 'safety-password-1';
  let userId: string;

  const api = () => request(app.getHttpServer());
  type Pair = { accessToken: string; refreshToken: string };

  async function signIn(): Promise<Pair> {
    const res = await api()
      .post('/api/auth/login')
      .send({ username, password })
      .expect(200);
    return res.body.data as Pair;
  }
  async function renew(pair: Pair): Promise<Pair> {
    const res = await api()
      .post('/api/auth/refresh')
      .send({ refreshToken: pair.refreshToken })
      .expect(200);
    return res.body.data as Pair;
  }
  const replay = (pair: Pair) =>
    api()
      .post('/api/auth/refresh')
      .send({ refreshToken: pair.refreshToken })
      .expect(401);
  const me = (pair: Pair) =>
    api()
      .get('/api/users/me')
      .set('Authorization', `Bearer ${pair.accessToken}`);
  /** Moves every token of the account back in time, as if it was made earlier. */
  const age = (ms: number) =>
    prisma.$executeRaw`UPDATE "refresh_tokens" SET "createdAt" = "createdAt" - (${ms}::int * interval '1 millisecond') WHERE "userId" = ${userId}`;

  beforeAll(async () => {
    const fixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = fixture.createNestApplication();
    app.setGlobalPrefix('api');
    await app.init();
    prisma = app.get(PrismaService);
    const user = await prisma.user.create({
      data: {
        username,
        password: await bcrypt.hash(password, 4),
        role: Role.SUPER_ADMIN,
      },
    });
    userId = user.id;
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { id: userId } });
    await app.close();
  });

  it.each([
    '/api/lottery/purchases/a%00b',
    '/api/lottery/tickets/a%00b',
    '/api/movies?search=a%00b',
    '/api/users?search=a%00b',
  ])('answers 400, not a server error, for %s', async (url) => {
    const { accessToken } = await signIn();
    const res = await api()
      .get(url)
      .set('Authorization', `Bearer ${accessToken}`)
      .expect(400);
    expect(res.body.message).toBe(
      'Text contains a character that is not allowed',
    );
  });

  it('answers 400 for a zero byte in a body', async () => {
    await api()
      .post('/api/auth/login')
      .send({ username: 'a\u0000b', password })
      .expect(400);
  });

  it('answers 400, not a server error, for a list where an object belongs', async () => {
    const { accessToken } = await signIn();
    const movie = await prisma.movie.create({
      data: {
        title: `List body ${username}`,
        description: 'stays as it is',
        genre: 'Drama',
        language: 'my',
        releaseYear: 2026,
        duration: 90,
      },
    });
    try {
      for (const body of [[], [{ title: 'changed' }]]) {
        const res = await api()
          .put(`/api/movies/${movie.id}`)
          .set('Authorization', `Bearer ${accessToken}`)
          .send(body)
          .expect(400);
        expect(res.body.message).toBe('The request body must be an object');
      }
      await api().post('/api/auth/login').send([]).expect(400);
      expect(
        await prisma.movie.findUnique({ where: { id: movie.id } }),
      ).toEqual(movie);
    } finally {
      await prisma.movie.delete({ where: { id: movie.id } });
    }
  });

  it('a used token coming back ends that sign-in for both holders, not other sign-ins', async () => {
    const other = await signIn();
    const stolen = await signIn();
    const thiefs = await renew(stolen);
    await me(thiefs).expect(200);
    await age(REFRESH_REUSE_GRACE_MS + 5_000);

    await replay(stolen);

    await me(thiefs).expect(401);
    await replay(thiefs);
    await renew(other);
  });

  it('the same token twice in a moment does not sign anyone out', async () => {
    const first = await signIn();
    const second = await renew(first);

    await replay(first);

    await me(second).expect(200);
    await renew(second);
  });
});
