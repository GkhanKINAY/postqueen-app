import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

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
