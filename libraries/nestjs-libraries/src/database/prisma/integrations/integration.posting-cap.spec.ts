import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';

// As in integration.removed-provider.spec.ts: tsx follows tsconfig's mapping
// of `file-type` and `mime` to their declarations, so the code the service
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
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (canLoadService) {
    ({ IntegrationService } = await import('./integration.service.ts'));
    ({ IntegrationRepository } = await import('./integration.repository.ts'));
  }
});
after(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

// 'capped' stands for a platform with a daily cap on accounts posting through
// PostQueen, 'open' for one without.
const PROVIDERS: Record<string, { name: string; dailyPostingAccountCap?: number }> = {
  capped: { name: 'Capped', dailyPostingAccountCap: 300 },
  open: { name: 'Open' },
};

const run = async (accounts: number) => {
  const counted: string[] = [];
  const alerts: string[] = [];
  const usage = await new IntegrationService(
    {
      countPostingChannels: async (identifier: string, since: Date) => {
        counted.push(identifier);
        // the last 24 hours
        assert.ok(Math.abs(Date.now() - since.getTime() - 86_400_000) < 60_000);
        return accounts;
      },
    },
    {},
    {
      getAllowedSocialsIntegrations: () => Object.keys(PROVIDERS),
      getSocialIntegration: (identifier: string) => PROVIDERS[identifier],
      getSocialIntegrationName: (identifier: string) => PROVIDERS[identifier].name,
    },
    {},
    {},
    {},
    {},
    {
      alert: async (text: string) => {
        alerts.push(text);
        return true;
      },
    }
  ).warnNearPostingAccountCaps();
  return { counted, alerts, usage };
};

describe(
  'The daily check of caps on accounts posting through PostQueen',
  { skip: !canLoadService },
  () => {
    it('counts only the providers that declare a cap', async () => {
      const { counted, usage } = await run(3);
      assert.deepEqual(counted, ['capped']);
      assert.deepEqual(usage, [{ identifier: 'capped', accounts: 3, cap: 300 }]);
    });

    it('stays quiet below half the cap', async () => {
      assert.deepEqual((await run(149)).alerts, []);
    });

    it('warns from half the cap, with the numbers', async () => {
      assert.deepEqual((await run(150)).alerts, [
        'Capped: 150 accounts posted through PostQueen in the last 24 hours, 50% of the 300 a day Capped allows. Ask Capped for a higher limit before it fills up.',
      ]);
      assert.match((await run(300)).alerts[0], /300 accounts .* 100% of the 300/);
    });

    it('counts each channel once, failed and deleted posts included', async () => {
      const calls: any[] = [];
      const repository = new IntegrationRepository(
        {},
        {
          model: {
            post: {
              groupBy: async (args: unknown) => {
                calls.push(args);
                return [{ integrationId: 'a' }, { integrationId: 'b' }];
              },
            },
          },
        },
        {},
        {},
        {},
        {},
        {},
        {},
        {},
        {}
      );
      const since = new Date(Date.now() - 86_400_000);
      assert.equal(await repository.countPostingChannels('capped', since), 2);
      // No deletedAt filter: a post deleted after it went out was still
      // posted. ERROR counts: the platform may have counted the attempt. A
      // post due later is not counted.
      const [{ where, ...rest }] = calls;
      assert.deepEqual(rest, { by: ['integrationId'] });
      assert.deepEqual(where.integration, { providerIdentifier: 'capped' });
      assert.deepEqual(where.state, { in: ['PUBLISHED', 'ERROR'] });
      assert.equal(where.publishDate.gte, since);
      assert.ok(Math.abs(where.publishDate.lte.getTime() - Date.now()) < 5_000);
      assert.deepEqual(Object.keys(where).sort(), [
        'integration',
        'publishDate',
        'state',
      ]);
    });
  }
);

// 'uploads' stands for a platform that caps how many posts PostQueen's app
// publishes in its day (YouTube: 100 uploads), 'open' for one without.
describe(
  "The count of publishes against a platform's daily cap on PostQueen's app",
  { skip: !canLoadService },
  () => {
    const counts = new Map<string, number>();
    let ioRedis: any;
    before(async () => {
      ({ ioRedis } = await import('../../../redis/redis.service.ts'));
    });
    const redis = (incr?: (key: string) => Promise<number>) => {
      ioRedis.incr =
        incr ||
        (async (key: string) => {
          counts.set(key, (counts.get(key) || 0) + 1);
          return counts.get(key);
        });
      ioRedis.expire = async () => 1;
    };
    after(() => {
      delete ioRedis.incr;
      delete ioRedis.expire;
    });

    const LIMITED: Record<string, any> = {
      uploads: {
        name: 'Uploads',
        dailyPublishCap: 10,
        dailyPublishCapTimezone: 'America/Los_Angeles',
      },
      open: { name: 'Open' },
    };
    const service = (alerts: string[]) =>
      new IntegrationService(
        {},
        {},
        {
          getSocialIntegration: (identifier: string) => LIMITED[identifier],
          getSocialIntegrationName: (identifier: string) =>
            LIMITED[identifier].name,
        },
        {},
        {},
        {},
        {},
        {
          alert: async (text: string) => {
            alerts.push(text);
            return true;
          },
        }
      );

    it("warns once at half the cap and once at 80%, counted in the platform's day", async () => {
      counts.clear();
      redis();
      const alerts: string[] = [];
      for (let i = 0; i < 10; i++) {
        await service(alerts).countDailyPublish('uploads');
      }
      assert.equal(alerts.length, 2);
      assert.match(alerts[0], /^Uploads: PostQueen published 5 posts on Uploads today, 50% of the 10 a day/);
      assert.match(alerts[1], /published 8 posts .* 80% of the 10 a day/);
      assert.match(alerts[1], /midnight America\/Los_Angeles time/);
      const day = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Los_Angeles',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date());
      assert.deepEqual([...counts.keys()], [`publish-cap:uploads:${day}`]);
    });

    it('counts nothing for a platform without a cap, and never fails the publish', async () => {
      counts.clear();
      redis();
      const alerts: string[] = [];
      await service(alerts).countDailyPublish('open');
      assert.equal(counts.size, 0);

      redis(async () => {
        throw new Error('Redis is down');
      });
      await service(alerts).countDailyPublish('uploads');
      assert.deepEqual(alerts, []);
    });
  }
);

describe(
  'A publish refused for a reason only PostQueen can fix',
  { skip: !canLoadService },
  () => {
    const run = async (identifier: string, body: string) => {
      const sent: unknown[] = [];
      await new IntegrationService(
        {},
        {},
        {
          getSocialIntegration: (name: string) =>
            name === 'billed'
              ? {
                  ownerAlert: (answer: string) =>
                    answer.includes('credits-depleted')
                      ? 'Billed: the balance is empty.'
                      : undefined,
                }
              : {},
        },
        {},
        {},
        {},
        {},
        {
          alertOnce: async (key: string, seconds: number, text: string) => {
            sent.push({ key, seconds, text });
            return true;
          },
        }
      ).alertOwner(identifier, body);
      return sent as { key: string; seconds: number; text: string }[];
    };

    it("tells the alerts channel the provider's words, at most once an hour", async () => {
      const [sent, ...rest] = await run('billed', '{"type":".../credits-depleted"}');
      assert.deepEqual(rest, []);
      assert.equal(sent.text, 'Billed: the balance is empty.');
      assert.equal(sent.seconds, 3600);
      assert.match(sent.key, /^owner:billed:[0-9a-f]{16}$/);
    });

    it('says nothing about any other refusal, or for a provider without words for it', async () => {
      assert.deepEqual(await run('billed', '{"title":"Too Many Requests"}'), []);
      assert.deepEqual(await run('other', '{"type":".../credits-depleted"}'), []);
    });
  }
);
