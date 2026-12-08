import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { TumblrProvider } from './tumblr.provider.ts';

const realFetch = globalThis.fetch;
const realClientId = process.env.TUMBLR_CLIENT_ID;
let asked: { url: string; auth?: string; agent?: string }[] = [];

// The posts and the notes answers, by path
const answer = (posts: unknown, notes: unknown, notesStatus = 200) => {
  globalThis.fetch = (async (url: string, init: any = {}) => {
    asked.push({
      url: String(url),
      auth: init.headers?.Authorization,
      agent: init.headers?.['User-Agent'],
    });
    return String(url).includes('/notes?')
      ? new Response(JSON.stringify(notes), { status: notesStatus })
      : new Response(JSON.stringify(posts));
  }) as typeof fetch;
};

afterEach(() => {
  globalThis.fetch = realFetch;
  asked = [];
  if (realClientId === undefined) {
    delete process.env.TUMBLR_CLIENT_ID;
  } else {
    process.env.TUMBLR_CLIENT_ID = realClientId;
  }
});

describe('Tumblr post statistics', () => {
  it('reads the notes, likes and reblogs with the app key, never the user token', async () => {
    process.env.TUMBLR_CLIENT_ID = 'app-key';
    answer(
      { response: { posts: [{ id: '77', note_count: 14 }] } },
      { response: { total_likes: 9, total_reblogs: 5 } }
    );

    const series = await new TumblrProvider().postAnalytics!('my blog', 'user-token', '77', 7);

    assert.deepEqual(
      asked.map((a) => a.url),
      [
        'https://api.tumblr.com/v2/blog/my%20blog/posts?id=77&api_key=app-key',
        'https://api.tumblr.com/v2/blog/my%20blog/notes?id=77&mode=conversation&api_key=app-key',
      ]
    );
    assert.ok(asked.every((a) => a.auth === undefined && a.agent));
    assert.ok(!asked.some((a) => a.url.includes('user-token')));
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Notes', '14'],
        ['Likes', '9'],
        ['Reblogs', '5'],
      ]
    );
  });

  it('asks for no token refresh before that read (posts.analytics.spec.ts)', () => {
    // the user token lives about 42 minutes and the read never sends it
    assert.equal(new TumblrProvider().noRefreshBeforeCall, true);
  });

  it('keeps the notes count when the notes read fails', async () => {
    process.env.TUMBLR_CLIENT_ID = 'app-key';
    answer({ response: { posts: [{ id: '77', note_count: 14 }] } }, { meta: { status: 404 } }, 404);
    const series = await new TumblrProvider().postAnalytics!('blog', 'user-token', '77', 7);
    assert.deepEqual(series.map((s) => s.label), ['Notes']);
  });

  it('answers nothing for a post the blog no longer has', async () => {
    answer({ response: { posts: [] } }, {});
    assert.deepEqual(await new TumblrProvider().postAnalytics!('blog', 't', '77', 7), []);
    assert.equal(asked.length, 1);
  });
});
