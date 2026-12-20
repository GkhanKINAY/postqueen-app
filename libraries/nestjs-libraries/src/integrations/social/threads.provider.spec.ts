import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { ThreadsProvider } from './threads.provider.ts';

const provider = new ThreadsProvider();
const media = (count: number, ext = 'jpg') =>
  Array.from({ length: count }, (_, i) => ({ path: `https://cdn.test/${i}.${ext}` }));
const text = (...texts: string[]) =>
  provider.checkValidity(texts.map(() => []), {}, [], texts);

describe('Threads media', () => {
  it('takes carousels of up to 20 items, per post and per reply', async () => {
    assert.equal(await provider.checkValidity([media(20)], {}, []), true);
    assert.equal(
      await provider.checkValidity([media(1), media(21)], {}, []),
      'Threads carousels can have up to 20 items'
    );
  });

  it('takes JPEG and PNG images, and videos', async () => {
    assert.equal(
      await provider.checkValidity(
        [[...media(1, 'jpg'), ...media(1, 'jpeg'), ...media(1, 'png'), ...media(1, 'mp4')]],
        {},
        []
      ),
      true
    );
    for (const ext of ['gif', 'webp', 'avif', 'bmp', 'tiff']) {
      assert.equal(
        await provider.checkValidity([media(1, ext)], {}, []),
        'Threads accepts JPEG or PNG images only',
        ext
      );
    }
  });
});

describe('Threads text', () => {
  it('allows 5 distinct links, not 6', async () => {
    const links = (n: number) =>
      Array.from({ length: n }, (_, i) => `https://site${i}.test/page`).join(' ');
    assert.equal(await text(links(5)), true);
    // The same link twice is one link.
    assert.equal(await text(`${links(5)} https://site0.test/page`), true);
    assert.equal(await text(links(6)), 'Threads allows up to 5 links per post');
    assert.equal(
      await text('first post', `${links(5)} www.sixth.test`),
      'Threads allows up to 5 links per post'
    );
  });

  it('counts a bare domain as a link, once with or without its scheme', async () => {
    const links = (n: number) =>
      Array.from({ length: n }, (_, i) => `https://site${i}.test/page`).join(' ');
    assert.equal(
      await text(`${links(5)} postqueen.ai`),
      'Threads allows up to 5 links per post'
    );
    assert.equal(
      await text('https://postqueen.ai, postqueen.ai and www.postqueen.ai/pricing.'),
      true
    );
    // a file name or an abbreviation is not a link
    assert.equal(await text(`${links(5)} notes.txt e.g. 3.14`), true);
    // links written together or in quotes count once each: five here
    assert.equal(
      await text('https://a.com,https://b.com “https://c.com” www.d.com. e.com'),
      true
    );
    assert.equal(
      await text('https://a.com,https://b.com “https://c.com” www.d.com. e.com f.com'),
      'Threads allows up to 5 links per post'
    );
  });

  it('leaves the length, in characters, to the generic too-long check', async () => {
    assert.equal(await text('a'.repeat(600)), true);
    assert.equal(await text('😀'.repeat(200)), true);
  });
});

describe('Threads errors', () => {
  it('names an invalid link attachment (4279047) instead of an unknown error', () => {
    const answer = new ThreadsProvider().handleErrors(
      JSON.stringify({
        error: {
          message: 'Invalid parameter',
          type: 'THApiException',
          code: 100,
          error_subcode: 4279047,
          is_transient: false,
          error_user_title: 'Invalid Link Attachment',
        },
      })
    );
    assert.equal(answer?.type, 'bad-body');
    assert.match(String(answer?.value), /invalid link attachment/);
  });

  // Since 2025-12-22 a post with more than 5 links fails at the container.
  it('names the link limit instead of an unknown error', () => {
    const answer = new ThreadsProvider().handleErrors(
      JSON.stringify({
        error: {
          message: 'THREADS_API__LINK_LIMIT_EXCEEDED',
          type: 'THApiException',
          code: 100,
        },
      })
    );
    assert.deepEqual(answer, {
      type: 'bad-body',
      value: 'Threads allows up to 5 links per post',
    });
  });

  it('keeps the answer out of the logs', (t) => {
    const log = t.mock.method(console, 'log', () => undefined);
    new ThreadsProvider().handleErrors('{"error":{"message":"secret"}}');
    assert.equal(log.mock.callCount(), 0);
  });
});

