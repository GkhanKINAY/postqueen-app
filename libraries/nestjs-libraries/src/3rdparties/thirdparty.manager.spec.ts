import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { AI_FIXED_CREDIT_COSTS_PROPOSAL } from '../database/prisma/subscriptions/pricing.ts';
import { ThirdPartyFunctionDto } from '../dtos/third-party/third-party.function.dto.ts';

// POST /third-party/function/:id/:name runs a provider method by name with the
// account's decrypted API key. Only the methods a provider marks may be run,
// and one that calls PostQueen's own model is paid from the credits balance.

// What a subscription sold before v2 pays is tested as it stands before the
// day everyone moves to today's list (`oneTariffFrom`), whatever today's date
// is when this runs. The switch itself is tested where it is moved on purpose.
process.env.ONE_TARIFF_FROM = '2999-01-01T00:00:00Z';

const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY', 'DATABASE_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

let ThirdPartyManager: any;
let HeygenProvider: any;
let ReelFarmProvider: any;
let CreditsService: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  ({ ThirdPartyManager } = await import('./thirdparty.manager.ts'));
  ({ HeygenProvider } = await import('./heygen/heygen.provider.ts'));
  ({ ReelFarmProvider } = await import('./reelfarm/reelfarm.provider.ts'));
  ({ CreditsService } = await import(
    '../database/prisma/credits/credits.service.ts'
  ));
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

let calls: unknown[][];
let modelFails: boolean;

beforeEach(() => {
  calls = [];
  modelFails = false;
  // billing on: the credits are metered
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_unit_never_valid';
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_never_valid';
});

const heygen = () =>
  new HeygenProvider({
    generateVoiceFromText: async (text: string) => {
      calls.push(['model', text]);
      if (modelFails) {
        throw new Error('model unavailable');
      }
      return 'Hello... there';
    },
  });

// The real CreditsService over a ledger that records what it is asked.
const manager = () =>
  new ThirdPartyManager(
    {},
    {},
    new CreditsService({
      subscriptionCreditPricing: async () => ({ creditPricing: 'legacy' }),
      spend: async (org: string, spend: any) => {
        calls.push(['spend', org, spend.key.split(':')[0], spend.amount, spend.action]);
        return { id: 'ledger-1', charged: true };
      },
      refund: async (org: string, key: string) => {
        calls.push(['refund', org, key.split(':')[0]]);
        return true;
      },
    })
  );

describe('the third-party methods the dashboard may run', () => {
  it('are the ones each provider marks', () => {
    const m = manager();
    const h = heygen();
    const r = new ReelFarmProvider();
    for (const name of ['generateVoice', 'voices', 'avatars']) {
      assert.equal(m.isDashboardCallable(h, name), true, name);
    }
    assert.equal(m.isDashboardCallable(r, 'listMedia'), true);
  });

  it('leave out the methods that have routes of their own, and anything inherited', () => {
    const m = manager();
    for (const provider of [heygen(), new ReelFarmProvider()]) {
      for (const name of [
        'checkConnection',
        'sendData',
        'checkData',
        'engine',
        'importMedia',
        'constructor',
        'toString',
        '__proto__',
        'hasOwnProperty',
        'nothing',
      ]) {
        assert.equal(m.isDashboardCallable(provider, name), false, name);
      }
    }
  });
});

describe('a method that calls our model', () => {
  it('is paid for before the model runs', async () => {
    const result = await manager().callFunction(
      'org-1',
      heygen(),
      'generateVoice',
      'heygen-key',
      { text: 'A post' }
    );
    assert.deepEqual(result, { voice: 'Hello... there' });
    assert.deepEqual(calls, [
      [
        'spend',
        'org-1',
        'third_party',
        AI_FIXED_CREDIT_COSTS_PROPOSAL.legacy.autopostText,
        'third_party_function',
      ],
      ['model', 'A post'],
    ]);
  });

  it('is handed back when the model fails', async () => {
    modelFails = true;
    await assert.rejects(
      manager().callFunction('org-1', heygen(), 'generateVoice', 'k', {
        text: 'A post',
      }),
      /model unavailable/
    );
    assert.deepEqual(
      calls.map(([what]) => what),
      ['spend', 'model', 'refund']
    );
  });

  it('is free with billing off', async () => {
    delete process.env.STRIPE_PUBLISHABLE_KEY;
    delete process.env.STRIPE_SECRET_KEY;
    await manager().callFunction('org-1', heygen(), 'generateVoice', 'k', {
      text: 'A post',
    });
    assert.deepEqual(calls, [['model', 'A post']]);
  });

  it('a method on the account’s own key costs nothing', async () => {
    const provider = new ReelFarmProvider();
    provider.listMedia = async () => ({ results: [], pages: 1 });
    // the decorator's metadata is on the prototype, the override on the
    // instance: still callable, still free
    await manager().callFunction('org-1', provider, 'listMedia', 'k', {});
    assert.deepEqual(calls, []);
  });
});

