import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { MastodonProvider } from './mastodon.provider.ts';
import { MastodonCustomProvider } from './mastodon.custom.provider.ts';
import { BadBody, MEDIA_NOT_FOUND } from '../social.abstract.ts';

const realFetch = globalThis.fetch;
let asked: { url: string; auth?: string; dispatcher: unknown }[] = [];

const answer = (body: unknown, status = 200) => {
  globalThis.fetch = (async (url: string, init: any = {}) => {
    asked.push({
      url: String(url),
      auth: init.headers?.Authorization,
      dispatcher: init.dispatcher,
    });
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
};

const status = {
  id: '111',
  favourites_count: 8,
  reblogs_count: 3,
  replies_count: 2,
  quotes_count: 1,
};

afterEach(() => {
  globalThis.fetch = realFetch;
  asked = [];
  delete process.env.MASTODON_URL;
});

describe('Mastodon post statistics', () => {
  it('reads the public status without the token, which has write scopes only', async () => {
    answer(status);
    const series = await new MastodonProvider().postAnalytics!('me', 'tok', '111', 7);

    assert.equal(asked.length, 1);
    assert.equal(asked[0].url, 'https://mastodon.social/api/v1/statuses/111');
    assert.equal(asked[0].auth, undefined);
    assert.ok(asked[0].dispatcher, 'no SSRF-safe dispatcher on the request');
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Favorites', '8'],
        ['Boosts', '3'],
        ['Replies', '2'],
        ['Quotes', '1'],
      ]
    );
  });

  it('answers nothing for a deleted status', async () => {
    answer({ error: 'Record not found' }, 404);
    assert.deepEqual(await new MastodonProvider().postAnalytics!('me', 'tok', '111', 7), []);
  });

  it("reads a custom instance's status on that instance", async () => {
    process.env.JWT_SECRET ||= 'test-secret';
    answer(status);
    const integration = {
      customInstanceDetails: AuthService.fixedEncryption(
        JSON.stringify({ instanceUrl: 'https://social.example' })
      ),
    } as any;

    const series = await new MastodonCustomProvider().postAnalytics!(
      'me',
      'tok',
      '111',
      7,
      integration
    );

    assert.deepEqual(
      asked.map((a) => a.url),
      ['https://social.example/api/v1/statuses/111']
    );
    assert.equal(series.length, 4);
  });

  it('falls back to the default instance for a channel saved before the URL was', async () => {
    answer(status);
    await new MastodonCustomProvider().postAnalytics!('me', 'tok', '111', 7, {} as any);
    assert.deepEqual(
      asked.map((a) => a.url),
      ['https://mastodon.social/api/v1/statuses/111']
    );
  });
});

describe('Mastodon publishing', () => {
  it('fails the post for good when its media is gone, sending nothing', async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (url: string, init: any = {}) => {
      calls.push(`${init.method || 'GET'} ${url}`);
      return new Response('', { status: 404 });
    }) as typeof fetch;

    await assert.rejects(
      new MastodonProvider().uploadFile(
        'https://mastodon.social',
        'https://uploads.postqueen.test/gone.png',
        'tok'
      ),
      (err: unknown) => err instanceof BadBody && err.message === MEDIA_NOT_FOUND
    );
    assert.ok(!calls.some((call) => call.includes('/api/')));
  });

  it('sends each reply with an Idempotency-Key that a retry repeats', async () => {
    const keys: string[] = [];
    globalThis.fetch = (async (url: string, init: any = {}) => {
      keys.push(new Headers(init.headers).get('idempotency-key') || '');
      return new Response(JSON.stringify({ id: '222' }));
    }) as typeof fetch;

    const reply = (message: string, parent = '111') =>
      new MastodonProvider().comment(
        'me',
        parent,
        undefined,
        'tok',
        [{ id: 'c1', message, settings: {}, media: [] }] as any,
        {} as any
      );
    await reply('Thanks!');
    await reply('Thanks!');
    await reply('Thanks, edited');
    await reply('Thanks!', '999');

    assert.ok(keys.every(Boolean));
    assert.equal(keys[0], keys[1]);
    assert.notEqual(keys[0], keys[2]);
    assert.notEqual(keys[0], keys[3]);
  });
});

describe('Mastodon writes resent after a 500', () => {
  it('resends a media upload, never a status', () => {
    const provider = new MastodonProvider() as any;
    assert.equal(provider.resendsServerError('https://mastodon.social/api/v2/media', 'POST'), true);
    assert.equal(provider.resendsServerError('https://mastodon.social/api/v1/media', 'POST'), true);
    assert.equal(provider.resendsServerError('https://mastodon.social/api/v1/statuses', 'POST'), false);
  });
});

describe('Mastodon visibility', () => {
  it("sends public for a post and a reply, whatever the account's default", async () => {
    const forms: FormData[] = [];
    globalThis.fetch = (async (url: string, init: any = {}) => {
      if (init.body instanceof FormData) {
        forms.push(init.body);
      }
      return new Response(JSON.stringify({ id: '222' }));
    }) as typeof fetch;

    const provider = new MastodonProvider();
    await provider.finalizePost(
      'tok',
      { url: 'https://mastodon.social', message: 'Hello', mediaIds: [], idempotencyKey: 'k' },
      {} as any
    );
    await provider.comment(
      'me',
      '111',
      undefined,
      'tok',
      [{ id: 'c1', message: 'Thanks!', settings: {}, media: [] }] as any,
      {} as any
    );

    assert.equal(forms.length, 2);
    for (const form of forms) {
      assert.equal(form.get('visibility'), 'public');
    }
    assert.equal(forms[0].get('status'), 'Hello');
    assert.equal(forms[1].get('in_reply_to_id'), '111');
  });
});

describe('Mastodon status sent again after a gateway error', () => {
  const finalize = (first: number) => {
    const calls = { count: 0 };
    globalThis.fetch = (async () => {
      calls.count++;
      return calls.count === 1
        ? new Response('<html>Gateway</html>', { status: first })
        : new Response(JSON.stringify({ id: '222' }));
    }) as typeof fetch;
    const done = new MastodonProvider().finalizePost(
      'tok',
      { url: 'https://mastodon.social', message: 'Hello', mediaIds: [], idempotencyKey: 'k' },
      {} as any
    );
    return { calls, done };
  };

  it('resends a 502 or 503, which its Idempotency-Key makes safe', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const status of [502, 503]) {
      const { calls, done } = finalize(status);
      let settled = false;
      const result: any = done.finally(() => (settled = true));
      // move the clock through the wait before the second copy
      while (!settled) {
        await new Promise((resolve) => setImmediate(resolve));
        t.mock.timers.tick(1000);
      }
      assert.equal(calls.count, 2, String(status));
      assert.equal((await result).postId, '222');
    }
  });

  it('does not resend a 504, behind which the first copy may still be running', async () => {
    const { calls, done } = finalize(504);
    await assert.rejects(done, (err: unknown) => err instanceof BadBody);
    assert.equal(calls.count, 1);
  });
});
