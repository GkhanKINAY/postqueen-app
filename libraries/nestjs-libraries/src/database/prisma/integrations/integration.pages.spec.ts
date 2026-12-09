import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, it, mock } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';

// As in integration.profile.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the service
// imports is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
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
let IntegrationRepository: any;
let ioRedis: any;
let redis: Record<string, any> = {};
// The repository builds its storage when constructed: keep it the local one.
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (canLoadService) {
    ({ IntegrationService } = await import('./integration.service.ts'));
    ({ IntegrationRepository } = await import('./integration.repository.ts'));
    ({ ioRedis } = await import('../../../redis/redis.service.ts'));
    redis = { set: ioRedis.set, get: ioRedis.get, del: ioRedis.del };
  }
});
after(() => {
  if (ioRedis) {
    Object.assign(ioRedis, redis);
  }
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

// The row a fresh login left waiting for its page to be picked.
const freshLogin = (overrides: Record<string, unknown> = {}) => ({
  id: 'fresh',
  organizationId: 'org',
  providerIdentifier: 'youtube',
  type: 'social',
  internalId: 'login-b',
  rootInternalId: 'login-b',
  inBetweenSteps: true,
  token: 'user-token-b',
  refreshToken: 'refresh-b',
  tokenExpiration: new Date('2026-10-27T12:00:00Z'),
  platformUserId: null,
  ...overrides,
});

const serviceSaving = (
  row: Record<string, unknown>,
  answer: { id: string } | null = { id: 'kept' },
  connected: Record<string, unknown> | null = null,
  provider: Record<string, unknown> = {}
) => {
  const saved: Array<{
    id: string;
    params: Record<string, unknown>;
    read: Record<string, unknown>;
  }> = [];
  const service = new IntegrationService(
    {
      getIntegrationByIdNotDeleted: async () => row,
      getIntegrationByInternalId: async () => connected,
      checkForDeletedOnceAndUpdate: async () => undefined,
      updateIntegration: async (
        id: string,
        params: Record<string, unknown>,
        read: Record<string, unknown>
      ) => {
        saved.push({ id, params, read });
        return answer;
      },
    },
    {},
    {
      getSocialIntegration: () => ({
        fetchPageInformation: async () => ({
          id: 'page-1',
          name: 'Brand channel',
          picture: '',
          access_token: 'page-token',
          username: 'brand',
        }),
        ...provider,
      }),
    },
    {},
    {},
    {},
    {}
  );
  return { service, saved };
};

describe('IntegrationService.saveProviderPage', { skip: !canLoadService }, () => {
  it("hands the picked page the fresh login's identity and refresh token", async () => {
    const { service, saved } = serviceSaving(freshLogin());

    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });

    assert.equal(saved.length, 1);
    assert.equal(saved[0].params.rootInternalId, 'login-b');
    assert.equal(saved[0].params.refreshToken, 'refresh-b');
    assert.deepEqual(
      saved[0].params.tokenExpiration,
      new Date('2026-10-27T12:00:00Z')
    );
  });

  it('never sends an empty refresh token or identity over a stored one', async () => {
    const { service, saved } = serviceSaving(
      freshLogin({ refreshToken: '', rootInternalId: null })
    );

    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });

    assert.equal('refreshToken' in saved[0].params, false);
    assert.equal('rootInternalId' in saved[0].params, false);
  });

  // The page's earlier row keeps living: under the new login's root, the
  // previous login's refresh token would keep renewing it.
  it("sends the login's refresh token with its root even when it is empty", async () => {
    const { service, saved } = serviceSaving(freshLogin({ refreshToken: '' }));

    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });

    assert.equal(saved[0].params.rootInternalId, 'login-b');
    assert.equal(saved[0].params.refreshToken, '');
  });

  // YouTube's "made for kids" answer for the channel, which Create Post
  // starts a video with.
  it('keeps what the platform says about the page, and nothing when it says nothing', async () => {
    const kids = [
      { title: 'Made for kids', description: '', type: 'checkbox', value: true },
    ];
    const told = serviceSaving(freshLogin(), { id: 'kept' }, null, {
      fetchPageInformation: async () => ({
        id: 'page-1',
        name: 'Kids TV',
        picture: '',
        access_token: 'page-token',
        username: 'kids',
        additionalSettings: kids,
      }),
    });
    await told.service.saveProviderPage('org', 'fresh', { page: 'page-1' });
    assert.equal(told.saved[0].params.additionalSettings, JSON.stringify(kids));

    const silent = serviceSaving(freshLogin());
    await silent.service.saveProviderPage('org', 'fresh', { page: 'page-1' });
    assert.equal('additionalSettings' in silent.saved[0].params, false);
  });

  // Several pages in one save only where the provider takes them, as
  // upstream's multiAdd: YouTube (this login) picks one.
  it('refuses several pages for a provider that connects one at a time, before asking about any', async () => {
    let asked = 0;
    const { service, saved } = serviceSaving(freshLogin(), { id: 'kept' }, null, {
      fetchPageInformation: async () => {
        asked++;
        return { id: 'page-1', name: 'Brand', picture: '', access_token: 't', username: 'b' };
      },
    });

    await assert.rejects(
      service.saveProviderPage('org', 'fresh', {
        pages: [{ page: 'page-1' }, { page: 'page-2' }],
      }),
      (err: any) =>
        err?.getStatus?.() === 400 && /adds one per sign-in/.test(err.message)
    );
    assert.equal(asked, 0);
    assert.equal(saved.length, 0);

    // one page, in either shape, is still saved
    await service.saveProviderPage('org', 'fresh', { pages: [{ page: 'page-1' }] });
    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });
    assert.equal(saved.length, 2);
  });

  // Saving several distinct pages is covered with the plan below
  it('takes several pages in one save for a multiAdd provider', async () => {
    const asked: unknown[] = [];
    const { service, saved } = serviceSaving(freshLogin(), { id: 'kept' }, null, {
      multiAdd: true,
      fetchPageInformation: async (_token: string, data: unknown) => {
        asked.push(data);
        return { id: 'page-1', name: 'Brand', picture: '', access_token: 't', username: 'b' };
      },
    });

    // both picks are looked up; they resolve to one page, saved once
    await service.saveProviderPage('org', 'fresh', {
      pages: [{ page: 'page-1' }, { page: 'page-1-again' }],
    });
    assert.deepEqual(asked, [{ page: 'page-1' }, { page: 'page-1-again' }]);
    assert.equal(saved.length, 1);
  });

  it('saves the page only on the channel as it was read', async () => {
    const { service, saved } = serviceSaving(freshLogin());

    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });

    assert.equal(saved[0].read.providerIdentifier, 'youtube');
    assert.equal(saved[0].read.internalId, 'login-b');
  });

  it("refuses a page that is already another provider's channel, before writing anything", async () => {
    const { service, saved } = serviceSaving(freshLogin(), { id: 'kept' }, {
      id: 'standalone',
      providerIdentifier: 'instagram-standalone',
    });

    await assert.rejects(
      service.saveProviderPage('org', 'fresh', { page: 'page-1' }),
      (err: any) =>
        err?.getStatus?.() === 400 &&
        /already connected as another channel/.test(err.message)
    );
    assert.equal(saved.length, 0);
  });

  it('saves a page this provider already has here, as before', async () => {
    const { service, saved } = serviceSaving(freshLogin(), { id: 'kept' }, {
      id: 'earlier',
      providerIdentifier: 'youtube',
    });

    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });

    assert.equal(saved.length, 1);
  });

  // A renewal writes inBetweenSteps: false, also over a channel that never
  // picked its page; the channel list shows it as unfinished again.
  it('takes the pick of a channel a renewal turned the flag off for, while it still holds the login id', async () => {
    const { service, saved } = serviceSaving(
      freshLogin({ inBetweenSteps: false }),
      { id: 'kept' },
      null,
      { pageRequiredToPost: true }
    );

    await service.saveProviderPage('org', 'fresh', { page: 'page-1' });

    assert.equal(saved.length, 1);
    assert.equal(saved[0].params.internalId, 'page-1');
  });

  it('refuses a pick for a channel that already has its page, or posts with the login itself', async () => {
    for (const [row, provider] of [
      [freshLogin({ inBetweenSteps: false, internalId: 'page-0' }), { pageRequiredToPost: true }],
      [freshLogin({ inBetweenSteps: false }), {}],
      [
        freshLogin({ inBetweenSteps: false, internalId: '1001', rootInternalId: '1001' }),
        { pageRequiredToPost: true, isPageId: (id: string) => /^\d+$/.test(id) },
      ],
    ] as const) {
      const { service, saved } = serviceSaving(row, { id: 'kept' }, null, provider);

      await assert.rejects(
        service.saveProviderPage('org', 'fresh', { page: 'page-1' }),
        (err: any) => err?.getStatus?.() === 400
      );
      assert.equal(saved.length, 0);
    }
  });

  it('refuses the save when the channel became another one meanwhile', async () => {
    const { service } = serviceSaving(freshLogin(), null);

    await assert.rejects(
      service.saveProviderPage('org', 'fresh', { page: 'page-1' }),
      (err: any) => err?.getStatus?.() === 400
    );
  });
});

