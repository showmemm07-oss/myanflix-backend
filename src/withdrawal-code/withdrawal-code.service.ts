import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Role, type Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RealtimeGateway } from '../realtime/realtime.gateway';
import {
  WITHDRAWAL_CODE_LOCK_MS,
  WITHDRAWAL_CODE_MAX_TRIES,
  isSixDigitCode,
  isTooEasyWithdrawalCode,
} from './withdrawal-code.rules';
import { WithdrawalCodeHasher } from './withdrawal-code.hasher';
import {
  withdrawalCodeAlreadySet,
  withdrawalCodeInvalidFormat,
  withdrawalCodeLocked,
  withdrawalCodeMismatch,
  withdrawalCodeNotSet,
  withdrawalCodeRequired,
  withdrawalCodeSame,
  withdrawalCodeTooEasy,
  withdrawalCodeUnavailable,
  withdrawalCodeWrong,
} from './withdrawal-code.errors';

/** What GET /users/me/withdrawal-code answers (and every successful write). */
export interface WithdrawalCodeStatus {
  /** false: the next withdrawal must create a code first. */
  hasCode: boolean;
  /** ISO time the 15-minute lock ends; null when not locked. */
  lockedUntil: string | null;
  /** Wrong codes left before the lock (0 while locked). */
  triesLeft: number;
  maxTries: number;
  /** ISO time the customer asked staff for a new code; null when not waiting. */
  supportAskedAt: string | null;
}

type CheckOutcome =
  | { kind: 'not_set' }
  | { kind: 'unavailable' }
  | { kind: 'locked'; lockedUntil: Date }
  | { kind: 'wrong'; triesLeft: number }
  /** `requestClosed`: they were waiting for staff, and no longer are. */
  | { kind: 'right'; requestClosed: boolean };

/** Runs inside the check's transaction, with the account row locked. */
type OnRight = (tx: Prisma.TransactionClient, now: Date) => Promise<void>;

const STATE_SELECT = {
  withdrawalCodeHash: true,
  withdrawalCodeFailedCount: true,
  withdrawalCodeLockedUntil: true,
  withdrawalCodeStaffResetAt: true,
  withdrawalCodeRequest: { select: { createdAt: true } },
} satisfies Prisma.UserSelect;

type CodeState = Prisma.UserGetPayload<{ select: typeof STATE_SELECT }>;

/**
 * The 6-digit withdrawal code (owner-approved 2026-10-05). Every POST
 * /withdrawals, from the app and the website alike, must carry it, and only
 * the server ever judges it.
 *
 * - Stored as a bcrypt hash at the password cost, of the code mixed with
 *   the server secret WITHDRAWAL_CODE_PEPPER when that is set (see
 *   WithdrawalCodeHasher: a leaked database alone then gives no code
 *   away). The code and the hash are never returned, logged or audited.
 * - 5 wrong codes in a row lock it for 15 minutes; while locked even the
 *   right code is refused; a right code resets the count; a lock that ran
 *   out starts the count again from 0. Each check runs in ONE transaction
 *   that first takes the account row FOR UPDATE, so parallel guesses queue
 *   behind each other and each one sees the count the previous one wrote —
 *   no race lets a 6th guess through.
 * - "Forgot code": the customer asks for a new code and staff review every
 *   request (WithdrawalCodeAdminService). Only when they accept it is the old
 *   code gone and a new one can be made. Without the old code there is no
 *   other way, by the owner's choice (2026-12-28): no SMS code either.
 *
 * Never answers 401 (clients read it as "session expired"): every refusal
 * is a coded 400/409/423 from withdrawal-code.errors.ts.
 */
