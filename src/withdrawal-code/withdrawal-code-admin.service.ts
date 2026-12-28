import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import type { AuthenticatedUser } from '../auth/types/authenticated-user.type';
import type { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import {
  NotificationType,
  Role,
  type Notification,
  type Prisma,
} from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';

// Shown verbatim by the admin app.
export const OWN_REQUEST_MESSAGE = 'You cannot accept your own request';
export const STAFF_REQUEST_MESSAGE =
  "Only a customer's request can be accepted";
export const REQUEST_GONE_MESSAGE =
  'This request is already closed. Another staff member answered it, or the customer remembered the code.';

/** What staff see about a customer's code — never the code or its hash. */
export interface CustomerWithdrawalCodeStatus {
  hasCode: boolean;
  /** When the current code was made. */
  setAt: Date | null;
  /** End of the 15-minute lock; null when not locked. */
  lockedUntil: Date | null;
  /** Staff removed the code then, and the customer has not made a new one. */
  removedByStaffAt: Date | null;
  /** The customer asked for a new code and still waits. */
  request: { id: string; createdAt: Date; contact: string | null } | null;
}

const REQUEST_SELECT = {
  id: true,
  contact: true,
  createdAt: true,
  user: {
    select: {
      id: true,
      username: true,
      displayName: true,
      phone: true,
      email: true,
    },
  },
} satisfies Prisma.WithdrawalCodeRequestSelect;

@Injectable()
export class WithdrawalCodeAdminService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly realtimeGateway: RealtimeGateway,
  ) {}

  async getStatus(userId: string): Promise<CustomerWithdrawalCodeStatus> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        withdrawalCodeHash: true,
        withdrawalCodeSetAt: true,
        withdrawalCodeLockedUntil: true,
        withdrawalCodeStaffResetAt: true,
        withdrawalCodeRequest: {
          select: { id: true, createdAt: true, contact: true },
        },
      },
    });
    if (!user) throw new NotFoundException('User not found');
    const hasCode = user.withdrawalCodeHash !== null;
    const lockedUntil = user.withdrawalCodeLockedUntil;
    return {
      hasCode,
      setAt: hasCode ? user.withdrawalCodeSetAt : null,
      lockedUntil:
        hasCode && lockedUntil && lockedUntil > new Date() ? lockedUntil : null,
      removedByStaffAt: hasCode ? null : user.withdrawalCodeStaffResetAt,
      request: user.withdrawalCodeRequest,
    };
  }

  /** Everyone who still waits, longest first. */
  async listRequests(query: PaginationQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const [items, total] = await this.prisma.$transaction([
      this.prisma.withdrawalCodeRequest.findMany({
        select: REQUEST_SELECT,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.withdrawalCodeRequest.count(),
    ]);
    return { items, total, page, limit };
  }

  /**
   * The old code and its lock go, and the customer makes a new code. Bound to
   * the request: a customer who typed the right code meanwhile keeps it. The
   * audit row and the notification commit together with the change.
   */
  async acceptRequest(
    id: string,
    reason: string,
    actor: AuthenticatedUser,
  ): Promise<void> {
    const notification = await this.prisma.$transaction(async (tx) => {
      const { userId, createdAt, user } = await this.takeRequest(tx, id);
      // A customer who has become staff since they asked.
      if (userId === actor.id) {
        throw new ForbiddenException(OWN_REQUEST_MESSAGE);
      }
      if (user.role !== Role.USER) {
        throw new ForbiddenException(STAFF_REQUEST_MESSAGE);
      }
      await tx.user.update({
        where: { id: userId },
        data: {
          withdrawalCodeHash: null,
          withdrawalCodeSetAt: null,
          withdrawalCodeFailedCount: 0,
          withdrawalCodeLockedUntil: null,
          withdrawalCodeStaffResetAt: new Date(),
        },
      });
      await this.audit.record({
        action: 'user.withdrawal_code_reset',
        actor,
        target: { type: 'user', id: userId, label: `@${user.username}` },
        metadata: { reason, customerAskedAt: createdAt.toISOString() },
        tx,
      });
      return tx.notification.create({
        data: {
          userId,
          type: NotificationType.WITHDRAWAL_CODE_RESET,
          title: 'Withdrawal code request accepted',
          message:
            "Your old withdrawal code no longer works. Make a new one in Profile, or at your next withdrawal. If you didn't ask for this, contact support now.",
        },
      });
    });
    this.announce(notification);
  }

  /** The code stays as it is, and the customer is told. They can ask again. */
  async rejectRequest(id: string, actor: AuthenticatedUser): Promise<void> {
    const notification = await this.prisma.$transaction(async (tx) => {
      const { userId, createdAt, user } = await this.takeRequest(tx, id);
      await this.audit.record({
        action: 'user.withdrawal_code_request_close',
        actor,
        target: { type: 'user', id: userId, label: `@${user.username}` },
        metadata: { customerAskedAt: createdAt.toISOString() },
        tx,
      });
      return tx.notification.create({
        data: {
          userId,
          type: NotificationType.WITHDRAWAL_CODE_REQUEST_CLOSED,
          title: 'Withdrawal code request rejected',
          message:
            'Your withdrawal code is still the same. If you still need a new one, send a new request.',
        },
      });
    });
    this.announce(notification);
  }

  /**
   * Takes a waiting request off the list, so only one answer can ever land.
   * Locks the account row first, like every other write to a request: two of
   * them can then never wait for each other.
   */
  private async takeRequest(tx: Prisma.TransactionClient, id: string) {
    const request = await tx.withdrawalCodeRequest.findUnique({
      where: { id },
      select: {
        userId: true,
        createdAt: true,
        user: { select: { username: true, role: true } },
      },
    });
    if (!request) throw new NotFoundException(REQUEST_GONE_MESSAGE);
    await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${request.userId} FOR UPDATE`;
    const { count } = await tx.withdrawalCodeRequest.deleteMany({
      where: { id },
    });
    if (count !== 1) throw new NotFoundException(REQUEST_GONE_MESSAGE);
    return request;
  }

  /** After the commit: open customer and staff screens hear about the answer. */
  private announce(notification: Notification): void {
    this.realtimeGateway.notifyUserNotificationCreated(notification.userId, {
      id: notification.id,
      type: notification.type,
      title: notification.title,
      message: notification.message,
      payload: notification.payload,
      isRead: notification.isRead,
      createdAt: notification.createdAt,
    });
    this.realtimeGateway.notifyAdminsWithdrawalCodeRequestsChanged();
  }
}