// A picker save in a workspace whose channels are `rows` and whose plan
// takes `slots`. `channelsLeft` answers as PermissionsService.channelsLeft
// does, from the live channels saved by the time it is asked (undefined
// slots: billing off, no limit); a write takes a moment, as a database
// write does. `enabled` records what each write was allowed to switch back
// on, and a row that may be switched on is.
type Row = {
  id: string;
  internalId: string;
  providerIdentifier: string;
  inBetweenSteps?: boolean;
  refreshNeeded?: boolean;
  disabled?: boolean;
  autoDisabledAt?: Date | null;
  deletedAt?: Date | null;
};
const workspace = (rows: Row[], slots?: number) => {
  const writes: string[] = [];
  const enabled: Record<string, boolean> = {};
  const fetched: unknown[] = [];
  const live = () => rows.filter((row) => !row.deletedAt);
  const switchOn = (row: Row | undefined, mayEnable: boolean) => {
    if (row?.disabled && row.autoDisabledAt && mayEnable) {
      Object.assign(row, { disabled: false, autoDisabledAt: null });
    }
  };
  const service = new IntegrationService(
    {
      getIntegrationsList: async () => live(),
      getIntegrationByIdNotDeleted: async (_org: string, id: string) =>
        live().find((row) => row.id === id) ?? null,
      getIntegrationByInternalId: async (_org: string, internalId: string) =>
        live().find((row) => row.internalId === internalId) ?? null,
      checkForDeletedOnceAndUpdate: async () => undefined,
      updateIntegration: async (
        id: string,
        params: Record<string, any>,
        _read: unknown,
        mayEnable: boolean
      ) => {
        await wait(5);
        enabled[params.internalId] = mayEnable;
        const row = live().find((r) => r.id === id && r.inBetweenSteps);
        if (!row) {
          return null;
        }
        const earlier = live().find(
          (r) => r.internalId === params.internalId && r.id !== id
        );
        switchOn(earlier || row, mayEnable);
        if (earlier) {
          row.deletedAt = new Date();
          Object.assign(earlier, { refreshNeeded: false });
        } else {
          Object.assign(row, {
            internalId: params.internalId,
            inBetweenSteps: false,
            refreshNeeded: false,
          });
        }
        writes.push(`page:${params.internalId}`);
        return { id: earlier?.id ?? id };
      },
      createExtraProviderPage: async (
        template: Row,
        page: { internalId: string },
        mayEnable: boolean
      ) => {
        await wait(5);
        enabled[page.internalId] = mayEnable;
        const earlier = rows.find((r) => r.internalId === page.internalId);
        switchOn(earlier, mayEnable);
        if (earlier) {
          Object.assign(earlier, { deletedAt: null, refreshNeeded: false });
        } else {
          rows.push({
            id: `row-${page.internalId}`,
            internalId: page.internalId,
            providerIdentifier: template.providerIdentifier,
          });
        }
        writes.push(`extra:${page.internalId}`);
        return { id: earlier?.id ?? `row-${page.internalId}` };
      },
    },
    {},
    {
      // A provider that takes several pages at once (multiAdd)
      getSocialIntegration: () => ({
        multiAdd: true,
        fetchPageInformation: async (_token: string, data: any) => {
          fetched.push(data);
          return {
            id: data.page,
            name: `Page ${data.page}`,
            picture: '',
            access_token: `token-${data.page}`,
            username: data.page,
          };
        },
      }),
    },
    {},
    {},
    {},
    {}
  );
  const channelsLeft = async () =>
    slots === undefined
      ? undefined
      : slots - live().filter((row) => !row.refreshNeeded).length;
  const save = (login: string, pages: string[]) =>
    service
      .saveProviderPage(
        'org',
        login,
        { pages: pages.map((page) => ({ page })) },
        channelsLeft,
        slots ?? 0
      )
      .catch((err: unknown) => ({ failed: err }));
  return { save, writes, enabled, fetched, rows, service, channelsLeft };
};

