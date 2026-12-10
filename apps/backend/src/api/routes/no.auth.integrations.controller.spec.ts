import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it, mock } from 'node:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

// As in integration.pages.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the controller
// imports is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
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

let NoAuthIntegrationsController: any;
let IntegrationService: any;
let NotEnoughScopes: any;
let ioRedis: any;
let redisGet: any;
let redisDel: any;
let redisSet: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  if (!canLoad) {
    return;
  }
  ({ NoAuthIntegrationsController } = await import(
    './no.auth.integrations.controller.ts'
  ));
  ({ ioRedis } = await import(
    '../../../../../libraries/nestjs-libraries/src/redis/redis.service.ts'
  ));
  ({ NotEnoughScopes } = await import(
    '../../../../../libraries/nestjs-libraries/src/integrations/social.abstract.ts'
  ));
  ({ IntegrationService } = await import(
    '../../../../../libraries/nestjs-libraries/src/database/prisma/integrations/integration.service.ts'
  ));
  redisGet = ioRedis.get;
  redisDel = ioRedis.del;
  redisSet = ioRedis.set;
});
after(() => {
  if (ioRedis) {
    ioRedis.get = redisGet;
    ioRedis.del = redisDel;
    ioRedis.set = redisSet;
  }
});

// A workspace whose plan has room: the turn to add a channel is taken at once
// and the plan says yes
const turnAtOnce = (_org: string, save: () => Promise<unknown>) => save();
const planWithRoom = {
  check: async () => ({ can: () => true }),
  channelsLeft: async () => 2,
};

// Comment automations: records the channels a save asks to subscribe
const automations = (subscribed: string[] = []) => ({
  subscribeIntegration: async (org: string, id: string) => {
    subscribed.push(`${org}/${id}`);
    return false;
  },
});

// The arguments of createOrUpdateIntegration after the connect: the person
// (platformUserId, 17th) and the login the channel belongs to from now on
// (rootInternalId, 18th).
const attempt = async (
  provider: Record<string, unknown>,
  refresh: string | null,
  options: {
    redis?: Record<string, string>;
    pagePickerLimits?: (...args: any[]) => Promise<unknown>;
    // the workspace as the callback loads it, with its subscription
    org?: Record<string, unknown>;
    // the real trial gate instead of one that lets everything through
    trialGate?: boolean;
    // the channel is already connected to another workspace
    previouslyConnected?: boolean;
    // what moving a reconnected channel to another id answers
    migrate?: (...args: any[]) => Promise<unknown>;
  } = {}
) => {
  ioRedis.get = async (key: string) =>
    ({
      'login:state-1': 'verifier',
      'organization:state-1': 'org-1',
      ...(refresh ? { 'refresh:state-1': refresh } : {}),
      ...options.redis,
    })[key] ?? null;
  ioRedis.del = async () => 1;

  const writes: any[][] = [];
  const spent: string[] = [];
  const limitsAsked: any[][] = [];
  const filled: any[][] = [];
  const subscribed: string[] = [];
  const controller = new NoAuthIntegrationsController(
    {
      getAllowedSocialsIntegrations: () => ['network'],
      getSocialIntegration: () => provider,
    },
    {
      assertConnectAllowed: options.trialGate
        ? IntegrationService.prototype.assertConnectAllowed
        : () => undefined,
      checkPreviousConnections: async () => !!options.previouslyConnected,
      migrateIntegration: options.migrate || (async () => undefined),
      migrateIntegrationOnConnect: async () => undefined,
      withChannelSlots: turnAtOnce,
      getIntegrationByInternalId: async () => null,
      createOrUpdateIntegration: async (...args: any[]) => {
        writes.push(args);
        return { id: 'channel-1' };
      },
      spendConnectLink: async (state: string) => {
        spent.push(state);
      },
      pagePickerLimits: async (...args: any[]) => {
        limitsAsked.push(args);
        return options.pagePickerLimits
          ? options.pagePickerLimits(...args)
          : { connectedIds: [] };
      },
    },
    {
      startRefreshWorkflow: async () => false,
      addMissingSettings: async (...args: any[]) => {
        filled.push(args);
      },
    },
    {
      getOrgByIdWithSubscription: async () =>
        options.org || { id: 'org-1', isTrailing: false },
    },
    {},
    planWithRoom,
    automations(subscribed)
  );

  const result = await controller
    .connectSocialMedia('network', {
      state: 'state-1',
      code: 'code',
      timezone: '0',
    })
    .catch((err: unknown) => ({ failed: err }));

  return { writes, result, spent, limitsAsked, filled, subscribed };
};

const connect = async (
  provider: Record<string, unknown>,
  refresh: string | null
) => {
  const { writes } = await attempt(provider, refresh);

  assert.equal(writes.length, 1);
  return {
    internalId: writes[0][6],
    platformUserId: writes[0][16],
    rootInternalId: writes[0][17],
  };
};

const login = (id: string) => async () => ({
  id,
  accessToken: 'token',
  refreshToken: 'refresh',
  expiresIn: 3600,
  name: 'Someone',
  picture: '',
  username: 'someone',
  platformUserId: 'person-1',
});

