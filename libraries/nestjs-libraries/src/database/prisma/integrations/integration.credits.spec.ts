import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { insufficientCredits } from '../credits/credits.repository.ts';

// As in create.post.spec.ts: tsx follows tsconfig's mapping of `file-type`
// and `mime` to their declarations, so the code the service and the
// providers import is pointed at the packages' own entries. registerHooks
// arrived in Node 22.15; on an older 22 the spec is skipped rather than
// failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
};
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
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

let IntegrationService: any;
before(async () => {
  if (canLoadService) {
    ({ IntegrationService } = await import('./integration.service.ts'));
  }
});

// A network that bills its plugs and one of its methods, priced like X.
const provider = {
  creditCost: (op: any) =>
    op.type === 'plug-check'
      ? 13
      : op.type === 'plug-trigger'
      ? 40
      : op.type === 'function' && op.name === 'mention'
      ? 25
      : undefined,
  autoRepostPost: async () => {
    calls.push('plug ran');
    return fires;
  },
  // false: the network refused the repost.
  repostPostUsers: async () => {
    calls.push('reposted');
    return reposts;
  },
};

let calls: string[];
let spends: { key: string; amount: number; allowOverdraft?: boolean }[];
let notices: string[];
let balance: number;
let fires: boolean;
let reposts: boolean;

const credits = {
  // The list subscriptions sold before v2 keep.
  async creditPricing() {
    return 'legacy';
  },
  async assertAvailable(_org: string, amount: number) {
    if (amount > balance) {
      throw insufficientCredits(amount, balance);
    }
  },
  async spend(
    _org: string,
    spend: { key: string; amount: number; allowOverdraft?: boolean }
  ) {
    if (spends.some((s) => s.key === spend.key)) {
      return { id: spend.key, charged: false };
    }
    if (spend.amount > balance && !spend.allowOverdraft) {
      throw insufficientCredits(spend.amount, balance);
    }
    balance -= spend.amount;
    spends.push(spend);
    return { id: spend.key, charged: true };
  },
  async refund(_org: string, key: string) {
    spends = spends.filter((s) => s.key !== key);
    return true;
  },
  async withCredits(_org: string, spend: any, work: () => Promise<unknown>) {
    await credits.spend(_org, spend);
    try {
      return await work();
    } catch (err) {
      await credits.refund(_org, spend.key);
      throw err;
    }
  },
};

const plug = {
  id: 'plug-1',
  organizationId: 'org-1',
  plugFunction: 'autoRepostPost',
  data: JSON.stringify([{ name: 'likesAmount', value: '10' }]),
  integration: { id: 'ch-1', name: 'Brand on X', providerIdentifier: 'x' },
};

const service = () =>
  new IntegrationService(
    {
      getPlug: async () => plug,
      // A connect or a renewal of the channel the lookups are asked for, and
      // the account's channel in another workspace that takes its tokens
      createOrUpdateIntegration: async () => ({
        id: 'ch-renewed',
        rootInternalId: 'x-user-9',
      }),
      getLoginChannelIds: async () => [
        { id: 'ch-renewed' },
        { id: 'ch-other-workspace' },
      ],
      getIntegrationById: async (_org: string, id: string) => ({
        id,
        name: id === 'ch-2' ? 'Team account' : 'Brand on X',
        providerIdentifier: 'x',
        deletedAt: null,
      }),
    },
    {},
    {
      getSocialIntegration: () => provider,
      // A re-poster plug of a network that bills it (X has none any more)
      getInternalPlugs: () => ({
        internalPlugs: [
          { identifier: 'net-repost-post-users', methodName: 'repostPostUsers' },
        ],
      }),
      getPlugMethodNames: () => ['autoRepostPost', 'repostPostUsers'],
      // What the network marks @Tool or @DashboardFunction (specced in
      // integration.manager.spec.ts); a plug marked by mistake included.
      isDashboardCallable: (_provider: string, name: string) =>
        ['mention', 'subscriptionInfo', 'autoRepostPost'].includes(name),
    },
    {
      inAppNotification: async (_org: string, subject: string) => {
        notices.push(subject);
      },
    },
    // The channel's token is not past its stored expiry.
    { isExpired: () => false },
    {},
    credits
  );

const internal = () =>
  service().processInternalPlug({
    post: 'x-100',
    originalIntegration: 'ch-1',
    integration: 'ch-2',
    plugName: 'net-repost-post-users',
    orgId: 'org-1',
    delay: 0,
    information: {},
  });

const run = () =>
  service().processPlugs({
    plugId: 'plug-1',
    postId: 'x-100',
    delay: 0,
    totalRuns: 3,
    currentRun: 1,
  });

const KEYS = [
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_SECRET_KEY',
  'STORAGE_PROVIDER',
  'UPLOAD_DIRECTORY',
];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
  process.env.STRIPE_SECRET_KEY = 'spec';
  // The service builds its storage when constructed: keep it the local one.
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  calls = [];
  spends = [];
  notices = [];
  balance = 1000;
  fires = false;
  reposts = true;
});