// The row a Facebook login left waiting for its pages, and a page channel
const waiting = (id = 'login-row', internalId = 'login-1'): Row => ({
  id,
  internalId,
  providerIdentifier: 'facebook',
  inBetweenSteps: true,
});
const channel = (internalId: string, fields: Partial<Row> = {}): Row => ({
  id: `row-${internalId}`,
  internalId,
  providerIdentifier: 'facebook',
  ...fields,
});
const overTheLimit = (result: any) =>
  result?.failed?.getStatus?.() === 400 &&
  /reached the channel limit of its plan/.test(result.failed.message);

// Billing on, and Redis as the turn uses it: SET NX answers null while the
// key is held. Returns the keys still held.
const withTurns = async (run: () => Promise<void>) => {
  const keys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
  const before = keys.map((key) => process.env[key]);
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_spec';
  process.env.STRIPE_SECRET_KEY = 'sk_spec';
  const held = new Map<string, string>();
  ioRedis.set = async (key: string, value: string, ...args: unknown[]) => {
    if (args.includes('NX') && held.has(key)) {
      return null;
    }
    held.set(key, value);
    return 'OK';
  };
  ioRedis.get = async (key: string) => held.get(key) ?? null;
  ioRedis.del = async (key: string) => (held.delete(key) ? 1 : 0);
  try {
    await run();
  } finally {
    Object.assign(ioRedis, redis);
    keys.forEach((key, i) =>
      before[i] === undefined
        ? delete process.env[key]
        : (process.env[key] = before[i])
    );
  }
  return held;
};

