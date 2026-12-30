import { SetMetadata, applyDecorators } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import {
  Throttle,
  hours,
  minutes,
  seconds,
  type ThrottlerGetTrackerFunction,
  type ThrottlerLimitDetail,
  type ThrottlerModuleOptions,
} from '@nestjs/throttler';
import { trustedClientIp } from '../../config/trusted-proxies';
import { normalizePhone } from '../utils/phone.util';

/**
 * Rate limiting is one in-memory @nestjs/throttler installation with three
 * named throttlers, applied everywhere by AppThrottlerGuard (an APP_GUARD):
 *
 *  - `default` — the site-wide backstop on any one route: 300 hits per
 *    minute for one signed-in account, 3,000 per minute for one client IP
 *    while nobody is signed in. Applies to every HTTP route unless the route
 *    opts out with @SkipThrottle() (health, peak-users, the streaming/status
 *    polls). Signed-in customers are never counted by address: many share
 *    one (home Wi-Fi, the carrier NAT that is the norm on Myanmar mobile
 *    networks), and until 2026-12-30 200 of them behind one address had 76%
 *    of their requests refused.
 *  - `ip` and `target` — OPT-IN: they do nothing on a route unless the route
 *    carries @ThrottleAuth(), which sets a tighter per-IP bucket and/or a
 *    per-credential bucket (phone or username from the body, IP when absent)
 *    so one attacker cannot spray one account from many addresses, nor many
 *    accounts from one address.
 *  - a route may set its own `default` limit with @Throttle(); it keeps the
 *    key above unless it names another `getTracker`. The stream lookup
 *    (videos.controller.ts) and the ads name accountTracker themselves, so
 *    they stay per account whatever the site-wide key becomes.
 *
 * Every ttl is in milliseconds (the v5+ convention). A bucket that overflows
 * blocks for its own ttl (blockDuration defaults to ttl).
 */
export const THROTTLER_DEFAULT = 'default';
export const THROTTLER_IP = 'ip';
export const THROTTLER_CALLER = 'caller';
export const THROTTLER_TARGET = 'target';

/** Metadata key listing which opt-in throttlers a route enabled. */
export const THROTTLE_OPT_IN_KEY = 'throttle:optIn';

/**
 * The client's IP for rate-limit keys: the socket peer, unless that peer is
 * a trusted proxy (TRUSTED_PROXIES) — then the first X-Forwarded-For hop it
 * relayed. One rule shared with the tracking rows and the socket gateway
 * (config/trusted-proxies.ts); never a client-controlled header on its own.
 */
export function clientIpOf(req: Record<string, unknown>): string {
  const headers = req.headers as
    Record<string, string | string[] | undefined> | undefined;
  const socket = req.socket as { remoteAddress?: string } | undefined;
  return (
    trustedClientIp(headers?.['x-forwarded-for'], socket?.remoteAddress) ??
    'unknown'
  );
}

/**
 * The credential a request is aimed at: the normalized phone (`phone`), else
 * the username (`username`, case-folded), else — on a signed-in route such
 * as the withdrawal-code routes — the signed-in account (`account:<id>`),
 * else the client IP.
 *
 * `req.user` is only there because JwtAuthGuard is registered as an
 * APP_GUARD before AppThrottlerGuard (AppModule) and so has already run; an
 * @Public route never has it, so the auth routes keep their phone /
 * username / IP keying exactly as before.
 *
 * Guards run BEFORE pipes, so `req.body` here is the raw parsed JSON — the
 * DTO's @Transform(normalizePhone) has not happened yet. Normalizing here
 * keeps "09..." and "+959..." in one bucket exactly as the DTO will. A body
 * that is missing the field or is not an object falls back to the IP so a
 * malformed request still counts against someone.
 *
 * Every primitive is stringified exactly as the ValidationPipe's
 * enableImplicitConversion (app.module.ts) will stringify it before the DTO
 * sees it, so `"09777000777"`, `9777000777` and `959777000777` all land in
 * `phone:+959777000777`, and `"12345"` / `12345` / `true` in `user:12345` /
 * `user:true`. Null, arrays and objects fall back to the IP: null and arrays
 * are rejected by the pipe with 400, and a plain object stringifies to
 * "[object Object]", which no phone regex accepts and which names no real
 * account — so no real credential ever gets a second bucket.
 */