describe('the root a connect states', { skip: !canLoad }, () => {
  it('is the login for a first connect of a oneTimeToken provider', async () => {
    assert.deepEqual(
      await connect(
        {
          oneTimeToken: true,
          isBetweenSteps: true,
          authenticate: login('network_member-1'),
          reConnect: async () => {
            throw new Error('not a reconnect');
          },
          companies: async () => [],
        },
        null
      ),
      {
        internalId: 'network_member-1',
        platformUserId: 'person-1',
        rootInternalId: 'network_member-1',
      }
    );
  });

  it('is the login that did a reconnect, whatever the page', async () => {
    for (const oneTimeToken of [true, false]) {
      assert.deepEqual(
        await connect(
          {
            oneTimeToken,
            isBetweenSteps: true,
            authenticate: login('network_member-2'),
            reConnect: async () => ({
              id: '5001',
              name: 'Brand',
              accessToken: 'page-token',
              picture: '',
              username: 'brand',
            }),
          },
          '5001'
        ),
        {
          internalId: '5001',
          platformUserId: 'person-1',
          rootInternalId: 'network_member-2',
        },
        `oneTimeToken: ${oneTimeToken}`
      );
    }
  });

  // A channel connected before its provider kept facts about it (YouTube's
  // made-for-kids answer) gets the missing ones on a reconnect, with the
  // page's token; a first connect picks its page, which keeps them.
  it('fills what a reconnected channel is missing, and nothing on a first connect', async () => {
    const provider = {
      isBetweenSteps: true,
      authenticate: login('google-1'),
      reConnect: async () => ({
        id: 'UC-1',
        name: 'Channel',
        accessToken: 'page-token',
        picture: '',
        username: 'channel',
      }),
      pages: async () => [],
    };
    const reconnect = await attempt(provider, 'UC-1');
    assert.deepEqual(
      reconnect.filled.map(([row, given, token]) => [row, given === provider, token]),
      [[{ id: 'channel-1' }, true, 'page-token']]
    );
    const first = await attempt(provider, null);
    assert.deepEqual(first.filled, []);
  });

  it('is left to the channel for any other provider', async () => {
    assert.deepEqual(
      await connect(
        { isBetweenSteps: false, authenticate: login('account-1') },
        null
      ),
      {
        internalId: 'account-1',
        platformUserId: 'person-1',
        rootInternalId: undefined,
      }
    );
  });
});

describe('a connect whose pages cannot be listed', { skip: !canLoad }, () => {
  const twoStep = (pages: () => Promise<unknown[]>) => ({
    isBetweenSteps: true,
    authenticate: login('account-1'),
    pages,
  });

  it('is refused before any channel is saved', async () => {
    const { writes, result } = await attempt(
      twoStep(async () => {
        throw new Error('Request failed with status code 500');
      }),
      null
    );

    assert.equal(writes.length, 0);
    assert.ok(result.failed instanceof NotEnoughScopes);
    assert.match(
      result.failed.message,
      /could not load the pages or accounts of this channel/
    );
  });

  it("keeps the provider's own reason, as for an account without a channel", async () => {
    const { writes, result } = await attempt(
      twoStep(async () => {
        throw new NotEnoughScopes('This Google account has no YouTube channel');
      }),
      null
    );

    assert.equal(writes.length, 0);
    assert.equal(
      result.failed.message,
      'This Google account has no YouTube channel'
    );
  });

  it('saves the channel and hands the pages over when they can be listed, an empty list included', async () => {
    for (const listed of [[{ id: 'page-1', name: 'Brand' }], []]) {
      const { writes, result } = await attempt(
        twoStep(async () => listed),
        null
      );

      assert.equal(writes.length, 1);
      assert.deepEqual(result.pages, listed);
    }
  });

  it('lists nothing on a reconnect', async () => {
    let asked = 0;
    const { writes, limitsAsked, result } = await attempt(
      twoStep(async () => {
        asked++;
        throw new Error('not asked on a reconnect');
      }),
      'account-1'
    );

    assert.equal(asked, 0);
    assert.equal(writes.length, 1);
    assert.equal(limitsAsked.length, 0);
    assert.equal(result.connectedIds, undefined);
  });
});

describe('the page picker a connect hands over', { skip: !canLoad }, () => {
  const twoStep = {
    isBetweenSteps: true,
    authenticate: login('account-1'),
    pages: async () => [{ id: 'page-1' }, { id: 222 }],
  };

  it("marks the pages that are channels and gives the plan's room, counted for the state's workspace", async () => {
    const { result, limitsAsked } = await attempt(twoStep, null, {
      pagePickerLimits: async () => ({ connectedIds: ['page-1'], maxNew: 2 }),
    });

    // the login's row just saved, the listed page ids, the plan's count
    assert.deepEqual(limitsAsked[0].slice(0, 3), [
      'org-1',
      'channel-1',
      ['page-1', '222'],
    ]);
    assert.equal(await limitsAsked[0][3](), 2);
    assert.deepEqual(result.pages, [{ id: 'page-1' }, { id: 222 }]);
    assert.deepEqual(result.connectedIds, ['page-1']);
    assert.equal(result.maxNew, 2);
    assert.equal(result.singlePage, undefined);
  });

  it('says so when a connect link allows one page', async () => {
    const { result } = await attempt(twoStep, null, {
      redis: { 'singlePage:state-1': '1' },
    });
    assert.equal(result.singlePage, true);
  });

  it('never fails a connect that saved its channel over a count that could not be made', async () => {
    const { result, writes } = await attempt(twoStep, null, {
      pagePickerLimits: async () => {
        throw new Error('database went away');
      },
    });

    assert.equal(result.failed, undefined);
    assert.equal(writes.length, 1);
    assert.deepEqual(result.pages, [{ id: 'page-1' }, { id: 222 }]);
    assert.equal(result.maxNew, undefined);
  });
});