afterEach(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

describe(
  'Plugs pay for what the network bills',
  { skip: !canLoadService },
  () => {
    it('charges the look at the post once a UTC day, and nothing more while it waits', async () => {
      assert.equal(await run(), false);
      assert.equal(await run(), false);
      assert.equal(spends.length, 1);
      assert.match(
        spends[0].key,
        /^plug-check:ch-1:x-100:\d{4}-\d{2}-\d{2}$/
      );
      assert.equal(spends[0].amount, 13);
      assert.deepEqual(calls, ['plug ran', 'plug ran']);
    });

    it('charges what it did when it fires', async () => {
      fires = true;
      assert.equal(await run(), true);
      assert.deepEqual(
        spends.map((s) => [s.key.split(':')[0], s.amount]),
        [
          ['plug-check', 13],
          ['plug', 40],
        ]
      );
    });

    it('ends a plug the balance could not pay to fire, and says so', async () => {
      balance = 52;
      assert.equal(await run(), true);
      assert.deepEqual(calls, []);
      assert.deepEqual(spends, []);
      assert.deepEqual(notices, ['A plug stopped: not enough credits']);
    });

    it('charges each re-poster before it acts, and skips it when the balance is short', async () => {
      await internal();
      assert.deepEqual(calls, ['reposted']);
      assert.deepEqual(
        spends.map((s) => [s.key, s.amount]),
        [['plug:repostPostUsers:ch-2:x-100', 40]]
      );

      calls = [];
      spends = [];
      balance = 10;
      await internal();
      assert.deepEqual(calls, []);
      assert.deepEqual(notices, ['A plug stopped: not enough credits']);
    });

    it('hands a re-poster its charge back when the network refuses the repost', async () => {
      reposts = false;
      await internal();
      assert.deepEqual(calls, ['reposted']);
      assert.deepEqual(spends, []);
    });

    it('keeps a charge an earlier attempt made, which may have reposted', async () => {
      spends = [{ key: 'plug:repostPostUsers:ch-2:x-100', amount: 40 }];
      reposts = false;
      await internal();
      assert.deepEqual(
        spends.map((s) => [s.key, s.amount]),
        [['plug:repostPostUsers:ch-2:x-100', 40]]
      );
    });
  }
);

describe(
  'Provider methods the app calls by name',
  { skip: !canLoadService },
  () => {
    it('runs only what the network marks, and never a plug', () => {
      for (const name of [
        'post',
        'comment',
        'analytics',
        'autoRepostPost',
        'revokeAccess',
        'boards',
      ]) {
        assert.equal(service().isCallableFunction('x', name), false, name);
      }
      for (const name of ['mention', 'subscriptionInfo']) {
        assert.equal(service().isCallableFunction('x', name), true, name);
      }
    });

    it('charges a billed one once a UTC day, and answers from that copy', async () => {
      const integration = { id: 'ch-mention', providerIdentifier: 'x' };
      let runs = 0;
      const call = () =>
        service().withFunctionCredits(
          'org-1',
          integration,
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [{ id: 'postqueen', label: 'PostQueen', image: '' }];
          }
        );
      assert.deepEqual(await call(), [
        { id: 'postqueen', label: 'PostQueen', image: '' },
      ]);
      assert.deepEqual(await call(), [
        { id: 'postqueen', label: 'PostQueen', image: '' },
      ]);
      assert.equal(runs, 1);
      assert.equal(spends.length, 1);
      assert.equal(spends[0].amount, 25);
    });

    // An X token on OAuth 2.0 is replaced every two hours: the day's answer
    // belongs to the channel and its account, not to the token it was
    // asked with.
    it('keeps the day\'s answer across a token renewal, and asks again for another account', async () => {
      let runs = 0;
      const call = (token: string, internalId = 'x-user-1') =>
        service().withFunctionCredits(
          'org-1',
          { id: 'ch-renewed', providerIdentifier: 'x', internalId, token },
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [{ id: 'postqueen', label: 'PostQueen', image: '' }];
          }
        );
      await call('access-1');
      await call('access-2');
      assert.equal(runs, 1);
      assert.equal(spends.length, 1);

      await call('access-2', 'x-user-2');
      assert.equal(runs, 2);
      assert.equal(spends.length, 2);
    });

    // A reconnect after the account moved to X Premium must not answer from
    // the copy the old connection got.
    it('asks again after a reconnect, and not after a renewal', async () => {
      let runs = 0;
      const call = (id = 'ch-renewed') =>
        service().withFunctionCredits(
          'org-1',
          { id, providerIdentifier: 'x', internalId: 'x-user-9' },
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [{ id: 'postqueen', label: 'PostQueen', image: '' }];
          }
        );
      const save = (expectedRootInternalId?: string) =>
        service().createOrUpdateIntegration(
          undefined,
          true,
          'org-1',
          'Brand on X',
          undefined,
          'social',
          'x-user-9',
          'x',
          'access-1',
          'refresh-1',
          7200,
          undefined,
          false,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          expectedRootInternalId
        );

      await call();
      await save('x-user-9');
      await call();
      assert.equal(runs, 1);

      await save();
      await call();
      assert.equal(runs, 2);
      assert.equal(spends.length, 2);
    });

    // A oneTimeToken reconnect gives its tokens to the account's channel in
    // every workspace, so their answers start afresh too.
    it("asks again for the account's channel in another workspace after a reconnect", async () => {
      let runs = 0;
      const call = () =>
        service().withFunctionCredits(
          'org-2',
          { id: 'ch-other-workspace', providerIdentifier: 'x', internalId: 'x-user-9' },
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [{ id: 'postqueen', label: 'PostQueen', image: '' }];
          }
        );
      await call();
      await service().createOrUpdateIntegration(
        undefined,
        true,
        'org-1',
        'Brand on X',
        undefined,
        'social',
        'x-user-9',
        'x',
        'access-1',
        'refresh-1',
        7200
      );
      await call();
      assert.equal(runs, 2);
    });

    // The connect is saved by then: a failed read of the login's other
    // channels is logged, and the channel itself still starts afresh.
    it('finishes a connect whose login could not be read, and still asks again for its channel', async () => {
      let runs = 0;
      const call = () =>
        service().withFunctionCredits(
          'org-1',
          { id: 'ch-renewed', providerIdentifier: 'x', internalId: 'x-user-7' },
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [{ id: 'postqueen', label: 'PostQueen', image: '' }];
          }
        );
      await call();
      const s = service();
      s._integrationRepository.getLoginChannelIds = async () => {
        throw new Error('database went away');
      };
      assert.deepEqual(
        await s.createOrUpdateIntegration(
          undefined,
          true,
          'org-1',
          'Brand on X',
          undefined,
          'social',
          'x-user-7',
          'x',
          'access-1',
          'refresh-1',
          7200
        ),
        { id: 'ch-renewed', rootInternalId: 'x-user-9' }
      );
      await call();
      assert.equal(runs, 2);
    });

    // Lost from Redis, the connection is a new one: never the answer from
    // before a reconnect.
    it('asks again rather than answer from a connection it no longer knows', async () => {
      let runs = 0;
      const call = () =>
        service().withFunctionCredits(
          'org-1',
          { id: 'ch-evicted', providerIdentifier: 'x', internalId: 'x-user-8' },
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [{ id: 'postqueen', label: 'PostQueen', image: '' }];
          }
        );
      await call();
      const { ioRedis } = (await import('../../../redis/redis.service.ts')) as any;
      await ioRedis.del('function:ch-evicted:connection');
      await call();
      assert.equal(runs, 2);
    });

    it('answers nothing, without calling the network, when the balance cannot pay', async () => {
      balance = 0;
      let runs = 0;
      assert.equal(
        await service().withFunctionCredits(
          'org-1',
          { id: 'ch-short', providerIdentifier: 'x' },
          'mention',
          { query: 'post' },
          async () => {
            runs++;
            return [];
          }
        ),
        undefined
      );
      assert.equal(runs, 0);
    });

    it('runs a method that costs nothing as it always did', async () => {
      assert.equal(
        await service().withFunctionCredits(
          'org-1',
          { id: 'ch-1', providerIdentifier: 'x' },
          'boards',
          {},
          async () => 'boards'
        ),
        'boards'
      );
      assert.deepEqual(spends, []);
    });
  }
);

