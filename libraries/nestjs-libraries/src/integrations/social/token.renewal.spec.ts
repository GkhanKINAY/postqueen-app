import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it, type TestContext } from 'node:test';
import { google } from 'googleapis';
import { BadBody, RefreshUnavailable } from '../social.abstract.ts';
import { DiscordProvider } from './discord.provider.ts';
import { GmbProvider } from './gmb.provider.ts';
import { InstagramStandaloneProvider } from './instagram.standalone.provider.ts';
import { KickProvider } from './kick.provider.ts';
import { LinkedinPageProvider } from './linkedin.page.provider.ts';
import { LinkedinProvider } from './linkedin.provider.ts';
import { PinterestProvider } from './pinterest.provider.ts';
import { ThreadsProvider } from './threads.provider.ts';
import { TiktokBusinessProvider } from './tiktok.business.provider.ts';
import { TiktokProvider } from './tiktok.provider.ts';
import { TumblrProvider } from './tumblr.provider.ts';
import { TwitchProvider } from './twitch.provider.ts';
import { VkProvider } from './vk.provider.ts';
import { WhopProvider } from './whop.provider.ts';
import { YoutubeProvider } from './youtube.provider.ts';

// A renewal the network did not answer (no answer, a rate limit, a server
// error, a gateway's page in front of a success) is RefreshUnavailable, which
// flags nothing: a TikTok channel was flagged and its person emailed to
// reconnect over one. A refusal still flags the channel, as before: every
// provider here throws it as a BadBody with the network's reason. A read
// after a renewal that worked never throws its new tokens away.

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const issued = {
  access_token: 'access-new',
  refresh_token: 'refresh-new',
  expires_in: 3600,
};

type Renewing = {
  name: string;
  make: () => { refreshToken(refresh: string): Promise<any> };
  // a part of the token request's address, and of no other request
  token: string;
  ok?: unknown;
  refusal?: Response;
  input?: string;
  renewed?: string;
};

const renewing: Renewing[] = [
  { name: 'Discord', make: () => new DiscordProvider(), token: '/oauth2/token' },
  { name: 'Kick', make: () => new KickProvider(), token: 'id.kick.com/oauth/token' },
  {
    name: 'LinkedIn',
    make: () => new LinkedinProvider(),
    token: '/oauth/v2/accessToken',
  },
  {
    name: 'LinkedIn Page',
    make: () => new LinkedinPageProvider(),
    token: '/oauth/v2/accessToken',
  },
  { name: 'Pinterest', make: () => new PinterestProvider(), token: '/oauth/token' },
  {
    name: 'Threads',
    make: () => new ThreadsProvider(),
    token: '/refresh_access_token',
    renewed: 'access-new',
    refusal: json(
      { error: { message: 'Error validating access token', code: 190 } },
      400
    ),
  },
  {
    name: 'Instagram (standalone)',
    make: () => new InstagramStandaloneProvider(),
    token: '/refresh_access_token',
    renewed: 'access-new',
    refusal: json(
      { error: { message: 'Error validating access token', code: 190 } },
      400
    ),
  },
  { name: 'TikTok', make: () => new TiktokProvider(), token: '/oauth/token/' },
  {
    name: 'TikTok Business',
    make: () => new TiktokBusinessProvider(),
    token: '/oauth2/refresh_token/',
    ok: {
      code: 0,
      data: { ...issued, open_id: 'open-1' },
    },
    // its refusals come as HTTP 200 with a code
    refusal: json({ code: 40105, message: 'Access token is invalid' }),
  },
  { name: 'Tumblr', make: () => new TumblrProvider(), token: '/oauth2/token' },
  {
    name: 'Twitch',
    make: () => new TwitchProvider(),
    token: 'id.twitch.tv/oauth2/token',
    refusal: json(
      { error: 'Bad Request', status: 400, message: 'Invalid refresh token' },
      400
    ),
  },
  {
    name: 'VK',
    make: () => new VkProvider(),
    token: '/oauth2/auth',
    input: 'refresh-old&&&&device-1',
    renewed: 'refresh-new&&&&device-1',
  },
  { name: 'Whop', make: () => new WhopProvider(), token: '/oauth/token' },
];

