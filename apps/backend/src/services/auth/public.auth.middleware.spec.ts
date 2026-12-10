import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

// The public API takes an API key or an OAuth app token (`pos_`) in the
// Authorization header, bare or after `Bearer `, the way most HTTP clients
// and API tools send a token.

const ENV = [
  'DATABASE_URL',
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_SECRET_KEY',
];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

let PublicAuthMiddleware: any;

before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  // billing off, so no subscription is needed
  delete process.env.STRIPE_PUBLISHABLE_KEY;
  delete process.env.STRIPE_SECRET_KEY;
  ({ PublicAuthMiddleware } = await import('./public.auth.middleware.ts'));
});

after(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

const API_KEY = 'org-api-key';
const OAUTH_TOKEN = 'pos_oauth-token';
// approved by someone who is no longer an admin of the workspace
const DEMOTED_TOKEN = 'pos_demoted-token';

const run = async (authorization?: string) => {
  const asked: { apiKey?: string; oauth?: string } = {};
  const middleware = new PublicAuthMiddleware(
    {
      getOrgByApiKey: async (key: string) => {
        asked.apiKey = key;
        return key === API_KEY ? { id: 'org-key', paymentId: null } : null;
      },
    },
    {
      getOAuthGrant: async (token: string) => {
        asked.oauth = token;
        if (token === DEMOTED_TOKEN) {
          return { refused: 'not_admin' };
        }
        return token === OAUTH_TOKEN
          ? {
              authorization: {
                organization: { id: 'org-oauth', paymentId: null },
                userId: 'u1',
              },
            }
          : { refused: 'invalid' };
      },
    },
  );

  const res: any = {
    statusCode: 200,
    body: undefined,
    status: (code: number) => {
      res.statusCode = code;
      return res;
    },
    json: (body: unknown) => {
      res.body = body;
      return res;
    },
  };
  const req: any = {
    headers: authorization === undefined ? {} : { authorization },
  };
  let nexted = false;
  await middleware.use(req, res, () => {
    nexted = true;
  });
  return { req, res, nexted, asked };
};

describe('public API authorization header', () => {
  it('takes a bare API key', async () => {
    const { req, nexted, asked } = await run(API_KEY);
    assert.equal(nexted, true);
    assert.equal(asked.apiKey, API_KEY);
    assert.equal(req.org.id, 'org-key');
    assert.equal(req.isOAuthApp, false);
  });

  for (const prefix of ['Bearer ', 'bearer ', 'BEARER  ']) {
    it(`takes an API key after "${prefix.trim()}"`, async () => {
      const { req, nexted, asked } = await run(`${prefix}${API_KEY}`);
      assert.equal(nexted, true);
      assert.equal(asked.apiKey, API_KEY);
      assert.equal(req.org.id, 'org-key');
      assert.equal(req.isOAuthApp, false);
    });
  }

  it('takes a bare OAuth app token', async () => {
    const { req, nexted, asked } = await run(OAUTH_TOKEN);
    assert.equal(nexted, true);
    assert.equal(asked.oauth, OAUTH_TOKEN);
    assert.equal(asked.apiKey, undefined);
    assert.equal(req.org.id, 'org-oauth');
    assert.equal(req.isOAuthApp, true);
    assert.equal(req.oauthUserId, 'u1');
  });

  it('takes an OAuth app token after "Bearer"', async () => {
    const { req, nexted, asked } = await run(`Bearer ${OAUTH_TOKEN}`);
    assert.equal(nexted, true);
    assert.equal(asked.oauth, OAUTH_TOKEN);
    assert.equal(asked.apiKey, undefined);
    assert.equal(req.org.id, 'org-oauth');
    assert.equal(req.isOAuthApp, true);
  });

  it('tells a client whose approver is no longer an admin to have an admin approve it again', async () => {
    const { res, nexted } = await run(`Bearer ${DEMOTED_TOKEN}`);
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, {
      msg: 'A workspace admin needs to approve this app again',
    });
  });

  it('answers an unknown OAuth token as invalid', async () => {
    const { res, nexted } = await run('Bearer pos_unknown');
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { msg: 'Invalid OAuth token' });
  });

  it('answers 401 with no header', async () => {
    for (const header of [undefined, '']) {
      const { res, nexted, asked } = await run(header);
      assert.equal(nexted, false);
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.body, { msg: 'No API Key found' });
      assert.deepEqual(asked, {});
    }
  });

  it('answers 401 to "Bearer" with nothing after it', async () => {
    // Over HTTP the trailing space is trimmed off the header value.
    for (const header of ['Bearer', 'Bearer ']) {
      const { res, nexted } = await run(header);
      assert.equal(nexted, false);
      assert.equal(res.statusCode, 401);
    }
  });

  it('refuses a key it does not know, with or without "Bearer"', async () => {
    for (const header of ['wrong-key', 'Bearer wrong-key']) {
      const { res, nexted } = await run(header);
      assert.equal(nexted, false);
      assert.equal(res.statusCode, 401);
      assert.deepEqual(res.body, { msg: 'Invalid API key' });
    }
  });
});