describe('IntegrationService.saveProviderPage and the plan', { skip: !canLoadService }, () => {
  it('refuses the whole save, before writing anything, when the pages past the first need more slots than are left', async () => {
    // 3 of 4 slots used, the login's row included: two pages fit, three do not
    const { save, writes } = workspace([waiting(), channel('a'), channel('b')], 4);

    assert.ok(overTheLimit(await save('login-row', ['p1', 'p2', 'p3'])));
    assert.deepEqual(writes, []);
  });

  it('saves every page while they fit', async () => {
    const { save, writes } = workspace([waiting(), channel('a'), channel('b')], 4);

    const result = await save('login-row', ['p1', 'p2']);
    assert.equal(result.failed, undefined);
    assert.deepEqual(writes, ['page:p1', 'extra:p2']);
  });

  it('takes no slot for a page that is a live channel already', async () => {
    const { save, writes } = workspace(
      [waiting(), channel('a'), channel('p2'), channel('p3')],
      4
    );

    await save('login-row', ['p1', 'p2', 'p3']);
    assert.deepEqual(writes, ['page:p1', 'extra:p2', 'extra:p3']);
  });

  it('counts a page whose channel is disconnected as new', async () => {
    // 2 of 2 slots used: the disconnected channel holds none
    const { save, writes } = workspace(
      [waiting(), channel('a'), channel('p2', { refreshNeeded: true })],
      2
    );

    assert.ok(overTheLimit(await save('login-row', ['p1', 'p2'])));
    assert.deepEqual(writes, []);
  });

  it('counts a page whose channel was removed as new', async () => {
    const { save, writes } = workspace(
      [waiting(), channel('a'), channel('p2', { deletedAt: new Date() })],
      2
    );

    assert.ok(overTheLimit(await save('login-row', ['p1', 'p2'])));
    assert.deepEqual(writes, []);
  });

  it("gives the login's slot back when the first page is a channel already", async () => {
    // the login's row goes away, so the new second page takes its slot
    const { save, writes } = workspace([waiting(), channel('p1')], 2);

    await save('login-row', ['p1', 'p2']);
    assert.deepEqual(writes, ['page:p1', 'extra:p2']);
  });

  it("counts a page this login's own row holds as new, since the row moves on to the first page", async () => {
    // a channel put back to pick its page again still holds it
    const { save, writes } = workspace([waiting('login-row', 'p2'), channel('a')], 2);

    assert.ok(overTheLimit(await save('login-row', ['p1', 'p2'])));
    assert.deepEqual(writes, []);
  });

  it("gives no slot back for the login's row while it is disconnected", async () => {
    const { save, writes } = workspace(
      [{ ...waiting(), refreshNeeded: true }, channel('a')],
      1
    );

    assert.ok(overTheLimit(await save('login-row', ['p1'])));
    assert.deepEqual(writes, []);
  });

  it('counts the same page picked twice once', async () => {
    const { save, writes } = workspace([waiting(), channel('a')], 3);

    await save('login-row', ['p1', 'p2', 'p2']);
    assert.deepEqual(writes, ['page:p1', 'extra:p2']);
  });

  it('still saves a single page for a workspace at its limit, or past it', async () => {
    for (const slots of [2, 1]) {
      const { save, writes } = workspace([waiting(), channel('a')], slots);

      await save('login-row', ['p1']);
      assert.deepEqual(writes, ['page:p1']);
    }
  });

  it('takes any number of pages when there is no limit (billing off)', async () => {
    const { save, writes } = workspace([waiting()], undefined);
    const pages = Array.from({ length: 100 }, (_, i) => `p${i}`);

    await save('login-row', pages);
    assert.equal(writes.length, 100);
  });

  it('refuses more than 100 pages before asking the platform about any', async () => {
    const { save, writes, fetched } = workspace([waiting()], undefined);
    const pages = Array.from({ length: 101 }, (_, i) => `p${i}`);

    const result = await save('login-row', pages);
    assert.equal(result.failed?.getStatus?.(), 400);
    assert.match(result.failed.message, /at most 100/);
    assert.deepEqual(fetched, []);
    assert.deepEqual(writes, []);
  });

  it('lets only one of two saves finished together take the last slot', async () => {
    // two logins waiting for their pages, one slot left between them
    const { save, writes } = workspace(
      [waiting('login-a', 'login-1'), waiting('login-b', 'login-2')],
      3
    );

    let results: any[] = [];
    const held = await withTurns(async () => {
      results = await Promise.all([
        save('login-a', ['a1', 'a2']),
        save('login-b', ['b1', 'b2']),
      ]);
    });

    assert.equal(results.filter(overTheLimit).length, 1);
    assert.equal(writes.filter((write) => write.startsWith('extra:')).length, 1);
    assert.equal(held.size, 0);
  });

  it('takes no turn when billing is off', async () => {
    const { service } = workspace([]);
    const keys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
    const before = keys.map((key) => process.env[key]);
    keys.forEach((key) => delete process.env[key]);
    let asked = 0;
    ioRedis.set = async () => {
      asked++;
      return 'OK';
    };
    try {
      assert.equal(await service.withChannelSlots('org', async () => 'saved'), 'saved');
    } finally {
      Object.assign(ioRedis, redis);
      keys.forEach((key, i) =>
        before[i] === undefined ? undefined : (process.env[key] = before[i])
      );
    }
    assert.equal(asked, 0);
  });

  it('answers 409 when the turn has not come after 30 seconds, without saving', async () => {
    const { service } = workspace([]);
    let saved = false;
    let settled: any;
    let waited = 0;
    await withTurns(async () => {
      // another save holds the turn throughout
      ioRedis.set = async () => null;
      mock.timers.enable({ apis: ['setTimeout', 'Date'] });
      try {
        service
          .withChannelSlots('org', async () => {
            saved = true;
          })
          .then(
            () => (settled = {}),
            (failed: unknown) => (settled = { failed })
          );
        while (!settled && waited < 60 * 1000) {
          await new Promise((resolve) => setImmediate(resolve));
          if (!settled) {
            mock.timers.tick(200);
            waited += 200;
          }
        }
      } finally {
        mock.timers.reset();
      }
    });
    assert.ok(waited >= 30 * 1000 && waited <= 30 * 1000 + 400, `${waited}`);
    assert.equal(settled.failed?.getStatus?.(), 409);
    assert.match(settled.failed.message, /Please try again in a moment/);
    assert.equal(saved, false);
  });

  it('keeps a finished save when its turn cannot be given back', async () => {
    const { service } = workspace([]);
    await withTurns(async () => {
      ioRedis.del = async () => {
        throw new Error('Redis went away');
      };
      assert.equal(await service.withChannelSlots('org', async () => 'saved'), 'saved');
    });
  });

  it('gives its turn back when the save fails', async () => {
    const { service } = workspace([]);
    const held = await withTurns(async () => {
      await assert.rejects(
        service.withChannelSlots('org', async () => {
          throw new Error('failed');
        })
      );
      assert.equal(await service.withChannelSlots('org', async () => 'saved'), 'saved');
    });
    assert.equal(held.size, 0);
  });
});

