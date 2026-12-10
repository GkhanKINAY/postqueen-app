import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import dayjs from 'dayjs';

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

let ioRedis: any;
before(async () => {
  ({ ioRedis } = (await import('../../../redis/redis.service.ts')) as any);
});

const series = [
  {
    label: 'Impressions',
    percentageChange: 5,
    data: [{ total: '12', date: '2026-10-10' }],
  },
];

// The same series with the period total the service adds to every answer
const totalled = series.map((metric) => ({ ...metric, total: '12' }));

let reads: number[];
let offsets: Array<number | undefined>;

// `x` stands for a provider that bills every read, `youtube` for one that
// compares with the previous period, `linkedin` for the rest
const providers: Record<string, any> = {
  x: {
    analyticsManualOnly: true,
    analyticsLookbackDays: 7,
    analytics: async (_: string, __: string, days: number) => {
      reads.push(days);
      return series;
    },
  },
  linkedin: {
    analytics: async (_: string, __: string, days: number) => {
      reads.push(days);
      return series;
    },
  },
  youtube: {
    analyticsPreviousPeriod: true,
    analyticsIntervals: [7, 30, 90],
    analytics: async (_: string, __: string, days: number, offset?: number) => {
      reads.push(days);
      offsets.push(offset);
      return offset
        ? [
            {
              label: 'Views',
              data: [
                { total: '4', date: '2026-09-01' },
                { total: '6', date: '2026-09-02' },
                { total: '50', date: '2026-09-03' },
              ],
            },
          ]
        : [
            {
              label: 'Views',
              data: [
                { total: '10', date: '2026-10-01' },
                { total: '20', date: '2026-10-02' },
              ],
            },
            { label: 'Likes', data: [{ total: '3', date: '2026-10-02' }] },
          ];
    },
  },
};

const identifier = (id: string) =>
  id.startsWith('x') ? 'x' : id.startsWith('yt') ? 'youtube' : 'linkedin';

const service = () =>
  new IntegrationService(
    {
      getIntegrationById: async (_org: string, id: string) => ({
        id,
        type: 'social',
        providerIdentifier: identifier(id),
        internalId: 'internal',
        token: 'token',
        deletedAt: null,
      }),
    },
    {},
    { getSocialIntegration: (identifier: string) => providers[identifier] },
    {},
    { isExpired: () => false },
    {},
    {}
  );

