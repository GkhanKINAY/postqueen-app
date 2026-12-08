import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import dayjs from 'dayjs';
import { UsersService } from './users.service.ts';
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