describe('IntegrationService.pagePickerLimits', { skip: !canLoadService }, () => {
  const limits = (
    rows: Row[],
    slots: number | undefined,
    pageIds: string[] | undefined
  ) => {
    const { service, channelsLeft } = workspace(rows, slots);
    return service.pagePickerLimits('org', 'login-row', pageIds, channelsLeft);
  };

  it('marks the listed pages a live channel of the same provider has, and no other', async () => {
    const { connectedIds } = await limits(
      [
        // the login's own row holds p6: it moves on to the first page
        waiting('login-row', 'p6'),
        channel('p1'),
        channel('p2', { refreshNeeded: true }),
        channel('p3', { deletedAt: new Date() }),
        { id: 'row-p4', internalId: 'p4', providerIdentifier: 'instagram' },
        channel('p5', { disabled: true }),
        // a channel that is not one of the listed pages
        channel('p7'),
      ],
      10,
      ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p8']
    );

    assert.deepEqual(connectedIds.sort(), ['p1', 'p5']);
  });

  it('gives as room the most new pages one save takes, beside any number of pages that are channels', async () => {
    const scenarios: Array<{ rows: () => Row[]; slots: number; room: number }> = [
      // 4 slots, 3 used with the login's row: two new pages
      { rows: () => [waiting(), channel('c'), channel('a')], slots: 4, room: 2 },
      // at the limit, and past it: the first page takes the login's slot
      { rows: () => [waiting(), channel('c')], slots: 2, room: 1 },
      { rows: () => [waiting(), channel('c')], slots: 1, room: 1 },
      // a disconnected login row holds no slot to give
      {
        rows: () => [{ ...waiting(), refreshNeeded: true }, channel('c')],
        slots: 2,
        room: 1,
      },
      {
        rows: () => [{ ...waiting(), refreshNeeded: true }, channel('c')],
        slots: 1,
        room: 0,
      },
    ];
    const newPages = (count: number) =>
      Array.from({ length: count }, (_, i) => `new-${i}`);

    for (const { rows, slots, room } of scenarios) {
      const { connectedIds, maxNew } = await limits(rows(), slots, [
        'c',
        ...newPages(room + 1),
      ]);
      assert.deepEqual(connectedIds, ['c']);
      assert.equal(maxNew, room);

      // the page that is a channel and as many new ones as the room: saved
      const fits = workspace(rows(), slots);
      const saved = await fits.save('login-row', ['c', ...newPages(room)]);
      assert.equal(saved.failed, undefined, `room ${room} of ${slots}`);

      // one new page more: refused
      const over = workspace(rows(), slots);
      assert.ok(
        overTheLimit(await over.save('login-row', ['c', ...newPages(room + 1)])),
        `room ${room} + 1 of ${slots}`
      );
    }
  });

  it('tells no more room than the listed pages that are not channels, unless no pages are listed', async () => {
    const rows = () => [waiting(), channel('c')];
    // 10 slots, 2 used: room for 9 new pages
    assert.equal((await limits(rows(), 10, undefined)).maxNew, 9);
    // one listed page is new: room for 1, whatever the plan has left
    assert.deepEqual(await limits(rows(), 10, ['c', 'n1', 'n1']), {
      connectedIds: ['c'],
      maxNew: 1,
    });
    // every listed page is a channel already
    assert.equal((await limits(rows(), 10, ['c'])).maxNew, 0);
    // a plan with less room than that is told as it is
    assert.equal(
      (await limits(rows(), 3, ['c', 'n1', 'n2', 'n3'])).maxNew,
      2
    );
  });

  it('gives no room, and so no cap, without a limit (billing off)', async () => {
    const answer = await limits([waiting(), channel('p1')], undefined, ['p1', 'p2']);
    assert.deepEqual(answer, { connectedIds: ['p1'] });
  });

  it('answers 404 for a row that is not the workspace\'s', async () => {
    await assert.rejects(
      limits([channel('p1')], 3, ['p1']),
      (err: any) => err?.getStatus?.() === 404
    );
  });
});