const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  // The service builds its storage when constructed: keep it the local one.
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  reads = [];
  offsets = [];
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
  'channel analytics of a manual-only provider',
  { skip: !canLoadService && 'needs Node 22.15+ for registerHooks' },
  () => {
    it('answers a page view from storage without asking the network', async () => {
      assert.deepEqual(
        await service().checkAnalytics({ id: 'org-a' }, 'x-1', '7'),
        []
      );
      // stored before the period totals existed: it gets them on the way out
      await ioRedis.set('integration:org-a:x-1:manual', JSON.stringify(series));
      assert.deepEqual(
        await service().checkAnalytics({ id: 'org-a' }, 'x-1', '7'),
        totalled
      );
      assert.deepEqual(reads, []);
    });

    it('reads its lookback window on Refresh, whatever the period, and stores it', async () => {
      const result = await service().checkAnalytics(
        { id: 'org-b' },
        'x-1',
        '90',
        false,
        true
      );
      assert.deepEqual(result, totalled);
      assert.deepEqual(reads, [7]);
      assert.equal(
        await ioRedis.get('integration:org-b:x-1:manual'),
        JSON.stringify(totalled)
      );
    });

    it('keeps the stored numbers when a Refresh reads nothing', async () => {
      await ioRedis.set('integration:org-d:x-1:manual', JSON.stringify(series));
      const analytics = providers.x.analytics;
      providers.x.analytics = async (_: string, __: string, days: number) => {
        reads.push(days);
        return [];
      };
      try {
        const result = await service().checkAnalytics(
          { id: 'org-d' },
          'x-1',
          '7',
          false,
          true
        );
        assert.deepEqual(result, totalled);
        assert.deepEqual(reads, [7]);
        assert.equal(
          await ioRedis.get('integration:org-d:x-1:manual'),
          JSON.stringify(series)
        );
      } finally {
        providers.x.analytics = analytics;
      }
    });

    it('reads every other provider for the period asked, as before', async () => {
      await service().checkAnalytics({ id: 'org-c' }, 'li-1', '30');
      assert.deepEqual(reads, [30]);
      assert.equal(
        await ioRedis.get('integration:org-c:li-1:30'),
        JSON.stringify(totalled)
      );
    });

    it('keeps an empty answer for five minutes, not the hour', async () => {
      // A provider answers [] for a rate limit or an outage as well, or its
      // metrics without a single point: kept briefly, so the numbers show
      // soon after they are back, without a provider call on every view.
      const analytics = providers.linkedin.analytics;
      const set = ioRedis.set;
      const env = process.env.NODE_ENV;
      const kept: Array<[string, unknown, unknown]> = [];
      ioRedis.set = async (key: string, value: string, mode: string, ttl: number) => {
        kept.push([key, mode, ttl]);
        return set.call(ioRedis, key, value, mode, ttl);
      };
      process.env.NODE_ENV = 'production';
      try {
        let org = 0;
        for (const empty of [[], [{ label: 'Impressions', data: [] }]]) {
          providers.linkedin.analytics = async (_: string, __: string, days: number) => {
            reads.push(days);
            return empty;
          };
          await service().checkAnalytics({ id: `org-f${++org}` }, 'li-1', '7');
        }
        providers.linkedin.analytics = analytics;
        assert.deepEqual(
          await service().checkAnalytics({ id: 'org-f3' }, 'li-1', '7'),
          totalled
        );
        assert.deepEqual(reads, [7, 7, 7]);
        assert.deepEqual(kept, [
          ['integration:org-f1:li-1:7', 'EX', 300],
          ['integration:org-f2:li-1:7', 'EX', 300],
          ['integration:org-f3:li-1:7', 'EX', 3600],
        ]);
        // Within those five minutes a view reads the stored answer.
        assert.deepEqual(
          await service().checkAnalytics({ id: 'org-f1' }, 'li-1', '7'),
          []
        );
        assert.deepEqual(reads, [7, 7, 7]);
      } finally {
        providers.linkedin.analytics = analytics;
        ioRedis.set = set;
        if (env === undefined) {
          delete process.env.NODE_ENV;
        } else {
          process.env.NODE_ENV = env;
        }
      }
    });

    it('never reads a previous period for a manual-only provider, even one that could', async () => {
      providers.x.analyticsPreviousPeriod = true;
      providers.x.analyticsIntervals = [7];
      try {
        const result = await service().checkAnalytics(
          { id: 'org-e' },
          'x-1',
          '7',
          false,
          true
        );
        assert.deepEqual(reads, [7]);
        assert.equal(result[0].previous, undefined);
      } finally {
        delete providers.x.analyticsPreviousPeriod;
        delete providers.x.analyticsIntervals;
      }
    });
  }
);

describe(
  'channel analytics compared with the previous period',
  { skip: !canLoadService && 'needs Node 22.15+ for registerHooks' },
  () => {
    it('reads the same window one period earlier and totals both', async () => {
      const result = await service().checkAnalytics(
        { id: 'org-f' },
        'yt-1',
        '30'
      );
      assert.deepEqual(reads, [30, 30]);
      assert.deepEqual(offsets, [undefined, 30]);

      const views = result.find((metric: any) => metric.label === 'Views');
      assert.equal(views.total, '30');
      // YouTube reports days late: the same number of days from each start,
      // dated as the platform dated the days compared
      assert.equal(views.previous.total, '10');
      assert.equal(views.previous.from, '2026-09-01');
      assert.equal(views.previous.to, '2026-09-02');

      // a metric the earlier period did not have is not compared
      const likes = result.find((metric: any) => metric.label === 'Likes');
      assert.equal(likes.total, '3');
      assert.equal(likes.previous, undefined);

      assert.deepEqual(
        JSON.parse(await ioRedis.get('integration:org-f:yt-1:30')),
        result
      );
    });

    // A range the provider does not offer is never read: it becomes the
    // shortest window that covers it, which is then compared like any other
    it('compares a range the app does not offer as the window it becomes', async () => {
      const result = await service().checkAnalytics(
        { id: 'org-g' },
        'yt-1',
        '14'
      );
      assert.deepEqual(reads, [30, 30]);
      assert.ok(result.some((metric: any) => metric.previous));
      assert.ok(await ioRedis.get('integration:org-g:yt-1:30'));
      assert.ok(!(await ioRedis.get('integration:org-g:yt-1:14')));
    });

    it('reads one period only for a provider that cannot compare', async () => {
      await service().checkAnalytics({ id: 'org-h' }, 'li-1', '7');
      assert.deepEqual(reads, [7]);
    });

    it('reads one period only when every metric came back without a point', async () => {
      const analytics = providers.youtube.analytics;
      providers.youtube.analytics = async (
        _: string,
        __: string,
        days: number,
        offset?: number
      ) => {
        reads.push(days);
        offsets.push(offset);
        return [
          { label: 'Views', data: [] },
          { label: 'Likes', data: [] },
        ];
      };
      try {
        const result = await service().checkAnalytics(
          { id: 'org-j' },
          'yt-1',
          '30'
        );
        assert.deepEqual(reads, [30]);
        assert.deepEqual(offsets, [undefined]);
        assert.ok(result.every((metric: any) => !metric.previous));
      } finally {
        providers.youtube.analytics = analytics;
      }
    });

    it('keeps the current period when the earlier one fails', async () => {
      const analytics = providers.youtube.analytics;
      providers.youtube.analytics = async (
        id: string,
        token: string,
        days: number,
        offset?: number
      ) => {
        if (offset) {
          throw new Error('quota');
        }
        return analytics(id, token, days, offset);
      };
      try {
        const result = await service().checkAnalytics(
          { id: 'org-i' },
          'yt-1',
          '7'
        );
        assert.equal(result.length, 2);
        assert.ok(result.every((metric: any) => !metric.previous));
      } finally {
        providers.youtube.analytics = analytics;
      }
    });
  }
);

