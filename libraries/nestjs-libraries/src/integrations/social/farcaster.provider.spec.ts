import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { NeynarAPIClient } from '@neynar/nodejs-sdk';
import { FarcasterProvider } from './farcaster.provider.ts';

const provider = new FarcasterProvider();
const images = (count: number) =>
  Array.from({ length: count }, (_, i) => ({ path: `https://cdn.test/${i}.png` }));
const cast = (text: string, media = images(0)) =>
  provider.checkValidity([media], {}, [], [text]);

describe('Farcaster casts', () => {
  it('are measured in bytes, up to 1,024', async () => {
    assert.equal(provider.maxLength(), 1024);
    // 1,024 ASCII characters: allowed, where 800 was the old cap.
    assert.equal(await cast('a'.repeat(1024)), true);
    assert.match(String(await cast('a'.repeat(1025))), /at most 1,024 bytes/);
    // 600 Cyrillic letters are 1,200 bytes.
    assert.match(String(await cast('д'.repeat(600))), /at most 1,024 bytes/);
    assert.equal(await cast('д'.repeat(512)), true);
  });

  it('holds replies to the same limit', async () => {
    assert.match(
      String(await provider.checkValidity([[], []], {}, [], ['ok', '🎉'.repeat(257)])),
      /at most 1,024 bytes/
    );
  });

  it('take up to 2 images as embeds, as Neynar publishes', async () => {
    assert.equal(await cast('hi', images(2)), true);
    assert.equal(
      await cast('hi', images(3)),
      'Farcaster casts can have up to 2 images'
    );
  });

  it('still refuse video', async () => {
    assert.equal(
      await cast('hi', [{ path: 'https://cdn.test/a.mp4' }]),
      'Farcaster casts can include pictures but not videos.'
    );
  });

  it('have the editor count to the same 1,024', () => {
    const component = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../apps/frontend/src/components/new-launch/providers/warpcast/warpcast.provider.tsx',
          import.meta.url
        )
      ),
      'utf8'
    );
    assert.match(component, /maximumCharacters: 1024,/);
  });
});

/**
 * Neynar answers 429 once the app's rate limit is reached. The connect screen
 * showed the bare axios message ("Request failed with status code 429").
 */
describe('Farcaster connect', () => {
  const KEYS = [
    'NEYNAR_APP_FID',
    'NEYNAR_APP_MNEMONIC',
    'STRIPE_PUBLISHABLE_KEY',
    'STRIPE_SECRET_KEY',
  ];
  const previous = Object.fromEntries(
    KEYS.map((key) => [key, process.env[key]])
  );
  const realCreateSigner = NeynarAPIClient.prototype.createSigner;

  afterEach(() => {
    NeynarAPIClient.prototype.createSigner = realCreateSigner;
    for (const key of KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });

  // createSigner checks the app is configured before it calls Neynar.
  const refuse = (status: number) => {
    process.env.NEYNAR_APP_FID = '1';
    process.env.NEYNAR_APP_MNEMONIC = 'test test test';
    NeynarAPIClient.prototype.createSigner = async () => {
      throw Object.assign(
        new Error(`Request failed with status code ${status}`),
        {
          response: { status },
        }
      );
    };
  };

  it('says so when Neynar is rate limiting', async () => {
    refuse(429);
    await assert.rejects(
      provider.createSigner(),
      /^Error: Farcaster rate limit reached, please try again later$/
    );
  });

  it('passes any other failure on as it was', async () => {
    refuse(500);
    await assert.rejects(
      provider.createSigner(),
      /Request failed with status code 500/
    );
  });

  // A customer of the hosted service cannot set the app up, so only a
  // self-hosted instance is told which variables are missing
  it('names the missing variables to a self-hosted instance only', async () => {
    delete process.env.NEYNAR_APP_FID;
    delete process.env.NEYNAR_APP_MNEMONIC;
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    await assert.rejects(
      provider.createSigner(),
      /^Error: Farcaster is not configured: set NEYNAR_APP_FID and NEYNAR_APP_MNEMONIC$/
    );

    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test';
    process.env.STRIPE_SECRET_KEY = 'sk_test';
    await assert.rejects(provider.createSigner(), (err: Error) => {
      assert.equal(
        err.message,
        'Farcaster cannot be connected right now. Please contact support.'
      );
      assert.doesNotMatch(err.message, /NEYNAR/);
      return true;
    });
  });
});

describe('Farcaster sign-in', () => {
  const realLookup = NeynarAPIClient.prototype.lookupSigner;
  afterEach(() => {
    NeynarAPIClient.prototype.lookupSigner = realLookup;
  });

  const code = (fid: number) =>
    Buffer.from(
      JSON.stringify({ signer_uuid: 's-1', fid, username: 'ada', display_name: 'Ada' })
    ).toString('base64');
  const signer = (status: string, fid: number) => {
    const asked: string[] = [];
    NeynarAPIClient.prototype.lookupSigner = (async ({ signerUuid }: any) => {
      asked.push(signerUuid);
      return { status, fid, signer_uuid: signerUuid, public_key: '0x' };
    }) as any;
    return asked;
  };

  it('connects an approved signer of the account the code names', async () => {
    const asked = signer('approved', 7);
    const auth: any = await provider.authenticate({ code: code(7), codeVerifier: '' });
    assert.deepEqual(asked, ['s-1']);
    assert.equal(auth.id, '7');
    assert.equal(auth.accessToken, 's-1');
  });

  it('refuses a signer that is not approved, or acts for another account', async () => {
    signer('pending_approval', 7);
    assert.match(
      String(await provider.authenticate({ code: code(7), codeVerifier: '' })),
      /not approved/
    );
    signer('approved', 8);
    assert.match(
      String(await provider.authenticate({ code: code(7), codeVerifier: '' })),
      /not approved/
    );
  });
});

describe('Farcaster publish', () => {
  const realPublish = NeynarAPIClient.prototype.publishCast;
  afterEach(() => {
    NeynarAPIClient.prototype.publishCast = realPublish;
  });

  const publish = () => {
    const sent: any[] = [];
    NeynarAPIClient.prototype.publishCast = (async (params: any) => {
      sent.push(params);
      return { success: true, cast: { hash: `0x${sent.length}`, author: { username: 'ada' } } };
    }) as any;
    return sent;
  };
  const post = (message: string, channels: string[] = []) =>
    [
      {
        id: 'p1',
        message,
        media: [],
        settings: { subreddit: channels.map((id) => ({ value: { id } })) },
      },
    ] as any;

  it('sends the same 16 character idem when a cast is published again', async () => {
    const sent = publish();
    await provider.post('7', 's-1', post('gm', ['a', 'b']));
    await provider.post('7', 's-1', post('gm', ['a', 'b']));
    assert.equal(sent.length, 4);
    assert.match(sent[0].idem, /^[0-9a-f]{16}$/);
    // the same channel again: the same key; another channel: another key
    assert.equal(sent[2].idem, sent[0].idem);
    assert.notEqual(sent[1].idem, sent[0].idem);
  });

  it('gives an edited post and each reply its own idem', async () => {
    const sent = publish();
    await provider.post('7', 's-1', post('gm'));
    await provider.post('7', 's-1', post('gm!'));
    await provider.comment('7', '0xa,0xb', undefined, 's-1', post('reply'), {} as any);
    assert.notEqual(sent[1].idem, sent[0].idem);
    assert.deepEqual(
      sent.slice(2).map((cast) => cast.parent),
      ['0xa', '0xb']
    );
    assert.notEqual(sent[3].idem, sent[2].idem);
  });
});
