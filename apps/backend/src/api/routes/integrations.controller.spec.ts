import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

// As in no.auth.integrations.controller.spec.ts: tsx follows tsconfig's
// mapping of `file-type` and `mime` to their declarations, so the code the
// controller imports is pointed at the packages' own entries. On a Node
// without registerHooks the spec is skipped rather than failed.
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

let IntegrationsController: any;
let IntegrationService: any;
let ioRedis: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  if (!canLoad) {
    return;
  }
  ({ IntegrationsController } = await import('./integrations.controller.ts'));
  ({ IntegrationService } = await import(
    '../../../../../libraries/nestjs-libraries/src/database/prisma/integrations/integration.service.ts'
  ));
  ({ ioRedis } = await import(
    '../../../../../libraries/nestjs-libraries/src/redis/redis.service.ts'
  ));
});

// POST /integrations/function on a channel whose token is past its stored
// expiry. Records the refreshes asked for and the token the provider got.
const call = async (
  channel: Record<string, unknown>,
  options: {
    callable?: boolean;
    refreshed?: boolean;
    pageRequiredToPost?: boolean;
    cannotRefreshToken?: boolean;
  } = {}
) => {
  const refreshes: string[] = [];
  const tokens: string[] = [];
  const provider = {
    pageRequiredToPost: options.pageRequiredToPost ?? true,
    cannotRefreshToken: options.cannotRefreshToken,
    pages: async (token: string) => {
      tokens.push(token);
      return [{ id: 'page-1' }];
    },
  };
  const controller = new IntegrationsController(
    { getSocialIntegration: () => provider },
    {
      getIntegrationByIdNotDeleted: async () => ({
        id: 'channel-1',
        providerIdentifier: 'facebook',
        token: 'stored-token',
        refreshToken: 'stored-refresh',
        internalId: 'user-1',
        rootInternalId: 'user-1',
        inBetweenSteps: false,
        ...channel,
      }),
      isCallableFunction: () => options.callable ?? true,
      // The service's own rule, which reads nothing but its arguments.
      needsPageSelection: IntegrationService.prototype.needsPageSelection,
      withFunctionCredits: async (
        _org: string,
        _integration: unknown,
        _name: string,
        _data: unknown,
        run: () => Promise<unknown>
      ) => run(),
    },
    {},
    {
      isExpired: () => true,
      refresh: async (integration: { id: string }) => {
        refreshes.push(integration.id);
        return options.refreshed === false
          ? false
          : { accessToken: 'fresh-token', refreshToken: 'fresh-refresh' };
      },
    }
  );

  const result = await controller
    .functionIntegration({ id: 'org-1' }, { id: 'channel-1', name: 'pages' })
    .catch((err: unknown) => ({ failed: err }));
  return { result, refreshes, tokens };
};

describe('a provider function call on an expired token', { skip: !canLoad }, () => {
  it("refreshes it first for a channel that still holds its login's id", async () => {
    for (const inBetweenSteps of [false, true]) {
      const { result, refreshes, tokens } = await call({ inBetweenSteps });

      assert.deepEqual(refreshes, ['channel-1']);
      assert.deepEqual(tokens, ['fresh-token']);
      assert.deepEqual(result, [{ id: 'page-1' }]);
    }
  });

  it('calls a finished channel with its stored token, as a failed refresh would flag it', async () => {
    const { result, refreshes, tokens } = await call({ internalId: 'page-1' });

    assert.deepEqual(refreshes, []);
    assert.deepEqual(tokens, ['stored-token']);
    assert.deepEqual(result, [{ id: 'page-1' }]);
  });

  // The renewal writes inBetweenSteps: false, so a channel that has only the
  // flag would come out of it looking finished, its page never picked.
  it('refreshes nothing for a channel that has only the flag', async () => {
    for (const [channel, options] of [
      [{ inBetweenSteps: true }, { pageRequiredToPost: false }],
      [{ inBetweenSteps: true, internalId: 'page-0' }, {}],
    ] as const) {
      const { refreshes, tokens } = await call(channel, options);

      assert.deepEqual(refreshes, []);
      assert.deepEqual(tokens, ['stored-token']);
    }
  });

  // Its refresh answers no token: it would only flag the channel and send a
  // reconnect email for opening the picker.
  it('refreshes nothing for a provider that cannot renew a token', async () => {
    const { result, refreshes, tokens } = await call(
      {},
      { cannotRefreshToken: true }
    );

    assert.deepEqual(refreshes, []);
    assert.deepEqual(tokens, ['stored-token']);
    assert.deepEqual(result, [{ id: 'page-1' }]);
  });

  it('answers false without calling the provider when the refresh fails', async () => {
    const { result, tokens } = await call({}, { refreshed: false });

    assert.equal(result, false);
    assert.deepEqual(tokens, []);
  });

  it('refreshes nothing for a function that may not be called', async () => {
    const { result, refreshes } = await call({}, { callable: false });

    assert.equal(result.failed?.getStatus?.(), 400);
    assert.deepEqual(refreshes, []);
  });
});