describe(
  'IntegrationService.withPeriodTotals',
  { skip: !canLoadService && 'needs Node 22.15+ for registerHooks' },
  () => {
    const point = (total: string, date = '2026-10-01') => ({ total, date });

    it('sums counts, averages rates and takes the latest level', () => {
      const [count, rate, level] = service().withPeriodTotals([
        { label: 'Views', data: [point('1'), point('2'), point('3')] },
        {
          label: 'Reach Rate',
          average: true,
          unit: 'percent',
          data: [point('1'), point('2'), point('2')],
        },
        {
          label: 'Followers',
          aggregation: 'latest',
          data: [point('90'), point('110'), point('100')],
        },
      ]);
      assert.equal(count.total, '6');
      assert.equal(rate.total, '1.67');
      assert.equal(level.total, '100');
    });

    it('dates a single total of the earlier period by its window, not by its one point', () => {
      // Threads sends likes as one total for the window, dated on its last day
      const [likes] = service().withPeriodTotals(
        [{ label: 'Likes', data: [point('12', '2026-12-08')] }],
        [{ label: 'Likes', data: [point('9', '2026-11-30')] }],
        7
      );
      assert.equal(likes.previous.total, '9');
      assert.notEqual(likes.previous.from, likes.previous.to);
      assert.equal(
        likes.previous.from,
        dayjs().subtract(14, 'day').format('YYYY-MM-DD')
      );
      assert.equal(
        likes.previous.to,
        dayjs().subtract(7, 'day').format('YYYY-MM-DD')
      );
    });

    it('changes nothing when it runs again on its own answer', () => {
      const once = service().withPeriodTotals(
        [{ label: 'Views', data: [point('5')] }],
        [{ label: 'Views', data: [point('4')] }],
        7
      );
      assert.deepEqual(service().withPeriodTotals(once), once);
    });

    it('leaves a metric without points, and an answer that is not a list', () => {
      assert.deepEqual(
        service().withPeriodTotals([{ label: 'Views', data: [] }]),
        [{ label: 'Views', data: [] }]
      );
      assert.deepEqual(service().withPeriodTotals({ missing: true } as any), []);
    });
  }
);

// Every window is cached for an hour, by the number of days. A caller that
// could ask for any number made each request a new key, and so a live read
// on the platform every time.
describe(
  'the days a channel is read for',
  { skip: !canLoadService && 'needs Node 22.15+ for registerHooks' },
  () => {
    it('are a window the provider offers, the shortest that covers the days asked', async () => {
      const cases: [string, string, number][] = [
        ['yt-1', '1', 7],
        ['yt-1', '8', 30],
        ['yt-1', '31', 90],
        ['yt-1', '3650', 90],
        // a provider without windows of its own has the app's 7, 30 and 90
        ['li-1', '13', 30],
        ['li-1', '1000', 90],
        // missing or not a number: 7, as before
        ['li-1', '', 7],
        ['li-1', 'abc', 7],
        ['li-1', '-5', 7],
      ];
      for (const [channel, date, days] of cases) {
        reads = [];
        await service().checkAnalytics(
          { id: `org-days-${channel}-${date}` },
          channel,
          date
        );
        assert.equal(reads[0], days, `${channel} ${date}`);
      }
    });

    it('stay within a shorter list, and leave a manual-only provider alone', async () => {
      const tiktok = service().analyticsDays([7, 30], '90');
      assert.equal(tiktok, 30);
      reads = [];
      await service().checkAnalytics({ id: 'org-days-x' }, 'x-1', '30', false, true);
      assert.deepEqual(reads, [7]);
    });

    it('answer the same window from the cache, whatever number inside it was asked', async () => {
      reads = [];
      for (const date of ['9', '15', '29', '30']) {
        await service().checkAnalytics({ id: 'org-days-cache' }, 'li-1', date);
      }
      // one read, the rest from the cache (the spec's Redis keeps it)
      assert.deepEqual(reads, [30]);
    });
  }
);