describe('IntegrationService.saveProviderPage and channels switched off', { skip: !canLoadService }, () => {
  const downgraded = (internalId: string) =>
    channel(internalId, {
      disabled: true,
      autoDisabledAt: new Date('2026-11-01T00:00:00Z'),
    });
  const byHand = (internalId: string) =>
    channel(internalId, { disabled: true, autoDisabledAt: null });
  const isOff = (rows: Row[], internalId: string) =>
    !!rows.find((row) => row.internalId === internalId && !row.deletedAt)
      ?.disabled;

  it('keeps a page a downgrade switched off, off while the plan has no channel to switch on', async () => {
    // two channels on, the login's row included, of two
    const { save, enabled, rows, writes } = workspace(
      [waiting(), channel('a'), downgraded('p2')],
      2
    );

    await withTurns(async () => {
      await save('login-row', ['p1', 'p2']);
    });

    assert.deepEqual(writes, ['page:p1', 'extra:p2']);
    assert.equal(enabled.p2, false);
    assert.equal(isOff(rows, 'p2'), true);
  });

  it('switches it back on while enableChannel would', async () => {
    const { save, enabled, rows } = workspace(
      [waiting(), channel('a'), downgraded('p2')],
      3
    );

    await withTurns(async () => {
      await save('login-row', ['p1', 'p2']);
    });

    assert.equal(enabled.p2, true);
    assert.equal(isOff(rows, 'p2'), false);
  });

  it('switches on no more than the plan has room for, page by page', async () => {
    const { save, enabled, rows } = workspace(
      [waiting(), downgraded('p2'), downgraded('p3')],
      2
    );

    await withTurns(async () => {
      await save('login-row', ['p1', 'p2', 'p3']);
    });

    assert.deepEqual([enabled.p2, enabled.p3], [true, false]);
    assert.deepEqual([isOff(rows, 'p2'), isOff(rows, 'p3')], [false, true]);
  });

  it('applies the same to the first page, landing on a channel that is off', async () => {
    // the login's row goes with the first page, and leaves its room to p1
    const { save, enabled, rows } = workspace([waiting(), downgraded('p1')], 1);

    await withTurns(async () => {
      await save('login-row', ['p1']);
    });

    assert.equal(enabled.p1, true);
    assert.equal(isOff(rows, 'p1'), false);

    // with another channel on, a plan of one has no room for it all the same
    const full = workspace([waiting(), channel('a'), downgraded('p1')], 1);

    await withTurns(async () => {
      await full.save('login-row', ['p1']);
    });

    assert.equal(full.enabled.p1, false);
    assert.equal(isOff(full.rows, 'p1'), true);
  });

  it('keeps a page switched off by hand, off', async () => {
    const { save, enabled, rows } = workspace(
      [waiting(), byHand('p2')],
      10
    );

    await withTurns(async () => {
      await save('login-row', ['p1', 'p2']);
    });

    assert.equal(enabled.p2, false);
    assert.equal(isOff(rows, 'p2'), true);
  });

  it('switches a page a downgrade switched off back on when billing is off', async () => {
    const keys = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
    const before = keys.map((key) => process.env[key]);
    keys.forEach((key) => delete process.env[key]);
    try {
      const { save, enabled } = workspace([waiting(), downgraded('p2')]);
      await save('login-row', ['p1', 'p2']);
      assert.equal(enabled.p2, true);
    } finally {
      keys.forEach((key, i) =>
        before[i] === undefined ? undefined : (process.env[key] = before[i])
      );
    }
  });
});