describe('the channel list', { skip: !canLoad }, () => {
  it('shows a channel as unfinished while it is flagged, or still holds the login id where a page is needed', async () => {
    const filled: string[][] = [];
    const row = (id: string, provider: string, fields: Record<string, unknown>) => ({
      id,
      name: id,
      providerIdentifier: provider,
      internalId: 'login-1',
      rootInternalId: 'login-1',
      inBetweenSteps: false,
      postingTimes: '[]',
      ...fields,
    });
    const providers: Record<string, Record<string, unknown>> = {
      facebook: { editor: 'normal', pageRequiredToPost: true },
      youtube: { editor: 'normal' },
    };
    const controller = new IntegrationsController(
      { getSocialIntegration: (name: string) => providers[name] },
      {
        getIntegrationsList: async () => [
          row('fb-renewed', 'facebook', {}),
          row('fb-done', 'facebook', { internalId: 'page-1' }),
          row('yt-flagged', 'youtube', { inBetweenSteps: true }),
          row('yt-done', 'youtube', {}),
        ],
        needsPageSelection: IntegrationService.prototype.needsPageSelection,
      },
      {},
      {},
      {},
      {
        channelActions: () => [],
        fillMissingScopes: async (_org: string, list: { id: string }[]) => {
          filled.push(list.map((p) => p.id));
        },
      }
    );

    const { integrations } = await controller.getIntegrationList({
      id: 'org-1',
    });

    assert.deepEqual(
      Object.fromEntries(
        integrations.map((p: { id: string; inBetweenSteps: boolean }) => [
          p.id,
          p.inBetweenSteps,
        ])
      ),
      {
        'fb-renewed': true,
        'fb-done': false,
        'yt-flagged': true,
        'yt-done': false,
      }
    );
    // the permissions of older channels are read in the background, from
    // the same list (upstream 3349231e4)
    assert.deepEqual(filled, [['fb-renewed', 'fb-done', 'yt-flagged', 'yt-done']]);
  });
});