describe('a connect link', { skip: !canLoad }, () => {
  const controller = (
    redis: Record<string, string>,
    deleted: string[],
    extra: {
      org?: Record<string, unknown> | null;
      canCreateChannel?: boolean;
      started?: string[];
    } = {}
  ) => {
    ioRedis.get = async (key: string) => redis[key] ?? null;
    ioRedis.del = async (key: string) => {
      deleted.push(key);
      return 1;
    };
    return new NoAuthIntegrationsController(
      {
        getAllowedSocialsIntegrations: () => ['network'],
        getSocialIntegration: () => ({
          isBetweenSteps: false,
          authenticate: login('account-1'),
        }),
      },
      {
        assertConnectAllowed: () => undefined,
        checkPreviousConnections: async () => false,
        migrateIntegration: async () => undefined,
        migrateIntegrationOnConnect: async () => undefined,
        withChannelSlots: turnAtOnce,
        getIntegrationByInternalId: async () => null,
        createOrUpdateIntegration: async () => ({ id: 'channel-1' }),
        spendConnectLink: async () => undefined,
        getConnectLinkOrganization: async () => 'org-1',
        startConnectLink: async (token: string) => {
          extra.started?.push(token);
          return { url: 'https://network.example/oauth' };
        },
      },
      {
      startRefreshWorkflow: async () => false,
      addMissingSettings: async () => undefined,
    },
      {
        getOrgById: async () =>
          extra.org === undefined
            ? { id: 'org-1', isTrailing: false, createdAt: new Date() }
            : extra.org,
        getOrgByIdWithSubscription: async () =>
          extra.org === undefined
            ? { id: 'org-1', isTrailing: false, createdAt: new Date() }
            : extra.org,
      },
      {},
      {
        check: async () => ({
          can: () => extra.canCreateChannel ?? true,
        }),
      },
      automations()
    );
  };

  it('hands its address back to be offered, never to be followed', async () => {
    const deleted: string[] = [];
    const result = await controller(
      {
        'login:state-1': 'verifier',
        'organization:state-1': 'org-1',
        'continue:state-1': 'https://client.example.com/done',
      },
      deleted
    ).connectSocialMedia('network', {
      state: 'state-1',
      code: 'code',
      timezone: '0',
    });

    assert.equal(result.continueURL, 'https://client.example.com/done');
    assert.equal(result.returnURL, undefined);
    assert.ok(deleted.includes('continue:state-1'));
  });

  it("refuses to start once the workspace's plan has no channel left, without a billing answer", async () => {
    const started: string[] = [];
    await assert.rejects(
      controller({}, [], { canCreateChannel: false, started }).startConnectLink(
        'token'
      ),
      (err: any) => err.getStatus() === 400 && /channel limit/.test(err.message)
    );
    assert.deepEqual(started, []);
  });

  it('reads a removed workspace as an expired link', async () => {
    const started: string[] = [];
    await assert.rejects(
      controller({}, [], {
        org: { id: 'org-1', deletedAt: new Date() },
        started,
      }).startConnectLink('token'),
      (err: any) => err.getStatus() === 404
    );
    assert.deepEqual(started, []);
  });

  it('starts the sign-in while the plan has room', async () => {
    const started: string[] = [];
    assert.deepEqual(
      await controller({}, [], { started }).startConnectLink('token'),
      { url: 'https://network.example/oauth' }
    );
    assert.deepEqual(started, ['token']);
  });
});

describe('the link a connect came through', { skip: !canLoad }, () => {
  it('is spent once the channel is saved', async () => {
    const { writes, spent } = await attempt(
      { isBetweenSteps: false, authenticate: login('account-1') },
      null
    );
    assert.equal(writes.length, 1);
    assert.deepEqual(spent, ['state-1']);
  });

  it('stays usable after a sign-in that failed or was cancelled', async () => {
    for (const authenticate of [
      async () => 'The user cancelled',
      async () => {
        throw new Error('access_denied');
      },
    ]) {
      const { writes, spent } = await attempt(
        { isBetweenSteps: false, authenticate },
        null
      );
      assert.equal(writes.length, 0);
      assert.deepEqual(spent, []);
    }
  });
});

