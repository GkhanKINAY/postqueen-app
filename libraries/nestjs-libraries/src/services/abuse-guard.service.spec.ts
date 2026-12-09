import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AbuseGuardService } from './abuse-guard.service.ts';
import { OtpRequestDto } from '../dtos/auth/otp.request.dto.ts';
import { CreatePublicCommentDto } from '../dtos/comments/add.comment.dto.ts';

// Per-process counters (no REDIS_URL) and a stubbed siteverify, so nothing
// here reaches Redis or Cloudflare.
const KEYS = ['REDIS_URL', 'TURNSTILE_SECRET', 'FRONTEND_URL'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;

let verifies: { body: string; signal?: AbortSignal | null }[];
let answer: () => Promise<Response>;

beforeEach(() => {
  delete process.env.REDIS_URL;
  process.env.TURNSTILE_SECRET = 'secret';
  process.env.FRONTEND_URL = 'https://app.example.com';
  verifies = [];
  answer = async () =>
    Response.json({ success: true, hostname: 'app.example.com' });
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    verifies.push({ body: String(init.body), signal: init.signal });
    return answer();
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

const request = (
  guard: AbuseGuardService,
  ip: string,
  captchaToken?: string
) =>
  guard.challenge({
    action: 'otp_request',
    ip,
    email: 'Person@Example.com',
    captchaToken,
  });

describe('asking for a sign-in code', () => {
  it('does not count requests without a solved captcha against the address', async () => {
    const guard = new AbuseGuardService();
    // More than the 5 an address gets in 15 minutes, from many senders.
    for (let i = 0; i < 8; i++) {
      assert.deepEqual(await request(guard, `198.51.100.${i}`), {
        allow: false,
        reason: 'captcha_required',
      });
    }
    answer = async () => Response.json({ success: false });
    for (let i = 0; i < 8; i++) {
      assert.deepEqual(await request(guard, `198.51.100.${i}`, 'bad'), {
        allow: false,
        reason: 'captcha_failed',
      });
    }

    // The person whose address it is still gets a code.
    answer = async () =>
      Response.json({ success: true, hostname: 'app.example.com' });
    assert.deepEqual(await request(guard, '203.0.113.7', 'good'), {
      allow: true,
    });
  });

  it('counts the address once the captcha is solved', async () => {
    const guard = new AbuseGuardService();
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(await request(guard, `198.51.100.${i}`, 'good'), {
        allow: true,
      });
    }
    assert.deepEqual(await request(guard, '198.51.100.9', 'good'), {
      allow: false,
      reason: 'rate_limited',
    });
  });

  it('turns a sender away on its own count before asking Cloudflare', async () => {
    const guard = new AbuseGuardService();
    for (let i = 0; i < 30; i++) {
      await request(guard, '198.51.100.1');
    }
    assert.deepEqual(await request(guard, '198.51.100.1', 'good'), {
      allow: false,
      reason: 'rate_limited',
    });
    assert.equal(verifies.length, 0);
  });

  it('refuses an answer solved on another host', async () => {
    const guard = new AbuseGuardService();
    answer = async () =>
      Response.json({ success: true, hostname: 'elsewhere.example.net' });
    assert.deepEqual(await request(guard, '203.0.113.7', 'good'), {
      allow: false,
      reason: 'captcha_failed',
    });

    answer = async () => Response.json({ success: true });
    assert.deepEqual(await request(guard, '203.0.113.7', 'good'), {
      allow: false,
      reason: 'captcha_failed',
    });
  });

  it('stops waiting on siteverify, and a timeout counts as unverified', async () => {
    const guard = new AbuseGuardService();
    answer = async () => {
      throw new DOMException('The operation timed out.', 'TimeoutError');
    };
    assert.deepEqual(await request(guard, '203.0.113.7', 'good'), {
      allow: false,
      reason: 'captcha_failed',
    });
    assert.ok(verifies[0].signal instanceof AbortSignal);
  });

  it('sends the token and the sender to siteverify', async () => {
    const guard = new AbuseGuardService();
    await request(guard, '203.0.113.7', 'good');
    const sent = new URLSearchParams(verifies[0].body);
    assert.equal(sent.get('secret'), 'secret');
    assert.equal(sent.get('response'), 'good');
    assert.equal(sent.get('remoteip'), '203.0.113.7');
  });
});

describe('checking a code', () => {
  it('still counts every guess against the address, with no captcha to solve', async () => {
    const guard = new AbuseGuardService();
    const verify = (ip: string) =>
      guard.challenge({ action: 'otp_verify', ip, email: 'person@example.com' });
    for (let i = 0; i < 10; i++) {
      assert.deepEqual(await verify(`198.51.100.${i}`), { allow: true });
    }
    assert.deepEqual(await verify('198.51.100.20'), {
      allow: false,
      reason: 'rate_limited',
    });
    assert.equal(verifies.length, 0);
  });
});

describe('the captcha token a request may carry', () => {
  const refused = async (dto: any, body: Record<string, unknown>) =>
    (await validate(plainToInstance(dto, body))).some(
      (error) => error.property === 'captchaToken'
    );

  it('is at most the 2048 characters Cloudflare issues', async () => {
    const email = 'person@example.com';
    assert.equal(
      await refused(OtpRequestDto, { email, captchaToken: 'a'.repeat(2048) }),
      false
    );
    assert.equal(
      await refused(OtpRequestDto, { email, captchaToken: 'a'.repeat(2049) }),
      true
    );
    assert.equal(
      await refused(CreatePublicCommentDto, {
        content: 'Looks good',
        captchaToken: 'a'.repeat(2049),
      }),
      true
    );
  });
});
