import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import dayjs from 'dayjs';
import { AutomationService } from './automation.service.ts';
import { AutomationRepository } from './automation.repository.ts';
import { pricing } from '../subscriptions/pricing.ts';
import { ioRedis } from '../../../redis/redis.service.ts';
import { BadBody } from '../../../integrations/social.abstract.ts';

const KEYS = [
  'AUTOMATIONS_VERIFY_TOKEN',
  'AUTOMATIONS_WEBHOOKS_ONLY',
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_SECRET_KEY',
];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const restore = () => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
};

// Every collaborator fails the test if it is reached, unless the test
// answers it.
const untouched = (name: string) =>
  new Proxy(
    {},
    {
      get: (_, key) => () => {
        throw new Error(`${name}.${String(key)} was called`);
      },
    },
  );

// Redis as the locks and the once-a-day notices use it: SET NX honoured
const stubRedis = () => {
  const store = new Map<string, string>();
  mock.method(ioRedis, 'set', async (key: string, value: string, ...args: any[]) => {
    if (args.includes('NX') && store.has(key)) {
      return null;
    }
    store.set(key, value);
    return 'OK';
  });
  mock.method(ioRedis, 'del', async (key: string) => (store.delete(key) ? 1 : 0));
};

const facebookType = {
  name: 'Facebook Page',
  identifier: 'facebook',
  actions: [
    {
      type: 'reply',
      scopes: ['pages_manage_engagement', 'pages_manage_metadata'],
      maxLength: 8000,
    },
    {
      type: 'dm',
      scopes: ['pages_messaging', 'pages_manage_metadata'],
      maxLength: 2000,
    },
  ],
};

const service = (overrides: Record<string, any> = {}) =>
  new AutomationService(
    (overrides.repository || untouched('repository')) as any,
    (overrides.manager || {
      getAllAutomations: () => [facebookType],
    }) as any,
    (overrides.integrations || untouched('integrations')) as any,
    (overrides.notifications || untouched('notifications')) as any,
    (overrides.organizations || untouched('organizations')) as any,
    (overrides.subscriptions || untouched('subscriptions')) as any,
    (overrides.temporal || untouched('temporal')) as any,
  );

describe('Comment automations: keyword matching', () => {
  const matches = (trigger: any, text: string) =>
    service().matches({ exclude: [], ...trigger }, text);

  it('matches a whole word, whatever the case', () => {
    const trigger = { match: 'word', keywords: ['link'] };
    assert.equal(matches(trigger, 'LINK please!'), true);
    assert.equal(matches(trigger, 'send the link'), true);
    assert.equal(matches(trigger, 'linkedin'), false);
    assert.equal(matches(trigger, 'şlink'), false);
  });

  it('matches anywhere, the whole comment, or any comment', () => {
    assert.equal(
      matches({ match: 'contains', keywords: ['link'] }, 'linkedin'),
      true,
    );
    assert.equal(
      matches({ match: 'exact', keywords: ['guide'] }, '  Guide '),
      true,
    );
    assert.equal(
      matches({ match: 'exact', keywords: ['guide'] }, 'the guide'),
      false,
    );
    assert.equal(matches({ match: 'any', keywords: [] }, 'anything'), true);
  });

  it('never answers a comment with an excluded word', () => {
    assert.equal(
      matches(
        { match: 'any', keywords: [], exclude: ['scam'] },
        'Is this a SCAM?',
      ),
      false,
    );
  });

  it('treats a keyword as text, not as a pattern', () => {
    assert.equal(
      matches({ match: 'word', keywords: ['c++'] }, 'I love c++'),
      true,
    );
    assert.equal(matches({ match: 'word', keywords: ['a.c'] }, 'abc'), false);
  });
});

