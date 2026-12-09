import 'reflect-metadata';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { sign } from 'jsonwebtoken';
import { AppleProvider } from './apple.provider.ts';

/**
 * Apple's identity token says whether Apple verified the address in
 * `email_verified`, a string ("true"/"false") or a Boolean, and false for
 * Sign in with Apple at Work & School users. Only a verified one links a
 * sign-in to an account by its address.
 */

const KEYS = [
  'APPLE_CLIENT_ID',
  'APPLE_TEAM_ID',
  'APPLE_KEY_ID',
  'APPLE_PRIVATE_KEY',
  'APPLE_APP_BUNDLE_ID',
];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
const realFetch = globalThis.fetch;

// Apple's signing key, made here: the token is checked against it.
const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
});
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'apple-key-1' };

before(() => {
  process.env.APPLE_CLIENT_ID = 'com.example.web';
  process.env.APPLE_TEAM_ID = 'TEAM';
  process.env.APPLE_KEY_ID = 'KEY';
  process.env.APPLE_PRIVATE_KEY = 'unused here';
  delete process.env.APPLE_APP_BUNDLE_ID;
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ keys: [jwk] }), {
      status: 200,
    })) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
  for (const k of KEYS) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

const identityToken = (claims: Record<string, unknown>) =>
  sign({ sub: 'apple-1', email: 'ada@example.com', ...claims }, privateKey, {
    algorithm: 'RS256',
    keyid: 'apple-key-1',
    audience: 'com.example.web',
    issuer: 'https://appleid.apple.com',
    expiresIn: '5m',
  });

describe('AppleProvider.getUser', () => {
  it('passes on a verified address, as a string or a Boolean', async () => {
    for (const email_verified of ['true', true]) {
      assert.deepEqual(
        await new AppleProvider().getUser(identityToken({ email_verified })),
        { id: 'apple-1', email: 'ada@example.com', emailVerified: true }
      );
    }
  });

  it('marks an address Apple did not verify, or did not say', async () => {
    for (const claims of [
      { email_verified: 'false' },
      { email_verified: false },
      {},
    ]) {
      const user = await new AppleProvider().getUser(identityToken(claims));
      assert.equal(user.emailVerified, false, JSON.stringify(claims));
      assert.equal(user.id, 'apple-1');
    }
  });
});