// The token request answers `answer`; every other request (the reads after
// it) fails with no answer, as a profile read can.
const renew = (
  t: TestContext,
  provider: Renewing,
  answer: () => Response | Promise<Response>
) => {
  t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
    if (String(url).includes(provider.token)) {
      return answer();
    }
    throw new TypeError('fetch failed');
  });
  return provider.make().refreshToken(provider.input || 'refresh-old');
};

const notAnswered = (err: unknown) => err instanceof RefreshUnavailable;

// What refreshProcess flags: the provider's own refusal, never a TypeError
// on the way to it
const flags = (renewal: Promise<any>) =>
  assert.rejects(renewal, (err) => err instanceof BadBody);

describe('a token renewal the network did not answer flags nothing', () => {
  for (const provider of renewing) {
    it(`${provider.name}: a server error, named by the network's code`, async (t) => {
      await assert.rejects(
        renew(t, provider, () =>
          json({ error: 'temporarily_unavailable', message: 'Service unavailable' }, 503)
        ),
        (err: any) =>
          notAnswered(err) && /503 temporarily_unavailable/.test(err.message)
      );
    });

    // Nothing to renew with until a reconnect: a refusal, sent nowhere
    it(`${provider.name}: no stored refresh token flags the channel without asking`, async (t) => {
      const calls: string[] = [];
      t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
        calls.push(String(url));
        return json(provider.ok || issued);
      });
      await flags(provider.make().refreshToken(''));
      assert.deepEqual(calls, []);
    });

    it(`${provider.name}: a rate limit`, async (t) => {
      await assert.rejects(
        renew(t, provider, () => json({ message: 'Too many requests' }, 429)),
        notAnswered
      );
    });

    it(`${provider.name}: no answer at all`, async (t) => {
      await assert.rejects(
        renew(t, provider, () => {
          throw new TypeError('fetch failed');
        }),
        notAnswered
      );
    });

    it(`${provider.name}: a gateway's error page, or any answer that is not JSON`, async (t) => {
      for (const status of [502, 200]) {
        await assert.rejects(
          renew(
            t,
            provider,
            () =>
              new Response('<html><body>Bad Gateway</body></html>', {
                status,
                headers: { 'content-type': 'text/html' },
              })
          ),
          notAnswered
        );
      }
    });

    it(`${provider.name}: a refusal still flags the channel`, async (t) => {
      await flags(
        renew(
          t,
          provider,
          () =>
            provider.refusal?.clone() ||
            json(
              {
                error: 'invalid_grant',
                error_description: 'The refresh token is invalid or expired',
              },
              400
            )
        )
      );
    });

    // a token endpoint's own refusal page is still a refusal
    it(`${provider.name}: a refusal that is not JSON still flags the channel`, async (t) => {
      await flags(
        renew(
          t,
          provider,
          () => new Response('Unauthorized', { status: 401 })
        )
      );
    });

    it(`${provider.name}: keeps the new tokens when the read after the renewal fails`, async (t) => {
      const details = await renew(t, provider, () =>
        json(provider.ok || issued)
      );
      assert.equal(details.accessToken, 'access-new');
      assert.equal(details.refreshToken, provider.renewed || 'refresh-new');
    });
  }

  // Graph answers a rate limit or a passing problem with a 400 or a 403
  for (const name of ['Threads', 'Instagram (standalone)']) {
    for (const [status, error] of [
      [400, { message: 'Application request limit reached', code: 4 }],
      [400, { message: 'User request limit reached', code: 17 }],
      [403, { message: 'Page request limit reached', code: 32 }],
      [400, { message: 'Calls to this api have exceeded the rate limit', code: 613 }],
      [400, { message: 'An unexpected error has occurred', code: 2, is_transient: true }],
    ] as const) {
      it(`${name}: Graph code ${error.code}${'is_transient' in error ? ' (transient)' : ''} flags nothing`, async (t) => {
        await assert.rejects(
          renew(t, renewing.find((p) => p.name === name)!, () => json({ error }, status)),
          notAnswered
        );
      });
    }
  }

  // TikTok Business says a rate limit or an outage with HTTP 200 and a code
  for (const code of [40016, 40100, 40133, 50000, 50002, 60001]) {
    it(`TikTok Business: code ${code} flags nothing`, async (t) => {
      await assert.rejects(
        renew(t, renewing.find((p) => p.name === 'TikTok Business')!, () =>
          json({ code, message: 'busy' })
        ),
        notAnswered
      );
    });
  }
});