describe('Comment automations: switched off', () => {
  beforeEach(() => {
    delete process.env.AUTOMATIONS_VERIFY_TOKEN;
    delete process.env.AUTOMATIONS_WEBHOOKS_ONLY;
  });
  afterEach(restore);

  it('offers no platform and no channel action', () => {
    const automations = service();
    assert.deepEqual(automations.getAutomationTypes(), []);
    assert.deepEqual(
      automations.channelActions({
        providerIdentifier: 'facebook',
        scopes: JSON.stringify(['pages_messaging', 'pages_manage_metadata']),
      } as any),
      [],
    );
  });

  it('never attaches a comment automation to a post', async () => {
    assert.equal(
      await service().canAttach('org', 'automation', 'facebook'),
      false,
    );
  });

  it('refuses to create one before reading anything', async () => {
    await assert.rejects(
      service().createOrUpdateAutomation('org', {} as any),
      /not available/,
    );
  });

  it('takes a webhook delivery without reading it', async () => {
    assert.deepEqual(
      await service().processWebhook('facebook', { entry: [{ id: '1' }] }),
      { received: true },
    );
    assert.equal(service().receivesWebhooks('facebook'), false);
  });

  it('subscribes no channel', async () => {
    assert.equal(await service().subscribeIntegration('org', 'channel'), false);
    assert.equal(await service().resubscribePage(), null);
  });
});

describe('Comment automations: channel permissions', () => {
  beforeEach(() => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
  });
  afterEach(restore);

  const actions = (scopes: string | null) =>
    service({
      integrations: {
        getGrantedScopes: (integration: any) =>
          integration.scopes
            ? JSON.parse(integration.scopes)
            : ['pages_show_list'],
      },
    }).channelActions({ providerIdentifier: 'facebook', scopes } as any);

  it('allows only the actions whose permissions the channel granted', () => {
    assert.deepEqual(actions(null), []);
    assert.deepEqual(
      actions(
        JSON.stringify(['pages_manage_engagement', 'pages_manage_metadata']),
      ),
      ['reply'],
    );
    assert.deepEqual(
      actions(
        JSON.stringify([
          'pages_manage_engagement',
          'pages_manage_metadata',
          'pages_messaging',
        ]),
      ),
      ['reply', 'dm'],
    );
  });
});

// Upstream 3349231e4 + 6b1c05cf6: a channel connected before its permissions
// were saved has them read from the platform, in the background and once a
// day, and written only while it still has none.
describe('Comment automations: permissions of older channels', () => {
  beforeEach(() => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    stubRedis();
  });
  afterEach(() => {
    restore();
    mock.restoreAll();
  });

  const channel = (fields: Record<string, unknown> = {}) => ({
    id: 'fb-1',
    providerIdentifier: 'facebook',
    scopes: null,
    disabled: false,
    refreshNeeded: false,
    deletedAt: null,
    token: 'page-token',
    ...fields,
  });

  const backfill = (granted: () => Promise<string[] | undefined>) => {
    const asked: string[] = [];
    const filled: unknown[][] = [];
    const automations = service({
      manager: {
        getAllAutomations: () => [facebookType],
        getSocialIntegration: (identifier: string) =>
          identifier === 'facebook'
            ? {
                grantedScopes: async (integration: any) => {
                  asked.push(integration.token);
                  return granted();
                },
              }
            : {},
      },
      integrations: {
        getIntegrationById: async (_: string, id: string) =>
          channel({ id }),
        fillScopes: async (...args: unknown[]) => {
          filled.push(args);
        },
      },
    });
    return { automations, asked, filled };
  };

  it('reads and saves them once a day for a channel that has none', async () => {
    const { automations, asked, filled } = backfill(async () => [
      'pages_manage_engagement',
      'pages_manage_metadata',
    ]);
    await automations.fillMissingScopes('org-1', [channel()] as any);
    await automations.fillMissingScopes('org-1', [channel()] as any);
    assert.deepEqual(asked, ['page-token']);
    assert.deepEqual(filled, [
      ['org-1', 'fb-1', ['pages_manage_engagement', 'pages_manage_metadata']],
    ]);
  });

  it('asks nothing for a channel that has them, is off, needs a reconnect or cannot be read', async () => {
    const { automations, asked } = backfill(async () => ['x']);
    await automations.fillMissingScopes('org-1', [
      channel({ id: 'a', scopes: '["pages_show_list"]' }),
      channel({ id: 'b', disabled: true }),
      channel({ id: 'c', refreshNeeded: true }),
      channel({ id: 'd', providerIdentifier: 'instagram-standalone' }),
    ] as any);
    assert.deepEqual(asked, []);
  });

  it('saves nothing when the platform cannot tell, and never throws', async () => {
    const empty = backfill(async () => undefined);
    await empty.automations.fillMissingScopes('org-1', [channel()] as any);
    assert.deepEqual(empty.filled, []);

    mock.restoreAll();
    stubRedis();
    const failing = backfill(async () => {
      throw new Error('Meta is down');
    });
    await failing.automations.fillMissingScopes('org-1', [channel()] as any);
    assert.deepEqual(failing.filled, []);
  });

  it('does nothing while automations are off', async () => {
    delete process.env.AUTOMATIONS_VERIFY_TOKEN;
    const { automations, asked } = backfill(async () => ['x']);
    await automations.fillMissingScopes('org-1', [channel()] as any);
    assert.deepEqual(asked, []);
  });
});