describe('the comment automations of a connected channel', { skip: !canLoad }, () => {
  // Without it Meta sends a reconnected channel's comments only after the
  // daily subscription; the call is a no-op while comment automations are off
  it('subscribes the saved channel, a reconnect too', async () => {
    for (const refresh of [null, 'account-1']) {
      const { subscribed } = await attempt(
        { isBetweenSteps: false, authenticate: login('account-1') },
        refresh
      );
      assert.deepEqual(subscribed, ['org-1/channel-1'], String(refresh));
    }
  });

  it('subscribes nothing when the sign-in saved no channel', async () => {
    const { subscribed } = await attempt(
      { isBetweenSteps: false, authenticate: async () => 'The user cancelled' },
      null
    );
    assert.deepEqual(subscribed, []);
  });
});

// POST /integrations/social-connect/:integration with whatever Redis holds
// under the state, and the channel the workspace may already have under the
// id the provider answers with
const connectAs = async (
  integration: string,
  provider: Record<string, unknown>,
  redis: Record<string, string>,
  existing: { providerIdentifier: string } | null = null
) => {
  const deleted: string[] = [];
  ioRedis.get = async (key: string) => redis[key] ?? null;
  ioRedis.del = async (key: string) => {
    deleted.push(key);
    return 1;
  };
  const writes: any[][] = [];
  const lookups: string[] = [];
  const controller = new NoAuthIntegrationsController(
    {
      getAllowedSocialsIntegrations: () => ['network', 'other', 'typed'],
      getSocialIntegration: () => provider,
    },
    {
      assertConnectAllowed: () => undefined,
      checkPreviousConnections: async () => false,
      migrateIntegration: async () => undefined,
      migrateIntegrationOnConnect: async () => undefined,
      getIntegrationByInternalId: async (_org: string, id: string) => {
        lookups.push(id);
        return existing;
      },
      withChannelSlots: turnAtOnce,
      createOrUpdateIntegration: async (...args: any[]) => {
        writes.push(args);
        return { id: 'channel-1' };
      },
      spendConnectLink: async () => undefined,
    },
    {
      startRefreshWorkflow: async () => false,
      addMissingSettings: async () => undefined,
    },
    { getOrgByIdWithSubscription: async () => ({ id: 'org-1', isTrailing: false }) },
    {},
    planWithRoom,
    automations()
  );
  const result = await controller
    .connectSocialMedia(integration, {
      state: 'state-1',
      code: Buffer.from('{"apiKey":"typed"}').toString('base64'),
      timezone: '0',
    })
    .catch((err: unknown) => ({ failed: err }));
  return { result, writes, deleted, lookups };
};

// A provider whose account id comes from what the person typed
const typed = (id = 'account-1') => ({
  customFields: async () => [],
  isBetweenSteps: false,
  authenticate: login(id),
});
const live = {
  'login:state-1': 'verifier',
  'organization:state-1': 'org-1',
};
const expired = (result: any) =>
  result.failed?.getStatus?.() === 400 &&
  /expired or was already used/.test(result.failed.message);

describe('a connect state', { skip: !canLoad }, () => {
  it('connects only the provider it was issued for', async () => {
    const { result, writes } = await connectAs('typed', typed(), {
      ...live,
      'provider:state-1': 'network',
    });
    assert.ok(expired(result));
    assert.equal(writes.length, 0);
  });

  it('is refused to a credential provider once it is no longer live', async () => {
    const { result, writes } = await connectAs('typed', typed(), {
      'organization:state-1': 'org-1',
      'provider:state-1': 'typed',
    });
    assert.ok(expired(result));
    assert.equal(writes.length, 0);
  });

  it("is spent by the credential connect that saved a channel, and only then", async () => {
    const saved = await connectAs('typed', typed(), {
      ...live,
      'provider:state-1': 'typed',
    });
    assert.equal(saved.writes.length, 1);
    assert.ok(saved.deleted.includes('login:state-1'));

    const wrongKey = await connectAs(
      'typed',
      { ...typed(), authenticate: async () => 'Invalid API key' },
      { ...live, 'provider:state-1': 'typed' }
    );
    assert.equal(wrongKey.writes.length, 0);
    assert.ok(!wrongKey.deleted.includes('login:state-1'));
  });

  it('issued before states named their provider, still connects', async () => {
    for (const provider of [
      typed(),
      { isBetweenSteps: false, authenticate: login('account-1') },
    ]) {
      const { writes } = await connectAs('network', provider, live);
      assert.equal(writes.length, 1);
    }
  });
});

describe("another provider's channel", { skip: !canLoad }, () => {
  const taken = { providerIdentifier: 'x' };

  it('is never replaced by a credential, web3 or custom-instance connect', async () => {
    for (const provider of [
      typed('1234567890'),
      { isWeb3: true, isBetweenSteps: false, authenticate: login('1234567890') },
      {
        externalUrl: async () => ({}),
        isBetweenSteps: false,
        authenticate: login('1234567890'),
      },
    ]) {
      const { result, writes, lookups } = await connectAs(
        'typed',
        provider,
        live,
        taken
      );
      assert.ok(result.failed instanceof NotEnoughScopes);
      assert.match(result.failed.message, /already connected to this workspace/);
      assert.equal(writes.length, 0);
      assert.deepEqual(lookups, ['1234567890']);
    }
  });

  it("does not stop a reconnect of the provider's own channel", async () => {
    const { writes } = await connectAs('typed', typed(), live, {
      providerIdentifier: 'typed',
    });
    assert.equal(writes.length, 1);
  });

  it('is left to the save for a platform that issued the id itself', async () => {
    const { writes, lookups } = await connectAs(
      'network',
      { isBetweenSteps: false, authenticate: login('1234567890') },
      live,
      taken
    );
    assert.equal(writes.length, 1);
    // the channel limit's lookup only: the id is a channel here already
    assert.deepEqual(lookups, ['1234567890']);
  });
});

