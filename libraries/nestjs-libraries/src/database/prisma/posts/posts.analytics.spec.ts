import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { before, describe, it } from 'node:test';

// Loaded the way integration.analytics.spec.ts loads it: tsconfig maps
// `file-type` and `mime` to their type declarations and tsx follows that at
// run time.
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

let PostsService: any;
let IntegrationService: any;
let ioRedis: any;
before(async () => {
  // The service builds its storage when it is made; nothing is stored here.
  process.env.UPLOAD_DIRECTORY ||= tmpdir();
  if (canLoadService) {
    ({ PostsService } = await import('./posts.service.ts'));
    ({ IntegrationService } = await import(
      '../integrations/integration.service.ts'
    ));
    ({ ioRedis } = (await import('../../../redis/redis.service.ts')) as any);
  }
});

// Reading a post's numbers can refresh its channel's token, and that write
// brought a removed channel back, or emailed its person to reconnect it.
const service = (post: any, calls: string[]) =>
  new PostsService(
    { getPostById: async () => post },
    {
      getSocialIntegration: () => {
        calls.push('provider');
        return { postAnalytics: async () => [], missing: async () => [] };
      },
    },
    Object.create(IntegrationService.prototype),
    {},
    {},
    {},
    {},
    {
      isExpired: () => true,
      refresh: async () => {
        calls.push('refresh');
        return false;
      },
    },
    {},
    {},
    {}
  );

const post = (extra: Record<string, unknown> = {}) => ({
  id: 'post-1',
  releaseId: 'VIDEO1',
  deletedAt: null,
  integration: { id: 'ch-1', providerIdentifier: 'youtube', deletedAt: null },
  ...extra,
});

describe('Post analytics on removed channels', { skip: !canLoadService }, () => {
  it('reads a live post as before', async () => {
    const calls: string[] = [];
    await service(post(), calls).checkPostAnalytics('org-1', 'post-1', 7);
    assert.deepEqual(calls, ['provider', 'refresh']);
  });

  it('never touches the channel of a deleted post or a removed channel', async () => {
    for (const gone of [
      post({ deletedAt: new Date() }),
      post({
        integration: {
          id: 'ch-1',
          providerIdentifier: 'youtube',
          deletedAt: new Date(),
        },
      }),
    ]) {
      const calls: string[] = [];
      assert.deepEqual(
        await service(gone, calls).checkPostAnalytics('org-1', 'post-1', 7),
        []
      );
      assert.deepEqual(
        await service({ ...gone, releaseId: 'missing' }, calls).getMissingContent(
          'org-1',
          'post-1'
        ),
        []
      );
      assert.deepEqual(calls, []);
    }
  });
});