describe('Comment automations: plan and monthly runs', () => {
  beforeEach(() => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
  });
  afterEach(restore);

  const withPlan = (tier: string | null, sent = 0) => {
    const from: Date[] = [];
    const automations = service({
      organizations: {
        getOrgByIdWithSubscription: async () => ({
          subscription: tier
            ? {
                subscriptionTier: tier,
                createdAt: dayjs().subtract(40, 'day').toDate(),
              }
            : null,
        }),
      },
      subscriptions: {
        currentPeriodStart: () => dayjs().subtract(10, 'day'),
      },
      repository: {
        countSentRuns: async (_: string, start: Date) => {
          from.push(start);
          return sent;
        },
      },
    });
    return { automations, from };
  };

  it('is unlimited without billing, whatever the plan', async () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    const { automations } = withPlan(null);
    assert.equal(await automations.hasAutomationsPlan('org'), true);
    assert.equal(await automations.runsQuota('org'), Infinity);
  });

  it('counts the runs of this month against the plan', async () => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk';
    process.env.STRIPE_SECRET_KEY = 'sk';
    const free = withPlan(null);
    assert.equal(await free.automations.hasAutomationsPlan('org'), false);
    assert.equal(await free.automations.runsQuota('org'), 0);

    const pro = withPlan('PRO', 4);
    assert.equal(await pro.automations.hasAutomationsPlan('org'), true);
    assert.equal(
      await pro.automations.runsQuota('org'),
      pricing.PRO.automation_runs - 4,
    );
    // from the start of this month of the subscription
    assert.equal(
      dayjs(pro.from[0]).format('YYYY-MM-DD'),
      dayjs().subtract(10, 'day').format('YYYY-MM-DD'),
    );

    // the tier renamed since still resolves
    const agency = withPlan('AGENCY');
    assert.equal(
      await agency.automations.runsQuota('org'),
      pricing.ULTIMATE.automation_runs,
    );
  });

  it('gives every paid tier runs and the free one none', () => {
    assert.equal(pricing.FREE.automation_runs, 0);
    for (const [tier, row] of Object.entries(pricing)) {
      if (tier !== 'FREE') {
        assert.ok(row.automation_runs > 0, tier);
      }
    }
    assert.equal(
      pricing.LEGACY_ULTIMATE.automation_runs,
      pricing.ULTIMATE.automation_runs,
    );
  });
});

