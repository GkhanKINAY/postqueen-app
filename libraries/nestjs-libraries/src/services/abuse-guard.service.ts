import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

export type GuardAction =
  | 'otp_request'
  | 'otp_verify'
  | 'login'
  | 'register'
  | 'forgot'
  | 'resend_activation'
  | 'password_change'
  | 'email_change'
  | 'identity_link'
  | 'sign_out_all'
  | 'preview_comment';

export interface GuardChallengeInput {
  action: GuardAction;
  ip?: string;
  email?: string;
  captchaToken?: string;
}

export interface GuardDecision {
  allow: boolean;
  reason?: 'rate_limited' | 'captcha_required' | 'captcha_failed';
}

interface ActionLimit {
  email: number;
  ip: number;
  /**
   * A day's allowance for one address from one sender. Keyed by both, so
   * nobody else's requests can use up the allowance of the person whose
   * address it is.
   */
  emailIpDaily?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
// "Set reasonable timeouts. Do not wait indefinitely for Siteverify
// responses." Someone is waiting on the sign-in page for the answer.
const SITEVERIFY_TIMEOUT_MS = 10_000;

// The host the widget is served on: the app's own pages (the sign-in code
// and the public preview's comments). The answer names the host the
// challenge was solved on, and one solved anywhere else is refused.
const widgetHostname = () => {
  try {
    return new URL(process.env.FRONTEND_URL || '').hostname || undefined;
  } catch {
    return undefined;
  }
};

function int(name: string, def: number): number {
  const raw = process.env[name];
  const n = raw ? parseInt(raw, 10) : NaN;
  return Number.isFinite(n) ? n : def;
}

function actionList(name: string, def: GuardAction[]): GuardAction[] {
  const raw = process.env[name];
  if (!raw) return def;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean) as GuardAction[];
}

/**
 * Rate limiting and captcha verification for unauthenticated auth endpoints.
 *
 * Rate limiting is on by default: it needs no configuration and no secret, and
 * without it the OTP endpoints can be brute-forced by anyone. Set a limit to 0
 * to disable that dimension.
 *
 * Captcha verification only engages when TURNSTILE_SECRET is set. Note that
 * TURNSTILE_SITE_KEY alone renders a widget; without the secret there is
 * nothing to check the answer against, so the widget is decorative.
 */
@Injectable()
export class AbuseGuardService {
  private readonly _logger = new Logger(AbuseGuardService.name);

  // MockRedis (used when REDIS_URL is unset) implements only get/set/del, so
  // the sorted-set calls below would throw. Fall back to per-process counters
  // in that case, which is correct for a single-node or development install.
  private readonly _useRedis = !!process.env.REDIS_URL;
  private readonly _memory = new Map<string, number[]>();
  private _announced = false;

  private get windowMs() {
    return int('GUARD_WINDOW_MS', 15 * 60 * 1000);
  }

