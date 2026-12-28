import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../audit/audit.service';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import { NotificationType, Role } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  OWN_REQUEST_MESSAGE,
  REQUEST_GONE_MESSAGE,
  STAFF_REQUEST_MESSAGE,
  WithdrawalCodeAdminService,
} from './withdrawal-code-admin.service';

const USER_ID = 'user-1';
const HASH = '$2b$04$notarealhashbutlookslikeone';
const REASON = 'Called the phone number of the account';
const REQUEST_ID = 'request-1';
const ASKED_AT = new Date('2026-12-24T09:00:00.000Z');
const CONTACT = 'Viber 09 777 888 999';
const GONE = new NotFoundException(REQUEST_GONE_MESSAGE);
const actor = {
  id: 'staff-1',
  username: 'owner',
  role: Role.SUPER_ADMIN,
} as AuthenticatedUser;

describe('WithdrawalCodeAdminService', () => {
  let row: Record<string, unknown>;
  let prisma: {
    user: { findUnique: jest.Mock; update: jest.Mock };
    withdrawalCodeRequest: {
      findUnique: jest.Mock;
      findMany: jest.Mock;
      count: jest.Mock;
      deleteMany: jest.Mock;
    };
    notification: { create: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };
  let audit: { record: jest.Mock };
  let gateway: {
    notifyUserNotificationCreated: jest.Mock;
    notifyAdminsWithdrawalCodeRequestsChanged: jest.Mock;
  };
  let service: WithdrawalCodeAdminService;

  beforeEach(async () => {
    row = {
      id: USER_ID,
      username: 'user_1',
      role: Role.USER,
      withdrawalCodeHash: HASH,
      withdrawalCodeSetAt: new Date('2026-12-01T00:00:00.000Z'),
      withdrawalCodeFailedCount: 5,
      withdrawalCodeLockedUntil: new Date(Date.now() + 60_000),
      withdrawalCodeStaffResetAt: null,
      withdrawalCodeRequest: {
        id: REQUEST_ID,
        createdAt: ASKED_AT,
        contact: CONTACT,
      },
    };
    prisma = {
      user: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(where.id === USER_ID ? { ...row } : null),
        ),
        update: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve(Object.assign(row, data)),
        ),
      },
      withdrawalCodeRequest: {
        findUnique: jest.fn(({ where }: { where: { id: string } }) =>
          Promise.resolve(
            row.withdrawalCodeRequest && where.id === REQUEST_ID
              ? {
                  ...row.withdrawalCodeRequest,
                  userId: USER_ID,
                  user: { username: row.username, role: row.role },
                }
              : null,
          ),
        ),
        findMany: jest.fn().mockResolvedValue([{ id: REQUEST_ID }]),
        count: jest.fn().mockResolvedValue(21),
        deleteMany: jest.fn(() => {
          const count = row.withdrawalCodeRequest ? 1 : 0;
          row.withdrawalCodeRequest = null;
          return Promise.resolve({ count });
        }),
      },
      notification: {
        create: jest.fn(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({
            id: 'n-1',
            payload: null,
            isRead: false,
            createdAt: new Date(),
            ...data,
          }),
        ),
      },
      $queryRaw: jest.fn().mockResolvedValue([{ id: USER_ID }]),
      // Rolls the row back when the callback fails, as the database does.
      $transaction: jest.fn(async (work: unknown) => {
        if (Array.isArray(work)) return Promise.all(work);
        const fn = work as (tx: unknown) => Promise<unknown>;
        const before = { ...row };
        try {
          return await fn(prisma);
        } catch (error) {
          row = before;
          throw error;
        }
      }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    gateway = {
      notifyUserNotificationCreated: jest.fn(),
      notifyAdminsWithdrawalCodeRequestsChanged: jest.fn(),
    };
    const moduleRef = await Test.createTestingModule({
      providers: [
        WithdrawalCodeAdminService,
        { provide: PrismaService, useValue: prisma },
        { provide: AuditService, useValue: audit },
        { provide: RealtimeGateway, useValue: gateway },
      ],
    }).compile();
    service = moduleRef.get(WithdrawalCodeAdminService);
  });

  function expectNothingHappened() {
    expect(row.withdrawalCodeHash).toBe(HASH);
    expect(audit.record).not.toHaveBeenCalled();
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(gateway.notifyUserNotificationCreated).not.toHaveBeenCalled();
    expect(
      gateway.notifyAdminsWithdrawalCodeRequestsChanged,
    ).not.toHaveBeenCalled();
  }

  describe('accepting a request', () => {
    it('removes the code, its lock and the count, remembers when, and settles the request', async () => {
      await service.acceptRequest(REQUEST_ID, REASON, actor);

      expect(row).toMatchObject({
        withdrawalCodeHash: null,
        withdrawalCodeSetAt: null,
        withdrawalCodeFailedCount: 0,
        withdrawalCodeLockedUntil: null,
        withdrawalCodeStaffResetAt: expect.any(Date) as Date,
        withdrawalCodeRequest: null,
      });
      await expect(service.getStatus(USER_ID)).resolves.toEqual({
        hasCode: false,
        setAt: null,
        lockedUntil: null,
        removedByStaffAt: row.withdrawalCodeStaffResetAt,
        request: null,
      });
      expect(
        gateway.notifyAdminsWithdrawalCodeRequestsChanged,
      ).toHaveBeenCalledTimes(1);
    });

    it('audits who, for whom, why and when they asked in the same transaction, never a code or hash', async () => {
      await service.acceptRequest(REQUEST_ID, REASON, actor);

      expect(audit.record).toHaveBeenCalledTimes(1);
      expect(audit.record).toHaveBeenCalledWith({
        action: 'user.withdrawal_code_reset',
        actor,
        target: { type: 'user', id: USER_ID, label: '@user_1' },
        metadata: { reason: REASON, customerAskedAt: ASKED_AT.toISOString() },
        tx: prisma,
      });
    });

    it('tells the customer, without the staff reason', async () => {
      await service.acceptRequest(REQUEST_ID, REASON, actor);

      expect(gateway.notifyUserNotificationCreated).toHaveBeenCalledWith(
        USER_ID,
        expect.objectContaining({
          id: 'n-1',
          type: NotificationType.WITHDRAWAL_CODE_RESET,
          title: 'Withdrawal code request accepted',
        }),
      );
      expect(
        JSON.stringify(gateway.notifyUserNotificationCreated.mock.calls),
      ).not.toContain(REASON);
    });

    it('keeps the code and the request when the audit row cannot be written', async () => {
      audit.record.mockRejectedValue(new Error('database gone'));

      await expect(
        service.acceptRequest(REQUEST_ID, REASON, actor),
      ).rejects.toThrow('database gone');

      expect(row.withdrawalCodeHash).toBe(HASH);
      expect(row.withdrawalCodeRequest).not.toBeNull();
      expect(gateway.notifyUserNotificationCreated).not.toHaveBeenCalled();
    });

    it.each([
      [
        'your own request',
        { ...actor, id: USER_ID },
        { role: Role.USER },
        new ForbiddenException(OWN_REQUEST_MESSAGE),
      ],
      [
        'the request of someone who is staff now',
        actor,
        { role: Role.ADMIN },
        new ForbiddenException(STAFF_REQUEST_MESSAGE),
      ],
    ])('refuses %s, which keeps waiting', async (_name, by, changes, error) => {
      Object.assign(row, changes);

      await expect(
        service.acceptRequest(REQUEST_ID, REASON, by),
      ).rejects.toEqual(error);

      expect(row.withdrawalCodeRequest).not.toBeNull();
      expectNothingHappened();
    });
  });

  it('rejecting a request keeps the code, writes who did it and tells the customer', async () => {
    await service.rejectRequest(REQUEST_ID, actor);

    expect(row).toMatchObject({
      withdrawalCodeHash: HASH,
      withdrawalCodeFailedCount: 5,
      withdrawalCodeRequest: null,
    });
    expect(audit.record).toHaveBeenCalledWith({
      action: 'user.withdrawal_code_request_close',
      actor,
      target: { type: 'user', id: USER_ID, label: '@user_1' },
      metadata: { customerAskedAt: ASKED_AT.toISOString() },
      tx: prisma,
    });
    expect(gateway.notifyUserNotificationCreated).toHaveBeenCalledWith(
      USER_ID,
      expect.objectContaining({
        type: NotificationType.WITHDRAWAL_CODE_REQUEST_CLOSED,
        title: 'Withdrawal code request rejected',
      }),
    );
    expect(
      gateway.notifyAdminsWithdrawalCodeRequestsChanged,
    ).toHaveBeenCalledTimes(1);
  });

  describe.each([
    ['accept', () => service.acceptRequest(REQUEST_ID, REASON, actor)],
    ['reject', () => service.rejectRequest(REQUEST_ID, actor)],
  ])('%s, when the request is gone', (_name, answer) => {
    it('answers 404 and leaves the code alone: the customer typed the right code meanwhile', async () => {
      row.withdrawalCodeRequest = null;

      await expect(answer()).rejects.toEqual(GONE);

      expectNothingHappened();
    });

    it('answers 404 when another answer was a moment faster', async () => {
      prisma.withdrawalCodeRequest.deleteMany.mockResolvedValue({ count: 0 });

      await expect(answer()).rejects.toEqual(GONE);

      // Waited for the account row before taking the request.
      expect(prisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        prisma.withdrawalCodeRequest.deleteMany.mock.invocationCallOrder[0],
      );
      expectNothingHappened();
    });
  });

  it('shows staff the code date, an active lock and the request, never the code or hash', async () => {
    await expect(service.getStatus(USER_ID)).resolves.toEqual({
      hasCode: true,
      setAt: row.withdrawalCodeSetAt,
      lockedUntil: row.withdrawalCodeLockedUntil,
      removedByStaffAt: null,
      request: { id: REQUEST_ID, createdAt: ASKED_AT, contact: CONTACT },
    });

    // An old lock is over, and a code made after an accept is a normal code.
    row.withdrawalCodeLockedUntil = new Date(Date.now() - 1000);
    row.withdrawalCodeStaffResetAt = new Date();
    await expect(service.getStatus(USER_ID)).resolves.toMatchObject({
      lockedUntil: null,
      removedByStaffAt: null,
    });
    await expect(service.getStatus('nobody')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('lists who waits the longest first, one page at a time', async () => {
    await expect(service.listRequests({ page: 2 })).resolves.toEqual({
      items: [{ id: REQUEST_ID }],
      total: 21,
      page: 2,
      limit: 20,
    });
    expect(prisma.withdrawalCodeRequest.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: 20,
        take: 20,
      }),
    );
    // Enough to reach the customer and nothing secret.
    expect(
      JSON.stringify(prisma.withdrawalCodeRequest.findMany.mock.calls),
    ).not.toMatch(/hash|password/i);
  });
});