// A token past its expiry whose renewal failed: a refused one flagged the
// channel, which the pane shows as Refresh Channel; one the network did not
// answer flagged nothing, and a reconnect would not help.
describe(
  'channel analytics when the renewal before them failed',
  { skip: !canLoadService && 'needs Node 22.15+ for registerHooks' },
  () => {
    const failedRenewal = (flagged: boolean) =>
      new IntegrationService(
        {
          getIntegrationById: async (_org: string, id: string) => ({
            id,
            type: 'social',
            providerIdentifier: 'linkedin',
            internalId: 'internal',
            token: 'token',
            refreshNeeded: flagged,
            inBetweenSteps: false,
            deletedAt: null,
          }),
        },
        {},
        { getSocialIntegration: (identifier: string) => providers[identifier] },
        {},
        { isExpired: () => true, refresh: async () => false },
        {},
        {}
      ).checkAnalytics({ id: 'org-c' }, 'li-renewal', '7');

    it('asks for a refresh of a channel the renewal flagged', async () => {
      await assert.rejects(
        failedRenewal(true),
        (err: any) =>
          err.getStatus() === 400 && /needs to be refreshed/.test(err.message)
      );
    });

    it('asks to try again shortly when the network did not answer', async () => {
      await assert.rejects(
        failedRenewal(false),
        (err: any) =>
          err.getStatus() === 503 &&
          !/needs to be refreshed/.test(err.message) &&
          /Try again shortly/.test(err.message)
      );
      assert.deepEqual(reads, []);
    });
  }
);

// A read the platform refused for its token. A provider that renews tokens
// is refreshed once and read again; one with nothing to renew with
// (Instagram and Facebook) is not refreshed at all: its refresh could only
// flag the channel and email a reconnect request, which one refused
// insights read did on 2026-12-10 for a channel that was publishing.
describe(
  'channel analytics refused for their token',
  { skip: !canLoadService && 'needs Node 22.15+ for registerHooks' },
  () => {
    const refused = async (provider: Record<string, unknown>) => {
      const { RefreshToken } = await import(
        '../../../integrations/social.abstract.ts'
      );
      const renewals: string[] = [];
      const answer = await new IntegrationService(
        {
          getIntegrationById: async (_org: string, id: string) => ({
            id,
            type: 'social',
            providerIdentifier: 'refused',
            internalId: 'internal',
            token: 'token',
            refreshNeeded: false,
            inBetweenSteps: false,
            deletedAt: null,
          }),
        },
        {},
        {
          getSocialIntegration: () => ({
            ...provider,
            analytics: async () => {
              reads.push(7);
              throw new RefreshToken('refused', '{}', '{}', 'refused');
            },
          }),
        },
        {},
        {
          isExpired: () => false,
          refresh: async (integration: { id: string }) => {
            renewals.push(integration.id);
            return { accessToken: 'renewed' };
          },
        },
        {},
        {}
      )
        .checkAnalytics({ id: 'org-d' }, 'refused-1', '7')
        .then(
          () => undefined,
          (err: any) => err
        );
      return { answer, renewals };
    };

    it('does not refresh a provider that cannot renew a token, and flags nothing', async () => {
      const { answer, renewals } = await refused({ cannotRefreshToken: true });
      assert.equal(answer?.getStatus(), 400);
      assert.match(answer.message, /needs to be refreshed/);
      assert.deepEqual(renewals, []);
      assert.deepEqual(reads, [7]);
    });

    it('refreshes a provider that renews tokens once, then reads again', async () => {
      const { answer, renewals } = await refused({});
      assert.equal(answer?.getStatus(), 400);
      assert.equal(renewals.length, 1);
      assert.deepEqual(reads, [7, 7]);
    });
  }
);
