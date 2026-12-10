import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';

// A signed-in visit to an invite link (`/?org=`, which the app turns into
// POST /user/join-org once the person confirms) joins the way signing in with
// the invite does: an emailed invite joins only the account it was sent to.

// As in track.routes.spec.ts: tsx follows tsconfig's mapping of `file-type`
// and `mime` to their declarations, so the code the controller imports is
// pointed at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

const KEYS = ['DATABASE_URL', 'JWT_SECRET', 'FRONTEND_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

let UsersController: any;
let AuthService: any;
let AuthChecker: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.JWT_SECRET ||= 'invite-join-org-spec-secret';
  process.env.FRONTEND_URL = 'https://app.example.com';
  if (!canLoad) {
    return;
  }
  ({ UsersController } = await import('../../api/routes/users.controller.ts'));
  ({ AuthService } = await import('./auth.service.ts'));
  ({ AuthService: AuthChecker } = await import(
    '@gitroom/helpers/auth/auth.service'
  ));
});
after(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

const invite = (email?: string, lifetime = 86_400_000) =>
  AuthChecker.signJWT({
    ...(email ? { email } : {}),
    role: 'USER',
    orgId: 'org-invited',
    id: 'inv01',
    timeLimit: new Date(Date.now() + lifetime).toISOString(),
  });

// Every way the workspace could be joined, recorded; the real AuthService
// decides whether it is. `accepted` is what the workspace answers the join
// with: the membership, or its refusal.
const joinOrg = async (
  user: { id: string; email: string },
  org: string,
  accepted?: string | false,
  cookies: Record<string, string> = {}
) => {
  const joins: string[] = [];
  const organizations = {
    acceptInvite: async (userId: string) => {
      joins.push(userId);
      return accepted === undefined
        ? { organizationId: 'org-invited', userId }
        : accepted;
    },
    addUserToOrg: async (userId: string) => {
      joins.push(userId);
      return { organizationId: 'org-invited', userId };
    },
  };
  const authService = new AuthService({}, organizations, {}, {}, {}, {}, {}, {});
  const controller = new UsersController(
    {},
    {},
    {},
    authService,
    organizations,
    {},
    {},
    {}
  );
  let body: unknown;
  const response: any = {
    status: () => response,
    json: (value: unknown) => {
      body = value;
      return response;
    },
  };
  await controller.joinOrg(user, org, { cookies, headers: {} }, response);
  return { joins, body };
};

describe('a signed-in visit to an invite link', { skip: !canLoad }, () => {
  it('joins the account an emailed invite was sent to', async () => {
    const { joins, body } = await joinOrg(
      { id: 'user-a', email: 'Member@Example.com' },
      invite('member@example.com')
    );
    assert.deepEqual(joins, ['user-a']);
    assert.deepEqual(body, { id: 'org-invited' });
  });

  it('does not join another account with it, and says why', async () => {
    const { joins, body } = await joinOrg(
      { id: 'user-b', email: 'someone.else@example.com' },
      invite('member@example.com')
    );
    assert.deepEqual(joins, []);
    // the app tells the person to sign in with the invited address
    assert.deepEqual(body, { id: null, reason: 'other_email' });
  });

  it('joins whoever opens a copied link, which names no one', async () => {
    const { joins } = await joinOrg(
      { id: 'user-b', email: 'someone.else@example.com' },
      invite()
    );
    assert.deepEqual(joins, ['user-b']);
  });

  it('joins nothing with a link that is not an invite, or no longer one', async () => {
    for (const org of ['not-a-token', invite(undefined, -60_000)]) {
      const { joins, body } = await joinOrg(
        { id: 'user-b', email: 'someone.else@example.com' },
        org
      );
      assert.deepEqual(joins, []);
      // the app asks the person for a new invite
      assert.deepEqual(body, { id: null, reason: 'expired' });
    }
  });

  it("says why the workspace refused the join", async () => {
    for (const reason of ['used', 'no_team_seats']) {
      const { joins, body } = await joinOrg(
        { id: 'user-a', email: 'member@example.com' },
        invite('member@example.com'),
        reason
      );
      assert.deepEqual(joins, ['user-a']);
      assert.deepEqual(body, { id: null, reason });
    }
  });

  it('joins nobody while a super admin impersonates someone', async () => {
    await assert.rejects(
      joinOrg(
        { id: 'user-a', email: 'member@example.com' },
        invite(),
        undefined,
        { impersonate: 'uo-customer' }
      ),
      (err: any) => err?.getStatus?.() === 400
    );
  });

  it('gives no reason for a refusal with nothing to tell, as before', async () => {
    const { body } = await joinOrg(
      { id: 'user-a', email: 'member@example.com' },
      invite('member@example.com'),
      false
    );
    assert.deepEqual(body, { id: null });
  });
});