describe('IntegrationService.enableChannel', { skip: !canLoadService }, () => {
  const enabling = (on: number) => {
    const switchedOn: string[] = [];
    const service = new IntegrationService(
      {
        getIntegrationsList: async () => [
          ...Array.from({ length: on }, (_, i) => ({ id: `on-${i}`, disabled: false })),
          { id: 'off', disabled: true },
        ],
        enableChannel: async (_org: string, id: string) => {
          switchedOn.push(id);
        },
      },
      {},
      {},
      {},
      {},
      {},
      {},
      {}
    );
    return { service, switchedOn };
  };

  it('switches a channel on below the plan, and refuses with a 402 at it', async () => {
    await withTurns(async () => {
      const below = enabling(1);
      await below.service.enableChannel('org', 2, 'off');
      assert.deepEqual(below.switchedOn, ['off']);

      const at = enabling(2);
      await assert.rejects(
        at.service.enableChannel('org', 2, 'off'),
        (err: any) => err?.getStatus?.() === 402
      );
      assert.deepEqual(at.switchedOn, []);
    });
  });
});

describe('IntegrationService.needsPageSelection', { skip: !canLoadService }, () => {
  const service = () =>
    new IntegrationService({}, {}, {}, {}, {}, {}, {});
  const channel = (fields: Record<string, unknown> = {}) => ({
    inBetweenSteps: false,
    internalId: 'login-1',
    rootInternalId: 'login-1',
    ...fields,
  });
  const needsPage = { pageRequiredToPost: true };
  const knowsPageIds = {
    pageRequiredToPost: true,
    isPageId: (id: string) => /^\d+$/.test(id),
  };

  // The post workflows fail a post on the flag whatever the provider.
  it('keeps every channel that is still flagged, whatever its provider', () => {
    for (const provider of [needsPage, {}, undefined]) {
      assert.equal(
        service().needsPageSelection(
          channel({ inBetweenSteps: true, internalId: 'UC-1' }),
          provider
        ),
        true
      );
    }
  });

  it("adds a channel whose renewal turned the flag off while it still holds the login's id", () => {
    assert.equal(service().needsPageSelection(channel(), needsPage), true);
  });

  it('leaves out a finished channel, a provider that posts with the login, and a root that is a page id', () => {
    assert.equal(
      service().needsPageSelection(channel({ internalId: 'page-1' }), needsPage),
      false
    );
    assert.equal(service().needsPageSelection(channel(), {}), false);
    assert.equal(service().needsPageSelection(channel(), undefined), false);
    assert.equal(
      service().needsPageSelection(channel({ rootInternalId: null }), needsPage),
      false
    );
    assert.equal(
      service().needsPageSelection(
        channel({ internalId: '1001', rootInternalId: '1001' }),
        knowsPageIds
      ),
      false
    );
    assert.equal(
      service().needsPageSelection(
        channel({
          internalId: 'linkedin-page_m1',
          rootInternalId: 'linkedin-page_m1',
        }),
        knowsPageIds
      ),
      true
    );
  });
});