describe('Post analytics answered within the hour', { skip: !canLoadService }, () => {
  const views = [
    { label: 'Views', percentageChange: 0, data: [{ total: '40', date: '2026-12-08' }] },
  ];

  // Only the period totals of the integration service are used here
  const totals = () => Object.create(IntegrationService.prototype);

  const reader = (
    calls: string[],
    answer: () => Promise<any[]>,
    expired = false,
    provider: Record<string, unknown> = {}
  ) =>
    new PostsService(
      { getPostById: async () => post({ id: 'post-2' }) },
      {
        getSocialIntegration: () => ({
          ...provider,
          postAnalytics: async (...args: any[]) => {
            calls.push(`read ${args[2]} ${args[3]} ${args[4]?.id}`);
            return answer();
          },
        }),
      },
      totals(),
      {},
      {},
      {},
      {},
      {
        isExpired: () => expired,
        refresh: async () => {
          calls.push('refresh');
          return false;
        },
      },
      {},
      {},
      {}
    );

  it('answers from the cache before any token refresh or platform read', async () => {
    await ioRedis.set('integration:org-c1:post-2:7', JSON.stringify(views));
    const calls: string[] = [];
    const result = await reader(calls, async () => views, true).checkPostAnalytics(
      'org-c1',
      'post-2',
      7
    );
    assert.deepEqual(calls, []);
    // cached before the period totals existed: it gets them on the way out
    assert.deepEqual(result, [{ ...views[0], total: '40' }]);
  });

  it('hands the provider the channel, and caches an answer only when it has metrics', async () => {
    const calls: string[] = [];
    const empty = await reader(calls, async () => []).checkPostAnalytics(
      'org-c2',
      'post-2',
      7
    );
    assert.deepEqual(empty, []);
    assert.deepEqual(calls, ['read VIDEO1 7 ch-1']);
    assert.ok(!(await ioRedis.get('integration:org-c2:post-2:7')));

    const result = await reader(calls, async () => views).checkPostAnalytics(
      'org-c2',
      'post-2',
      7
    );
    assert.deepEqual(result, [{ ...views[0], total: '40' }]);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      JSON.parse(await ioRedis.get('integration:org-c2:post-2:7')),
      result
    );
  });

  // Cached by its number of days, so any number made each request a new
  // live read; the app offers 7, 30 and 90
  it('reads the shortest of 7, 30 and 90 days that covers the days asked', async () => {
    for (const [date, days] of [
      [1, 7],
      [13, 30],
      [31, 90],
      [3650, 90],
      [NaN, 7],
      [-4, 7],
    ] as [number, number][]) {
      const calls: string[] = [];
      await reader(calls, async () => views).checkPostAnalytics(
        `org-c5-${date}`,
        'post-2',
        date
      );
      assert.deepEqual(calls, [`read VIDEO1 ${days} ch-1`], String(date));
      assert.ok(await ioRedis.get(`integration:org-c5-${date}:post-2:${days}`));
    }

    const calls: string[] = [];
    for (const date of [8, 15, 29, 30]) {
      await reader(calls, async () => views).checkPostAnalytics(
        'org-c6',
        'post-2',
        date
      );
    }
    assert.deepEqual(calls, ['read VIDEO1 30 ch-1']);
  });

  it('asks the platform again when the hour holds an empty answer', async () => {
    // earlier versions cached [] for an outage too
    await ioRedis.set('integration:org-c3:post-2:7', JSON.stringify([]));
    const calls: string[] = [];
    const result = await reader(calls, async () => views).checkPostAnalytics(
      'org-c3',
      'post-2',
      7
    );
    assert.deepEqual(calls, ['read VIDEO1 7 ch-1']);
    assert.deepEqual(result, [{ ...views[0], total: '40' }]);
    assert.deepEqual(
      JSON.parse(await ioRedis.get('integration:org-c3:post-2:7')),
      result
    );
  });

  it('never refreshes an expired token first for a provider that reads without it', async () => {
    const calls: string[] = [];
    const result = await reader(calls, async () => views, true, {
      noRefreshBeforeCall: true,
    }).checkPostAnalytics('org-c4', 'post-2', 7);
    assert.deepEqual(calls, ['read VIDEO1 7 ch-1']);
    assert.deepEqual(result, [{ ...views[0], total: '40' }]);

    // every other provider still refreshes it first, and stops when it fails
    const others: string[] = [];
    assert.deepEqual(
      await reader(others, async () => views, true).checkPostAnalytics(
        'org-c5',
        'post-2',
        7
      ),
      []
    );
    assert.deepEqual(others, ['refresh']);
  });
});

// X bills every post read: its numbers come only from the Refresh button in
// Analytics (owner, 2026-10-10), so neither the post Statistics, the public
// API nor the agent reads it live.
describe('Post analytics of a provider that bills every read', { skip: !canLoadService }, () => {
  it('never reads the platform, nor refreshes the token, nor looks in the cache', async () => {
    const calls: string[] = [];
    const svc = new PostsService(
      { getPostById: async () => post({ integration: { id: 'ch-1', providerIdentifier: 'x', deletedAt: null } }) },
      {
        getSocialIntegration: () => ({
          analyticsManualOnly: true,
          postAnalytics: async () => {
            calls.push('read');
            return [{ label: 'Impressions', percentageChange: 0, data: [] }];
          },
        }),
      },
      Object.create(IntegrationService.prototype),
      {},
      {},
      {},
      {},
      {
        isExpired: () => true,
        refresh: async () => {
          calls.push('refresh');
          return false;
        },
      },
      {},
      {},
      {}
    );
    const get = ioRedis.get;
    ioRedis.get = async () => {
      calls.push('cache');
      return null;
    };
    try {
      assert.deepEqual(await svc.checkPostAnalytics('org-1', 'post-1', 7), []);
    } finally {
      ioRedis.get = get;
    }
    assert.deepEqual(calls, []);
  });
});