describe('Comment automations: sending a run', () => {
  beforeEach(() => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    delete process.env.AUTOMATIONS_WEBHOOKS_ONLY;
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    stubRedis();
  });
  afterEach(() => {
    restore();
    mock.restoreAll();
  });

  // A queued run of a reply automation (and a private message with `dm`) on
  // a channel that may send both. Records every write to the run and every
  // call to the platform, in order.
  const sending = (
    run: Record<string, unknown> = {},
    options: {
      claimed?: boolean;
      dm?: boolean;
      reply?: () => Promise<{ id: string }>;
      store?: () => Promise<unknown>;
    } = {}
  ) => {
    const steps: string[] = [];
    const writes: Record<string, unknown>[] = [];
    const notified: string[] = [];
    const automations = service({
      notifications: {
        inAppNotification: async (_: string, __: string, message: string) => {
          notified.push(message);
        },
      },
      repository: {
        getRun: async () => ({
          id: 'run-1',
          status: 'QUEUED',
          claimedAt: null,
          organizationId: 'org',
          integrationId: 'channel',
          platform: 'facebook',
          accountId: 'page',
          eventId: 'comment',
          releaseId: 'post',
          senderId: 'person',
          automation: {
            activated: true,
            deletedAt: null,
            data: JSON.stringify({
              trigger: { match: 'any', keywords: [] },
              reply: ['Thanks!'],
              ...(options.dm ? { dm: ['Here is the link'] } : {}),
            }),
          },
          ...run,
        }),
        isOptedOut: async () => 0,
        recipientIds: async () => [],
        claimRun: async () => {
          steps.push('claim');
          return options.claimed ?? true;
        },
        updateRun: async (_: string, data: Record<string, unknown>) => {
          steps.push(`write ${data.status || Object.keys(data).join(',')}`);
          writes.push(data);
          return options.store ? options.store() : { id: 'run-1' };
        },
      },
      manager: {
        getAllAutomations: () => [
          {
            ...facebookType,
            actions: facebookType.actions.map((action) => ({
              ...action,
              methodName:
                action.type === 'reply' ? 'automationReply' : 'automationDm',
            })),
          },
        ],
        getAllowedSocialsIntegrations: () => [],
        getSocialIntegration: () => ({
          automationCommentExists: async () => true,
          automationReply: async () => {
            steps.push('reply');
            return options.reply ? options.reply() : { id: 'reply-1' };
          },
          automationDm: async () => {
            steps.push('dm');
            return { id: 'message-1', recipientId: 'person-in-messages' };
          },
        }),
      },
      integrations: {
        getIntegrationById: async () => ({
          id: 'channel',
          name: 'Page',
          providerIdentifier: 'facebook',
        }),
        getGrantedScopes: () => [
          'pages_manage_engagement',
          'pages_manage_metadata',
          'pages_messaging',
        ],
      },
    });
    return { automations, steps, writes, notified };
  };

  it('claims the run before the platform is called, and records what went out after', async () => {
    const { automations, steps, writes } = sending();
    await automations.runAutomation('run-1');
    assert.deepEqual(steps, ['claim', 'reply', 'write SENT']);
    assert.deepEqual(writes, [
      { replyId: 'reply-1', status: 'SENT', reason: null },
    ]);
  });

  // A claimed run that is not SENT then always has an action whose outcome
  // is unknown: the private message here
  it('closes the run with the write of its last action', async () => {
    const { automations, steps, writes } = sending({}, { dm: true });
    await automations.runAutomation('run-1');
    assert.deepEqual(steps, ['claim', 'reply', 'write replyId', 'dm', 'write SENT']);
    assert.deepEqual(writes[1], {
      messageId: 'message-1',
      recipientId: 'person-in-messages',
      status: 'SENT',
      reason: null,
    });
  });

  // The attempt before claimed it and never recorded the outcome: it crashed,
  // timed out or lost the database after the reply may have gone out
  it('never sends a run that is claimed already, and closes it as unconfirmed', async () => {
    const { automations, steps, writes } = sending({ claimedAt: new Date() });
    await automations.runAutomation('run-1');
    assert.deepEqual(steps, ['write FAILED']);
    assert.match(String(writes[0].reason), /may have gone out/);
  });

  it('sends nothing when another attempt took the claim first', async () => {
    const { automations, steps } = sending({}, { claimed: false });
    await automations.runAutomation('run-1');
    assert.deepEqual(steps, ['claim']);
  });

  // The run keeps its claim, so the channel's queue moves on without it and
  // the next attempt closes it instead of replying again
  it('never fails the run over an outcome it could not record', async () => {
    const { automations, steps } = sending(
      {},
      {
        store: async () => {
          throw new Error('database gone');
        },
      }
    );
    // the writes are tried again a second apart
    mock.timers.enable({ apis: ['setTimeout'] });
    let settled: { failed?: unknown } | undefined;
    try {
      automations.runAutomation('run-1').then(
        () => (settled = {}),
        (failed: unknown) => (settled = { failed })
      );
      for (let waited = 0; !settled && waited < 60 * 1000; waited += 1000) {
        await new Promise((resolve) => setImmediate(resolve));
        mock.timers.tick(1000);
      }
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual(settled, {});
    assert.equal(steps.filter((step) => step === 'reply').length, 1);
  });

  it('says a reply may have gone out when the platform never answered', async () => {
    const { automations, writes, notified } = sending(
      {},
      {
        reply: async () => {
          throw new DOMException('The operation timed out.', 'TimeoutError');
        },
      }
    );
    await automations.runAutomation('run-1');
    assert.equal(writes[0].status, 'FAILED');
    assert.match(String(writes[0].reason), /may have gone out/);
    assert.match(notified[0], /may have gone out/);
  });

  // The provider's mapping is what says a send may have gone out; Meta's own
  // words for it are only "An unknown error occurred"
  it("logs the provider's explanation of a refusal, and the platform's words when it had none", async () => {
    const graph = JSON.stringify({
      error: { message: 'An unknown error occurred', code: 1 },
    });
    const explained = sending(
      {},
      {
        reply: async () => {
          throw new BadBody(
            'automation reply',
            graph,
            '',
            'Instagram had a problem on its side while sending, and the reply or message may have gone out anyway.',
          );
        },
      },
    );
    await explained.automations.runAutomation('run-1');
    assert.match(String(explained.writes[0].reason), /may have gone out anyway/);

    const unexplained = sending(
      {},
      {
        reply: async () => {
          throw new BadBody('automation reply', graph, '', 'Unmapped', true);
        },
      },
    );
    await unexplained.automations.runAutomation('run-1');
    assert.equal(unexplained.writes[0].reason, 'An unknown error occurred');
  });

  it('closes a claimed run that ran out of attempts as unconfirmed', async () => {
    const { automations, writes } = sending({ claimedAt: new Date() });
    await automations.failRun('run-1', 'The automation could not run');
    assert.match(String(writes[0].reason), /may have gone out/);

    const unclaimed = sending();
    await unclaimed.automations.failRun('run-1', 'The automation could not run');
    assert.equal(unclaimed.writes[0].reason, 'The automation could not run');
  });
});