describe('the auth URL of a connect', { skip: !canLoad }, () => {
  // GET /integrations/social/:integration, recording what it keeps under the
  // state the platform hands back
  const start = async (
    integration: string,
    refresh?: string,
    trial?: { org: Record<string, unknown>; locked: string[] },
    redirectUrl?: string
  ) => {
    const writes: Record<string, string> = {};
    const set = ioRedis.set;
    ioRedis.set = async (key: string, value: string) => {
      writes[key] = value;
      return 'OK';
    };
    const provider = (identifier: string) => ({
      identifier,
      name: identifier,
      trialLocked: !!trial?.locked.includes(identifier),
      generateAuthUrl: async () => ({
        url: `https://${identifier}.example/auth`,
        codeVerifier: 'verifier',
        state: 'state-1',
      }),
    });
    try {
      const controller = new IntegrationsController(
        {
          getAllowedSocialsIntegrations: () => ['tiktok', 'tiktok-business'],
          getMigrationTarget: (from: string) =>
            from === 'tiktok' ? 'tiktok-business' : undefined,
          getSocialIntegration: provider,
        },
        // the real gate when the trial is what is being checked
        trial
          ? {
              assertConnectAllowed:
                IntegrationService.prototype.assertConnectAllowed,
            }
          : { assertConnectAllowed: () => undefined },
        {},
        {}
      );
      const result = await controller.getIntegrationUrl(
        integration,
        refresh,
        undefined,
        redirectUrl,
        undefined,
        trial?.org || { id: 'org-1' }
      );
      return { result, writes };
    } finally {
      ioRedis.set = set;
    }
  };

  it('binds the state to the provider it was issued for', async () => {
    const { result, writes } = await start('tiktok');
    assert.equal(result.url, 'https://tiktok.example/auth');
    assert.equal(writes['provider:state-1'], 'tiktok');
    assert.equal(writes['login:state-1'], 'verifier');
  });

  // The callback page follows `redirect:` on its own once the channel is
  // saved, so it keeps only a page of this app or the mobile app's link.
  it('keeps a return address on this app or the mobile app only', async () => {
    const saved = process.env.FRONTEND_URL;
    process.env.FRONTEND_URL = 'https://app.example.com';
    try {
      for (const kept of [
        '/channels',
        'https://app.example.com/launches?x=1',
        'postqueen://integrations',
      ]) {
        const { writes } = await start('tiktok', undefined, undefined, kept);
        assert.equal(writes['redirect:state-1'], kept, kept);
      }
      for (const dropped of [
        'https://elsewhere.example/x',
        '//elsewhere.example/x',
        '/\\elsewhere.example/x',
        'https://app.example.com.elsewhere.example/',
        'http://app.example.com/x',
        'javascript:alert(1)',
      ]) {
        const { result, writes } = await start(
          'tiktok',
          undefined,
          undefined,
          dropped
        );
        // the connect still starts, and ends on the app's own page
        assert.equal(result.url, 'https://tiktok.example/auth', dropped);
        assert.equal(writes['redirect:state-1'], undefined, dropped);
      }
    } finally {
      if (saved === undefined) {
        delete process.env.FRONTEND_URL;
      } else {
        process.env.FRONTEND_URL = saved;
      }
    }
  });

  // req.org as the auth middleware builds it: a Stripe trial, flag set.
  const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY', 'TRIAL_FEATURE_LOCKS'];
  const withTrial = async (locks: boolean, run: () => Promise<void>) => {
    const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
    process.env.STRIPE_SECRET_KEY = 'spec';
    if (locks) {
      process.env.TRIAL_FEATURE_LOCKS = 'true';
    } else {
      delete process.env.TRIAL_FEATURE_LOCKS;
    }
    try {
      await run();
    } finally {
      for (const key of KEYS) {
        if (saved[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved[key];
        }
      }
    }
  };
  const trialing = {
    org: {
      id: 'org-1',
      isTrailing: true,
      createdAt: new Date('2026-01-01T00:00:00Z'),
      subscription: { isLifetime: false },
    },
    locked: ['tiktok'],
  };

  it('hands a trialing workspace the URL of a trial-locked provider with TRIAL_FEATURE_LOCKS off', async () => {
    await withTrial(false, async () => {
      const { result, writes } = await start('tiktok', undefined, trialing);
      assert.equal(result.url, 'https://tiktok.example/auth');
      assert.equal(writes['provider:state-1'], 'tiktok');
    });
  });

  it('refuses it with the end-trial 406 before the platform with TRIAL_FEATURE_LOCKS on', async () => {
    await withTrial(true, async () => {
      await assert.rejects(start('tiktok', undefined, trialing), (err: any) => {
        assert.equal(err.getStatus(), 406);
        assert.match(err.message, /unlocks when your free trial ends/);
        return true;
      });
      // a reconnect of a channel it already has still goes through
      const { result } = await start('tiktok', 'account-1', {
        ...trialing,
        locked: ['tiktok', 'tiktok-business'],
      });
      assert.equal(result.url, 'https://tiktok-business.example/auth');
    });
  });

  it('binds a migrating reconnect to the target, where the callback lands', async () => {
    const { result, writes } = await start('tiktok', 'account-1');
    assert.equal(result.url, 'https://tiktok-business.example/auth');
    assert.equal(writes['provider:state-1'], 'tiktok-business');
    assert.equal(writes['refresh:state-1'], 'account-1');
  });
});

describe('a page save of a signed-in workspace', { skip: !canLoad }, () => {
  it("hands the save a count of the channels the plan has left, and the plan's channel count as /enable reads it", async () => {
    const calls: any[][] = [];
    const counted: string[] = [];
    const controller = new IntegrationsController(
      {},
      {
        saveProviderPage: async (...args: any[]) => {
          calls.push(args);
          return { success: true, id: 'page-2', ids: ['row-1', 'page-2'] };
        },
      },
      {},
      {},
      {
        channelsLeft: async (org: string) => {
          counted.push(org);
          return 0;
        },
      },
      { subscribeIntegration: async () => false }
    );

    const body = { pages: [{ page: 'p1' }, { page: 'p2' }] };
    await controller.saveProviderPage(
      { id: 'org-1', subscription: { totalChannels: 7 } },
      'row-1',
      body
    );
    await controller.saveProviderPage({ id: 'org-1' }, 'row-1', body);

    assert.deepEqual(calls[0].slice(0, 3), ['org-1', 'row-1', body]);
    assert.equal(await calls[0][3](), 0);
    assert.deepEqual(counted, ['org-1']);
    // a workspace with no subscription has the free plan's
    assert.deepEqual([calls[0][4], calls[1][4]], [7, 0]);
  });

  // Without it Meta sends a page's comments only after the daily
  // subscription; the call is a no-op while comment automations are off
  it('subscribes every saved page to its comment automations, and never fails the save over it', async () => {
    const subscribed: string[] = [];
    const saved = { success: true, id: 'page-2', ids: ['row-1', 'page-2'] };
    const controller = (subscribeIntegration: (...args: any[]) => any) =>
      new IntegrationsController(
        {},
        { saveProviderPage: async () => saved },
        {},
        {},
        { channelsLeft: async () => 2 },
        { subscribeIntegration }
      );

    await controller(async (org: string, id: string) => {
      subscribed.push(`${org}/${id}`);
      return true;
    }).saveProviderPage({ id: 'org-1' }, 'row-1', { pages: [] });
    assert.deepEqual(subscribed, ['org-1/row-1', 'org-1/page-2']);

    assert.equal(
      await controller(async () => {
        throw new Error('Meta is down');
      }).saveProviderPage({ id: 'org-1' }, 'row-1', { pages: [] }),
      saved
    );
  });

  // Without it Meta sends the comments of a channel switched back on only
  // after the daily subscription; the call is a no-op while comment
  // automations are off
  it('subscribes a channel switched back on to its comment automations, and never fails the switch over it', async () => {
    const subscribed: string[] = [];
    const controller = (
      enableChannel: () => Promise<unknown>,
      subscribeIntegration: (...args: any[]) => any
    ) =>
      new IntegrationsController(
        {},
        { enableChannel },
        {},
        {},
        {},
        { subscribeIntegration }
      );
    const enabled = { id: 'channel-1' };

    assert.equal(
      await controller(
        async () => enabled,
        async (org: string, id: string) => {
          subscribed.push(`${org}/${id}`);
          return true;
        }
      ).enableChannel({ id: 'org-1' }, 'channel-1'),
      enabled
    );
    assert.deepEqual(subscribed, ['org-1/channel-1']);

    assert.equal(
      await controller(
        async () => enabled,
        async () => {
          throw new Error('Meta is down');
        }
      ).enableChannel({ id: 'org-1' }, 'channel-1'),
      enabled
    );

    // a switch the plan refuses subscribes nothing
    await assert.rejects(
      controller(
        async () => {
          throw new Error('over the limit');
        },
        async (org: string, id: string) => {
          subscribed.push(`${org}/${id}`);
          return true;
        }
      ).enableChannel({ id: 'org-1' }, 'channel-2'),
      /over the limit/
    );
    assert.deepEqual(subscribed, ['org-1/channel-1']);
  });

  it("tells the Configure Channel dialog the room the save gives, from the plan's count", async () => {
    const calls: any[][] = [];
    const counted: string[] = [];
    const controller = new IntegrationsController(
      {},
      {
        pagePickerLimits: async (...args: any[]) => {
          calls.push(args);
          return { connectedIds: [], maxNew: 4 };
        },
      },
      {},
      {},
      {
        channelsLeft: async (org: string) => {
          counted.push(org);
          return 3;
        },
      }
    );

    assert.deepEqual(
      await controller.getProviderPageLimits({ id: 'org-1' }, 'row-1'),
      { connectedIds: [], maxNew: 4 }
    );
    // no listed pages: the dialog lists them itself, nothing is clamped
    assert.deepEqual(calls[0].slice(0, 3), ['org-1', 'row-1', undefined]);
    assert.equal(await calls[0][3](), 3);
    assert.deepEqual(counted, ['org-1']);
  });
});

// A token refused again right after its renewal (an X OAuth 2.0 token renews
// every two hours, and its renewal can succeed while the call still fails):
// renewed once, then given up, never asked forever.
describe('a provider function refused after its renewal', { skip: !canLoad }, () => {
  it('renews the token once and answers nothing', async () => {
    const { RefreshToken } = await import(
      '../../../../../libraries/nestjs-libraries/src/integrations/social.abstract.ts'
    );
    let asked = 0;
    const refreshes: string[] = [];
    const controller = new IntegrationsController(
      {
        getSocialIntegration: () => ({
          mention: async () => {
            asked++;
            throw new RefreshToken('x', '{}', '{}');
          },
        }),
      },
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'channel-1',
          providerIdentifier: 'x',
          token: 'stored-token',
          internalId: 'user-1',
          rootInternalId: 'user-1',
          inBetweenSteps: false,
        }),
        isCallableFunction: () => true,
        needsPageSelection: () => false,
        withFunctionCredits: async (
          _org: string,
          _integration: unknown,
          _name: string,
          _data: unknown,
          run: () => Promise<unknown>
        ) => run(),
      },
      {},
      {
        isExpired: () => false,
        refresh: async (integration: { id: string }) => {
          refreshes.push(integration.id);
          return { accessToken: 'fresh-token', refreshToken: 'fresh-refresh' };
        },
      }
    );

    assert.equal(
      await controller.functionIntegration(
        { id: 'org-1' },
        { id: 'channel-1', name: 'mention', data: { query: 'someone' } }
      ),
      false
    );
    assert.equal(asked, 2);
    assert.deepEqual(refreshes, ['channel-1']);
  });
});

