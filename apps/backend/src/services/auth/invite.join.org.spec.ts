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
let OrganizationService: any;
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
  ({ OrganizationService } = await import(
    '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service'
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

const invite = (
  email?: string,
  lifetime = 86_400_000,
  invitedBy?: string
) =>
  AuthChecker.signJWT({
    ...(email ? { email } : {}),
    role: 'USER',
    orgId: 'org-invited',
    id: 'inv01',
    timeLimit: new Date(Date.now() + lifetime).toISOString(),
    ...(invitedBy !== undefined ? { invitedBy } : {}),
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

// What InviteJoin asks with (POST /user/invite-preview): the workspace and the
// admin who made the link, read through the real OrganizationService over a
// repository that holds one workspace and its members.
const preview = async (
  user: { id: string; email: string },
  org: unknown,
  rows: {
    organization?: Record<string, unknown> | null;
    members?: Record<string, Record<string, unknown>>;
  } = {}
) => {
  const repository = {
    getOrgById: async (id: string) =>
      id === 'org-invited'
        ? rows.organization === undefined
          ? { id, name: 'Acme Studio', deletedAt: null, apiKey: 'secret' }
          : rows.organization
        : null,
    getMembership: async (orgId: string, userId: string) =>
      orgId === 'org-invited' ? rows.members?.[userId] || null : null,
  };
  const organizations = new OrganizationService(repository, {});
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
  return controller.invitePreview(user, org);
};

const admin = (user: Record<string, unknown>, member = {}) => ({
  role: 'ADMIN',
  disabled: false,
  user: { id: 'admin-1', email: 'ana@acme.example', deletedAt: null, ...user },
  ...member,
});

describe('what an invite link names before the join', { skip: !canLoad }, () => {
  const someone = { id: 'user-b', email: 'someone@example.com' };

  it('names the workspace and the admin who made the link, and nothing else', async () => {
    const body = await preview(someone, invite(undefined, 86_400_000, 'admin-1'), {
      members: { 'admin-1': admin({ name: 'Ana Admin' }) },
    });
    assert.deepEqual(body, { organization: 'Acme Studio', inviter: 'Ana Admin' });
  });

  it('names a nameless admin by address on the emailed invite only, as its email does', async () => {
    const rows = { members: { 'admin-1': admin({ name: null }) } };
    const body = await preview(
      { id: 'user-a', email: 'member@example.com' },
      invite('member@example.com', 86_400_000, 'admin-1'),
      rows
    );
    assert.deepEqual(body, {
      organization: 'Acme Studio',
      inviter: 'ana@acme.example',
    });
    // a copied link can be passed on to anyone
    assert.deepEqual(
      await preview(someone, invite(undefined, 86_400_000, 'admin-1'), rows),
      { organization: 'Acme Studio' }
    );
  });

  it('names nothing and tells nothing to someone already in the workspace', async () => {
    const body = await preview(someone, invite(undefined, 86_400_000, 'admin-1'), {
      members: {
        'admin-1': admin({ name: 'Ana Admin' }),
        'user-b': { role: 'USER', disabled: false, user: {} },
      },
    });
    assert.deepEqual(body, {});
  });

  it('names only the workspace for a link made before links named their admin', async () => {
    assert.deepEqual(await preview(someone, invite()), {
      organization: 'Acme Studio',
    });
  });

  it('names nothing for an emailed invite opened by another account', async () => {
    const body = await preview(
      someone,
      invite('member@example.com', 86_400_000, 'admin-1'),
      { members: { 'admin-1': admin({ name: 'Ana Admin' }) } }
    );
    assert.deepEqual(body, { reason: 'other_email' });
  });

  it('names nothing for a link the join would call expired', async () => {
    const link = invite(undefined, 86_400_000, 'admin-1');
    for (const [org, rows] of [
      ['not-a-token', {}],
      [{ not: 'a string' }, {}],
      [invite(undefined, -60_000, 'admin-1'), {}],
      // the admin who made it is gone, disabled, a member now or deleted
      [link, { members: {} }],
      [link, { members: { 'admin-1': admin({}, { disabled: true }) } }],
      [link, { members: { 'admin-1': admin({}, { role: 'USER' }) } }],
      [link, { members: { 'admin-1': admin({ deletedAt: new Date() }) } }],
      // the workspace is gone
      [invite(), { organization: null }],
      [invite(), { organization: { name: 'Gone', deletedAt: new Date() } }],
    ] as const) {
      assert.deepEqual(await preview(someone, org, rows as any), {
        reason: 'expired',
      });
    }
  });
});
