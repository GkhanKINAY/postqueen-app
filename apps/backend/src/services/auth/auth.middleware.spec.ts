import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import { Logger } from '@nestjs/common';

// Which session and which workspace a request runs as. A workspace cookie
// (`showorg`) or an impersonation that no longer holds is refused and cleared,
// never swapped for another workspace; and the browser's own session cookie
// wins over an `auth` header a page can set.

const ENV = ['JWT_SECRET', 'NOT_SECURED', 'FRONTEND_URL', 'DATABASE_URL'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

let AuthMiddleware: any;
let AuthChecker: any;

before(async () => {
  process.env.JWT_SECRET ||= 'auth-middleware-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthMiddleware } = await import('./auth.middleware.ts'));
  ({ AuthService: AuthChecker } = await import(
    '@gitroom/helpers/auth/auth.service'
  ));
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

beforeEach(() => {
  delete process.env.NOT_SECURED;
});

const user = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  email: `${id}@example.com`,
  activated: true,
  isSuperAdmin: false,
  sessionsNotBefore: null,
  ...extra,
});

const org = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  apiKey: `key-${id}`,
  subscription: null,
  isTrailing: false,
  users: [{ disabled: false }],
  ...extra,
});

// `member` belongs to org-own (paid) and org-team; the admin to org-admin.
const users: Record<string, any> = {
  member: user('member'),
  admin: user('admin', { isSuperAdmin: true }),
};
const orgsOf: Record<string, any[]> = {
  member: [
    org('org-own', { subscription: { tier: 'PRO' } }),
    org('org-team'),
    org('org-left', { users: [{ disabled: true }] }),
  ],
  admin: [org('org-admin')],
};

const makeMiddleware = () =>
  new AuthMiddleware(
    {
      getOrgsByUserId: async (id: string) => orgsOf[id] || [],
      // The membership an impersonation names; only `uo-live` still exists.
      getUserOrg: async (id: string) =>
        id === 'uo-live'
          ? {
              user: user('member'),
              organization: {
                ...org('org-team'),
                users: [{ userId: 'member' }],
              },
            }
          : null,
      updateApiKey: async () => undefined,
    },
    {
      getUserById: async (id: string) =>
        users[id] ? { ...users[id] } : null,
      markOnline: async () => undefined,
    },
  );

const fakeResponse = () => {
  const res: any = {
    cookies: {} as Record<string, { value: string; options: any }>,
    headers: {} as Record<string, string>,
    statusCode: 200,
    sent: false,
    cookie: (name: string, value: string, options: any) => {
      res.cookies[name] = { value, options };
      return res;
    },
    header: (name: string, value: string) => {
      res.headers[name] = value;
      return res;
    },
    status: (code: number) => {
      res.statusCode = code;
      return res;
    },
    send: () => {
      res.sent = true;
      return res;
    },
  };
  return res;
};

const session = (id: string) => AuthChecker.signJWT({ id });

const run = async (req: any) => {
  const res = fakeResponse();
  let nexted = false;
  const request = { headers: {}, cookies: {}, ...req };
  await makeMiddleware().use(request, res, () => {
    nexted = true;
  });
  return { req: request, res, nexted };
};