describe('Threads account statistics', () => {
  it('adds link clicks and followers, asked on their own', async (t) => {
    const asked: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      asked.push(String(url));
      const metric = new URL(String(url)).searchParams.get('metric');
      return new Response(
        JSON.stringify(
          metric === 'clicks'
            ? {
                data: [
                  {
                    name: 'clicks',
                    link_total_values: [
                      { value: 3, link_url: 'https://a.test' },
                      { value: 4, link_url: 'https://b.test' },
                    ],
                  },
                ],
              }
            : metric === 'followers_count'
            ? { data: [{ name: 'followers_count', total_value: { value: 120 } }] }
            : { data: [{ name: 'likes', total_value: { value: 9 } }] }
        )
      );
    });

    const rows = await new ThreadsProvider().analytics('me', 'token', 7);

    assert.deepEqual(
      rows.map((r) => [r.label, String(r.data[0].total), r.aggregation]),
      [
        ['Likes', '9', undefined],
        ['Link Clicks', '7', undefined],
        // a level, shown as the latest value rather than a period total
        ['Followers', '120', 'latest'],
      ]
    );
    const followers = asked.find((url) => url.includes('followers_count'))!;
    assert.doesNotMatch(followers, /since=|until=/);

    // an earlier window has no follower count of its own
    asked.length = 0;
    const previous = await new ThreadsProvider().analytics('me', 'token', 7, 7);
    assert.deepEqual(previous.map((r) => r.label), ['Likes', 'Link Clicks']);
    assert.equal(asked.some((url) => url.includes('followers_count')), false);
  });

  it('keeps the other metrics when those two are refused', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url: string) =>
      /metric=(clicks|followers_count)/.test(String(url))
        ? new Response('{"error":{"message":"(#100) metric"}}', { status: 400 })
        : new Response(JSON.stringify({ data: [{ name: 'likes', total_value: { value: 9 } }] }))
    );

    const rows = await new ThreadsProvider().analytics('me', 'token', 7);

    assert.deepEqual(rows.map((r) => r.label), ['Likes']);
  });
});

// What each Threads container call carries, with every call answered here.
const containerCalls = async (
  settings: Record<string, unknown>,
  mediaList: { path: string }[]
) => {
  const provider = new ThreadsProvider();
  const calls: { url: string; form?: Record<string, string> }[] = [];
  (provider as any).fetch = async (url: string, init: RequestInit = {}) => {
    calls.push({
      url,
      ...(init.body instanceof FormData
        ? { form: Object.fromEntries(init.body as any) }
        : {}),
    });
    return new Response(JSON.stringify({ id: `c-${calls.length}` }));
  };
  const [response] = await provider.postPending(
    'user',
    'token',
    [{ id: 'p', message: 'hello', settings, media: mediaList }] as any,
    { internalId: 'user', profile: 'me' } as any
  );
  return { provider, calls, response };
};