// The callback of a workspace that has the channels `channels` (internal
// ids, the `disconnected` ones among them waiting for a reconnect) and whose
// plan takes `slots`. The plan answers as PermissionsService.check does, from
// what is saved by the time it is asked, a disconnected channel left out; a
// save takes a moment, as a database write does.
const limited = (
  channels: string[],
  slots: number,
  provider: Record<string, unknown>,
  redis: Record<string, string>,
  turn: (
    org: string,
    save: () => Promise<unknown>,
    busy?: string
  ) => Promise<unknown> = turnAtOnce,
  disconnected: string[] = []
) => {
  const saved = new Set(channels);
  const writes: any[][] = [];
  const asked: unknown[] = [];
  ioRedis.get = async (key: string) => redis[key] ?? null;
  ioRedis.del = async () => 1;
  const controller = new NoAuthIntegrationsController(
    {
      getAllowedSocialsIntegrations: () => ['network'],
      getSocialIntegration: () => provider,
    },
    {
      assertConnectAllowed: () => undefined,
      checkPreviousConnections: async () => false,
      // moves the channel to the id the new provider answers with
      migrateIntegration: async (
        _org: string,
        from: string,
        _provider: string,
        auth: { id: string }
      ) => {
        if (saved.delete(from)) {
          saved.add(auth.id);
        }
      },
      migrateIntegrationOnConnect: async () => undefined,
      withChannelSlots: turn,
      getIntegrationByInternalId: async (_org: string, id: string) =>
        saved.has(id) ? { internalId: id, providerIdentifier: 'network' } : null,
      createOrUpdateIntegration: async (...args: any[]) => {
        await wait(30);
        saved.add(String(args[6]));
        writes.push(args);
        return { id: `row-${args[6]}` };
      },
      spendConnectLink: async () => undefined,
    },
    {
      startRefreshWorkflow: async () => false,
      addMissingSettings: async () => undefined,
    },
    {
      getOrgByIdWithSubscription: async () => ({
        id: 'org-1',
        isTrailing: false,
        createdAt: new Date(),
      }),
    },
    {},
    {
      check: async (...args: unknown[]) => {
        asked.push(args);
        return {
          can: () =>
            [...saved].filter((id) => !disconnected.includes(id)).length < slots,
        };
      },
    },
    automations()
  );
  const connect = (code = 'code') =>
    controller
      .connectSocialMedia('network', { state: 'state-1', code, timezone: '0' })
      .catch((err: unknown) => ({ failed: err }));
  return { connect, writes, asked, saved };
};

const overTheLimit = (result: any) =>
  result.failed instanceof NotEnoughScopes &&
  /reached the channel limit of its plan/.test(result.failed.message);