@Injectable()
export class WithdrawalCodeService {
  private readonly logger = new Logger(WithdrawalCodeService.name);
  private readonly hasher: WithdrawalCodeHasher;

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly realtimeGateway: RealtimeGateway,
  ) {
    this.hasher = new WithdrawalCodeHasher(
      this.configService.get<string>('WITHDRAWAL_CODE_PEPPER') || undefined,
    );
    if (
      !this.hasher.hasPepper &&
      this.configService.get<string>('NODE_ENV') === 'production'
    ) {
      this.logger.warn(
        'WITHDRAWAL_CODE_PEPPER is not set: withdrawal codes are stored with bcrypt only, so a leaked database would give them away. Set it (openssl rand -hex 32) and never change it afterwards.',
      );
    }
  }

  async getStatus(userId: string): Promise<WithdrawalCodeStatus> {
    return this.toStatus(await this.readState(userId), new Date());
  }

  /** The first code. Refused when one already exists (use change). */
  async create(
    userId: string,
    code: string,
    confirm?: string,
  ): Promise<WithdrawalCodeStatus> {
    const state = await this.readState(userId);
    if (state.withdrawalCodeHash) throw withdrawalCodeAlreadySet();
    const newCode = this.assertNewCode(code, confirm);

    const hash = await this.hasher.hash(newCode);
    const now = new Date();
    // Conditional on "still no code": two racing creates set exactly one.
    const { count } = await this.prisma.user.updateMany({
      where: { id: userId, withdrawalCodeHash: null },
      data: {
        withdrawalCodeHash: hash,
        withdrawalCodeSetAt: now,
        withdrawalCodeFailedCount: 0,
        withdrawalCodeLockedUntil: null,
        // After a staff reset, the 7 days of warnings start with the new code.
        ...(state.withdrawalCodeStaffResetAt && {
          withdrawalCodeStaffResetAt: now,
        }),
      },
    });
    if (count !== 1) throw withdrawalCodeAlreadySet();
    return this.getStatus(userId);
  }

  /** "Is this my current code?" — counts toward the lock like a withdrawal. */
  async verify(userId: string, code: string): Promise<WithdrawalCodeStatus> {
    await this.assertRight(userId, code);
    return this.getStatus(userId);
  }

  /**
   * The gate inside POST /withdrawals, before any money moves. Resolves
   * only when `code` is the account's right code; otherwise throws
   * WITHDRAWAL_CODE_NOT_SET (409), _REQUIRED / _INVALID_FORMAT / _WRONG
   * (400) or _LOCKED (423).
   */
  async assertValidForWithdrawal(
    userId: string,
    code: string | undefined,
  ): Promise<void> {
    await this.assertRight(userId, code);
  }

  /**
   * Current code -> new code. The new code's own rules are checked first
   * (no try is used up on them), then the current code under the lock. The
   * new code replaces the old one in the same locked transaction that found
   * the current one right.
   */
  async change(
    userId: string,
    currentCode: string,
    newCode: string,
    confirm?: string,
  ): Promise<WithdrawalCodeStatus> {
    const state = await this.readState(userId);
    if (!state.withdrawalCodeHash) throw withdrawalCodeNotSet();
    if (!isSixDigitCode(currentCode)) throw withdrawalCodeInvalidFormat();
    const next = this.assertNewCode(newCode, confirm);

    // Compared only AFTER the current code proved right, and then as plain
    // strings: comparing a new code against the stored hash while the
    // current one is wrong would hand out a free extra guess.
    const same = next === currentCode;
    const hash = same ? null : await this.hasher.hash(next);
    await this.assertRight(
      userId,
      currentCode,
      hash
        ? async (tx, now) => {
            await tx.user.update({
              where: { id: userId },
              data: {
                withdrawalCodeHash: hash,
                withdrawalCodeSetAt: now,
                withdrawalCodeFailedCount: 0,
                withdrawalCodeLockedUntil: null,
              },
            });
          }
        : undefined,
    );
    if (same) throw withdrawalCodeSame();
    return this.getStatus(userId);
  }

  /**
   * "Forgot code?": puts the customer on the staff's "Code requests" list.
   * Asking again while they wait changes nothing, and until staff accept, the
   * old code still works.
   */
  async askSupport(
    userId: string,
    contact?: string,
  ): Promise<WithdrawalCodeStatus> {
    const added = await this.prisma.$transaction(async (tx) => {
      // Staff's answer takes the same row lock, so no request is left behind
      // for a code that was just removed.
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
      const user = await tx.user.findUnique({
        where: { id: userId },
        select: { role: true, withdrawalCodeHash: true },
      });
      // Staff cannot accept a staff account's request, so it would wait forever.
      if (user && user.role !== Role.USER) {
        throw new ForbiddenException('Only customers can ask for this.');
      }
      if (!user?.withdrawalCodeHash) throw withdrawalCodeNotSet();
      const { count } = await tx.withdrawalCodeRequest.createMany({
        data: [{ userId, contact }],
        skipDuplicates: true,
      });
      return count > 0;
    });
    if (added) {
      this.realtimeGateway.notifyAdminsWithdrawalCodeRequestsChanged();
    }
    return this.getStatus(userId);
  }

  // ---------------------------------------------------------------------

  private async readState(userId: string): Promise<CodeState> {
    const state = await this.prisma.user.findUnique({
      where: { id: userId },
      select: STATE_SELECT,
    });
    if (!state) throw new NotFoundException('User not found');
    return state;
  }

  private toStatus(state: CodeState, now: Date): WithdrawalCodeStatus {
    const hasCode = state.withdrawalCodeHash !== null;
    const lockedUntil = state.withdrawalCodeLockedUntil;
    const locked = hasCode && lockedUntil !== null && lockedUntil > now;
    // A lock in the past means the count starts again from 0.
    const failed = lockedUntil === null ? state.withdrawalCodeFailedCount : 0;
    return {
      hasCode,
      lockedUntil: locked ? lockedUntil.toISOString() : null,
      triesLeft: locked
        ? 0
        : hasCode
          ? Math.max(0, WITHDRAWAL_CODE_MAX_TRIES - failed)
          : WITHDRAWAL_CODE_MAX_TRIES,
      maxTries: WITHDRAWAL_CODE_MAX_TRIES,
      supportAskedAt:
        state.withdrawalCodeRequest?.createdAt.toISOString() ?? null,
    };
  }

  /** A new code: 6 digits, not too easy, and equal to `confirm` if sent. */
  private assertNewCode(code: string, confirm?: string): string {
    if (!isSixDigitCode(code)) throw withdrawalCodeInvalidFormat();
    if (isTooEasyWithdrawalCode(code)) throw withdrawalCodeTooEasy();
    if (confirm !== undefined && confirm !== code) {
      throw withdrawalCodeMismatch();
    }
    return code;
  }

  /**
   * Resolves only when `code` is the account's right code (running
   * `onRight` in the same locked transaction); throws the coded refusal
   * otherwise. "No code yet" wins over every other answer, so a client is
   * always told to create one first; then an active lock; then a missing
   * or malformed code (which never uses up a try).
   */
  private async assertRight(
    userId: string,
    code: string | undefined,
    onRight?: OnRight,
  ): Promise<void> {
    if (!isSixDigitCode(code)) {
      const state = await this.readState(userId);
      if (!state.withdrawalCodeHash) throw withdrawalCodeNotSet();
      const lockedUntil = state.withdrawalCodeLockedUntil;
      if (lockedUntil && lockedUntil > new Date()) {
        throw withdrawalCodeLocked(lockedUntil);
      }
      throw code === undefined || code === ''
        ? withdrawalCodeRequired()
        : withdrawalCodeInvalidFormat();
    }

    const outcome = await this.check(userId, code, onRight);
    switch (outcome.kind) {
      case 'right':
        if (outcome.requestClosed) {
          this.realtimeGateway.notifyAdminsWithdrawalCodeRequestsChanged();
        }
        return;
      case 'not_set':
        throw withdrawalCodeNotSet();
      case 'unavailable':
        // Ids only — never the code or the hash.
        this.logger.error(
          `Withdrawal code of user ${userId} cannot be checked: it was saved with a different WITHDRAWAL_CODE_PEPPER, or none is set now. Restore the earlier value; or the user asks for a new code with "Forgot code?" and staff accept it.`,
        );
        throw withdrawalCodeUnavailable();
      case 'wrong':
        throw withdrawalCodeWrong(outcome.triesLeft);
      case 'locked':
        throw withdrawalCodeLocked(outcome.lockedUntil);
    }
  }

  /**
   * ONE transaction: lock the account row FOR UPDATE, read the code state,
   * judge the code, write the new count/lock (or run `onRight`). The
   * outcome is returned, not thrown, so the count a wrong code writes is
   * committed before the refusal goes out.
   */
  private check(
    userId: string,
    code: string,
    onRight?: OnRight,
  ): Promise<CheckOutcome> {
    return this.prisma.$transaction(async (tx): Promise<CheckOutcome> => {
      await tx.$queryRaw`SELECT "id" FROM "users" WHERE "id" = ${userId} FOR UPDATE`;
      const row = await tx.user.findUnique({
        where: { id: userId },
        select: {
          withdrawalCodeHash: true,
          withdrawalCodeFailedCount: true,
          withdrawalCodeLockedUntil: true,
        },
      });
      if (!row?.withdrawalCodeHash) return { kind: 'not_set' };

      // Read after the lock was granted: time spent queueing behind a
      // parallel guess counts.
      const now = new Date();
      const lockedUntil = row.withdrawalCodeLockedUntil;
      if (lockedUntil && lockedUntil > now) {
        return { kind: 'locked', lockedUntil };
      }
      const failedBefore = lockedUntil ? 0 : row.withdrawalCodeFailedCount;

      const match = await this.hasher.compare(code, row.withdrawalCodeHash);
      // A hash this server cannot read is no answer at all: nothing counted.
      if (match === 'unavailable') return { kind: 'unavailable' };
      if (match !== 'wrong') {
        if (onRight) {
          await onRight(tx, now);
        } else if (
          match === 'right_rehash' ||
          failedBefore !== 0 ||
          lockedUntil !== null
        ) {
          await tx.user.update({
            where: { id: userId },
            data: {
              withdrawalCodeFailedCount: 0,
              withdrawalCodeLockedUntil: null,
              // Saved before the pepper was set: store it peppered now. Same
              // code, so withdrawalCodeSetAt stays.
              ...(match === 'right_rehash'
                ? { withdrawalCodeHash: await this.hasher.hash(code) }
                : {}),
            },
          });
        }
        // They know their code after all, so there is nothing left to review.
        const { count } = await tx.withdrawalCodeRequest.deleteMany({
          where: { userId },
        });
        return { kind: 'right', requestClosed: count > 0 };
      }

      const failed = failedBefore + 1;
      if (failed >= WITHDRAWAL_CODE_MAX_TRIES) {
        const until = new Date(now.getTime() + WITHDRAWAL_CODE_LOCK_MS);
        await tx.user.update({
          where: { id: userId },
          data: {
            withdrawalCodeFailedCount: failed,
            withdrawalCodeLockedUntil: until,
          },
        });
        // Ids only — never the code.
        this.logger.warn(
          `Withdrawal code of user ${userId} locked for 15 minutes after ${failed} wrong tries`,
        );
        return { kind: 'locked', lockedUntil: until };
      }
      await tx.user.update({
        where: { id: userId },
        data: {
          withdrawalCodeFailedCount: failed,
          withdrawalCodeLockedUntil: null,
        },
      });
      return { kind: 'wrong', triesLeft: WITHDRAWAL_CODE_MAX_TRIES - failed };
    });
  }
}