  private get limits(): Record<GuardAction, ActionLimit> {
    return {
      otp_request: {
        email: int('GUARD_OTP_REQUEST_EMAIL', 5),
        ip: int('GUARD_OTP_REQUEST_IP', 30),
      },
      otp_verify: {
        email: int('GUARD_OTP_VERIFY_EMAIL', 10),
        ip: int('GUARD_OTP_VERIFY_IP', 60),
        // The 15-minute limits start afresh all day long; this caps what one
        // sender gets at one address over the day.
        emailIpDaily: int('GUARD_OTP_VERIFY_EMAIL_IP_DAILY', 20),
      },
      // Deliberately loose: these guard against credential stuffing and mail
      // bombing, not against a person mistyping their password. A shared office
      // NAT should never hit the IP ceiling in normal use.
      login: {
        email: int('GUARD_LOGIN_EMAIL', 20),
        ip: int('GUARD_LOGIN_IP', 60),
      },
      register: {
        email: int('GUARD_REGISTER_EMAIL', 5),
        ip: int('GUARD_REGISTER_IP', 20),
      },
      forgot: {
        email: int('GUARD_FORGOT_EMAIL', 5),
        ip: int('GUARD_FORGOT_IP', 20),
      },
      resend_activation: {
        email: int('GUARD_RESEND_ACTIVATION_EMAIL', 5),
        ip: int('GUARD_RESEND_ACTIVATION_IP', 20),
      },
      password_change: {
        email: int('GUARD_PASSWORD_CHANGE_EMAIL', 5),
        ip: int('GUARD_PASSWORD_CHANGE_IP', 20),
      },
      email_change: {
        email: int('GUARD_EMAIL_CHANGE_EMAIL', 5),
        ip: int('GUARD_EMAIL_CHANGE_IP', 20),
      },
      identity_link: {
        email: int('GUARD_IDENTITY_LINK_EMAIL', 5),
        ip: int('GUARD_IDENTITY_LINK_IP', 20),
      },
      sign_out_all: {
        email: int('GUARD_SIGN_OUT_ALL_EMAIL', 5),
        ip: int('GUARD_SIGN_OUT_ALL_IP', 20),
      },
      // Anonymous comments on the public preview. The route counts them per
      // address itself (ThrottlerRealIpGuard), so this action is only here for
      // the captcha.
      preview_comment: {
        email: 0,
        ip: 0,
      },
    };
  }

  private get captchaActions(): GuardAction[] {
    return actionList('GUARD_CAPTCHA_ACTIONS', [
      'otp_request',
      'preview_comment',
    ]);
  }

  private announceOnce() {
    if (this._announced) {
      return;
    }
    this._announced = true;
    this._logger.log(
      this._useRedis
        ? 'Abuse guard using Redis counters (shared across instances)'
        : 'Abuse guard using in-process counters — set REDIS_URL so limits are shared when running more than one backend instance'
    );
  }

  /**
   * Record a hit and report whether it is still within `limit` over the
   * trailing window (GUARD_WINDOW_MS unless given). Over-limit hits are still
   * recorded, so a flood keeps its own window saturated instead of recovering
   * a slot on every call. With `keepOverLimit` false a refused hit is taken
   * back, so the window ends when it would have, however long the requests
   * go on.
   */
  private async hitAndCheck(
    key: string,
    limit: number,
    now: number,
    windowMs = this.windowMs,
    keepOverLimit = true
  ): Promise<boolean> {
    const cutoff = now - windowMs;

    if (!this._useRedis) {
      const recent = (this._memory.get(key) ?? []).filter((t) => t > cutoff);
      recent.push(now);
      const within = recent.length <= limit;
      if (!within && !keepOverLimit) {
        recent.pop();
      }
      this._memory.set(key, recent);
      return within;
    }

    try {
      const redisKey = `abuse-guard:${key}`;
      const member = `${now}-${randomUUID()}`;
      const result = await ioRedis
        .multi()
        .zremrangebyscore(redisKey, 0, cutoff)
        .zadd(redisKey, now, member)
        .zcard(redisKey)
        .pexpire(redisKey, windowMs)
        .exec();

      const count = Number(result?.[2]?.[1] ?? 0);
      const within = count <= limit;
      if (!within && !keepOverLimit) {
        // Added and then taken back rather than counted first, so two
        // requests at once cannot both see room for one. Refused either way.
        await ioRedis.zrem(redisKey, member).catch(() => undefined);
      }
      return within;
    } catch (err) {
      // Availability beats strict limiting here: a Redis outage must not lock
      // every user out of signing in.
      this._logger.warn(
        `Abuse guard could not reach Redis, allowing request: ${
          (err as Error)?.message
        }`
      );
      return true;
    }
  }

  private emailIpKey(action: GuardAction, email: string, ip: string) {
    return `${action}:email-ip:${email.toLowerCase()}:${ip}`;
  }