// A read the platform refused for its token: a provider that renews tokens
// is refreshed once and asked again; one with nothing to renew with
// (Instagram, Facebook) is never refreshed, since its refresh could only
// flag the channel and email a reconnect request.
describe('Post reads refused for their token', { skip: !canLoadService }, () => {
  const refusedReader = async (
    extra: Record<string, unknown>,
    stored: Record<string, unknown> = {}
  ) => {
    const { RefreshToken } = await import(
      '../../../integrations/social.abstract.ts'
    );
    const calls: string[] = [];
    const refuse = async () => {
      calls.push('read');
      throw new RefreshToken('refused', '{}', '{}', 'refused');
    };
    const service = new PostsService(
      {
        getPostById: async () =>
          post({
            id: `post-refused-${Math.random()}`,
            releaseURL: 'https://network.test/p/1',
            ...stored,
          }),
      },
      {
        getSocialIntegration: () => ({
          ...extra,
          postAnalytics: refuse,
          resolveReleaseId: refuse,
          missing: refuse,
        }),
      },
      Object.create(IntegrationService.prototype),
      {},
      {},
      {},
      {},
      {
        isExpired: () => false,
        refresh: async () => {
          calls.push('refresh');
          // a renewal that worked; a refresh that keeps being asked for is
          // stopped here rather than hanging the test
          if (calls.filter((call) => call === 'refresh').length > 2) {
            throw new Error('refreshed again and again');
          }
          return { accessToken: 'renewed' };
        },
      },
      {},
      {},
      {}
    );
    return { service, calls };
  };

  it('never refreshes a provider that cannot renew a token', async () => {
    const cannot = { cannotRefreshToken: true };

    const stats = await refusedReader(cannot);
    assert.deepEqual(
      await stats.service.checkPostAnalytics('org-r1', 'post-1', 7),
      []
    );
    assert.deepEqual(stats.calls, ['read']);

    const link = await refusedReader(cannot);
    assert.deepEqual(await link.service.getReleaseURL('org-r1', 'post-1'), {
      releaseURL: 'https://network.test/p/1',
      reconnect: true,
    });
    assert.deepEqual(link.calls, ['read']);

    const missing = await refusedReader(cannot, { releaseId: 'missing' });
    assert.deepEqual(
      await missing.service.getMissingContent('org-r1', 'post-1'),
      []
    );
    assert.deepEqual(missing.calls, ['read']);
  });

  it('refreshes a provider that renews tokens once, and asks once more', async () => {
    const stats = await refusedReader({});
    assert.deepEqual(
      await stats.service.checkPostAnalytics('org-r2', 'post-1', 7),
      []
    );
    assert.deepEqual(stats.calls, ['read', 'refresh', 'read']);

    const link = await refusedReader({});
    assert.deepEqual(await link.service.getReleaseURL('org-r2', 'post-1'), {
      releaseURL: 'https://network.test/p/1',
      reconnect: true,
    });
    assert.deepEqual(link.calls, ['read', 'refresh', 'read']);

    // getMissingContent asked again after every refresh, without end
    const missing = await refusedReader({}, { releaseId: 'missing' });
    assert.deepEqual(
      await missing.service.getMissingContent('org-r2', 'post-1'),
      []
    );
    assert.deepEqual(missing.calls, ['read', 'refresh', 'read']);
  });
});