describe('Threads Made with AI', () => {
  it('leaves a post without the setting exactly as before', async () => {
    for (const mediaList of [[], media(1), media(3)]) {
      const { calls, response } = await containerCalls({}, mediaList);
      for (const call of calls) {
        assert.doesNotMatch(call.url, /is_made_with_ai/);
        assert.equal(call.form?.is_made_with_ai, undefined);
      }
      assert.equal('madeWithAi' in (response.pendingData || {}), false);
    }
  });

  it('labels a text post and a single media post', async () => {
    const textPost = await containerCalls({ made_with_ai: true }, []);
    assert.equal(textPost.calls[0].form?.is_made_with_ai, 'true');
    const imagePost = await containerCalls({ made_with_ai: 'true' }, media(1));
    assert.match(imagePost.calls[0].url, /is_made_with_ai=true/);
  });

  it('labels a carousel on its container, never on the items', async () => {
    const { provider, calls, response } = await containerCalls(
      { made_with_ai: true },
      media(3)
    );
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.doesNotMatch(call.url, /is_made_with_ai/);
    }
    assert.equal(response.pendingData?.madeWithAi, true);

    (provider as any).fetch = async (url: string) => {
      calls.push({ url });
      return new Response(JSON.stringify({ id: 'carousel' }));
    };
    await provider.finalizePost('token', response.pendingData as any, {
      internalId: 'user',
    } as any);
    assert.match(calls.at(-1)!.url, /media_type=CAROUSEL/);
    assert.match(calls.at(-1)!.url, /is_made_with_ai=true/);
  });

  it('does not label a carousel whose pending data predates the setting', async () => {
    const provider = new ThreadsProvider();
    let url = '';
    (provider as any).fetch = async (u: string) => {
      url = u;
      return new Response(JSON.stringify({ id: 'carousel' }));
    };
    await provider.finalizePost(
      'token',
      { step: 'children', childIds: ['a', 'b'], message: 'hi' },
      { internalId: 'user' } as any
    );
    assert.match(url, /media_type=CAROUSEL/);
    assert.doesNotMatch(url, /is_made_with_ai/);
  });
});

describe('Threads auto plug text', () => {
  const integration = { token: 'token', internalId: 'user' } as any;
  // The text of the reply the plug posts, with the post past its likes.
  const reply = async (t: TestContext, post: string) => {
    const plugProvider = new ThreadsProvider();
    const forms: Record<string, string>[] = [];
    t.mock.method(
      globalThis,
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            data: [{ name: 'likes', values: [{ value: 250 }] }],
          })
        )
    );
    (plugProvider as any).fetch = async (
      _url: string,
      init: RequestInit = {}
    ) => {
      if (init.body instanceof FormData) {
        forms.push(Object.fromEntries(init.body as any));
      }
      return new Response(JSON.stringify({ id: 'reply-1' }));
    };
    // It waits two seconds before replying.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result: boolean | undefined;
    let failure: unknown;
    const done = plugProvider
      .autoPlugPost(integration, 'post-7', { likesAmount: '200', post })
      .then(
        (value) => (result = value),
        (err) => {
          failure = err;
          result = false;
        }
      );
    while (result === undefined) {
      await new Promise((resolve) => setImmediate(resolve));
      t.mock.timers.tick(2000);
    }
    await done;
    if (failure) {
      throw failure;
    }
    assert.equal(result, true);
    assert.equal(forms.length, 1);
    assert.equal(forms[0].reply_to_id, 'post-7');
    return forms[0].text;
  };

  // What the plug form (a plain textarea) saves goes out as written.
  for (const text of ['Tom & Jerry', 'Use code <SAVE10>', 'Thanks <3']) {
    it(`posts "${text}" as written`, async (t) => {
      assert.equal(await reply(t, text), text);
    });
  }

  it('converts a plug saved as HTML the way a post is', async (t) => {
    assert.equal(
      await reply(t, '<p>Tom &amp; <strong>Jerry</strong></p>'),
      'Tom & 𝗝𝗲𝗿𝗿𝘆'
    );
  });
});

describe('Threads sign-in link', () => {
  it('stays in the browser on a phone that has the Threads app', async () => {
    // The app claims every www.threads.net and www.threads.com link except
    // /oauth/authorize/* and links ending in #weblink. Without the slash the
    // first page opened the app; without #weblink someone not signed in to
    // Threads in the browser was redirected on to www.threads.com/, which
    // the app claims.
    const { url, state } = await provider.generateAuthUrl();
    const link = new URL(url);
    assert.equal(link.origin + link.pathname, 'https://www.threads.net/oauth/authorize/');
    assert.equal(link.hash, '#weblink');
    assert.equal(link.searchParams.get('scope'), provider.scopes.join(','));
    assert.equal(link.searchParams.get('state'), state);
    assert.match(
      link.searchParams.get('redirect_uri') || '',
      /\/integrations\/social\/threads$/
    );
  });
});