describe('Comment automations: the automation a comment starts', () => {
  beforeEach(() => {
    process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
    delete process.env.AUTOMATIONS_WEBHOOKS_ONLY;
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    stubRedis();
  });
  afterEach(() => {
    restore();
    mock.restoreAll();
  });

  const channel = {
    id: 'channel',
    name: 'Account',
    organizationId: 'org',
    providerIdentifier: 'instagram',
  };
  const anyComment = JSON.stringify({
    trigger: { match: 'any', keywords: [] },
    reply: ['Thanks!'],
  });
  const channelWide = {
    id: 'channel-wide',
    organizationId: 'org',
    platform: 'instagram',
    channels: ['channel'],
    data: anyComment,
  };

  // The automation findAutomation picks for a comment on a post that carries
  // `own` as its automation (null: deleted)
  const found = (own: Record<string, unknown> | null) =>
    (
      service({
        repository: {
          getPostByReleaseIds: async () => ({
            id: 'post',
            organizationId: 'org',
            integrationId: 'channel',
            automationId: 'own',
            releaseId: 'media',
          }),
          getPostAutomation: async () => own,
          getChannelAutomations: async () => [channelWide],
        },
      }) as any
    ).findAutomation([channel], ['media'], 'hello', (_: string, load: any) =>
      load(),
    );

  it("runs the post's own automation first", async () => {
    const match = await found({
      id: 'own',
      organizationId: 'org',
      activated: true,
      data: anyComment,
    });
    assert.equal(match.automation.id, 'own');
  });

  it("leaves a post whose automation is switched off without one", async () => {
    assert.equal(
      await found({
        id: 'own',
        organizationId: 'org',
        activated: false,
        data: anyComment,
      }),
      undefined,
    );
  });

  it("gives a post whose automation was deleted its channel's automation", async () => {
    const match = await found(null);
    assert.equal(match.automation.id, 'channel-wide');
    assert.equal(match.post.id, 'post');
  });

  // A comment on a boosted post names the ad's own media first and the post
  // published here after it: the run belongs to that post and is confirmed
  // against the media the comment is on
  it('answers a comment on an ad as one on the post it was made from', async () => {
    const asked: string[][] = [];
    const runs: Record<string, unknown>[] = [];
    const signals: unknown[] = [];
    const instagram = {
      identifier: 'instagram',
      automationVerification: async () => true,
      automationEvents: () => [
        {
          type: 'comment',
          accountId: 'account',
          postIds: ['ad-media', 'media'],
          commentId: 'comment',
          senderId: 'person',
          text: 'hello',
        },
      ],
    };
    const automations = service({
      manager: {
        getAllAutomations: () => [],
        getSocialIntegration: () => instagram,
        isHiddenProvider: () => false,
      },
      repository: {
        getIntegrationsByInternalId: async () => [channel],
        countLiveAutomations: async () => 1,
        getPostByReleaseIds: async (_: string[], releaseIds: string[]) => {
          asked.push(releaseIds);
          return {
            id: 'post',
            organizationId: 'org',
            integrationId: 'channel',
            automationId: 'own',
            releaseId: 'media',
          };
        },
        getPostAutomation: async () => ({
          id: 'own',
          organizationId: 'org',
          activated: true,
          data: anyComment,
        }),
        countSenderRuns: async () => 0,
        hasRecentRun: async () => 0,
        createRun: async (data: Record<string, unknown>) => {
          runs.push(data);
          return 'run-1';
        },
      },
      temporal: {
        client: {
          getRawClient: () => ({
            workflow: {
              signalWithStart: async (...args: unknown[]) => {
                signals.push(args);
              },
            },
          }),
        },
      },
    });

    await automations.processWebhook('instagram', {});
    assert.deepEqual(asked, [['ad-media', 'media']]);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].postId, 'post');
    assert.equal(runs[0].releaseId, 'ad-media');
    assert.equal(signals.length, 1);
  });
});