// Google's client renews through gaxios: only invalid_grant (a revoked or
// expired refresh token, or a Workspace session policy's invalid_rapt) says
// the token is gone.
describe('a Google token renewal flags only invalid_grant', () => {
  const googleProviders = [
    ['YouTube', () => new YoutubeProvider()],
    ['Google Business Profile', () => new GmbProvider()],
  ] as const;

  let userinfoReads = 0;
  const withGoogle = async (
    refresh: () => Promise<unknown>,
    run: () => Promise<void>
  ) => {
    const proto = (google.auth.OAuth2 as any).prototype;
    const realRefresh = proto.refreshAccessToken;
    const realOauth2 = google.oauth2;
    proto.refreshAccessToken = refresh;
    userinfoReads = 0;
    // the userinfo read after the renewal never reaches Google here
    (google as any).oauth2 = () => ({
      userinfo: {
        get: async () => {
          userinfoReads++;
          throw new TypeError('fetch failed');
        },
      },
    });
    try {
      await run();
    } finally {
      proto.refreshAccessToken = realRefresh;
      (google as any).oauth2 = realOauth2;
    }
  };

  const gaxiosError = (status: number, data: object) =>
    Object.assign(new Error(`Request failed with status code ${status}`), {
      response: { status, data },
    });

  for (const [name, make] of googleProviders) {
    it(`${name}: a server error, a rate limit, no answer or another error flags nothing`, async () => {
      for (const failure of [
        gaxiosError(503, { error: 'backendError' }),
        gaxiosError(429, { error: 'rate_limit_exceeded' }),
        gaxiosError(400, { error: 'invalid_request' }),
        new TypeError('fetch failed'),
      ]) {
        await withGoogle(
          async () => {
            throw failure;
          },
          async () => {
            await assert.rejects(make().refreshToken('refresh-old'), notAnswered);
          }
        );
      }
    });

    it(`${name}: no stored refresh token flags the channel without asking Google`, async () => {
      let asked = 0;
      await withGoogle(
        async () => {
          asked++;
          throw new Error('No refresh token is set.');
        },
        async () => {
          await assert.rejects(make().refreshToken(''), (err) => err instanceof BadBody);
        }
      );
      assert.equal(asked, 0);
    });

    it(`${name}: names Google's error code when it did not renew`, async () => {
      await withGoogle(
        async () => {
          throw gaxiosError(400, { error: 'invalid_client' });
        },
        async () => {
          await assert.rejects(
            make().refreshToken('refresh-old'),
            (err: any) => notAnswered(err) && /400 invalid_client/.test(err.message)
          );
        }
      );
    });

    it(`${name}: invalid_grant is passed on as Google said it, and flags`, async () => {
      for (const data of [
        { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
        { error: 'invalid_grant', error_subtype: 'invalid_rapt' },
      ]) {
        const refused = gaxiosError(400, data);
        await withGoogle(
          async () => {
            throw refused;
          },
          async () => {
            await assert.rejects(make().refreshToken('refresh-old'), (err) => err === refused);
          }
        );
      }
    });

    it(`${name}: keeps the new token when the userinfo read after it fails`, async () => {
      await withGoogle(
        async () => ({
          credentials: {
            access_token: 'access-new',
            expiry_date: Date.now() + 3600 * 1000,
          },
        }),
        async () => {
          const details = await make().refreshToken('refresh-old');
          assert.equal(details.accessToken, 'access-new');
          assert.equal(details.refreshToken, 'refresh-old');
          assert.equal(details.id, '');
          assert.equal(userinfoReads, 1);
        }
      );
    });
  }
});