describe('the channel limit when the callback saves a channel', { skip: !canLoad }, () => {
  const oauth = { isBetweenSteps: false, authenticate: login('account-1') };

  it('refuses a new channel once the plan has no slot left, before saving it, an enterprise connect too', async () => {
    for (const state of [
      live,
      // what POST /enterprise/url stores with the state
      {
        ...live,
        'webhookUrl:state-1': 'https://reseller.example/hook',
        'redirect:state-1': 'https://reseller.example/done',
      },
    ]) {
      const { connect, writes } = limited(['a', 'b'], 2, oauth, state);
      assert.ok(overTheLimit(await connect()));
      assert.equal(writes.length, 0);
    }
  });

  it('saves a new channel while the plan has room', async () => {
    const { connect, writes } = limited(['a'], 2, oauth, live);
    await connect();
    assert.equal(writes.length, 1);
  });

  it('lets a reconnect of a channel the workspace has through at the limit, without asking the plan', async () => {
    const { connect, writes, asked } = limited(['account-1', 'b'], 2, oauth, {
      ...live,
      'refresh:state-1': 'account-1',
    });
    await connect();
    assert.equal(writes.length, 1);
    assert.equal(asked.length, 0);
  });

  it('lets a reconnect of a disconnected channel through at the limit, taking no slot', async () => {
    // one slot, held by "b": the disconnected channel holds none
    const { connect, writes, asked, saved } = limited(
      ['account-1', 'b'],
      1,
      oauth,
      { ...live, 'refresh:state-1': 'account-1' },
      turnAtOnce,
      ['account-1']
    );
    const result: any = await connect();
    assert.equal(result.failed, undefined);
    assert.equal(writes.length, 1);
    assert.equal(asked.length, 0);
    assert.deepEqual([...saved], ['account-1', 'b']);
  });

  it('saves a reconnect without waiting for the turn a page save holds', { timeout: 5000 }, async () => {
    let turns = 0;
    const { connect, writes } = limited(
      ['account-1'],
      1,
      oauth,
      { ...live, 'refresh:state-1': 'account-1' },
      () => {
        turns++;
        // held by a page save that does not finish
        return new Promise(() => undefined);
      }
    );
    const result: any = await connect();
    assert.equal(result.failed, undefined);
    assert.equal(writes.length, 1);
    assert.equal(turns, 0);
  });

  it('asks a new channel that waited 30 seconds for the turn to start again from Add Channel', async () => {
    const keys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
    const before = keys.map((key) => process.env[key]);
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_spec';
    process.env.STRIPE_SECRET_KEY = 'sk_spec';
    const { connect, writes } = limited(
      ['a'],
      2,
      oauth,
      live,
      IntegrationService.prototype.withChannelSlots
    );
    // another save holds the turn throughout
    ioRedis.set = async () => null;
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    try {
      let settled: any;
      connect().then((result) => (settled = result));
      let waited = 0;
      while (!settled && waited < 60 * 1000) {
        await new Promise((resolve) => setImmediate(resolve));
        if (!settled) {
          mock.timers.tick(200);
          waited += 200;
        }
      }
      assert.ok(waited >= 30 * 1000 && waited <= 30 * 1000 + 400, `${waited}`);
      assert.equal(settled.failed?.getStatus?.(), 409);
      assert.match(settled.failed.message, /start again from Add Channel/);
      assert.equal(writes.length, 0);
    } finally {
      mock.timers.reset();
      ioRedis.set = redisSet;
      keys.forEach((key, i) =>
        before[i] === undefined
          ? delete process.env[key]
          : (process.env[key] = before[i])
      );
    }
  });

  it('counts a connect whose ?refresh= names an account the workspace does not have', async () => {
    const { connect, writes } = limited(['a', 'b'], 2, oauth, {
      ...live,
      'refresh:state-1': 'account-1',
    });
    assert.ok(overTheLimit(await connect()));
    assert.equal(writes.length, 0);
  });

  it('lets a channel a migration moved to its new id through at the limit', async () => {
    const { connect, writes } = limited(['old-1'], 1, oauth, {
      ...live,
      'refresh:state-1': 'old-1',
    });
    await connect();
    assert.equal(writes.length, 1);
    assert.equal(writes[0][6], 'account-1');
  });

  it('lets only one of two connects finished together take the last slot', async () => {
    const keys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
    const before = keys.map((key) => process.env[key]);
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_spec';
    process.env.STRIPE_SECRET_KEY = 'sk_spec';
    try {
      // A credential provider keeps its state until a channel is saved, so
      // one state can carry two accounts typed in two tabs.
      const { connect, writes } = limited(
        ['a'],
        2,
        {
          customFields: async () => [],
          isBetweenSteps: false,
          authenticate: async ({ code }: { code: string }) =>
            login(Buffer.from(code, 'base64').toString())(),
        },
        live,
        IntegrationService.prototype.withChannelSlots
      );
      // Redis as the turn uses it: SET NX answers null while the key is held
      const held = new Map<string, string>();
      const states = ioRedis.get;
      ioRedis.set = async (key: string, value: string, ...args: unknown[]) => {
        if (args.includes('NX') && held.has(key)) {
          return null;
        }
        held.set(key, value);
        return 'OK';
      };
      ioRedis.get = async (key: string) => held.get(key) ?? states(key);
      ioRedis.del = async (key: string) => (held.delete(key) ? 1 : 0);

      const results = await Promise.all(
        ['account-1', 'account-2'].map((id) =>
          connect(Buffer.from(id).toString('base64'))
        )
      );

      assert.equal(writes.length, 1);
      assert.equal(results.filter(overTheLimit).length, 1);
      assert.equal(held.size, 0);
    } finally {
      keys.forEach((key, i) =>
        before[i] === undefined
          ? delete process.env[key]
          : (process.env[key] = before[i])
      );
    }
  });
});