// A provider function the platform refused for its token: renewed once and
// called again. A renewal that failed answered nothing at all, which the
// app's fetch cannot read; it answers false as every other failure does.
describe('a provider function refused for its token', { skip: !canLoad }, () => {
  const refused = async (
    renewal: unknown,
    cannotRefreshToken?: boolean
  ) => {
    const { RefreshToken } = await import(
      '../../../../../libraries/nestjs-libraries/src/integrations/social.abstract.ts'
    );
    let calls = 0;
    const renewals: string[] = [];
    const controller = new IntegrationsController(
      {
        getSocialIntegration: () => ({
          cannotRefreshToken,
          pages: async () => {
            calls++;
            throw new RefreshToken('network', '{}', '{}', 'refused');
          },
        }),
      },
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'channel-1',
          providerIdentifier: 'network',
          token: 'stored-token',
          internalId: 'page-1',
          rootInternalId: 'user-1',
          inBetweenSteps: false,
        }),
        isCallableFunction: () => true,
        needsPageSelection: () => false,
        withFunctionCredits: async (
          _org: string,
          _integration: unknown,
          _name: string,
          _data: unknown,
          run: () => Promise<unknown>
        ) => run(),
      },
      {},
      {
        isExpired: () => false,
        refresh: async (integration: { id: string }) => {
          renewals.push(integration.id);
          return renewal;
        },
      }
    );
    const result = await controller.functionIntegration(
      { id: 'org-1' },
      { id: 'channel-1', name: 'pages' }
    );
    return { result, calls, renewals };
  };

  it('answers false when the renewal fails, refused or not answered', async () => {
    const { result, renewals } = await refused(false);
    assert.equal(result, false);
    assert.deepEqual(renewals, ['channel-1']);
  });

  it('renews once and asks once more', async () => {
    const { result, calls, renewals } = await refused({ accessToken: 'fresh' });
    assert.equal(result, false);
    assert.equal(calls, 2);
    assert.equal(renewals.length, 1);
  });

  it('never renews a provider that cannot renew a token', async () => {
    const { result, calls, renewals } = await refused({ accessToken: 'fresh' }, true);
    assert.equal(result, false);
    assert.equal(calls, 1);
    assert.deepEqual(renewals, []);
  });
});
