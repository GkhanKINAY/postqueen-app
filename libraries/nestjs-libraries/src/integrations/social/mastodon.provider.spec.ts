import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import { MastodonProvider } from './mastodon.provider.ts';
import { MastodonCustomProvider } from './mastodon.custom.provider.ts';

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