describe("a connect link's page save", { skip: !canLoad }, () => {
  it("hands the save a count of the channels the plan has left, and the plan's channel count", async () => {
    ioRedis.get = async (key: string) =>
      ({ 'organization:state-1': 'org-1' } as Record<string, string>)[key] ??
      null;
    const calls: any[][] = [];
    const counted: string[] = [];
    const controller = new NoAuthIntegrationsController(
      {},
      {
        saveProviderPage: async (...args: any[]) => {
          calls.push(args);
          return { success: true, id: 'row-1', ids: ['row-1'] };
        },
      },
      {},
      {
        getOrgByIdWithSubscription: async () => ({
          id: 'org-1',
          subscription: { totalChannels: 7 },
        }),
      },
      {},
      {
        channelsLeft: async (org: string) => {
          counted.push(org);
          return 3;
        },
      },
      automations()
    );

    const body = { state: 'state-1', pages: [{ page: 'p1' }] };
    await controller.saveProviderPage('row-1', body);

    assert.deepEqual(calls[0].slice(0, 3), ['org-1', 'row-1', body]);
    assert.equal(await calls[0][3](), 3);
    assert.deepEqual(counted, ['org-1']);
    assert.equal(calls[0][4], 7);
  });

  const savingController = (
    calls: any[][],
    automationService: Record<string, unknown> = automations()
  ) =>
    new NoAuthIntegrationsController(
      {},
      {
        saveProviderPage: async (...args: any[]) => {
          calls.push(args);
          return { success: true, id: 'page-2', ids: ['row-1', 'page-2'] };
        },
      },
      {},
      {
        getOrgByIdWithSubscription: async () => ({
          id: 'org-1',
          subscription: { totalChannels: 7 },
        }),
      },
      {},
      { channelsLeft: async () => 3 },
      automationService
    );

  // Without it Meta sends a page's comments only after the daily
  // subscription; the call is a no-op while comment automations are off
  it('subscribes every saved page to its comment automations', async () => {
    ioRedis.get = async (key: string) =>
      ({ 'organization:state-1': 'org-1' } as Record<string, string>)[key] ??
      null;
    const subscribed: string[] = [];

    await savingController([], automations(subscribed)).saveProviderPage('row-1', {
      state: 'state-1',
      pages: [{ page: 'p1' }, { page: 'p2' }],
    });
    assert.deepEqual(subscribed, ['org-1/row-1', 'org-1/page-2']);
  });

  it('never fails a page save over the subscription', async () => {
    ioRedis.get = async (key: string) =>
      ({ 'organization:state-1': 'org-1' } as Record<string, string>)[key] ??
      null;
    const controller = savingController([], {
      subscribeIntegration: async () => {
        throw new Error('Meta is down');
      },
    });

    assert.deepEqual(
      await controller.saveProviderPage('row-1', {
        state: 'state-1',
        pages: [{ page: 'p1' }],
      }),
      { success: true, id: 'page-2', ids: ['row-1', 'page-2'] }
    );
  });

  it('refuses several pages for a link that allows one, before anything is asked or saved', async () => {
    ioRedis.get = async (key: string) =>
      ({
        'organization:state-1': 'org-1',
        'singlePage:state-1': '1',
      } as Record<string, string>)[key] ?? null;
    const calls: any[][] = [];

    await assert.rejects(
      savingController(calls).saveProviderPage('row-1', {
        state: 'state-1',
        pages: [{ page: 'p1' }, { page: 'p2' }],
      }),
      (err: any) =>
        err?.getStatus?.() === 400 && /adds one page or account/.test(err.message)
    );
    assert.equal(calls.length, 0);

    // one page, in either shape, is the save it allows
    await savingController(calls).saveProviderPage('row-1', {
      state: 'state-1',
      pages: [{ page: 'p1' }],
    });
    await savingController(calls).saveProviderPage('row-1', {
      state: 'state-1',
      page: 'p1',
    });
    assert.equal(calls.length, 2);
  });

  it('takes several pages for a link that allows them, or one made before the choice existed', async () => {
    ioRedis.get = async (key: string) =>
      ({ 'organization:state-1': 'org-1' } as Record<string, string>)[key] ??
      null;
    const calls: any[][] = [];

    await savingController(calls).saveProviderPage('row-1', {
      state: 'state-1',
      pages: [{ page: 'p1' }, { page: 'p2' }],
    });
    assert.equal(calls.length, 1);
  });

  it('is capped per IP like starting the link', () => {
    const throttling = (name: string) => {
      const handler = NoAuthIntegrationsController.prototype[name];
      return Object.fromEntries(
        Reflect.getMetadataKeys(handler)
          .filter((key: unknown) => /THROTTLER|__guards__/.test(String(key)))
          .map((key: unknown) => [String(key), Reflect.getMetadata(key, handler)])
      );
    };
    const save = throttling('saveProviderPage');
    assert.ok(Object.keys(save).length > 1);
    assert.deepEqual(save, throttling('startConnectLink'));
  });
});

describe('every place that issues a connect state', () => {
  // Source files that keep a code verifier under a state also say which
  // provider the state is for, so a new issuer cannot forget it
  const roots = ['../../../../../apps', '../../../../../libraries'].map((rel) =>
    fileURLToPath(new URL(rel, import.meta.url))
  );
  const sources: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) {
        continue;
      }
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        walk(path);
      } else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) {
        sources.push(path);
      }
    }
  };
  roots.forEach(walk);

  it('binds it to its provider', () => {
    const issuers = sources.filter((path) =>
      /ioRedis\.set\(`login:\$\{state\}`/.test(readFileSync(path, 'utf8'))
    );
    assert.equal(issuers.length, 4, issuers.join('\n'));
    for (const path of issuers) {
      assert.match(
        readFileSync(path, 'utf8'),
        /`provider:\$\{state\}`,\s*(integrationProvider|provider)\.identifier,/,
        path
      );
    }
  });
});

