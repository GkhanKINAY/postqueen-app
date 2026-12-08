import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { DevToProvider } from './dev.to.provider.ts';

const realFetch = globalThis.fetch;

const answer = (body: unknown, status = 200) => {
  globalThis.fetch = (async () =>
    new Response(JSON.stringify(body), { status })) as typeof fetch;
};

const connect = () =>
  new DevToProvider().authenticate({
    code: Buffer.from(JSON.stringify({ apiKey: 'key' })).toString('base64'),
    codeVerifier: '',
  });

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('DEV connect', () => {
  it('refuses a key DEV rejects instead of saving a channel without an id', async () => {
    answer({ error: 'unauthorized', status: 401 }, 401);
    assert.equal(await connect(), 'Invalid credentials');
  });

  it('returns the profile for a key DEV accepts', async () => {
    answer({
      id: 7,
      name: 'Ada',
      username: 'ada',
      profile_image: 'https://dev.test/a.png',
    });
    const auth = await connect();
    assert.ok(typeof auth !== 'string');
    assert.equal(auth.id, 7);
    assert.equal(auth.username, 'ada');
    assert.equal(auth.accessToken, 'key');
  });
});

describe('DEV post statistics', () => {
  it("reads the article's totals with the author's key, bookmarks apart from reactions", async () => {
    const asked: { url: string; key?: string }[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      asked.push({ url: String(url), key: init?.headers?.['api-key'] });
      return new Response(
        JSON.stringify({
          page_views: { total: 340 },
          reactions: { total: 25, like: 15, readinglist: 10 },
          comments: { total: 4 },
        })
      );
    }) as typeof fetch;

    const series = await new DevToProvider().postAnalytics!('7', 'key', '1234', 7);

    assert.deepEqual(asked, [
      { url: 'https://dev.to/api/analytics/totals?article_id=1234', key: 'key' },
    ]);
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Views', '340'],
        ['Reactions', '15'],
        ['Bookmarks', '10'],
        ['Comments', '4'],
      ]
    );
  });

  it('answers nothing when DEV refuses the article', async () => {
    answer({ error: 'not found', status: 404 }, 404);
    assert.deepEqual(await new DevToProvider().postAnalytics!('7', 'key', '1', 7), []);
  });
});

describe('DEV API version', () => {
  it('asks for the v1 API on every call, not the deprecated v0', async () => {
    const accepts: (string | null)[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit = {}) => {
      accepts.push(new Headers(init.headers).get('accept'));
      return new Response(
        JSON.stringify({ id: 7, name: 'Ada', username: 'ada', url: 'https://dev.to/ada/a' }),
        { status: 201 }
      );
    }) as typeof fetch;

    await connect();
    await new DevToProvider().post(
      'me',
      'key',
      [{ id: 'p1', message: 'Body', settings: { title: 'Title', tags: [] }, media: [] }] as any,
      {} as any
    );
    assert.deepEqual(accepts, [
      'application/vnd.forem.api-v1+json',
      'application/vnd.forem.api-v1+json',
    ]);
  });
});