describe('the workspace a request runs in', () => {
  it('opens the workspace the showorg cookie names', async () => {
    const { req, nexted } = await run({
      cookies: { auth: session('member'), showorg: 'org-team' },
    });
    assert.equal(nexted, true);
    assert.equal(req.org.id, 'org-team');
  });

  it('opens the paid workspace when none is chosen', async () => {
    const { req, nexted } = await run({
      cookies: { auth: session('member') },
    });
    assert.equal(nexted, true);
    assert.equal(req.org.id, 'org-own');
  });

  for (const [what, showorg] of [
    ['a workspace the person never belonged to', 'org-admin'],
    ['a workspace the person was disabled in', 'org-left'],
    ['a workspace that does not exist', 'org-gone'],
  ]) {
    it(`refuses ${what} instead of switching, and clears the cookie`, async () => {
      const { req, res, nexted } = await run({
        cookies: { auth: session('member'), showorg },
      });
      assert.equal(nexted, false);
      assert.equal(req.org, undefined);
      assert.equal(res.statusCode, 403);
      assert.equal(res.sent, true);
      assert.equal(res.headers.reload, 'true');
      assert.equal(res.cookies.showorg.value, '');
      assert.equal(res.cookies.showorg.options.expires.getTime(), 0);
      assert.equal(res.cookies.showorg.options.domain, '.example.com');
      assert.equal(res.cookies.showorg.options.httpOnly, true);
      assert.equal(res.cookies.showorg.options.secure, true);
    });
  }

  it('refuses a stale showorg header the same way', async () => {
    const { res, nexted } = await run({
      cookies: { auth: session('member') },
      headers: { showorg: 'org-admin' },
    });
    assert.equal(nexted, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers.reload, 'true');
  });

  it('reads an empty showorg header as no choice, as accepting an invite sends it', async () => {
    const { req, nexted } = await run({
      cookies: { auth: session('member') },
      headers: { showorg: '' },
    });
    assert.equal(nexted, true);
    assert.equal(req.org.id, 'org-own');
  });

  it('clears the cookie without the secure flags when cookies are not secured', async () => {
    process.env.NOT_SECURED = 'true';
    const { res } = await run({
      cookies: { auth: session('member'), showorg: 'org-admin' },
    });
    assert.equal(res.statusCode, 403);
    assert.equal(res.cookies.showorg.options.httpOnly, undefined);
    assert.equal(res.cookies.showorg.options.secure, undefined);
  });

  it('refuses a person with no workspace left', async () => {
    users.lonely = user('lonely');
    await assert.rejects(
      run({ cookies: { auth: session('lonely') } }),
      (err: any) => err?.getStatus?.() === 403,
    );
  });
});

describe('impersonation', () => {
  it('opens the membership a super admin impersonates', async () => {
    const { req, nexted } = await run({
      cookies: { auth: session('admin'), impersonate: 'uo-live' },
    });
    assert.equal(nexted, true);
    assert.equal(req.user.id, 'member');
    assert.equal(req.org.id, 'org-team');
  });

  it("refuses a membership that is gone instead of opening the admin's own workspace", async () => {
    const { req, res, nexted } = await run({
      cookies: { auth: session('admin'), impersonate: 'uo-gone' },
    });
    assert.equal(nexted, false);
    assert.equal(req.org, undefined);
    assert.equal(res.statusCode, 403);
    assert.equal(res.headers.reload, 'true');
    assert.equal(res.cookies.impersonate.value, '');
    assert.equal(res.cookies.impersonate.options.expires.getTime(), 0);
  });

  it('ignores the cookie for someone who is not a super admin', async () => {
    const { req, nexted } = await run({
      cookies: { auth: session('member'), impersonate: 'uo-gone' },
    });
    assert.equal(nexted, true);
    assert.equal(req.user.id, 'member');
  });
});

describe('which session signs the request in', () => {
  it("prefers the browser's session cookie over an auth header", async () => {
    const { req, nexted } = await run({
      cookies: { auth: session('member') },
      headers: { auth: session('admin') },
    });
    assert.equal(nexted, true);
    assert.equal(req.user.id, 'member');
  });

  it('takes the header from a client without cookies', async () => {
    const { req, nexted } = await run({
      headers: { auth: session('member') },
    });
    assert.equal(nexted, true);
    assert.equal(req.user.id, 'member');
  });

  it('refuses a session signed before the password was reset', async () => {
    users.reset = user('reset', {
      sessionsNotBefore: new Date(Date.now() + 60_000),
    });
    await assert.rejects(
      run({ cookies: { auth: session('reset') } }),
      (err: any) => err?.getStatus?.() === 403,
    );
  });
});

