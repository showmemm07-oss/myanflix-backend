import { ForbiddenException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { Role } from '../generated/prisma/client';
import { CodedHttpException } from '../common/errors/coded-http.exception';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import { WithdrawalCodeHasher } from './withdrawal-code.hasher';
import { WithdrawalCodeService } from './withdrawal-code.service';

// Cheap hashes keep the suite fast; the "same cost as passwords" test below
// proves the service hashes with this shared constant, whatever its value.
jest.mock('../auth/password.constants', () => ({ PASSWORD_SALT_ROUNDS: 4 }));

const USER_ID = 'user-1';
const CODE = '582904';
const NEW_CODE = '371940';
const PEPPER = 'unit-test-withdrawal-code-pepper-0123456789';
const FIFTEEN_MINUTES = 15 * 60 * 1000;
const T0 = new Date('2026-10-05T08:00:00.000Z');

interface Row {
  id: string;
  role: Role;
  withdrawalCodeHash: string | null;
  withdrawalCodeSetAt: Date | null;
  withdrawalCodeFailedCount: number;
  withdrawalCodeLockedUntil: Date | null;
  withdrawalCodeStaffResetAt: Date | null;
  withdrawalCodeRequest: { contact?: string; createdAt: Date } | null;
}

type Where = Partial<Record<keyof Row, unknown>>;

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date)
    return a.getTime() === b.getTime();
  return a === b;
}

function pick(row: Row, select: Record<string, unknown>) {
  return Object.fromEntries(
    Object.keys(select)
      .filter((key) => select[key])
      .map((key) => [key, row[key as keyof Row]]),
  );
}

/**
 * One account row in memory. `$transaction` runs callbacks one at a time,
 * in call order — what the real `SELECT … FOR UPDATE` on the account row
 * does to parallel checks (each waits for the previous one to commit and
 * then reads its count).
 */
function makePrisma(row: Row) {
  let queue: Promise<unknown> = Promise.resolve();
  const statements: string[] = [];
  const prisma = {
    statements,
    user: {
      findUnique: jest.fn(
        ({
          where,
          select,
        }: {
          where: { id: string };
          select: Record<string, unknown>;
        }) => {
          statements.push('findUnique');
          return Promise.resolve(
            where.id === row.id ? pick(row, select) : null,
          );
        },
      ),
      update: jest.fn(
        ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
          statements.push('update');
          if (where.id !== row.id) throw new Error('no such row');
          Object.assign(row, data);
          return Promise.resolve({ ...row });
        },
      ),
      updateMany: jest.fn(
        ({ where, data }: { where: Where; data: Partial<Row> }) => {
          statements.push('updateMany');
          const matches = Object.entries(where).every(([key, value]) =>
            sameValue(row[key as keyof Row], value),
          );
          if (matches) Object.assign(row, data);
          return Promise.resolve({ count: matches ? 1 : 0 });
        },
      ),
    },
    withdrawalCodeRequest: {
      createMany: jest.fn(
        ({ data }: { data: Array<{ userId: string; contact?: string }> }) => {
          const added = row.withdrawalCodeRequest === null;
          if (added) {
            row.withdrawalCodeRequest = {
              contact: data[0].contact,
              createdAt: new Date(),
            };
          }
          return Promise.resolve({ count: added ? 1 : 0 });
        },
      ),
      deleteMany: jest.fn(() => {
        const count = row.withdrawalCodeRequest ? 1 : 0;
        row.withdrawalCodeRequest = null;
        return Promise.resolve({ count });
      }),
    },
    $queryRaw: jest.fn(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        statements.push(`raw:${strings.join('?')}|${values.join(',')}`);
        return Promise.resolve([{ id: row.id }]);
      },
    ),
    $transaction: jest.fn((fn: (tx: unknown) => Promise<unknown>) => {
      const run = queue.then(() => fn(prisma));
      queue = run.catch(() => undefined);
      return run;
    }),
  };
  return prisma;
}

/** The coded refusal a promise rejected with. */
async function refusal(promise: Promise<unknown>): Promise<CodedHttpException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CodedHttpException) return error;
    throw error;
  }
  throw new Error('expected a coded refusal, but it resolved');
}