describe('What the plug screens are told', { skip: !canLoadService }, () => {
  it('prices X plugs by what they do: a watched post daily, and offers no re-posters', async () => {
    const { IntegrationManager } = await import(
      '../../../integrations/integration.manager.ts'
    );
    const manager = new IntegrationManager();
    const priced = (creditPricing: 'legacy' | 'v2') =>
      Object.fromEntries(
        (
          manager
            .getAllPlugs(creditPricing)
            .find((provider: any) => provider.identifier === 'x')?.plugs || []
        ).map((plug: any) => [plug.methodName, plug.credits])
      );
    const legacy = priced('legacy');
    assert.deepEqual(legacy.autoRepostPost, { check: 0.13, trigger: 0.4 });
    assert.deepEqual(legacy.autoPlugPost, {
      check: 0.13,
      trigger: 0.4,
      withLink: 5,
    });
    const v2 = priced('v2');
    assert.deepEqual(v2.autoRepostPost, { check: 0.25, trigger: 1 });
    assert.deepEqual(v2.autoPlugPost, { check: 0.25, trigger: 1, withLink: 10 });
    // Without a list, today's: what a screen shows somebody with no plan.
    assert.deepEqual(manager.getAllPlugs(), manager.getAllPlugs('v2'));
    // X's developer policy forbids the same content across accounts, so
    // other X accounts are never offered to repost a post.
    assert.deepEqual(manager.getInternalPlugs('x', 'legacy').internalPlugs, []);
    assert.deepEqual(manager.getInternalPlugs('x', 'v2').internalPlugs, []);
  });
});