describe('Comment automations: the run log', () => {
  // The writes a repository makes, with Prisma's models faked
  const repository = () => {
    const calls: { model: string; method: string; args: any }[] = [];
    const model = (name: string, answer: any) => ({
      model: {
        [name]: new Proxy(
          {},
          {
            get: (_, method) => async (args: any) => {
              calls.push({ model: name, method: String(method), args });
              return answer;
            },
          },
        ),
      },
    });
    const automations = new AutomationRepository(
      model('automation', { count: 1 }) as any,
      model('automationRun', { count: 1 }) as any,
      model('automationOptOut', { count: 0 }) as any,
      model('post', { count: 2 }) as any,
      model('integration', []) as any,
    );
    return { automations, calls };
  };

  it("takes a run's claim with one conditional write", async () => {
    const { automations, calls } = repository();
    assert.equal(await automations.claimRun('run-1'), true);
    assert.equal(`${calls[0].model}.${calls[0].method}`, 'automationRun.updateMany');
    assert.deepEqual(calls[0].args.where, {
      id: 'run-1',
      status: 'QUEUED',
      claimedAt: null,
    });
  });

  it("leaves a claimed run out of the channel's queue", async () => {
    const { automations, calls } = repository();
    await automations.nextRun('channel');
    assert.equal(`${calls[0].model}.${calls[0].method}`, 'automationRun.findFirst');
    assert.deepEqual(calls[0].args.where, {
      integrationId: 'channel',
      status: 'QUEUED',
      claimedAt: null,
    });
  });

  it('closes a claimed run left behind as unconfirmed, and an unclaimed one as not run', async () => {
    const { automations, calls } = repository();
    await automations.failStuckRuns();
    assert.deepEqual(
      calls.map((call) => `${call.model}.${call.method}`),
      ['automationRun.updateMany', 'automationRun.updateMany'],
    );
    assert.ok(calls[0].args.where.claimedAt.lt instanceof Date);
    assert.match(calls[0].args.data.reason, /may have gone out/);
    assert.equal(calls[1].args.where.claimedAt, null);
    assert.equal(
      calls[1].args.data.reason,
      'The automation could not run, please try again later',
    );
  });

  it('detaches a deleted automation from its posts', async () => {
    const { automations, calls } = repository();
    assert.equal(await automations.deleteAutomation('org', 'automation'), 1);
    assert.deepEqual(
      calls.map((call) => `${call.model}.${call.method}`),
      ['automation.updateMany', 'post.updateMany'],
    );
    assert.deepEqual(calls[1].args, {
      where: { organizationId: 'org', automationId: 'automation' },
      data: { automationId: null },
    });
  });
});