describe('IntegrationRepository.createExtraProviderPage', { skip: !canLoadService }, () => {
  const repositoryWith = (existing: Record<string, unknown> | null) => {
    const writes: Array<{ kind: string; data: Record<string, unknown> }> = [];
    const integration = {
      findFirst: async () => existing,
      update: async ({ data }: any) => {
        writes.push({ kind: 'update', data });
        return { id: existing?.id, ...data };
      },
      create: async ({ data }: any) => {
        writes.push({ kind: 'create', data });
        return { id: 'new', ...data };
      },
    };
    const repository = new IntegrationRepository(
      { model: { integration } },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {}
    );
    return { repository, writes };
  };
  const page = {
    name: 'Second page',
    internalId: 'page-2',
    token: 'page-2-token',
    username: 'second',
  };

  it('moves a live row it takes over to the login whose tokens it now holds', async () => {
    const { repository, writes } = repositoryWith({
      id: 'old-row',
      deletedAt: null,
      rootInternalId: 'login-a',
    });

    await repository.createExtraProviderPage(freshLogin(), page);

    assert.equal(writes.length, 1);
    assert.equal(writes[0].kind, 'update');
    assert.equal(writes[0].data.rootInternalId, 'login-b');
    assert.equal(writes[0].data.refreshToken, 'refresh-b');
  });

  it('groups a new row under the login as before', async () => {
    const { repository, writes } = repositoryWith(null);

    await repository.createExtraProviderPage(freshLogin(), page);

    assert.equal(writes[0].kind, 'create');
    assert.equal(writes[0].data.rootInternalId, 'login-b');
  });

  it("keeps what the platform says about the page, or else the login's settings on a new row", async () => {
    const kids = [
      { title: 'Made for kids', description: '', type: 'checkbox' as const, value: false },
    ];
    for (const existing of [null, { id: 'old-row', deletedAt: null }]) {
      const { repository, writes } = repositoryWith(existing);
      await repository.createExtraProviderPage(freshLogin(), {
        ...page,
        additionalSettings: kids,
      });
      assert.equal(writes[0].data.additionalSettings, JSON.stringify(kids));
    }

    const created = repositoryWith(null);
    await created.repository.createExtraProviderPage(
      freshLogin({ additionalSettings: '[]' }),
      page
    );
    assert.equal(created.writes[0].data.additionalSettings, '[]');
    const updated = repositoryWith({ id: 'old-row', deletedAt: null });
    await updated.repository.createExtraProviderPage(freshLogin(), page);
    assert.equal('additionalSettings' in updated.writes[0].data, false);
  });
});

describe('IntegrationRepository.addMissingProviderSettings', { skip: !canLoadService }, () => {
  const repositoryHolding = (row: { additionalSettings: string } | null) => {
    const writes: Array<{ where: unknown; data: Record<string, unknown> }> = [];
    const integration = {
      findFirst: async () => row,
      update: async ({ where, data }: any) => {
        writes.push({ where, data });
        return {};
      },
    };
    const repository = new IntegrationRepository(
      { model: { integration } },
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {}
    );
    return { repository, writes };
  };
  const kids = (value: boolean) => ({
    title: 'Made for kids',
    description: '',
    type: 'checkbox',
    value,
  });

  it("adds an entry of a title the channel has none of, after the ones it has", async () => {
    const verified = { title: 'Verified', description: '', type: 'checkbox', value: true };
    const { repository, writes } = repositoryHolding({
      additionalSettings: JSON.stringify([verified]),
    });
    await repository.addMissingProviderSettings('org', 'ch-1', [kids(true)]);
    assert.deepEqual(writes, [
      {
        where: { id: 'ch-1', organizationId: 'org' },
        data: { additionalSettings: JSON.stringify([verified, kids(true)]) },
      },
    ]);
  });

  // An answer edited in Publishing options stays as the person left it.
  it('never replaces an entry the channel has, and writes nothing then', async () => {
    const { repository, writes } = repositoryHolding({
      additionalSettings: JSON.stringify([kids(false)]),
    });
    await repository.addMissingProviderSettings('org', 'ch-1', [kids(true)]);
    assert.deepEqual(writes, []);
  });

  it('writes nothing for a channel that is gone', async () => {
    const { repository, writes } = repositoryHolding(null);
    await repository.addMissingProviderSettings('org', 'ch-1', [kids(true)]);
    assert.deepEqual(writes, []);
  });
});
