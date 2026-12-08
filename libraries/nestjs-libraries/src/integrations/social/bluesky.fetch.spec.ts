import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it, type TestContext } from 'node:test';
import { createServer } from 'node:http';
import { BskyAgent } from '@atproto/api';
import { AuthService } from '@gitroom/helpers/auth/auth.service';
import sharp from 'sharp';
import {
  BLUESKY_IMAGE_MAX_BYTES,
  BlueskyProvider,
  guardedFetch,
  reduceImageBySize,
} from './bluesky.provider.ts';
import { getSsrfSafeAxios } from '../../dtos/webhooks/ssrf.safe.dispatcher.ts';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.DISABLE_SSRF_PROTECTION;
});

describe('Bluesky requests', () => {
  it('go through the SSRF-safe dispatcher, after login too', async () => {
    const seen: { url: string; dispatcher: unknown }[] = [];
    globalThis.fetch = (async (input: any, init: any) => {
      seen.push({ url: String(input?.url ?? input), dispatcher: init?.dispatcher });
      return new Response(
        JSON.stringify({ did: 'did:plc:x', availableUserDomains: [] }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as typeof fetch;

    const agent = new BskyAgent({
      service: 'https://pds.example',
      fetch: guardedFetch,
    });
    await agent.com.atproto.server.describeServer();

    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /^https:\/\/pds\.example\//);
    assert.ok(seen[0].dispatcher, 'no dispatcher on the request');
  });

  it('refuses an internal address a PDS could name', async () => {
    const server = createServer((_req, res) => res.end('{}'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as { port: number };
    try {
      // reachable without the guard
      assert.equal((await realFetch(`http://127.0.0.1:${port}/`)).status, 200);
      await assert.rejects(guardedFetch(`http://127.0.0.1:${port}/`));
    } finally {
      server.close();
    }
  });
});

describe('Bluesky mentions', () => {
  // Login, then the search, answered by whatever server the account named
  const search = async (service: string, accountServer?: string) => {
    process.env.JWT_SECRET ||= 'test-secret';
    globalThis.fetch = (async (input: any) => {
      const url = String(input?.url ?? input);
      const body = url.includes('createSession')
        ? {
            did: 'did:plc:x',
            handle: 'me.test',
            accessJwt: 'a',
            refreshJwt: 'r',
            // the server the account's identity names, which the agent
            // talks to from then on
            ...(accountServer && {
              didDoc: {
                '@context': ['https://www.w3.org/ns/did/v1'],
                id: 'did:plc:x',
                service: [
                  {
                    id: '#atproto_pds',
                    type: 'AtprotoPersonalDataServer',
                    serviceEndpoint: accountServer,
                  },
                ],
              },
            }),
          }
        : {
            actors: [
              {
                did: 'did:plc:y',
                handle: 'ana.test',
                displayName: 'Ana',
                avatar: 'https://cdn.test/a.jpg',
              },
            ],
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
    const integration = {
      customInstanceDetails: AuthService.fixedEncryption(
        JSON.stringify({ service, identifier: 'me.test', password: 'p' })
      ),
    } as any;
    return new BlueskyProvider().mention(
      '',
      { query: 'ana' },
      'id',
      integration
    );
  };

  it('are cached for everyone only when bsky.social answered them', async () => {
    assert.deepEqual(await search('https://bsky.social'), [
      {
        label: 'Ana',
        id: 'ana.test',
        image: 'https://cdn.test/a.jpg',
        doNotCache: false,
      },
    ]);
    assert.equal(
      (
        await search(
          'https://bsky.social',
          'https://puffball.us-east.host.bsky.network'
        )
      )[0].doNotCache,
      false
    );
    // an account's own server can answer anything; other organizations must
    // not be shown it, also when the login went through bsky.social
    assert.equal((await search('https://pds.example'))[0].doNotCache, true);
    assert.equal(
      (await search('https://bsky.social', 'https://pds.example'))[0]
        .doNotCache,
      true
    );
    // a Bluesky name over plain HTTP is not Bluesky's server
    assert.equal(
      (await search('https://bsky.social', 'http://x.host.bsky.network'))[0]
        .doNotCache,
      true
    );
  });
});

describe('Bluesky login identifier', () => {
  it('drops a leading @ and spaces, which Bluesky reads as a bad email', () => {
    const provider = new BlueskyProvider() as any;
    assert.equal(
      provider.loginIdentifier({ identifier: ' @someone.bsky.social ' }),
      'someone.bsky.social'
    );
    assert.equal(
      provider.loginIdentifier({ identifier: 'me@example.com' }),
      'me@example.com'
    );
    assert.equal(provider.loginIdentifier({}), '');
  });
});

describe('Bluesky post statistics', () => {
  it('reads the counts from the public AppView, without a login', async () => {
    const asked: { url: string; auth?: string }[] = [];
    globalThis.fetch = (async (input: any, init: any) => {
      asked.push({
        url: String(input?.url ?? input),
        auth: init?.headers?.Authorization,
      });
      return new Response(
        JSON.stringify({
          posts: [
            {
              uri: 'at://did:plc:me/app.bsky.feed.post/3k',
              likeCount: 12,
              repostCount: 3,
              replyCount: 2,
              quoteCount: 1,
              bookmarkCount: 4,
            },
          ],
        })
      );
    }) as typeof fetch;

    const series = await new BlueskyProvider().postAnalytics!(
      'did:plc:me',
      'jwt',
      'at://did:plc:me/app.bsky.feed.post/3k',
      7
    );

    assert.equal(asked.length, 1);
    assert.equal(
      asked[0].url,
      'https://public.api.bsky.app/xrpc/app.bsky.feed.getPosts?uris=' +
        encodeURIComponent('at://did:plc:me/app.bsky.feed.post/3k')
    );
    assert.equal(asked[0].auth, undefined);
    assert.deepEqual(
      series.map((s) => [s.label, s.data[0].total]),
      [
        ['Likes', '12'],
        ['Reposts', '3'],
        ['Replies', '2'],
        ['Quotes', '1'],
        ['Bookmarks', '4'],
      ]
    );
  });

  it('answers nothing for a deleted post or an outage', async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ posts: [] }))) as typeof fetch;
    assert.deepEqual(
      await new BlueskyProvider().postAnalytics!('did', 'jwt', 'at://gone', 7),
      []
    );
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    assert.deepEqual(
      await new BlueskyProvider().postAnalytics!('did', 'jwt', 'at://x', 7),
      []
    );
  });
});

describe('Bluesky auto plug text', () => {
  // The text of the reply the plug posts, with the post past its likes.
  const reply = async (t: TestContext, post: string) => {
    process.env.JWT_SECRET ||= 'test-secret';
    const posts: any[] = [];
    // Login, the thread read and the reply, answered here.
    globalThis.fetch = (async (input: any, init: any) => {
      const url = String(input?.url ?? input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('createSession')) {
        return json({
          did: 'did:plc:me',
          handle: 'me.test',
          accessJwt: 'a',
          refreshJwt: 'r',
        });
      }
      if (url.includes('getPostThread')) {
        return json({
          thread: {
            $type: 'app.bsky.feed.defs#threadViewPost',
            post: {
              uri: 'at://did:plc:me/app.bsky.feed.post/7',
              cid: 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm',
              author: { did: 'did:plc:me', handle: 'me.test' },
              record: {},
              indexedAt: '2026-12-08T10:00:00.000Z',
              likeCount: 250,
            },
          },
        });
      }
      // The client sends the record as a Request or as bytes.
      const body =
        init?.body ?? (input instanceof Request ? await input.text() : '');
      posts.push(
        JSON.parse(
          typeof body === 'string' ? body : new TextDecoder().decode(body)
        ).record
      );
      return json({
        uri: 'at://did:plc:me/app.bsky.feed.post/reply',
        cid: 'bafyreie5737gdxlw5i64vzichcalba3z2v5n6icifvx5xytvske7mr3hpm',
      });
    }) as typeof fetch;
    const integration = {
      customInstanceDetails: AuthService.fixedEncryption(
        JSON.stringify({
          service: 'https://bsky.social',
          identifier: 'me.test',
          password: 'p',
        })
      ),
    } as any;
    // It waits two seconds before replying.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let result: boolean | undefined;
    let failure: unknown;
    const done = new BlueskyProvider()
      .autoPlugPost(integration, 'at://did:plc:me/app.bsky.feed.post/7', {
        likesAmount: '200',
        post,
      })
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
    assert.equal(posts.length, 1);
    assert.equal(
      posts[0].reply.parent.uri,
      'at://did:plc:me/app.bsky.feed.post/7'
    );
    return posts[0].text;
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

// app.bsky.embed.images takes up to 4 pictures of up to 2,000,000 bytes each,
// app.bsky.embed.video a video of up to 300,000,000 bytes.
describe('Bluesky media limits', () => {
  const noise = (side: number) =>
    sharp({
      create: {
        width: side,
        height: side,
        channels: 3,
        background: '#808080',
        noise: { type: 'gaussian', mean: 128, sigma: 40 },
      },
    })
      .png()
      .toBuffer();

  const served = async (image: Buffer, run: () => Promise<void>) => {
    const http = getSsrfSafeAxios();
    const adapter = http.defaults.adapter;
    http.defaults.adapter = async (config) => ({
      data: image,
      status: 200,
      statusText: 'OK',
      headers: {},
      config,
    });
    try {
      await run();
    } finally {
      http.defaults.adapter = adapter;
    }
  };

  it('sends a picture of up to 2 MB as it is', async () => {
    const image = await noise(700);
    assert.ok(image.length > 1_000_000 && image.length < BLUESKY_IMAGE_MAX_BYTES);
    await served(image, async () => {
      const reduced = await reduceImageBySize('https://cdn.test/a.png');
      assert.equal(reduced.buffer.length, image.length);
    });
  });

  it('shrinks a larger one until it fits', async () => {
    const image = await noise(1100);
    assert.ok(image.length > BLUESKY_IMAGE_MAX_BYTES);
    await served(image, async () => {
      const reduced = await reduceImageBySize('https://cdn.test/a.png');
      assert.ok(reduced.buffer.length <= BLUESKY_IMAGE_MAX_BYTES);
      assert.ok(reduced.width < 1100);
    });
  });

  it('refuses a video over 300 MB, and keeps 4 pictures a post', async () => {
    const provider = new BlueskyProvider() as any;
    const video = [{ path: 'https://cdn.test/a.mp4' }];
    provider.mediaSize = async () => 300_000_001;
    assert.equal(
      await provider.checkValidity([video]),
      'Bluesky accepts videos up to 300 MB. Use a smaller file.'
    );
    provider.mediaSize = async () => 300_000_000;
    assert.equal(await provider.checkValidity([video]), true);
    // a size that cannot be read leaves it to Bluesky
    provider.mediaSize = async () => {
      throw new Error('no HEAD');
    };
    assert.equal(await provider.checkValidity([video]), true);
    const pictures = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ path: `https://cdn.test/${i}.jpg` }));
    assert.equal(await provider.checkValidity([pictures(4)]), true);
    assert.equal(
      await provider.checkValidity([pictures(5)]),
      'There can be maximum 4 pictures in a post.'
    );
  });
});
