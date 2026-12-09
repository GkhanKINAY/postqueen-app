import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import dayjs from 'dayjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { UsersService } from './users.service.ts';
import { UsersRepository } from './users.repository.ts';
import { OrganizationRepository } from '../organizations/organization.repository.ts';
import { AuthService } from '@gitroom/helpers/auth/auth.service';

// Only the repository is reached by markOnline; the other collaborators are
// never touched.
let writes: { id: string; staleBefore: Date }[];
const service = () =>
  new UsersService(
    {
      markOnline: async (id: string, staleBefore: Date) => {
        writes.push({ id, staleBefore });
      },
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

describe('UsersService.markOnline', () => {
  beforeEach(() => {
    writes = [];
  });

  it('writes when the last visit is older than five minutes', async () => {
    await service().markOnline({
      id: 'u1',
      lastOnline: dayjs().subtract(6, 'minute').toDate(),
    });
    assert.equal(writes.length, 1);
    assert.equal(writes[0].id, 'u1');
    // The write is conditional on the same cutoff, so parallel requests
    // holding the same stale value write once.
    const cutoff = dayjs().subtract(5, 'minute');
    assert.ok(Math.abs(dayjs(writes[0].staleBefore).diff(cutoff)) < 1000);
  });

  it('does not write again within five minutes', async () => {
    await service().markOnline({
      id: 'u1',
      lastOnline: dayjs().subtract(4, 'minute').toDate(),
    });
    assert.equal(writes.length, 0);
  });

  it('writes for an account that never had a visit recorded', async () => {
    // Every row held its signup time until this writer existed.
    await service().markOnline({
      id: 'u1',
      lastOnline: dayjs().subtract(40, 'day').toDate(),
    });
    assert.equal(writes.length, 1);
  });
});

type Role = 'SUPERADMIN' | 'ADMIN' | 'USER';
type Org = {
  id: string;
  subscription: object | null;
  members: { id: string; role: Role; disabled?: boolean; deleted?: boolean }[];
};

// The account being deleted is `me`. Each organization lists its members,
// disabled ones included, the way getAllUsersOrgs reads them.
let orgs: Org[];
let calls: string[];

const memberOf = (org: Org) => org.members.find((m) => m.id === 'me')!;
const organizationRepository = {
  getOrgsByUserId: async () =>
    orgs
      .filter((org) => org.members.some((m) => m.id === 'me'))
      .map((org) => ({
        id: org.id,
        subscription: org.subscription,
        users: [{ role: memberOf(org).role, disabled: false }],
      })),
  getAllUsersOrgs: async (id: string) => ({
    users: orgs
      .find((org) => org.id === id)!
      .members.map((m) => ({
        role: m.role,
        disabled: !!m.disabled,
        user: { id: m.id, deletedAt: m.deleted ? new Date() : null },
      })),
  }),
  deleteTeamMember: async (org: string, user: string) => {
    calls.push(`remove ${user} from ${org}`);
  },
  deleteOrganization: async (org: string) => {
    calls.push(`delete ${org}`);
  },
};

const deletingService = () =>
  new UsersService(
    {
      getUserById: async () => null,
      deleteAccount: async () => {
        calls.push('delete me');
      },
    } as any,
    organizationRepository as any,
    {
      deleteIntegrationsForAccount: async (org: string) => {
        calls.push(`channels of ${org}`);
      },
    } as any,
    {} as any,
    {
      changeActiveCron: async (org: string) => {
        calls.push(`autoposts of ${org}`);
      },
      revokeAccessForAccount: async (org: string) => {
        calls.push(`revoke ${org}`);
      },
    } as any
  );

describe('deleting an account', () => {
  beforeEach(() => {
    calls = [];
    orgs = [];
  });

  it('no longer refuses an owner whose organization has members', async () => {
    orgs = [
      {
        id: 'own',
        subscription: { subscriptionTier: 'PRO' },
        members: [
          { id: 'me', role: 'SUPERADMIN' },
          { id: 'teammate', role: 'USER' },
        ],
      },
    ];

    assert.deepEqual(await deletingService().getDeleteAccountInfo('me'), {
      hasSubscription: true,
      hasAdditionalMembers: true,
      sharedPlanRenews: false,
    });
    await deletingService().deleteAccount('me');
    assert.deepEqual(calls, [
      'remove teammate from own',
      'autoposts of own',
      'revoke own',
      'channels of own',
      'delete own',
      'delete me',
    ]);
  });

  it('leaves an organization that has another owner, and only leaves it', async () => {
    orgs = [
      {
        id: 'shared',
        subscription: { subscriptionTier: 'PRO' },
        members: [
          { id: 'me', role: 'SUPERADMIN' },
          { id: 'cofounder', role: 'SUPERADMIN' },
          { id: 'teammate', role: 'USER' },
        ],
      },
    ];

    assert.deepEqual(await deletingService().getOrgsToDeleteForAccount('me'), []);
    // nothing is cancelled, and the plan goes on renewing for the cofounder
    assert.deepEqual(await deletingService().getDeleteAccountInfo('me'), {
      hasSubscription: false,
      hasAdditionalMembers: false,
      sharedPlanRenews: true,
    });
    await deletingService().deleteAccount('me');
    assert.deepEqual(calls, ['remove me from shared', 'delete me']);
  });

  it('is not stopped by an owner who is disabled or deleted', async () => {
    orgs = [
      {
        id: 'own',
        subscription: { subscriptionTier: 'PRO' },
        members: [
          { id: 'me', role: 'SUPERADMIN' },
          { id: 'gone', role: 'SUPERADMIN', deleted: true },
          { id: 'off', role: 'SUPERADMIN', disabled: true },
        ],
      },
    ];

    assert.deepEqual(
      (await deletingService().getOrgsToDeleteForAccount('me')).map(
        (org) => org.id
      ),
      ['own']
    );
    assert.deepEqual(await deletingService().getDeleteAccountInfo('me'), {
      hasSubscription: true,
      hasAdditionalMembers: true,
      sharedPlanRenews: false,
    });
  });

  it('only leaves an organization where the account is a member', async () => {
    orgs = [
      {
        id: 'theirs',
        subscription: { subscriptionTier: 'PRO' },
        members: [
          { id: 'owner', role: 'SUPERADMIN' },
          { id: 'me', role: 'ADMIN' },
        ],
      },
      {
        id: 'own',
        subscription: null,
        members: [{ id: 'me', role: 'SUPERADMIN' }],
      },
    ];

    assert.deepEqual(await deletingService().getDeleteAccountInfo('me'), {
      hasSubscription: false,
      hasAdditionalMembers: false,
      sharedPlanRenews: false,
    });
    await deletingService().deleteAccount('me');
    assert.deepEqual(calls, [
      'remove me from theirs',
      'autoposts of own',
      'revoke own',
      'channels of own',
      'delete own',
      'delete me',
    ]);
  });

  it('only warns about a plan the deletion cancels', async () => {
    const own = (subscription: Record<string, unknown>) => [
      {
        id: 'own',
        subscription: { subscriptionTier: 'PRO', ...subscription },
        members: [{ id: 'me', role: 'SUPERADMIN' }],
      },
    ];
    const warns = async (subscription: Record<string, unknown>) => {
      orgs = own(subscription);
      return (await deletingService().getDeleteAccountInfo('me')).hasSubscription;
    };

    assert.equal(await warns({ provider: 'stripe' }), true);
    assert.equal(await warns({ provider: 'stripe', isLifetime: true }), false);
    assert.equal(await warns({ provider: 'manual' }), false);
    assert.equal(await warns({ provider: 'revenuecat' }), false);
    assert.equal(await warns({ provider: 'stripe', deletedAt: new Date() }), false);
  });

  it('only says a shared plan renews when it is a Stripe plan the account owns with someone', async () => {
    const shared = (subscription: Record<string, unknown>, role: Role) => [
      {
        id: 'shared',
        subscription: { subscriptionTier: 'PRO', ...subscription },
        members: [
          { id: 'me', role },
          { id: 'cofounder', role: 'SUPERADMIN' as Role },
        ],
      },
    ];
    const renews = async (subscription: Record<string, unknown>, role: Role = 'SUPERADMIN') => {
      orgs = shared(subscription, role);
      return (await deletingService().getDeleteAccountInfo('me')).sharedPlanRenews;
    };

    assert.equal(await renews({ provider: 'stripe' }), true);
    assert.equal(await renews({ provider: 'stripe', isLifetime: true }), false);
    assert.equal(await renews({ provider: 'manual' }), false);
    assert.equal(await renews({ provider: 'revenuecat' }), false);
    assert.equal(await renews({ provider: 'stripe', deletedAt: new Date() }), false);
    // already set to end at its period end, so it does not renew
    assert.equal(await renews({ provider: 'stripe', cancelAt: new Date() }), false);
    // an admin only leaves and is not asked to cancel the team's plan
    assert.equal(await renews({ provider: 'stripe' }, 'ADMIN'), false);
  });

  it('cancels the plan it deletes and says the shared one renews, together', async () => {
    orgs = [
      {
        id: 'own',
        subscription: { subscriptionTier: 'PRO' },
        members: [{ id: 'me', role: 'SUPERADMIN' }],
      },
      {
        id: 'shared',
        subscription: { subscriptionTier: 'PRO' },
        members: [
          { id: 'me', role: 'SUPERADMIN' },
          { id: 'cofounder', role: 'SUPERADMIN' },
        ],
      },
    ];

    assert.deepEqual(await deletingService().getDeleteAccountInfo('me'), {
      hasSubscription: true,
      hasAdditionalMembers: false,
      sharedPlanRenews: true,
    });
  });
});

// The review ask's rows, as getReviewAsk selects them, and every write the
// service asks of the repository.
type AskRow = {
  createdAt: Date;
  reviewAskCount: number;
  reviewAskedAt: Date | null;
  reviewClickedAt: Date | null;
  reviewOptOutAt: Date | null;
  reviewBannerClosedAt: Date | null;
};
let askRow: AskRow | null;
let askWrites: unknown[][];
let askReads: number;
let claimWins: boolean;

const daysAgo = (days: number) => dayjs().subtract(days, 'day').toDate();
const asker = () =>
  new UsersService(
    {
      getReviewAsk: async () => {
        askReads++;
        return askRow;
      },
      claimReviewAsk: async (...args: unknown[]) => {
        askWrites.push(['claim', ...args]);
        return claimWins;
      },
      setReviewAsk: async (...args: unknown[]) => {
        askWrites.push(['set', ...args]);
      },
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

const ASK_ENV = ['REVIEW_ASK_URL', 'JWT_SECRET', 'FRONTEND_URL'] as const;
const askEnv = Object.fromEntries(
  ASK_ENV.map((key) => [key, process.env[key]])
);
const restoreAskEnv = () => {
  for (const key of ASK_ENV) {
    if (askEnv[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = askEnv[key];
    }
  }
};

const linkOf = (url: string) => {
  const link = new URL(url);
  return {
    action: link.pathname.split('/').pop()!,
    body: {
      user: link.searchParams.get('user')!,
      sig: link.searchParams.get('sig')!,
    },
  };
};

describe('the review ask', () => {
  beforeEach(() => {
    restoreAskEnv();
    process.env.REVIEW_ASK_URL =
      'https://www.trustpilot.com/review/example.com';
    process.env.JWT_SECRET = 'review-ask-test-secret';
    process.env.FRONTEND_URL = 'https://app.example.com';
    askRow = {
      createdAt: daysAgo(31),
      reviewAskCount: 0,
      reviewAskedAt: null,
      reviewClickedAt: null,
      reviewOptOutAt: null,
      reviewBannerClosedAt: null,
    };
    askWrites = [];
    askReads = 0;
    claimWins = true;
  });
  afterEach(restoreAskEnv);

  // The 404 the public route answers with.
  const notFound = (err: any) => err?.getStatus?.() === 404;

  for (const [name, value] of [
    ['unset', undefined],
    ['empty', ''],
    ['not https', 'http://www.trustpilot.com/review/example.com'],
    ['not a URL', 'trustpilot'],
  ] as const) {
    it(`is off everywhere with REVIEW_ASK_URL ${name}`, async () => {
      // A link signed while the ask was on.
      const signed = (await asker().claimReviewAskEmail('u1')) as any;
      askWrites = [];
      askReads = 0;
      if (value === undefined) {
        delete process.env.REVIEW_ASK_URL;
      } else {
        process.env.REVIEW_ASK_URL = value;
      }
      const service = asker();

      assert.deepEqual(await service.getReviewAsk('u1'), { show: false });
      assert.equal(await service.claimReviewAskEmail('u1'), null);
      await service.setReviewAsk('u1', { action: 'review' });
      const { action, body } = linkOf(signed.link.url);
      await assert.rejects(service.reviewAskLinkOpened(action, body), notFound);
      await assert.rejects(
        service.reviewAskLinkOpened('stop', linkOf(signed.stop.url).body),
        notFound
      );
      assert.equal(askReads, 0);
      assert.deepEqual(askWrites, []);
    });
  }

  it('waits 30 days after sign-up, in the app and in email', async () => {
    askRow!.createdAt = daysAgo(29);
    assert.deepEqual(await asker().getReviewAsk('u1'), { show: false });
    assert.equal(await asker().claimReviewAskEmail('u1'), null);
    assert.deepEqual(askWrites, []);
  });

  it('shows the banner after that, naming the site of the URL', async () => {
    assert.deepEqual(await asker().getReviewAsk('u1'), {
      show: true,
      url: 'https://www.trustpilot.com/review/example.com',
      platform: 'Trustpilot',
    });
  });

  it('asks by email, recording the ask against the value it read', async () => {
    const block = (await asker().claimReviewAskEmail('u1')) as any;
    assert.deepEqual(askWrites, [['claim', 'u1', null, 1]]);
    assert.equal(block.type, 'ask');
    assert.equal(block.link.label, 'Review us on Trustpilot');
    assert.match(block.text, /on Trustpilot\./);
    assert.match(
      block.link.url,
      /^https:\/\/app\.example\.com\/review-ask\/review\?user=u1&sig=[\w-]+$/
    );
    assert.match(
      block.stop.url,
      /^https:\/\/app\.example\.com\/review-ask\/stop\?user=u1&sig=[\w-]+$/
    );
    assert.notEqual(
      linkOf(block.link.url).body.sig,
      linkOf(block.stop.url).body.sig
    );
  });

  it('names the review sites it knows by their host', async () => {
    for (const [url, site] of [
      ['https://www.trustpilot.com/evaluate/example.com', 'Trustpilot'],
      ['https://uk.trustpilot.com/review/example.com', 'Trustpilot'],
      ['https://www.g2.com/products/example/reviews', 'G2'],
      ['https://www.capterra.co.uk/p/1/example', 'Capterra'],
      ['https://www.producthunt.com/products/example', 'Product Hunt'],
    ]) {
      process.env.REVIEW_ASK_URL = url;
      assert.equal(((await asker().getReviewAsk('u1')) as any).platform, site);
    }
  });

  it('names no site for a host it does not know', async () => {
    process.env.REVIEW_ASK_URL = 'https://reviews.example.org/postqueen';
    const block = (await asker().claimReviewAskEmail('u1')) as any;
    assert.equal(block.link.label, 'Write a review');
    assert.doesNotMatch(block.text, / on /);
    assert.equal(((await asker().getReviewAsk('u1')) as any).platform, null);
  });

  it('asks at most every 30 days', async () => {
    askRow!.reviewAskCount = 1;
    askRow!.reviewAskedAt = daysAgo(29);
    assert.equal(await asker().claimReviewAskEmail('u1'), null);

    askRow!.reviewAskedAt = daysAgo(31);
    assert.ok(await asker().claimReviewAskEmail('u1'));
    assert.deepEqual(askWrites, [['claim', 'u1', askRow!.reviewAskedAt, 2]]);
  });

  it('asks 3 times a year, and starts counting again a year after the last', async () => {
    askRow!.reviewAskCount = 3;
    askRow!.reviewAskedAt = daysAgo(200);
    assert.equal(await asker().claimReviewAskEmail('u1'), null);

    askRow!.reviewAskedAt = dayjs()
      .subtract(1, 'year')
      .subtract(1, 'day')
      .toDate();
    assert.ok(await asker().claimReviewAskEmail('u1'));
    assert.deepEqual(askWrites, [['claim', 'u1', askRow!.reviewAskedAt, 1]]);
  });

  it('stops for good once clicked through or stopped', async () => {
    for (const field of ['reviewClickedAt', 'reviewOptOutAt'] as const) {
      askRow = { ...askRow!, reviewClickedAt: null, reviewOptOutAt: null };
      askRow[field] = daysAgo(400);
      assert.deepEqual(await asker().getReviewAsk('u1'), { show: false });
      assert.equal(await asker().claimReviewAskEmail('u1'), null);
    }
    assert.deepEqual(askWrites, []);
  });

  it('ends only the banner when it is closed', async () => {
    askRow!.reviewBannerClosedAt = daysAgo(1);
    assert.deepEqual(await asker().getReviewAsk('u1'), { show: false });
    assert.ok(await asker().claimReviewAskEmail('u1'));
  });

  it('leaves the ask to the digest that claimed it first', async () => {
    claimWins = false;
    assert.equal(await asker().claimReviewAskEmail('u1'), null);
  });

  it('never throws out of the digest', async () => {
    const service = new UsersService(
      {
        getReviewAsk: async () => {
          throw new Error('database down');
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    assert.equal(await service.claimReviewAskEmail('u1'), null);
  });

  it('records each banner button in its own field', async () => {
    for (const action of ['review', 'stop', 'close'] as const) {
      await asker().setReviewAsk('u1', { action });
    }
    assert.deepEqual(askWrites, [
      ['set', 'u1', 'reviewClickedAt'],
      ['set', 'u1', 'reviewOptOutAt'],
      ['set', 'u1', 'reviewBannerClosedAt'],
    ]);
  });

  it('records the click of the email link, then sends to the review page', async () => {
    const block = (await asker().claimReviewAskEmail('u1')) as any;
    askWrites = [];
    const { action, body } = linkOf(block.link.url);
    assert.deepEqual(await asker().reviewAskLinkOpened(action, body), {
      url: 'https://www.trustpilot.com/review/example.com',
    });
    assert.deepEqual(askWrites, [['set', 'u1', 'reviewClickedAt']]);
  });

  it('records "Don’t ask me again" from the email link', async () => {
    const block = (await asker().claimReviewAskEmail('u1')) as any;
    askWrites = [];
    const { action, body } = linkOf(block.stop.url);
    assert.deepEqual(await asker().reviewAskLinkOpened(action, body), {
      done: true,
    });
    assert.deepEqual(askWrites, [['set', 'u1', 'reviewOptOutAt']]);
  });

  it('records nothing for a link that does not check out', async () => {
    const block = (await asker().claimReviewAskEmail('u1')) as any;
    askWrites = [];
    const review = linkOf(block.link.url).body;
    const stop = linkOf(block.stop.url).body;
    const forged = [
      // another user's id under u1's signature
      { action: 'stop', body: { ...stop, user: 'u2' } },
      // the review link's signature on the stop action
      { action: 'stop', body: { ...stop, sig: review.sig } },
      { action: 'stop', body: { ...stop, sig: '' } },
      // a session token, signed with the same secret
      {
        action: 'stop',
        body: { user: 'u1', sig: AuthService.signJWT({ id: 'u1' }) },
      },
    ];
    for (const { action, body } of forged) {
      assert.deepEqual(await asker().reviewAskLinkOpened(action, body), {
        done: false,
      });
    }
    // The review page is public anyway; a bad link still goes there.
    assert.deepEqual(
      await asker().reviewAskLinkOpened('review', { ...review, user: 'u2' }),
      { url: 'https://www.trustpilot.com/review/example.com' }
    );
    await assert.rejects(
      asker().reviewAskLinkOpened('close', review),
      notFound
    );
    assert.deepEqual(askWrites, []);
  });

  it('does not accept links signed under another JWT_SECRET', async () => {
    const block = (await asker().claimReviewAskEmail('u1')) as any;
    askWrites = [];
    process.env.JWT_SECRET = 'rotated';
    const { action, body } = linkOf(block.stop.url);
    assert.deepEqual(await asker().reviewAskLinkOpened(action, body), {
      done: false,
    });
    assert.deepEqual(askWrites, []);
  });
});

describe('UsersService.proveEmail', () => {
  // The repository's side, recorded; the whole sign-in is run in
  // apps/backend/src/services/auth/inbox.proof.spec.ts.
  const proving = (claimed: boolean) => {
    const calls: string[] = [];
    const sent: { to: string; subject: string; html: string }[] = [];
    const service = new UsersService(
      {
        getIdentities: async () => [
          { provider: 'GITHUB', providerAccountId: 'gh-1' },
        ],
        markEmailVerified: async (id: string) => {
          calls.push(`mark ${id}`);
        },
        claimUnprovenEmail: async (id: string, name: string, rows: any[]) => {
          calls.push(`claim ${id} ${name} ${rows.map((r) => r.provider)}`);
          return claimed;
        },
        activateUser: async (id: string) => {
          calls.push(`activate ${id}`);
        },
      } as any,
      {} as any,
      {} as any,
      {
        sendEmail: async (to: string, subject: string, html: string) => {
          sent.push({ to, subject, html });
        },
      } as any,
      {} as any
    );
    return { service, calls, sent };
  };
  const unproven = () => ({
    id: 'u1',
    email: 'person@example.com',
    providerName: 'LOCAL' as const,
    password: '',
    providerId: '',
    appleProviderId: null,
    activated: true,
    emailVerifiedAt: null,
  });

  it('tells the inbox when only linked sign-ins were removed', async () => {
    const { service, calls, sent } = proving(true);
    const user = await service.proveEmail(unproven(), 'GOOGLE');
    assert.deepEqual(calls, ['claim u1 LOCAL GITHUB']);
    assert.deepEqual(
      sent.map(({ to, subject }) => [to, subject]),
      [['person@example.com', 'Your old PostQueen sign-in methods were removed']]
    );
    assert.match(sent[0].html, /the other sign-in methods linked to it/);
    assert.ok(user.emailVerifiedAt instanceof Date);
  });

  it('sends nothing when another sign-in claimed it a moment before', async () => {
    const { service, sent } = proving(false);
    const user = await service.proveEmail(unproven(), 'code');
    assert.deepEqual(sent, []);
    assert.ok(user.emailVerifiedAt instanceof Date);
  });

  it('opens a proven account still waiting on activation, and changes nothing else', async () => {
    const { service, calls, sent } = proving(true);
    const user = await service.proveEmail(
      { ...unproven(), activated: false, emailVerifiedAt: new Date() },
      'code'
    );
    assert.deepEqual(calls, ['activate u1']);
    assert.deepEqual(sent, []);
    assert.equal(user.activated, true);
  });
});

describe('the emailVerifiedAt column', () => {
  // Run against Postgres when it was written: a row that exists, or is made
  // later without the field, is proven; one written null is not. Here the
  // text is held to what that run showed.
  const read = (rel: string) =>
    readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  const schema = read('../schema.prisma');
  const migration = readFileSync(
    fileURLToPath(
      new URL(
        '../migrations/20261209170000_user_email_verified_at/migration.sql',
        import.meta.url
      )
    ),
    'utf8'
  );

  it('is proven unless written otherwise, by migration and by db push alike', () => {
    // Every row that exists when the column is added gets the default, so
    // nothing changes for anyone who has an account, whichever way the
    // install applies the schema.
    assert.match(schema, /emailVerifiedAt\s+DateTime\?\s+@default\(now\(\)\)/);
    assert.match(
      migration,
      /ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP\(3\) DEFAULT CURRENT_TIMESTAMP;/
    );
    assert.doesNotMatch(migration, /NOT NULL/);
  });

  it('marks a row an earlier column left empty as proven since it was made', () => {
    const backfill = migration.slice(migration.indexOf('UPDATE'));
    assert.match(
      backfill,
      /^UPDATE "User"\s+SET "emailVerifiedAt" = "createdAt"\s+WHERE "emailVerifiedAt" IS NULL;\s*$/
    );
  });

  it('starts null only on an email+password sign-up', async () => {
    const written = async (body: Record<string, unknown>) => {
      const writes: any[] = [];
      await new OrganizationRepository(
        {
          model: {
            organization: {
              create: async (args: any) => {
                writes.push(args);
                return { id: 'org-1', users: [] };
              },
            },
          },
        } as any,
        {} as any,
        {} as any,
        {} as any
      ).createOrgAndUser(
        { company: 'Acme', datafast_visitor_id: '', ...body } as any,
        true,
        false,
        '203.0.113.7',
        'spec'
      );
      return writes[0].data.users.create.user.create;
    };

    const passwordSignUp = await written({
      email: 'new@example.com',
      password: 'correct horse battery',
      provider: 'LOCAL',
    });
    assert.ok('emailVerifiedAt' in passwordSignUp);
    assert.equal(passwordSignUp.emailVerifiedAt, null);

    // A code made it, or a provider's verified address: the default.
    for (const body of [
      { email: 'new@example.com', password: '', provider: 'LOCAL' },
      { email: 'new@example.com', password: '', provider: 'GOOGLE', providerId: 'g-1' },
    ]) {
      assert.equal('emailVerifiedAt' in (await written(body)), false);
    }
  });
});

describe('where the address goes, its proof goes', () => {
  const capturing = (rows: Record<string, any>) => {
    const updates: any[] = [];
    const model = {
      user: {
        findUnique: async ({ where }: any) => rows[where.id],
        update: async (args: any) => {
          updates.push(args);
          return args;
        },
      },
      $transaction: async (writes: unknown[]) => Promise.all(writes),
    };
    return {
      updates,
      repository: new UsersRepository(
        { model } as any,
        { model } as any,
        { model } as any
      ),
    };
  };

  it('a confirmed email change proves the new address', async () => {
    const { repository, updates } = capturing({});
    await repository.updateEmail('u1', 'new@example.com');
    assert.equal(updates[0].data.email, 'new@example.com');
    assert.ok(updates[0].data.emailVerifiedAt instanceof Date);
  });

  it('switching credentials moves each proof with its address', async () => {
    const proven = new Date('2026-01-01T00:00:00Z');
    const { repository, updates } = capturing({
      a: { id: 'a', email: 'a@example.com', emailVerifiedAt: proven },
      b: { id: 'b', email: 'b@example.com', emailVerifiedAt: null },
    });
    await repository.switchUserCredentials('a', 'b');
    const final = (id: string) =>
      updates.filter((u) => u.where.id === id).at(-1).data;
    assert.equal(final('a').email, 'b@example.com');
    assert.equal(final('a').emailVerifiedAt, null);
    assert.equal(final('b').email, 'a@example.com');
    assert.equal(final('b').emailVerifiedAt, proven);
  });
});

describe('setting a first password from the emailed link', () => {
  const previous = process.env.JWT_SECRET;
  beforeEach(() => {
    process.env.JWT_SECRET = 'set-password-test-secret';
  });
  afterEach(() => {
    if (previous === undefined) {
      delete process.env.JWT_SECRET;
    } else {
      process.env.JWT_SECRET = previous;
    }
  });

  it('proves the inbox the link went to', async () => {
    const calls: string[] = [];
    const service = new UsersService(
      {
        getUserById: async () => ({ id: 'u1', password: '' }),
        updatePassword: async (id: string) => {
          calls.push(`password ${id}`);
        },
        markEmailVerified: async (id: string) => {
          calls.push(`proven ${id}`);
        },
      } as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any
    );
    const token = AuthService.signJWT(
      {
        id: 'u1',
        purpose: 'set_password',
        expires: dayjs().add(20, 'minutes').format('YYYY-MM-DD HH:mm:ss'),
      },
      { expiresIn: '20m' }
    );
    assert.deepEqual(
      await service.changePassword(
        'u1',
        { password: 'a new password', token } as any,
        false
      ),
      { changed: true }
    );
    assert.deepEqual(calls, ['password u1', 'proven u1']);
  });
});
