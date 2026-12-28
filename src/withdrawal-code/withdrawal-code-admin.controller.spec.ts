import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  ValidationPipe,
} from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import type { App } from 'supertest/types';
import { PermissionResolverService } from '../roles/permission-resolver.service';
import { WithdrawalCodeAdminService } from './withdrawal-code-admin.service';
import { WithdrawalCodeController } from './withdrawal-code.controller';
import { WithdrawalCodeModule } from './withdrawal-code.module';
import { WithdrawalCodeService } from './withdrawal-code.service';

/** Stands in for the global JwtAuthGuard: `x-test-user` is the signed-in id. */
@Injectable()
class FakeJwtAuthGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context
      .switchToHttp()
      .getRequest<{ headers: Record<string, string>; user?: unknown }>();
    req.user = { id: req.headers['x-test-user'] };
    return true;
  }
}

const CUSTOMER = '3f0c2f9e-6d5b-4f0a-9a57-0d5a8f6f2c11';
const PATH = `/users/${CUSTOMER}/withdrawal-code`;
const LIST = '/withdrawal-code-requests';
const REQUEST_ID = '7a4f1c0e-2b0d-4a6e-8c1f-9d3b5e7f1a22';

/** Real routes, body rules and permission guard; only the services are faked. */
describe('Withdrawal code staff routes (HTTP contract)', () => {
  let app: INestApplication<App>;
  const admin = {
    getStatus: jest.fn(),
    listRequests: jest.fn(),
    acceptRequest: jest.fn(),
    rejectRequest: jest.fn(),
  };
  const own = { getStatus: jest.fn() };
  const permissionsFor = jest.fn();

  beforeEach(async () => {
    jest.resetAllMocks();
    admin.getStatus.mockResolvedValue({ hasCode: true });
    own.getStatus.mockResolvedValue({ hasCode: true });
    permissionsFor.mockImplementation(({ id }: { id: string }) =>
      Promise.resolve(
        new Set(
          id === 'allowed'
            ? ['USERS.WITHDRAWAL_CODE_RESET']
            : ['USERS.VIEW', 'USERS.EDIT', 'USERS.WALLET_ADJUST'],
        ),
      ),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: Reflect.getMetadata(
        'controllers',
        WithdrawalCodeModule,
      ) as (typeof WithdrawalCodeController)[],
      providers: [
        { provide: WithdrawalCodeAdminService, useValue: admin },
        { provide: WithdrawalCodeService, useValue: own },
        { provide: PermissionResolverService, useValue: { permissionsFor } },
        { provide: APP_GUARD, useClass: FakeJwtAuthGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  afterEach(() => app.close());

  const get = (path: string, user: string) =>
    request(app.getHttpServer()).get(path).set('x-test-user', user);
  const answer = (
    kind: 'accept' | 'reject',
    user: string,
    body: object = {},
    id = REQUEST_ID,
  ) =>
    request(app.getHttpServer())
      .post(`${LIST}/${id}/${kind}`)
      .set('x-test-user', user)
      .send(body);

  it('needs USERS.WITHDRAWAL_CODE_RESET for everything; other user rights are not enough', async () => {
    await get(PATH, 'other-staff').expect(403);
    await get(LIST, 'other-staff').expect(403);
    await answer('accept', 'other-staff', { reason: 'Called' }).expect(403);
    await answer('reject', 'other-staff').expect(403);
    for (const method of Object.values(admin)) {
      expect(method).not.toHaveBeenCalled();
    }

    await get(PATH, 'allowed').expect(200);
    expect(admin.getStatus).toHaveBeenCalledWith(CUSTOMER);
    await get(`${LIST}?page=2&limit=10`, 'allowed').expect(200);
    expect(admin.listRequests).toHaveBeenCalledWith({ page: 2, limit: 10 });
    await get(`${LIST}?limit=1000`, 'allowed').expect(400);
  });

  it('accept hands over the trimmed reason and who is doing it', async () => {
    await answer('accept', 'allowed', {
      reason: '  Called the number, knew the last deposit  ',
    }).expect(204);
    expect(admin.acceptRequest).toHaveBeenCalledWith(
      REQUEST_ID,
      'Called the number, knew the last deposit',
      { id: 'allowed' },
    );
  });

  it.each([
    ['no reason', {}],
    ['only spaces', { reason: '   ' }],
    ['not text', { reason: 5 }],
    ['too long', { reason: 'x'.repeat(501) }],
    ['a code chosen by staff', { reason: 'Called', code: '582904' }],
  ])('accept refuses a body with %s', async (_name, body) => {
    await answer('accept', 'allowed', body).expect(400);
    expect(admin.acceptRequest).not.toHaveBeenCalled();
  });

  it('reject needs no reason', async () => {
    await answer('reject', 'allowed').expect(204);
    expect(admin.rejectRequest).toHaveBeenCalledWith(REQUEST_ID, {
      id: 'allowed',
    });
  });

  it('refuses an id that is not one', async () => {
    await answer('accept', 'allowed', { reason: 'Called' }, 'abc').expect(400);
    await answer('reject', 'allowed', {}, 'abc').expect(400);
  });

  it('has no way to remove a code without a request', async () => {
    await request(app.getHttpServer())
      .post(`${PATH}/reset`)
      .set('x-test-user', 'allowed')
      .send({ reason: 'Called' })
      .expect(404);
  });

  it("leaves the customer's own /users/me route alone", async () => {
    await get('/users/me/withdrawal-code', 'customer-1').expect(200);
    expect(own.getStatus).toHaveBeenCalledWith('customer-1');
    expect(admin.getStatus).not.toHaveBeenCalled();
    expect(permissionsFor).not.toHaveBeenCalled();
  });
});