describe('WithdrawalCodeService', () => {
  let row: Row;
  let prisma: ReturnType<typeof makePrisma>;
  let gateway: { notifyAdminsWithdrawalCodeRequestsChanged: jest.Mock };
  let service: WithdrawalCodeService;

  async function setCode(code: string) {
    row.withdrawalCodeHash = await bcrypt.hash(code, 4);
    row.withdrawalCodeSetAt = new Date(T0.getTime() - 86_400_000);
  }

  function advance(ms: number) {
    jest.setSystemTime(new Date(Date.now() + ms));
  }

  beforeEach(async () => {
    // Only Date is faked: bcrypt, promises and timers run for real.
    jest.useFakeTimers({
      now: T0,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    });
    row = {
      id: USER_ID,
      role: Role.USER,
      withdrawalCodeHash: null,
      withdrawalCodeSetAt: null,
      withdrawalCodeFailedCount: 0,
      withdrawalCodeLockedUntil: null,
      withdrawalCodeStaffResetAt: null,
      withdrawalCodeRequest: null,
    };
    prisma = makePrisma(row);
    gateway = { notifyAdminsWithdrawalCodeRequestsChanged: jest.fn() };

    const moduleRef = await Test.createTestingModule({
      providers: [
        WithdrawalCodeService,
        { provide: PrismaService, useValue: prisma },
        { provide: ConfigService, useValue: { get: () => undefined } },
        { provide: RealtimeGateway, useValue: gateway },
      ],
    }).compile();
    service = moduleRef.get(WithdrawalCodeService);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  describe('getStatus', () => {
    it('no code yet: hasCode false, 5 tries, no request waiting', async () => {
      await expect(service.getStatus(USER_ID)).resolves.toEqual({
        hasCode: false,
        lockedUntil: null,
        triesLeft: 5,
        maxTries: 5,
        supportAskedAt: null,
      });
    });

    it('counts the tries left, shows an active lock, and forgets a lock that ran out', async () => {
      await setCode(CODE);
      row.withdrawalCodeFailedCount = 2;
      await expect(service.getStatus(USER_ID)).resolves.toMatchObject({
        hasCode: true,
        triesLeft: 3,
        lockedUntil: null,
      });

      const until = new Date(T0.getTime() + 10 * 60 * 1000);
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = until;
      await expect(service.getStatus(USER_ID)).resolves.toMatchObject({
        triesLeft: 0,
        lockedUntil: until.toISOString(),
      });

      advance(10 * 60 * 1000 + 1);
      await expect(service.getStatus(USER_ID)).resolves.toMatchObject({
        triesLeft: 5,
        lockedUntil: null,
      });
    });

    it('never returns the code or its hash', async () => {
      await setCode(CODE);
      const status = await service.getStatus(USER_ID);
      const json = JSON.stringify(status);
      expect(json).not.toContain(row.withdrawalCodeHash);
      expect(json).not.toContain(CODE);
      expect(Object.keys(status).sort()).toEqual(
        [
          'hasCode',
          'lockedUntil',
          'maxTries',
          'supportAskedAt',
          'triesLeft',
        ].sort(),
      );
    });
  });

  describe('create', () => {
    it('stores a bcrypt hash at the shared password cost — never the code — and answers the status', async () => {
      const status = await service.create(USER_ID, CODE, CODE);

      expect(status).toMatchObject({ hasCode: true, triesLeft: 5 });
      expect(row.withdrawalCodeHash).not.toBeNull();
      expect(row.withdrawalCodeHash).not.toContain(CODE);
      expect(bcrypt.getRounds(row.withdrawalCodeHash!)).toBe(4);
      await expect(bcrypt.compare(CODE, row.withdrawalCodeHash!)).resolves.toBe(
        true,
      );
      expect(row.withdrawalCodeSetAt).toEqual(T0);
      expect(row.withdrawalCodeStaffResetAt).toBeNull();
      expect(JSON.stringify(status)).not.toContain(row.withdrawalCodeHash);
    });

    it('after a staff reset, the staff warning starts with the new code', async () => {
      row.withdrawalCodeStaffResetAt = new Date(T0.getTime() - 30 * 86_400_000);

      await service.create(USER_ID, CODE, CODE);

      expect(row.withdrawalCodeStaffResetAt).toEqual(T0);
      await expect(
        service.assertValidForWithdrawal(USER_ID, CODE),
      ).resolves.toBeUndefined();
    });

    it('works without the optional confirm', async () => {
      await service.create(USER_ID, CODE);
      await expect(bcrypt.compare(CODE, row.withdrawalCodeHash!)).resolves.toBe(
        true,
      );
    });

    it('409 WITHDRAWAL_CODE_ALREADY_SET when a code exists — the old code stays', async () => {
      await setCode(CODE);
      const before = row.withdrawalCodeHash;

      const error = await refusal(service.create(USER_ID, NEW_CODE, NEW_CODE));

      expect(error.getStatus()).toBe(409);
      expect(error.code).toBe('WITHDRAWAL_CODE_ALREADY_SET');
      expect(row.withdrawalCodeHash).toBe(before);
    });

    it('two racing creates set exactly one code (conditional on "still none")', async () => {
      const results = await Promise.allSettled([
        service.create(USER_ID, CODE, CODE),
        service.create(USER_ID, NEW_CODE, NEW_CODE),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find(
        (r): r is PromiseRejectedResult => r.status === 'rejected',
      );
      expect((rejected?.reason as CodedHttpException).code).toBe(
        'WITHDRAWAL_CODE_ALREADY_SET',
      );
    });

    it.each([
      ['111111', 'WITHDRAWAL_CODE_TOO_EASY'],
      ['123456', 'WITHDRAWAL_CODE_TOO_EASY'],
      ['987654', 'WITHDRAWAL_CODE_TOO_EASY'],
      ['121212', 'WITHDRAWAL_CODE_TOO_EASY'],
      ['123123', 'WITHDRAWAL_CODE_TOO_EASY'],
      ['12345', 'WITHDRAWAL_CODE_INVALID_FORMAT'],
      ['abcdef', 'WITHDRAWAL_CODE_INVALID_FORMAT'],
    ])('refuses %p with 400 %s and writes nothing', async (code, expected) => {
      const error = await refusal(service.create(USER_ID, code, code));

      expect(error.getStatus()).toBe(400);
      expect(error.code).toBe(expected);
      expect(row.withdrawalCodeHash).toBeNull();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
    });

    it('400 WITHDRAWAL_CODE_MISMATCH when the confirm entry differs ("Codes don\'t match. Start over.")', async () => {
      const error = await refusal(service.create(USER_ID, CODE, '582905'));

      expect(error.getStatus()).toBe(400);
      expect(error.code).toBe('WITHDRAWAL_CODE_MISMATCH');
      expect(error.message).toBe("Codes don't match. Start over.");
      expect(row.withdrawalCodeHash).toBeNull();
    });
  });

  describe('checking a code (verify / assertValidForWithdrawal)', () => {
    beforeEach(() => setCode(CODE));

    it('the right code passes', async () => {
      await expect(
        service.assertValidForWithdrawal(USER_ID, CODE),
      ).resolves.toBeUndefined();
      await expect(service.verify(USER_ID, CODE)).resolves.toMatchObject({
        hasCode: true,
        triesLeft: 5,
      });
    });

    it('takes the account row FOR UPDATE as the first statement of its transaction', async () => {
      await service.assertValidForWithdrawal(USER_ID, CODE);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.statements[0]).toMatch(
        /^raw:SELECT "id" FROM "users" WHERE "id" = \? FOR UPDATE\|user-1$/,
      );
    });

    it('counts wrong codes: "Wrong code. 4 tries left." … "1 try left.", then the 5th locks for 15 minutes', async () => {
      const seen: Array<[number, string, unknown]> = [];
      for (let i = 0; i < 4; i += 1) {
        const error = await refusal(
          service.assertValidForWithdrawal(USER_ID, '111222'),
        );
        seen.push([error.getStatus(), error.message, error.extra.triesLeft]);
        expect(error.code).toBe('WITHDRAWAL_CODE_WRONG');
      }
      expect(seen).toEqual([
        [400, 'Wrong code. 4 tries left.', 4],
        [400, 'Wrong code. 3 tries left.', 3],
        [400, 'Wrong code. 2 tries left.', 2],
        [400, 'Wrong code. 1 try left.', 1],
      ]);

      const locked = await refusal(
        service.assertValidForWithdrawal(USER_ID, '111222'),
      );
      const until = new Date(T0.getTime() + FIFTEEN_MINUTES);
      expect(locked.getStatus()).toBe(423);
      expect(locked.code).toBe('WITHDRAWAL_CODE_LOCKED');
      expect(locked.message).toBe('Too many tries. Try again in 15 minutes.');
      expect(locked.extra).toEqual({
        lockedUntil: until.toISOString(),
        triesLeft: 0,
        maxTries: 5,
      });
      expect(row.withdrawalCodeFailedCount).toBe(5);
      expect(row.withdrawalCodeLockedUntil).toEqual(until);
    });

    it('while locked even the right code is refused (423) and nothing changes', async () => {
      const until = new Date(T0.getTime() + FIFTEEN_MINUTES);
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = until;
      advance(14 * 60 * 1000 + 30_000);

      const error = await refusal(
        service.assertValidForWithdrawal(USER_ID, CODE),
      );

      expect(error.getStatus()).toBe(423);
      expect(error.message).toBe('Too many tries. Try again in 1 minute.');
      expect(row.withdrawalCodeFailedCount).toBe(5);
      expect(row.withdrawalCodeLockedUntil).toEqual(until);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('after 15 minutes the lock is over and the count starts again from 0', async () => {
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = new Date(T0.getTime() + FIFTEEN_MINUTES);
      advance(FIFTEEN_MINUTES + 1);

      const wrong = await refusal(
        service.assertValidForWithdrawal(USER_ID, '111222'),
      );
      expect(wrong.code).toBe('WITHDRAWAL_CODE_WRONG');
      expect(wrong.extra.triesLeft).toBe(4);
      expect(row.withdrawalCodeLockedUntil).toBeNull();

      await service.assertValidForWithdrawal(USER_ID, CODE);
      expect(row.withdrawalCodeFailedCount).toBe(0);
    });

    it('the right code after the lock ran out unlocks and resets the count', async () => {
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = new Date(T0.getTime() + FIFTEEN_MINUTES);
      advance(FIFTEEN_MINUTES);

      await service.assertValidForWithdrawal(USER_ID, CODE);

      expect(row.withdrawalCodeFailedCount).toBe(0);
      expect(row.withdrawalCodeLockedUntil).toBeNull();
    });

    it('a right code resets the count, so wrong tries must be 5 IN A ROW', async () => {
      for (let i = 0; i < 3; i += 1) {
        await refusal(service.assertValidForWithdrawal(USER_ID, '111222'));
      }
      expect(row.withdrawalCodeFailedCount).toBe(3);

      await service.assertValidForWithdrawal(USER_ID, CODE);
      expect(row.withdrawalCodeFailedCount).toBe(0);

      const wrong = await refusal(
        service.assertValidForWithdrawal(USER_ID, '111222'),
      );
      expect(wrong.extra.triesLeft).toBe(4);
    });

    it('a right code with no wrong tries before writes nothing', async () => {
      await service.assertValidForWithdrawal(USER_ID, CODE);
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('parallel guesses queue on the row lock: 10 at once give 4 WRONG, then LOCKED — never a 6th judged guess', async () => {
      const results = await Promise.allSettled(
        Array.from({ length: 10 }, () =>
          service.assertValidForWithdrawal(USER_ID, '111222'),
        ),
      );
      const codes = results.map((r) =>
        r.status === 'rejected' ? (r.reason as CodedHttpException).code : 'OK',
      );

      expect(codes.filter((c) => c === 'WITHDRAWAL_CODE_WRONG')).toHaveLength(
        4,
      );
      expect(codes.filter((c) => c === 'WITHDRAWAL_CODE_LOCKED')).toHaveLength(
        6,
      );
      // Every judged guess writes its count; the 5 refused at the lock
      // write nothing — so exactly 5 guesses were ever judged.
      expect(prisma.user.update).toHaveBeenCalledTimes(5);
      expect(row.withdrawalCodeFailedCount).toBe(5);
    });

    it('a right code queued behind the 5th wrong one is refused too', async () => {
      const results = await Promise.allSettled([
        ...Array.from({ length: 5 }, () =>
          service.assertValidForWithdrawal(USER_ID, '111222'),
        ),
        service.assertValidForWithdrawal(USER_ID, CODE),
      ]);

      const last = results[5] as PromiseRejectedResult;
      expect(last.status).toBe('rejected');
      expect((last.reason as CodedHttpException).code).toBe(
        'WITHDRAWAL_CODE_LOCKED',
      );
    });

    it('400 WITHDRAWAL_CODE_REQUIRED when no code is sent, _INVALID_FORMAT when it is not 6 digits — and no try is used', async () => {
      const missing = await refusal(
        service.assertValidForWithdrawal(USER_ID, undefined),
      );
      expect(missing.getStatus()).toBe(400);
      expect(missing.code).toBe('WITHDRAWAL_CODE_REQUIRED');

      const empty = await refusal(
        service.assertValidForWithdrawal(USER_ID, ''),
      );
      expect(empty.code).toBe('WITHDRAWAL_CODE_REQUIRED');

      const short = await refusal(
        service.assertValidForWithdrawal(USER_ID, '12345'),
      );
      expect(short.getStatus()).toBe(400);
      expect(short.code).toBe('WITHDRAWAL_CODE_INVALID_FORMAT');

      expect(row.withdrawalCodeFailedCount).toBe(0);
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('while locked, a missing or malformed code answers 423 LOCKED (not REQUIRED)', async () => {
      const until = new Date(T0.getTime() + FIFTEEN_MINUTES);
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = until;

      for (const code of [undefined, '12345']) {
        const error = await refusal(
          service.assertValidForWithdrawal(USER_ID, code),
        );
        expect(error.getStatus()).toBe(423);
        expect(error.extra.lockedUntil).toBe(until.toISOString());
      }
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('409 WITHDRAWAL_CODE_NOT_SET when the account has no code — whatever was sent', async () => {
      row.withdrawalCodeHash = null;
      for (const code of [CODE, undefined, '', '12345']) {
        const error = await refusal(
          service.assertValidForWithdrawal(USER_ID, code),
        );
        expect(error.getStatus()).toBe(409);
        expect(error.code).toBe('WITHDRAWAL_CODE_NOT_SET');
      }
      const viaVerify = await refusal(service.verify(USER_ID, CODE));
      expect(viaVerify.code).toBe('WITHDRAWAL_CODE_NOT_SET');
    });

    it('verify counts toward the same lock as a withdrawal', async () => {
      await refusal(service.verify(USER_ID, '111222'));
      const viaWithdrawal = await refusal(
        service.assertValidForWithdrawal(USER_ID, '111222'),
      );
      expect(viaWithdrawal.extra.triesLeft).toBe(3);
    });

    it('never puts the code in an error', async () => {
      const error = await refusal(
        service.assertValidForWithdrawal(USER_ID, '111222'),
      );
      expect(JSON.stringify(error.getResponse())).not.toContain('111222');
      expect(JSON.stringify(error.getResponse())).not.toContain(CODE);
    });
  });

  describe('change', () => {
    beforeEach(() => setCode(CODE));

    it('right current code: the new code replaces the old one, the count is cleared and setAt moves', async () => {
      row.withdrawalCodeFailedCount = 2;

      await expect(
        service.change(USER_ID, CODE, NEW_CODE, NEW_CODE),
      ).resolves.toMatchObject({ hasCode: true, triesLeft: 5 });

      await expect(
        bcrypt.compare(NEW_CODE, row.withdrawalCodeHash!),
      ).resolves.toBe(true);
      await expect(bcrypt.compare(CODE, row.withdrawalCodeHash!)).resolves.toBe(
        false,
      );
      expect(row.withdrawalCodeFailedCount).toBe(0);
      expect(row.withdrawalCodeSetAt).toEqual(T0);
      // The swap happened inside the locked check, not as a later write.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('wrong current code: 400 WRONG with the tries left, the code is unchanged', async () => {
      const before = row.withdrawalCodeHash;

      const error = await refusal(
        service.change(USER_ID, '111222', NEW_CODE, NEW_CODE),
      );

      expect(error.code).toBe('WITHDRAWAL_CODE_WRONG');
      expect(error.extra.triesLeft).toBe(4);
      expect(row.withdrawalCodeHash).toBe(before);
    });

    it('a wrong current code with the stored code as the "new" one is just WRONG (no free extra guess)', async () => {
      const error = await refusal(
        service.change(USER_ID, '111222', CODE, CODE),
      );
      expect(error.code).toBe('WITHDRAWAL_CODE_WRONG');
    });

    it('400 WITHDRAWAL_CODE_SAME when the new code is the current one — after the current proved right', async () => {
      row.withdrawalCodeFailedCount = 1;
      const before = row.withdrawalCodeHash;

      const error = await refusal(service.change(USER_ID, CODE, CODE, CODE));

      expect(error.getStatus()).toBe(400);
      expect(error.code).toBe('WITHDRAWAL_CODE_SAME');
      expect(error.message).toBe('Use a code different from your old one.');
      expect(row.withdrawalCodeHash).toBe(before);
      expect(row.withdrawalCodeFailedCount).toBe(0);
    });

    it.each([
      ['123456', '123456', 'WITHDRAWAL_CODE_TOO_EASY'],
      ['37194', '37194', 'WITHDRAWAL_CODE_INVALID_FORMAT'],
      [NEW_CODE, '371941', 'WITHDRAWAL_CODE_MISMATCH'],
    ])(
      'new %p / confirm %p: 400 %s before the current code is judged (no try used)',
      async (next, confirm, expected) => {
        const error = await refusal(
          service.change(USER_ID, '111222', next, confirm),
        );

        expect(error.code).toBe(expected);
        expect(row.withdrawalCodeFailedCount).toBe(0);
        expect(prisma.$transaction).not.toHaveBeenCalled();
      },
    );

    it('locked: 423 even with the right current code', async () => {
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = new Date(T0.getTime() + FIFTEEN_MINUTES);

      const error = await refusal(
        service.change(USER_ID, CODE, NEW_CODE, NEW_CODE),
      );

      expect(error.getStatus()).toBe(423);
      await expect(bcrypt.compare(CODE, row.withdrawalCodeHash!)).resolves.toBe(
        true,
      );
    });

    it('409 NOT_SET when there is no code to change', async () => {
      row.withdrawalCodeHash = null;
      const error = await refusal(
        service.change(USER_ID, CODE, NEW_CODE, NEW_CODE),
      );
      expect(error.code).toBe('WITHDRAWAL_CODE_NOT_SET');
    });

    it('400 INVALID_FORMAT for a malformed current code, no try used', async () => {
      const error = await refusal(
        service.change(USER_ID, '1234', NEW_CODE, NEW_CODE),
      );
      expect(error.code).toBe('WITHDRAWAL_CODE_INVALID_FORMAT');
      expect(row.withdrawalCodeFailedCount).toBe(0);
    });
  });

  describe('forgot code: asking staff for a new one', () => {
    const waiting = { createdAt: new Date(T0.getTime() - 60_000) };

    beforeEach(() => setCode(CODE));

    it('puts the customer on the list once, and tells open staff screens', async () => {
      await expect(
        service.askSupport(USER_ID, 'Viber 09 777 888 999'),
      ).resolves.toMatchObject({
        hasCode: true,
        supportAskedAt: T0.toISOString(),
      });
      expect(row.withdrawalCodeRequest?.contact).toBe('Viber 09 777 888 999');
      expect(prisma.statements[0]).toMatch(/FOR UPDATE\|user-1$/);
      expect(
        gateway.notifyAdminsWithdrawalCodeRequestsChanged,
      ).toHaveBeenCalledTimes(1);

      advance(60_000);
      await expect(
        service.askSupport(USER_ID, 'something else'),
      ).resolves.toMatchObject({ supportAskedAt: T0.toISOString() });
      expect(row.withdrawalCodeRequest?.contact).toBe('Viber 09 777 888 999');
      expect(
        gateway.notifyAdminsWithdrawalCodeRequestsChanged,
      ).toHaveBeenCalledTimes(1);
    });

    it('works while the code is locked, and changes neither the code nor the lock', async () => {
      row.withdrawalCodeFailedCount = 5;
      row.withdrawalCodeLockedUntil = new Date(T0.getTime() + FIFTEEN_MINUTES);

      const { withdrawalCodeHash, withdrawalCodeLockedUntil } = row;

      await expect(service.askSupport(USER_ID)).resolves.toMatchObject({
        hasCode: true,
        lockedUntil: withdrawalCodeLockedUntil.toISOString(),
        supportAskedAt: T0.toISOString(),
      });
      expect(row).toMatchObject({
        withdrawalCodeHash,
        withdrawalCodeLockedUntil,
        withdrawalCodeFailedCount: 5,
      });
    });

    it('409 NOT_SET with no code (nothing to forget)', async () => {
      row.withdrawalCodeHash = null;

      const error = await refusal(service.askSupport(USER_ID));

      expect(error.getStatus()).toBe(409);
      expect(error.code).toBe('WITHDRAWAL_CODE_NOT_SET');
      expect(row.withdrawalCodeRequest).toBeNull();
    });

    it('refuses a staff account: staff cannot accept its request', async () => {
      row.role = Role.ADMIN;

      await expect(service.askSupport(USER_ID)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(row.withdrawalCodeRequest).toBeNull();
    });

    it.each([
      ['a withdrawal', () => service.assertValidForWithdrawal(USER_ID, CODE)],
      ['a check', () => service.verify(USER_ID, CODE)],
      ['a change', () => service.change(USER_ID, CODE, NEW_CODE)],
    ])('closes by itself when %s proves the code works', async (_name, act) => {
      row.withdrawalCodeRequest = waiting;

      await act();

      expect(row.withdrawalCodeRequest).toBeNull();
      expect(
        gateway.notifyAdminsWithdrawalCodeRequestsChanged,
      ).toHaveBeenCalledTimes(1);
    });

    it('until staff accept, a customer who asked gets no new code without the old one', async () => {
      row.withdrawalCodeRequest = waiting;
      const before = row.withdrawalCodeHash;

      const refusals = [
        await refusal(service.create(USER_ID, NEW_CODE, NEW_CODE)),
        await refusal(service.verify(USER_ID, '111222')),
        await refusal(service.change(USER_ID, '111222', NEW_CODE)),
      ];

      expect(refusals.map((error) => error.code)).toEqual([
        'WITHDRAWAL_CODE_ALREADY_SET',
        'WITHDRAWAL_CODE_WRONG',
        'WITHDRAWAL_CODE_WRONG',
      ]);
      expect(row.withdrawalCodeHash).toBe(before);
      expect(row.withdrawalCodeRequest).toBe(waiting);
      expect(
        gateway.notifyAdminsWithdrawalCodeRequestsChanged,
      ).not.toHaveBeenCalled();
    });

    it('a right code without a request does not disturb staff screens', async () => {
      await service.verify(USER_ID, CODE);

      expect(
        gateway.notifyAdminsWithdrawalCodeRequestsChanged,
      ).not.toHaveBeenCalled();
    });
  });

  /**
   * Review minor: a 6-digit code under bcrypt alone falls to an offline
   * search of all 1,000,000 values once the database leaks. With
   * WITHDRAWAL_CODE_PEPPER set, the stored hash is of an HMAC under that
   * server secret.
   */
  describe('with WITHDRAWAL_CODE_PEPPER set', () => {
    let peppered: WithdrawalCodeService;

    function serviceWith(env: Record<string, string | undefined>) {
      const config = {
        get: (key: string) => env[key],
      } as unknown as ConfigService;
      return new WithdrawalCodeService(
        prisma as unknown as PrismaService,
        config,
        gateway as unknown as RealtimeGateway,
      );
    }

    beforeEach(() => {
      peppered = serviceWith({ WITHDRAWAL_CODE_PEPPER: PEPPER });
    });

    it('create stores a peppered hash: the bcrypt part is not a hash of the bare code', async () => {
      await peppered.create(USER_ID, CODE, CODE);

      const stored = row.withdrawalCodeHash!;
      expect(stored).toMatch(/^wcp1\$[0-9a-f]{8}\$\$2[aby]\$/);
      expect(stored).not.toContain(CODE);
      const bcryptPart = stored.split('$').slice(2).join('$');
      await expect(bcrypt.compare(CODE, bcryptPart)).resolves.toBe(false);
      await expect(
        peppered.assertValidForWithdrawal(USER_ID, CODE),
      ).resolves.toBeUndefined();
      const wrong = await refusal(
        peppered.assertValidForWithdrawal(USER_ID, '111222'),
      );
      expect(wrong.message).toBe('Wrong code. 4 tries left.');
    });

    it('a code saved before the pepper keeps working and is re-saved peppered on its next right entry — setAt unchanged', async () => {
      await setCode(CODE);
      const setAt = row.withdrawalCodeSetAt;

      await expect(
        peppered.assertValidForWithdrawal(USER_ID, CODE),
      ).resolves.toBeUndefined();

      expect(row.withdrawalCodeHash).toMatch(/^wcp1\$/);
      expect(row.withdrawalCodeSetAt).toEqual(setAt);
      await expect(
        new WithdrawalCodeHasher(PEPPER).compare(CODE, row.withdrawalCodeHash!),
      ).resolves.toBe('right');
      // And it still works afterwards.
      await expect(
        peppered.assertValidForWithdrawal(USER_ID, CODE),
      ).resolves.toBeUndefined();
    });

    it('a wrong code against a pre-pepper hash counts as usual and upgrades nothing', async () => {
      await setCode(CODE);
      const before = row.withdrawalCodeHash;

      const error = await refusal(
        peppered.assertValidForWithdrawal(USER_ID, '111222'),
      );

      expect(error.code).toBe('WITHDRAWAL_CODE_WRONG');
      expect(row.withdrawalCodeFailedCount).toBe(1);
      expect(row.withdrawalCodeHash).toBe(before);
    });

    it.each([
      ['changed', 'another-withdrawal-code-pepper-9876543210xyz'],
      ['removed', undefined],
    ])(
      'pepper %s: 503 WITHDRAWAL_CODE_UNAVAILABLE — never "wrong", no try used, nothing written, only ids logged',
      async (_label, pepper) => {
        await peppered.create(USER_ID, CODE, CODE);
        const before = { ...row };
        const logged = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => undefined);
        const moved = serviceWith({ WITHDRAWAL_CODE_PEPPER: pepper });

        for (const code of [CODE, '111222']) {
          const error = await refusal(
            moved.assertValidForWithdrawal(USER_ID, code),
          );
          expect(error.getStatus()).toBe(503);
          expect(error.code).toBe('WITHDRAWAL_CODE_UNAVAILABLE');
        }
        expect(row).toEqual(before);
        expect(logged).toHaveBeenCalled();
        const lines = logged.mock.calls.map((call) => String(call[0]));
        expect(lines.join('\n')).not.toContain(CODE);
        expect(lines.join('\n')).not.toContain(row.withdrawalCodeHash!);
        logged.mockRestore();
      },
    );

    it('change saves the new code peppered', async () => {
      await peppered.create(USER_ID, CODE, CODE);

      await peppered.change(USER_ID, CODE, NEW_CODE, NEW_CODE);

      expect(row.withdrawalCodeHash).toMatch(/^wcp1\$/);
      await expect(
        peppered.assertValidForWithdrawal(USER_ID, NEW_CODE),
      ).resolves.toBeUndefined();
      const old = await refusal(
        peppered.assertValidForWithdrawal(USER_ID, CODE),
      );
      expect(old.code).toBe('WITHDRAWAL_CODE_WRONG');
    });

    it('warns at startup in production when no pepper is set — and not when one is', () => {
      const warned = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      serviceWith({ NODE_ENV: 'production', WITHDRAWAL_CODE_PEPPER: PEPPER });
      expect(warned).not.toHaveBeenCalled();
      serviceWith({ NODE_ENV: 'production' });
      expect(warned).toHaveBeenCalledWith(
        expect.stringContaining('WITHDRAWAL_CODE_PEPPER is not set'),
      );
      warned.mockRestore();
    });
  });
});