// The callback reads the trial the way the app does: with the subscription, a
// Stripe trial is the flag the webhook keeps, however long ago the workspace
// signed up. Loaded without it, a trial started at checkout weeks after
// signing up read as over here.
describe('the trial at the end of a connect', { skip: !canLoad }, () => {
  const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY', 'TRIAL_FEATURE_LOCKS'];
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  };
  const stripeTrial = {
    id: 'org-1',
    isTrailing: true,
    createdAt: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000),
    subscription: { isLifetime: false, subscriptionTier: 'PRO' },
  };
  const lockedProvider = {
    name: 'X',
    trialLocked: true,
    authenticate: login('x-account-1'),
  };
  const billing = (locks: boolean) => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
    process.env.STRIPE_SECRET_KEY = 'spec';
    if (locks) {
      process.env.TRIAL_FEATURE_LOCKS = 'true';
    } else {
      delete process.env.TRIAL_FEATURE_LOCKS;
    }
  };

  it('connects a provider locked for the trial with TRIAL_FEATURE_LOCKS off', async () => {
    billing(false);
    try {
      const { writes, result } = await attempt(lockedProvider, null, {
        org: stripeTrial,
        trialGate: true,
      });
      assert.equal((result as any)?.failed, undefined);
      assert.equal(writes.length, 1);
    } finally {
      restore();
    }
  });

  it('refuses it with the end-trial 406 with TRIAL_FEATURE_LOCKS on, for a Stripe trial started long after signup', async () => {
    billing(true);
    try {
      const { writes, result } = await attempt(lockedProvider, null, {
        org: stripeTrial,
        trialGate: true,
      });
      const failed = (result as any)?.failed;
      assert.equal(failed?.getStatus?.(), 406);
      assert.match(failed.message, /unlocks when your free trial ends/);
      assert.equal(writes.length, 0);
      // a reconnect of a channel it already has still goes through
      const reconnect = await attempt(
        { ...lockedProvider, reConnect: undefined },
        'x-account-1',
        { org: stripeTrial, trialGate: true }
      );
      assert.equal((reconnect.result as any)?.failed, undefined);
    } finally {
      restore();
    }
  });

  // One trial per channel, as in Postiz: not a feature lock, so on either way.
  for (const locks of [false, true]) {
    it(`refuses a channel another workspace has, during a Stripe trial (locks ${locks ? 'on' : 'off'})`, async () => {
      billing(locks);
      try {
        const { writes, result } = await attempt(
          { authenticate: login('network-1') },
          null,
          { org: stripeTrial, previouslyConnected: true }
        );
        assert.equal((result as any)?.failed?.getStatus?.(), 412);
        assert.equal(writes.length, 0);
      } finally {
        restore();
      }
    });
  }

  it('lets that channel in once the trial is over', async () => {
    billing(true);
    try {
      const { writes } = await attempt(
        { authenticate: login('network-1') },
        null,
        { org: { ...stripeTrial, isTrailing: false }, previouslyConnected: true }
      );
      assert.equal(writes.length, 1);
    } finally {
      restore();
    }
  });
});

// A refused connect or reconnect left nothing in the logs unless the token
// exchange threw, so a customer's report could not be confirmed (upstream
// 388ba9031). Logged with the provider, workspace and channel, never with a
// token, a handle or the id of an account that is not a channel here.
describe('a refused connect in the logs', { skip: !canLoad }, () => {
  const logs = (t: any) => {
    const logged = t.mock.method(console, 'log', () => undefined);
    return () =>
      logged.mock.calls
        .map((call: any) => call.arguments.join(' '))
        .filter((line: string) => /^(Connect|Reconnect) /.test(line));
  };

  it('names the workspace of an expired or used link', async (t) => {
    const lines = logs(t);
    const { result } = await connectAs('typed', typed(), {
      'organization:state-1': 'org-1',
    });
    assert.ok(expired(result));
    assert.deepEqual(lines(), [
      'Connect link expired or already used for typed in organization org-1',
    ]);
  });

  it("gives the provider's reason, and the channel of a reconnect", async (t) => {
    const lines = logs(t);
    await attempt(
      { isBetweenSteps: false, authenticate: async () => 'Invalid API key' },
      null
    );
    await attempt(
      {
        isBetweenSteps: false,
        authenticate: login('account-1'),
        reConnect: async () => {
          throw new Error('This page is no longer available to this login');
        },
      },
      'page-1'
    );
    assert.deepEqual(lines(), [
      'Connect rejected for network in organization org-1: Invalid API key',
      'Connect rejected for network in organization org-1, reconnect of channel page-1: This page is no longer available to this login',
    ]);
  });

  it('logs a reconnect with another account without its handle or id, and still refuses it', async (t) => {
    const lines = logs(t);
    const refusal = new NotEnoughScopes(
      'Please connect the same account (@bakery.shop) that needs to be refreshed'
    );
    const { result, writes } = await attempt(
      { isBetweenSteps: false, authenticate: login('account-2') },
      'account-1',
      {
        migrate: async () => {
          throw refusal;
        },
      }
    );
    assert.equal(result.failed, refusal);
    assert.equal(writes.length, 0);
    assert.deepEqual(lines(), [
      'Reconnect rejected for network channel account-1 in organization org-1: Please connect the same account (@[hidden]) that needs to be refreshed',
    ]);
  });

  it('logs nothing for a connect that went through', async (t) => {
    const lines = logs(t);
    const { writes } = await attempt(
      { isBetweenSteps: false, authenticate: login('account-1') },
      'account-1'
    );
    assert.equal(writes.length, 1);
    assert.deepEqual(lines(), []);
  });
});