describe('the text a method is sent', () => {
  const check = (body: unknown) =>
    validate(plainToInstance(ThirdPartyFunctionDto, body));

  it('takes up to 5,000 characters', async () => {
    assert.deepEqual(await check({ text: 'x'.repeat(5000) }), []);
    assert.deepEqual(await check({}), []);
    assert.deepEqual(await check({ page: 2 }), []);
  });

  it('refuses a longer one', async () => {
    const errors = await check({ text: 'x'.repeat(5001) });
    assert.equal(errors.length, 1);
    assert.equal(errors[0].property, 'text');
  });
});

// A video a provider renders for minutes is a job: the browser asks about it
// until it is done, and the first read that sees it finished saves it, once.
describe('a third-party job', () => {
  let store: Map<string, string>;
  let saved: string[];
  let redis: any;
  before(async () => {
    ({ ioRedis: redis } = (await import('../redis/redis.service.ts')) as any);
    redis.get = async (key: string) => store.get(key) ?? null;
    redis.set = async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK';
    };
    redis.del = async (key: string) => (store.delete(key) ? 1 : 0);
  });
  beforeEach(() => {
    store = new Map();
    saved = [];
  });
  const jobs = () =>
    new ThirdPartyManager({}, {}, {}, {
      saveGeneratedFromUrl: async (org: string, url: string) => {
        saved.push(url);
        return { id: 'media-1', path: url, aiGenerated: true };
      },
    });
  const provider = (answer: { url?: string; error?: string }) => ({
    sendData: async () => ({ jobId: 'video-1' }),
    checkData: async () => answer,
  });

  it('answers the job a provider started, and saves nothing yet', async () => {
    assert.deepEqual(
      await jobs().submit('org-1', provider({}), 'key', {}, ' k-1 '),
      { jobId: 'video-1' }
    );
    assert.deepEqual(saved, []);
  });

  it("answers a provider's refusal with its reason, as a 400", async () => {
    await assert.rejects(
      jobs().submit(
        'org-1',
        {
          sendData: async () => {
            throw new Error('Not enough HeyGen credits');
          },
        },
        'key',
        {}
      ),
      (err: any) =>
        err.getStatus() === 400 && err.message === 'Not enough HeyGen credits'
    );
  });

  it('saves a finished video once, whoever asks after', async () => {
    const m = jobs();
    const done = provider({ url: 'https://heygen.test/v.mp4' });
    const first = await m.jobStatus('org-1', 'tp-1', done, 'key', 'video-1');
    const second = await m.jobStatus('org-1', 'tp-1', done, 'key', 'video-1');
    assert.equal(first.status, 'completed');
    assert.deepEqual(second, first);
    assert.deepEqual(saved, ['https://heygen.test/v.mp4']);
  });

  it('says pending while it renders and failed with the reason', async () => {
    const m = jobs();
    assert.deepEqual(
      await m.jobStatus('org-1', 'tp-1', provider({}), 'key', 'video-1'),
      { status: 'pending' }
    );
    assert.deepEqual(
      await m.jobStatus('org-1', 'tp-1', provider({ error: 'Avatar not found' }), 'key', 'video-1'),
      { status: 'failed', error: 'Avatar not found' }
    );
  });

  it('refuses a job id that is not one', async () => {
    await assert.rejects(
      jobs().jobStatus('org-1', 'tp-1', provider({}), 'key', '../x'),
      (err: any) => err.getStatus() === 404
    );
  });
});

// Upstream lets any member add, replace and remove an account's key; the owner
// chose that on 2026-12-09. Running a method stays limited to the ones a
// provider marks, above.
describe("an account's API key", () => {
  const read = (path: string) =>
    readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
  const controller = read(
    '../../../../apps/backend/src/api/routes/third-party.controller.ts'
  );
  const route = (decorator: string, method: string) =>
    controller.slice(
      controller.indexOf(decorator),
      controller.indexOf(`${method}(`, controller.indexOf(decorator))
    );

  it('is added and removed by any member', () => {
    assert.doesNotMatch(route("@Post('/:identifier')", 'async addApiKey'), /CheckPolicies/);
    assert.doesNotMatch(route("@Delete('/:id')", 'deleteById'), /CheckPolicies/);
  });

  it('has its buttons on every card, whatever the role', () => {
    const screen = read(
      '../../../../apps/frontend/src/components/third-parties/third-party.component.tsx'
    );
    assert.doesNotMatch(screen, /readOnly|useUser|integrations_admin_only/);
    assert.match(screen, /onClick=\{disconnect\(connection\.id\)\}/);
  });
});