export const credentialTargetTracker: ThrottlerGetTrackerFunction = (req) => {
  const body = req.body as unknown;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const { phone, username } = body as {
      phone?: unknown;
      username?: unknown;
    };
    const phoneText = credentialText(phone);
    if (phoneText !== null) {
      return `phone:${normalizePhone(phoneText)}`;
    }
    const userText = credentialText(username);
    if (userText !== null) {
      return `user:${userText.toLowerCase()}`;
    }
  }
  const account = req.user as { id?: unknown } | undefined;
  if (account && typeof account.id === 'string' && account.id) {
    return `account:${account.id}`;
  }
  return `ip:${clientIpOf(req)}`;
};

/**
 * The trimmed text of a credential value as the pipe will read it: any
 * string, number or boolean (the only primitives JSON can carry) becomes
 * `String(value)`; null, undefined, objects, arrays and blank strings yield
 * null (see credentialTargetTracker for why those are safe to leave keyed
 * by IP).
 */
function credentialText(value: unknown): string | null {
  if (
    typeof value !== 'string' &&
    typeof value !== 'number' &&
    typeof value !== 'boolean'
  ) {
    return null;
  }
  const text = String(value).trim();
  return text || null;
}

/**
 * The signed-in account alone (`account:<id>`), else the client IP — and
 * never anything from the body. On a signed-in route whose bucket must bind
 * the caller (the per-account stream lookup), credentialTargetTracker is the
 * wrong key: express.json()/urlencoded() parse a body on ANY method, so a
 * client could open a fresh bucket per request just by adding a made-up
 * `username` or `phone` to its GET. `req.user` is there for the same reason
 * as above (JwtAuthGuard has already run); a @Public route and a visitor
 * without an account have none and fall back to the IP. The key of the
 * site-wide `default` bucket.
 */
export const accountTracker: ThrottlerGetTrackerFunction = (req) => {
  const account = req.user as { id?: unknown } | undefined;
  if (account && typeof account.id === 'string' && account.id) {
    return `account:${account.id}`;
  }
  return `ip:${clientIpOf(req)}`;
};

/**
 * One client aiming at one credential (`phone:…|<ip>`). This is the tight
 * bucket: it stops the client doing the guessing, without using up the
 * allowance of the person the credential belongs to.
 */
export const callerTargetTracker: ThrottlerGetTrackerFunction = async (
  req,
  context,
) => `${await credentialTargetTracker(req, context)}|${clientIpOf(req)}`;

/**
 * One limit for a signed-in caller, whose bucket is their own account, and a
 * looser one for everybody else, whose bucket other people share:
 *  - on one credential across ALL clients the loose one is the ceiling
 *    against guessing spread over many addresses — loose, because a tight one
 *    lets any stranger lock the owner out by sending wrong passwords. A
 *    stranger cannot reach the account of a signed-in route, so there it
 *    stays as tight as the per-client one;
 *  - on the site-wide bucket it is the ceiling on one address.
 */
function bySignIn(signedIn: number, signedOut: number) {
  return (context: ExecutionContext): number =>
    context.switchToHttp().getRequest<{ user?: unknown }>().user
      ? signedIn
      : signedOut;
}

/** True when the route did NOT opt into the named throttler. */
function notOptedIn(name: string) {
  return (context: ExecutionContext): boolean => {
    const enabled = (Reflect.getMetadata(
      THROTTLE_OPT_IN_KEY,
      context.getHandler(),
    ) ??
      Reflect.getMetadata(THROTTLE_OPT_IN_KEY, context.getClass()) ??
      []) as string[];
    return !enabled.includes(name);
  };
}

export function throttleErrorMessage(detail: ThrottlerLimitDetail): string {
  const wait = Math.max(1, Math.ceil(detail.timeToBlockExpire));
  return `Too many requests. Try again in ${wait} seconds.`;
}

/**
 * Module options — shared by AppModule and the specs so tests exercise the
 * production keying/limits rather than a look-alike.
 *
 * The `ip`/`caller`/`target` limit+ttl below are placeholders: they are only ever
 * reached through @ThrottleAuth(), which overrides both per route.
 */