// Reset and activation links are signed with the same key as a session, so
// the middleware tells them apart by what they carry. The account behind every
// token below is activated, so the row alone would let each of them in.
describe('which tokens are a session', () => {
  const refused = (token: string) =>
    assert.rejects(
      run({ cookies: { auth: token } }),
      (err: any) => err?.getStatus?.() === 403,
    );

  // As `jwt()` in auth.service signs one: the row, with a one-year lifetime.
  const current = (extra: Record<string, unknown> = {}) =>
    AuthChecker.signJWT(
      { ...user('member'), ...extra },
      { expiresIn: '365d' },
    );

  it('accepts a session as sign-in issues it', async () => {
    const { req, nexted } = await run({ cookies: { auth: current() } });
    assert.equal(nexted, true);
    assert.equal(req.user.id, 'member');
  });

  it('accepts a session signed before sessions had a lifetime', async () => {
    // The row as it was signed then: no `exp`, `activated: true`.
    const { nexted } = await run({
      cookies: { auth: AuthChecker.signJWT(user('member')) },
    });
    assert.equal(nexted, true);
  });

  // `iat` and `exp` are in seconds.
  const daysAgo = (days: number) =>
    Math.floor(Date.now() / 1000) - days * 24 * 60 * 60;

  it('accepts a session with no lifetime for a year from when it was signed', async () => {
    const { nexted } = await run({
      cookies: {
        auth: AuthChecker.signJWT({ ...user('member'), iat: daysAgo(364) }),
      },
    });
    assert.equal(nexted, true);
  });

  it('refuses a session with no lifetime signed more than a year ago', async () => {
    await refused(
      AuthChecker.signJWT({ ...user('member'), iat: daysAgo(366) }),
    );
    // as cookie or header
    await assert.rejects(
      run({
        headers: {
          auth: AuthChecker.signJWT({ id: 'member', iat: daysAgo(800) }),
        },
      }),
      (err: any) => err?.getStatus?.() === 403,
    );
  });

  it('refuses a session with no lifetime and no signing time', async () => {
    await refused(
      AuthChecker.signJWT(user('member'), { noTimestamp: true }),
    );
  });

  it('holds a session that has a lifetime to that lifetime alone', async () => {
    // Signed long ago and still within its `exp`: nothing shortens it.
    const { nexted } = await run({
      cookies: {
        auth: AuthChecker.signJWT({
          ...user('member'),
          iat: daysAgo(700),
          exp: daysAgo(-1),
        }),
      },
    });
    assert.equal(nexted, true);
  });

  it('accepts a session from before accounts had an activated flag, as cookie or header', async () => {
    // Signed before 2024-06: no `activated` key at all, and no `exp`.
    const old = AuthChecker.signJWT({
      id: 'member',
      email: 'member@example.com',
    });
    const fromCookie = await run({ cookies: { auth: old } });
    assert.equal(fromCookie.nexted, true);
    assert.equal(fromCookie.req.user.id, 'member');
    const fromHeader = await run({ headers: { auth: old } });
    assert.equal(fromHeader.nexted, true);
    assert.equal(fromHeader.req.user.id, 'member');
  });

  it('accepts a session signed while the account waited on activation, once it is activated', async () => {
    // A provider sign-in can reach an account that is not activated yet. The
    // row refuses that session until the account is activated; from then on
    // it is a session like any other.
    const { nexted } = await run({
      cookies: { auth: current({ activated: false }) },
    });
    assert.equal(nexted, true);
  });

  it('refuses an activation link sent before those links carried a purpose', async () => {
    // Back then the link was the session token of the account as it was at
    // sign-up: the whole row, `activated: false`, and no expiry.
    await refused(AuthChecker.signJWT(user('member', { activated: false })));
  });

  it('refuses an activation link', async () => {
    await refused(
      AuthChecker.signJWT(
        { id: 'member', email: 'member@example.com', purpose: 'activate' },
        { expiresIn: '7d' },
      ),
    );
  });

  it('refuses a password reset link, old or new', async () => {
    const expires = new Date(Date.now() + 20 * 60_000).toISOString();
    await refused(
      AuthChecker.signJWT(
        { id: 'member', purpose: 'reset', expires },
        { expiresIn: '20m' },
      ),
    );
    await refused(AuthChecker.signJWT({ id: 'member', expires }));
  });
});

// A self-hosted install opened at another address than FRONTEND_URL has every
// change refused; the operator is told why, once a minute per address.
describe('a change refused for its origin', () => {
  const refuse = async (origin: string) => {
    await assert.rejects(
      run({
        method: 'POST',
        cookies: { auth: session('member') },
        headers: { origin },
      }),
      (err: any) => err?.getStatus?.() === 403
    );
  };

  it('is logged once a minute per origin, naming both addresses and no secret', async () => {
    const warn = mock.method(Logger, 'warn', () => undefined);
    try {
      await refuse('https://refused-a.example');
      await refuse('https://refused-a.example');
      await refuse('https://refused-b.example');
      const lines = warn.mock.calls.map((call) => String(call.arguments[0]));
      assert.equal(lines.length, 2);
      assert.match(lines[0], /origin https:\/\/refused-a\.example/);
      assert.match(lines[0], /FRONTEND_URL is https:\/\/app\.example\.com/);
      assert.match(lines[1], /origin https:\/\/refused-b\.example/);
      for (const line of lines) {
        assert.ok(!line.includes(session('member').split('.')[0]), line);
      }
    } finally {
      warn.mock.restore();
    }
  });
});
