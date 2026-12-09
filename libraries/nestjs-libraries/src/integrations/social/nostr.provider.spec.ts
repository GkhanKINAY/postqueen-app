import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { getPublicKey, nip19, Relay } from 'nostr-tools';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { NostrProvider } from './nostr.provider.ts';
import { RefreshToken } from '../social.abstract.ts';

// AuthService reads the secret on every call, so setting it here is enough.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'nostr-spec-secret';

// A throwaway key: 32 bytes of hex, never used on a relay.
const KEY = '7f'.repeat(32);

const connect = async (password = KEY) => {
  const provider = new NostrProvider();
  (provider as any).findRelayInformation = async () => ({ name: 'spec' });
  const result = await provider.authenticate({
    code: Buffer.from(JSON.stringify({ password })).toString('base64'),
    codeVerifier: '',
  });
  if (typeof result === 'string') {
    throw new Error(result);
  }
  return { provider, accessToken: result.accessToken };
};

describe('Nostr key storage', () => {
  it('stores the private key encrypted, not in a readable JWT', async () => {
    const { accessToken } = await connect();
    assert.equal(accessToken.includes(KEY), false);
    // A JWT carries its payload as base64 between two dots.
    assert.equal(accessToken.split('.').length, 1);
    assert.throws(() => AuthService.verifyJWT(accessToken));
  });

  it('reads back the key it stored', async () => {
    const { provider, accessToken } = await connect();
    assert.equal((provider as any).getPassword(accessToken), KEY);
  });

  it('still reads channels connected before, stored as a signed JWT', () => {
    const legacy = AuthService.signJWT({ password: KEY });
    assert.equal((new NostrProvider() as any).getPassword(legacy), KEY);
  });
});

const KEY_BYTES = Uint8Array.from(Buffer.from(KEY, 'hex'));

describe('Nostr key formats', () => {
  it('connects an nsec key as the same account as its hex', async () => {
    const nsec = nip19.nsecEncode(KEY_BYTES);
    const provider = new NostrProvider();
    (provider as any).findRelayInformation = async () => ({ name: 'spec' });
    const result: any = await provider.authenticate({
      code: Buffer.from(JSON.stringify({ password: nsec })).toString('base64'),
      codeVerifier: '',
    });
    assert.equal(result.id, getPublicKey(KEY_BYTES));
    // and posts with it later
    assert.deepEqual(
      (provider as any).secretKeyBytes((provider as any).getPassword(result.accessToken)),
      KEY_BYTES
    );
  });

  it('refuses a key that is neither, instead of reading it as hex', async () => {
    for (const key of ['abc', 'zz'.repeat(32), '7f'.repeat(31), 'nsec1notakey']) {
      await assert.rejects(connect(key), /nsec1\.\.\. or as 64 hex characters/);
    }
  });
});

describe('Nostr relays', () => {
  const real = {
    connect: Relay.prototype.connect,
    publish: Relay.prototype.publish,
    close: Relay.prototype.close,
  };
  afterEach(() => Object.assign(Relay.prototype, real));

  it('gives each relay 5 seconds to connect, and skips one that does not', async () => {
    const timeouts: unknown[] = [];
    let published = 0;
    let calls = 0;
    Object.assign(Relay.prototype, {
      async connect(opts?: { timeout?: number }) {
        timeouts.push(opts?.timeout);
        // the first relay never opens
        if (calls++ === 0) {
          throw 'connection timed out';
        }
      },
      async publish() {
        published++;
        return '';
      },
      close() {
        return undefined;
      },
    });

    const { provider, accessToken } = await connect();
    const [result] = await provider.post('pub', accessToken, [
      { id: 'p1', message: 'gm', settings: {}, media: [] },
    ]);
    assert.ok(timeouts.length > 1);
    assert.ok(timeouts.every((t) => t === 5000));
    assert.equal(published, timeouts.length - 1);
    assert.match(result.postId, /^[0-9a-f]{64}$/);
  });
});

describe('Nostr replies (NIP-10)', () => {
  const reply = async (postId: string, lastCommentId?: string) => {
    const { provider, accessToken } = await connect();
    let event: any;
    (provider as any).publish = async (signed: any) => {
      event = signed;
      return signed.id;
    };
    await provider.comment('pub', postId, lastCommentId, accessToken, [
      { id: 'c1', message: 'reply', settings: {}, media: [] },
    ], {} as any);
    return event.tags;
  };

  it('marks a direct reply to the note as its root alone', async () => {
    assert.deepEqual(await reply('note'), [
      ['e', 'note', '', 'root', 'pub'],
      ['p', 'pub'],
    ]);
  });

  it('marks a reply to a reply with both the root and its parent', async () => {
    assert.deepEqual(await reply('note', 'parent'), [
      ['e', 'note', '', 'root', 'pub'],
      ['e', 'parent', '', 'reply', 'pub'],
      ['p', 'pub'],
    ]);
  });
});

describe('Nostr channels with a key in neither form', () => {
  it('ask for a reconnect instead of publishing again', async () => {
    const stored = AuthService.fixedEncryption(JSON.stringify({ password: 'not-a-key' }));
    await assert.rejects(
      new NostrProvider().post('pub', stored, [
        { id: 'p1', message: 'gm', settings: {}, media: [] },
      ]),
      (err: any) => err instanceof RefreshToken && /Reconnect the channel/.test(err.message)
    );
  });
});