export function buildThrottlerOptions(): ThrottlerModuleOptions {
  return {
    getTracker: clientIpOf,
    errorMessage: (_context, detail) => throttleErrorMessage(detail),
    throttlers: [
      {
        name: THROTTLER_DEFAULT,
        ttl: seconds(60),
        limit: bySignIn(300, 3000),
        getTracker: accountTracker,
      },
      {
        name: THROTTLER_IP,
        ttl: minutes(1),
        limit: 60,
        skipIf: notOptedIn(THROTTLER_IP),
      },
      // Before `target`: a request refused here never reaches that bucket
      // (the guard stops at the first refusal), so one blocked client cannot
      // fill the shared one.
      {
        name: THROTTLER_CALLER,
        ttl: minutes(1),
        limit: 10,
        getTracker: callerTargetTracker,
        skipIf: notOptedIn(THROTTLER_CALLER),
      },
      {
        name: THROTTLER_TARGET,
        ttl: minutes(1),
        limit: 10,
        getTracker: credentialTargetTracker,
        skipIf: notOptedIn(THROTTLER_TARGET),
      },
    ],
  };
}

interface Bucket {
  ttl: number;
  limit: number | ((context: ExecutionContext) => number);
}

/**
 * The per-route auth limits, by intent:
 *  - otpRequest: each SMS costs money — 4 code requests per phone per client
 *    per 2 min, 20 per phone from all clients together
 *    (window cut from 10 min on 2026-10-01: a user who hit it waited 600 s;
 *    the 60 s cooldown and the 8/hour + 10/day caps per number still apply), and
 *    50 per IP per hour so one address cannot burn codes across many phones
 *    (raised from 3 and 20 on 2026-09-29: many users share one address on
 *    Wi-Fi and mobile-carrier NAT).
 *  - credential: anything that answers "is this password/code right?" —
 *    10 tries per phone/username per client per minute, 50 per phone/username
 *    from all clients together (signed-in routes: 10 per account),
 *    120 per IP per minute (raised from 60 on 2026-09-29 for the same
 *    shared-address reason). Also on POST /withdrawals and the
 *    withdrawal-code routes, which check the withdrawal code.
 *  - session: token/identity exchanges with no guessable secret in the body
 *    (google, logout, cancelling a session switch) — 30 per IP per minute.
 *    It stays low for google: every code makes this server call Google.
 *  - renewal: the token refresh every app and website sends by itself —
 *    1,200 per IP per minute, so many customers behind one address can all
 *    stay signed in (30 until 2026-12-30). A made-up token is refused by its
 *    signature.
 */
export const AUTH_THROTTLE_LIMITS = {
  otpRequest: {
    [THROTTLER_CALLER]: { ttl: minutes(2), limit: 4 },
    [THROTTLER_TARGET]: { ttl: minutes(2), limit: 20 },
    [THROTTLER_IP]: { ttl: hours(1), limit: 50 },
  },
  credential: {
    [THROTTLER_CALLER]: { ttl: minutes(1), limit: 10 },
    [THROTTLER_TARGET]: { ttl: minutes(1), limit: bySignIn(10, 50) },
    [THROTTLER_IP]: { ttl: minutes(1), limit: 120 },
  },
  session: {
    [THROTTLER_IP]: { ttl: minutes(1), limit: 30 },
  },
  renewal: {
    [THROTTLER_IP]: { ttl: minutes(1), limit: 1200 },
  },
} satisfies Record<string, Partial<Record<string, Bucket>>>;

export type AuthThrottleKind = keyof typeof AUTH_THROTTLE_LIMITS;

/**
 * Enables the opt-in throttlers on one auth route with the limits for
 * `kind`. The site-wide `default` bucket still applies on top.
 */
export function ThrottleAuth(kind: AuthThrottleKind) {
  const buckets = AUTH_THROTTLE_LIMITS[kind];
  return applyDecorators(
    Throttle(buckets),
    SetMetadata(THROTTLE_OPT_IN_KEY, Object.keys(buckets)),
  );
}
