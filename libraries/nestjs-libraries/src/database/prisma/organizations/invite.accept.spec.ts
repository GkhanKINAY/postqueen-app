import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

// An invite link joins one person, once, and only a workspace whose plan has
// team members. The real repository runs over fake Prisma models; Redis is an
// in-memory store with SET ... NX, as the real one has.

const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY', 'DATABASE_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

let OrganizationService: any;
let OrganizationRepository: any;
let ioRedis: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  ({ OrganizationService } = await import('./organization.service.ts'));
  ({ OrganizationRepository } = await import('./organization.repository.ts'));
  ({ ioRedis } = await import('../../../redis/redis.service.ts'));
});
after(() => {
  mock.restoreAll();
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

const billing = (on: boolean) => {
  for (const key of KEYS.slice(0, 2)) {
    if (on) {
      process.env[key] = `${key}-spec`;
    } else {
      delete process.env[key];
    }
  }
};

let store: Map<string, { value: string; ttl: number }>;
let members: {
  userId: string;
  organizationId: string;
  role: string;
  disabled?: boolean;
  user?: { deletedAt: Date | null };
}[];
let subscription: { subscriptionTier: string; deletedAt: Date | null } | null;
let workspace: { id: string; name: string; deletedAt: Date | null } | null;
let inviteIdWriteFails: boolean;

beforeEach(() => {
  store = new Map();
  members = [];
  subscription = { subscriptionTier: 'PRO', deletedAt: null };
  workspace = { id: 'org-1', name: 'Acme Studio', deletedAt: null };
  inviteIdWriteFails = false;
  billing(true);
  mock.restoreAll();
  mock.method(ioRedis, 'set', async (key: string, value: string, ...args: any[]) => {
    if (args.includes('NX') && store.has(key)) {
      return null;
    }
    store.set(key, { value, ttl: args[args.indexOf('EX') + 1] });
    return 'OK';
  });
  mock.method(ioRedis, 'del', async (key: string) => (store.delete(key) ? 1 : 0));
  mock.method(ioRedis, 'get', async (key: string) => store.get(key)?.value ?? null);
});

const service = () =>
  new OrganizationService(
    new OrganizationRepository(
      {
        model: {
          organization: {
            findFirst: async () => ({ subscription }),
            findUnique: async ({ where }: any) =>
              workspace?.id === where.id ? workspace : null,
          },
        },
      },
      {
        model: {
          userOrganization: {
            findFirst: async ({ where }: any) =>
              members.find(
                (m) =>
                  m.userId === where.userId &&
                  m.organizationId === where.organizationId
              ) || null,
            findUnique: async ({ where }: any) =>
              members.find(
                (m) =>
                  m.userId === where.userId_organizationId.userId &&
                  m.organizationId ===
                    where.userId_organizationId.organizationId
              ) || null,
            create: async ({ data }: any) => {
              members.push(data);
              return data;
            },
          },
        },
      },
      {
        model: {
          user: {
            // `User.inviteId` of nobody matches: only the store decides
            findFirst: async () => null,
            update: async () => {
              if (inviteIdWriteFails) {
                throw new Error('Connection terminated');
              }
            },
          },
        },
      },
      {}
    ),
    {}
  );

const link = {
  id: 'inv01',
  orgId: 'org-1',
  role: 'USER' as const,
  timeLimit: new Date(Date.now() + 3_600_000).toISOString(),
};

describe('an invite link', () => {
  it('joins the first person who accepts it', async () => {
    const added = await service().acceptInvite('user-a', link);
    assert.equal(added.organizationId, 'org-1');
    assert.deepEqual(
      members.map((m) => m.userId),
      ['user-a']
    );
  });

  it('joins nobody after that, whoever else accepts it, and says so', async () => {
    await service().acceptInvite('user-a', link);
    assert.equal(await service().acceptInvite('user-b', link), 'used');
    assert.deepEqual(
      members.map((m) => m.userId),
      ['user-a']
    );
  });

  it('is not "used" for the person who joined with it and opens it again', async () => {
    await service().acceptInvite('user-a', link);
    assert.equal(await service().acceptInvite('user-a', link), false);
    assert.equal(await service().acceptInvite('user-b', link), 'used');
  });

  it('is marked used for as long as the link lives', async () => {
    await service().acceptInvite('user-a', link);
    const [[key, { ttl }]] = [...store];
    assert.equal(key, 'invite:used:org-1:inv01');
    assert.ok(ttl > 3500 && ttl <= 3600, String(ttl));
  });

  it('is given back when the join does not happen', async () => {
    // already a member: the link still works for the person it was meant for
    members.push({ userId: 'user-a', organizationId: 'org-1', role: 'USER' });
    assert.equal(await service().acceptInvite('user-a', link), false);
    assert.equal(store.size, 0);
    const added = await service().acceptInvite('user-b', link);
    assert.equal(added.userId, 'user-b');
  });

  it('stays used when the member was added and only the later write failed', async () => {
    inviteIdWriteFails = true;
    const added = await service().acceptInvite('user-a', link);
    assert.equal(added.userId, 'user-a');
    assert.equal(store.size, 1);
    assert.equal(await service().acceptInvite('user-b', link), 'used');
  });

  it('is given back when the join fails before the member is added', async () => {
    const failing = service();
    failing['_organizationRepository'].addUserToOrg = async () => {
      throw new Error('Connection terminated');
    };
    await assert.rejects(
      failing.acceptInvite('user-a', link),
      /Connection terminated/
    );
    assert.equal(store.size, 0);
  });

  it('is two links when two workspaces happen to pick the same id', async () => {
    await service().acceptInvite('user-a', link);
    const added = await service().acceptInvite('user-b', {
      ...link,
      orgId: 'org-2',
    });
    assert.equal(added.organizationId, 'org-2');
  });
});

describe('an invite to a workspace whose plan has no team members', () => {
  for (const [what, sub] of [
    ['no subscription', null],
    ['a subscription that was removed', { subscriptionTier: 'PRO', deletedAt: new Date() }],
    ['a plan without team members', { subscriptionTier: 'CREATOR', deletedAt: null }],
  ] as const) {
    it(`adds no member with billing on and ${what}, and says why`, async () => {
      subscription = sub as any;
      assert.equal(
        await service().acceptInvite('user-a', link),
        'no_team_seats'
      );
      assert.deepEqual(members, []);
      // and does not use the link up
      assert.equal(store.size, 0);
    });
  }

  it('adds the member with billing off, where there is no plan', async () => {
    billing(false);
    subscription = null;
    const added = await service().acceptInvite('user-a', link);
    assert.equal(added.organizationId, 'org-1');
  });
});

describe('an invite link and the admin who made it', () => {
  const made = { ...link, invitedBy: 'admin-1' };
  const admin = (extra: Record<string, unknown> = {}) =>
    members.push({
      userId: 'admin-1',
      organizationId: 'org-1',
      role: 'ADMIN',
      disabled: false,
      user: { deletedAt: null },
      ...extra,
    });

  for (const role of ['ADMIN', 'SUPERADMIN']) {
    it(`joins while that person is still ${role} of the workspace`, async () => {
      admin({ role });
      const added = await service().acceptInvite('user-a', made);
      assert.equal(added.organizationId, 'org-1');
    });
  }

  for (const [what, extra] of [
    ['made a member', { role: 'USER' }],
    ['disabled', { disabled: true }],
    ['gone with their account', { user: { deletedAt: new Date() } }],
  ] as const) {
    it(`joins nobody once that person was ${what}, and does not use it up`, async () => {
      admin(extra);
      assert.equal(await service().acceptInvite('user-a', made), 'expired');
      assert.deepEqual(
        members.map((m) => m.userId),
        ['admin-1']
      );
      assert.equal(store.size, 0);
    });
  }

  it('joins nobody once that person left the workspace', async () => {
    assert.equal(await service().acceptInvite('user-a', made), 'expired');
    assert.deepEqual(members, []);
  });

  it('joins nobody with a link that names no one in that field', async () => {
    admin();
    assert.equal(
      await service().acceptInvite('user-a', { ...link, invitedBy: '' }),
      'expired'
    );
  });

  it('still joins with a link made before links named their admin', async () => {
    const added = await service().acceptInvite('user-a', link);
    assert.equal(added.organizationId, 'org-1');
  });
});

// What the app asks with before the join (InviteJoin): only for a join that
// would happen, read without using the link up; otherwise the join's own
// refusal, or false where the join has nothing to tell either.
describe('what an invite link names before the join', () => {
  const made = { ...link, invitedBy: 'admin-1' };
  const admin = (user: Record<string, unknown> = {}, extra = {}) =>
    members.push({
      userId: 'admin-1',
      organizationId: 'org-1',
      role: 'ADMIN',
      disabled: false,
      user: { deletedAt: null, email: 'ana@acme.example', ...user } as any,
      ...extra,
    });

  it('names the workspace and the admin, and does not use the link up', async () => {
    admin({ name: 'Ana Admin' });
    assert.deepEqual(await service().getInvitePreview('user-a', made), {
      organization: 'Acme Studio',
      inviter: 'Ana Admin',
    });
    assert.equal(store.size, 0);
    // the join still works afterwards
    const added = await service().acceptInvite('user-a', made);
    assert.equal(added.userId, 'user-a');
  });

  it("names a nameless admin by address on an emailed invite only", async () => {
    admin({ name: null });
    assert.deepEqual(
      await service().getInvitePreview('user-a', {
        ...made,
        email: 'member@example.com',
      }),
      { organization: 'Acme Studio', inviter: 'ana@acme.example' }
    );
    // a copied link can be passed on: no address in it
    assert.deepEqual(await service().getInvitePreview('user-a', made), {
      organization: 'Acme Studio',
    });
  });

  it('names only the workspace for a link made before links named their admin', async () => {
    assert.deepEqual(await service().getInvitePreview('user-a', link), {
      organization: 'Acme Studio',
    });
  });

  it('says used, and names nothing, once someone else joined with it', async () => {
    admin({ name: 'Ana Admin' });
    await service().acceptInvite('user-a', made);
    assert.equal(await service().getInvitePreview('user-b', made), 'used');
  });

  it('has nothing to tell the person who joined with it, or a member already there', async () => {
    admin({ name: 'Ana Admin' });
    await service().acceptInvite('user-a', made);
    assert.equal(await service().getInvitePreview('user-a', made), false);
    // a link nobody used yet, opened by someone already in the workspace
    assert.equal(
      await service().getInvitePreview('admin-1', { ...link, id: 'inv02' }),
      false
    );
  });

  it("says no_team_seats for a plan without team members, as the join does", async () => {
    admin({ name: 'Ana Admin' });
    subscription = { subscriptionTier: 'CREATOR', deletedAt: null };
    assert.equal(
      await service().getInvitePreview('user-a', made),
      'no_team_seats'
    );
  });

  it('says expired once the admin is no longer one, or the workspace is gone', async () => {
    assert.equal(await service().getInvitePreview('user-a', made), 'expired');
    admin({ name: 'Ana Admin' }, { role: 'USER' });
    assert.equal(await service().getInvitePreview('user-a', made), 'expired');
    workspace = { id: 'org-1', name: 'Gone', deletedAt: new Date() };
    assert.equal(await service().getInvitePreview('user-a', link), 'expired');
    workspace = null;
    assert.equal(await service().getInvitePreview('user-a', link), 'expired');
  });
});
