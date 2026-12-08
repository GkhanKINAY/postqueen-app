import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import dayjs from 'dayjs';
import { AutomationService } from './automation.service.ts';
import { pricing } from '../subscriptions/pricing.ts';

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
    untouched('notifications') as any,
    (overrides.organizations || untouched('organizations')) as any,
    (overrides.subscriptions || untouched('subscriptions')) as any,
    untouched('temporal') as any,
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