  /**
   * The request the guard let through was the person themselves (the right
   * code): the day's count of that address from that sender starts again,
   * so it counts wrong codes rather than sign-ins.
   */
  async succeeded(input: Pick<GuardChallengeInput, 'action' | 'ip' | 'email'>) {
    if (!input.email || !input.ip) {
      return;
    }
    const key = this.emailIpKey(input.action, input.email, input.ip);
    if (!this._useRedis) {
      this._memory.delete(key);
      return;
    }
    try {
      await ioRedis.del(`abuse-guard:${key}`);
    } catch (err) {
      // The count then runs out on its own a day later.
      this._logger.warn(
        `Abuse guard could not reach Redis to reset a count: ${
          (err as Error)?.message
        }`
      );
    }
  }

  /** Emails are identifying, so logs carry a stable digest instead. */
  private digest(value: string) {
    return createHash('sha256').update(value).digest('hex').slice(0, 8);
  }

  private async verifyTurnstile(
    secret: string,
    token: string,
    ip?: string
  ): Promise<boolean> {
    try {
      const body = new URLSearchParams();
      body.set('secret', secret);
      body.set('response', token);
      if (ip) {
        body.set('remoteip', ip);
      }

      const res = await fetch(SITEVERIFY, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(SITEVERIFY_TIMEOUT_MS),
      });

      if (!res.ok) {
        return false;
      }

      const data = (await res.json()) as {
        success?: boolean;
        hostname?: string;
      };
      if (data.success !== true) {
        return false;
      }

      // "Validate the action and hostname when specified." The widget sets
      // no action, so the hostname is the one to compare.
      const hostname = widgetHostname();
      if (hostname && data.hostname !== hostname) {
        this._logger.warn(
          `Turnstile answer solved on another host: ${data.hostname}`
        );
        return false;
      }

      return true;
    } catch {
      // Any failure (network, timeout, non-2xx, malformed token) counts as
      // unverified.
      return false;
    }
  }

  async challenge(input: GuardChallengeInput): Promise<GuardDecision> {
    this.announceOnce();

    const now = Date.now();
    const limit = this.limits[input.action];

    // The sender's own address first, then the captcha, and only then the
    // address the request names. Counted the other way round, requests that
    // never solved a captcha filled the bucket of whatever address they
    // named, so a handful of them every 15 minutes kept that person from
    // getting a sign-in code at all.
    if (limit && input.ip && limit.ip > 0) {
      const key = `${input.action}:ip:${input.ip}`;
      if (!(await this.hitAndCheck(key, limit.ip, now))) {
        this._logger.warn(`Rate limited ${input.action} by ip ${input.ip}`);
        return { allow: false, reason: 'rate_limited' };
      }
    }

    const turnstileSecret = process.env.TURNSTILE_SECRET;
    if (turnstileSecret && this.captchaActions.includes(input.action)) {
      if (!input.captchaToken) {
        return { allow: false, reason: 'captcha_required' };
      }

      const valid = await this.verifyTurnstile(
        turnstileSecret,
        input.captchaToken,
        input.ip
      );

      if (!valid) {
        return { allow: false, reason: 'captcha_failed' };
      }
    }

    // Before the address's own count, so a sender past its day stops filling
    // that count: its further requests cannot keep the person whose address
    // it is waiting beyond the window. Refused requests are not kept here
    // either, so going on does not stretch the sender's own day.
    const daily = limit?.emailIpDaily ?? 0;
    if (daily > 0 && input.email && input.ip) {
      const key = this.emailIpKey(input.action, input.email, input.ip);
      if (!(await this.hitAndCheck(key, daily, now, DAY_MS, false))) {
        this._logger.warn(
          `Rate limited ${input.action} for the day by email ${this.digest(
            input.email
          )} from ip ${input.ip}`
        );
        return { allow: false, reason: 'rate_limited' };
      }
    }

    if (limit && input.email && limit.email > 0) {
      const key = `${input.action}:email:${input.email.toLowerCase()}`;
      if (!(await this.hitAndCheck(key, limit.email, now))) {
        this._logger.warn(
          `Rate limited ${input.action} by email ${this.digest(input.email)}`
        );
        return { allow: false, reason: 'rate_limited' };
      }
    }

    return { allow: true };
  }
}
