import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { UnconfiguredClippingProcessor } from '../../../upload/unconfigured.clipping.processor.ts';
import { ClippingNotConfiguredError } from '../../../upload/clipping.processor.interface.ts';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const service = read('./clipping.service.ts');
const migration = read('../migrations/20260919120000_clipping/migration.sql');
const factory = read('../../../upload/upload.factory.ts');
const temporalModule = read('../../../temporal/temporal.module.ts');
const startMcp = read('../../../chat/start.mcp.ts');
const loadTools = read('../../../chat/load.tools.service.ts');
const tools = [
  read('../../../chat/tools/clipping.tool.ts'),
  read('../../../chat/tools/clipping.status.tool.ts'),
  read('../../../chat/tools/clipping.widget.ticket.tool.ts'),
];
const workflow = read('../../../../../../apps/orchestrator/src/workflows/clipping.workflow.ts');
const activity = read('../../../../../../apps/orchestrator/src/activities/clipping.activity.ts');
const orchestratorModule = read('../../../../../../apps/orchestrator/src/app.module.ts');
const billing = [
  read('../../../../../../apps/frontend/src/components/billing/first.billing.component.tsx'),
  read('../../../../../../apps/frontend/src/components/billing/main.billing.component.tsx'),
];

describe('Video clipping without a processor', () => {
  it('fails every job with a clear reason until a processor is configured', async () => {
    const processor = new UnconfiguredClippingProcessor();
    await assert.rejects(() => processor.ingest(), ClippingNotConfiguredError);
    await assert.rejects(() => processor.clip(), /Clipping is not configured/);
    assert.match(factory, /default:\n\s+return new UnconfiguredClippingProcessor\(\);/);
    // the service turns it into a stop the customer reads, never a retry
    assert.match(service, /if \(err instanceof ClippingNotConfiguredError\) \{\n\s+throw new ClippingStop\(/);
  });

  it('refuses to start, and hides its tools and widget, while it is off', () => {
    assert.match(service, /!UploadFactory\.clippingEnabled\(\) \|\|/);
    assert.match(service, /throw new HttpException\('Clipping is not configured', 503\);/);
    for (const tool of tools) {
      assert.match(tool, /available\(\) \{\n\s+return UploadFactory\.clippingEnabled\(\);/);
    }
    assert.match(loadTools, /\.filter\(\(p\) => !p\.available \|\| p\.available\(\)\)/);
    assert.match(startMcp, /\.\.\.\(clippingEnabled\n\s+\? \{\n\s+\[CLIPPING_WIDGET_URI\]/);
    // minutes stay on the card, and carry Soon while nobody can spend them
    for (const source of billing) {
      assert.match(source, /if \(currentPricing\.clipping_minutes\) \{/);
      assert.match(source, /clippingEnabled[\s\S]{0,120}soon/);
    }
  });

  it('runs the processor jobs on their own queue, heartbeating', () => {
    assert.match(temporalModule, /identifier: 'clipping',\n\s+maxConcurrentJob: Number\(process\.env\.CLIPPING_CONCURRENCY\) \|\| 1,/);
    assert.match(workflow, /const \{ analyseClipping, fetchClip, renderClip \} =\n\s+proxyActivities<ClippingActivity>\(\{\n\s+taskQueue: 'clipping',/);
    assert.match(workflow, /heartbeatTimeout: '2 minute',/);
    // a value import would pull Nest into the workflow bundle
    assert.match(workflow, /import type \{ ClippingActivity \}/);
    assert.doesNotMatch(workflow, /^import \{[^}]*\} from '@gitroom/m);
    for (const method of ['analyseClipping', 'fetchClip', 'renderClip']) {
      assert.match(activity, new RegExp(`async ${method}\\(\\{ [a-zA-Z]+ \\}: \\{ [a-zA-Z]+: string \\}\\) \\{\\n\\s+return withHeartbeat\\(`));
    }
    assert.match(orchestratorModule, /MediaActivity,\n\s+ClippingActivity,\n/);
  });

  // Production boots with `prisma db push --accept-data-loss`, which applies
  // whatever the schema says: the change has to be new tables only
  it('adds tables and touches nothing that exists', () => {
    const sql = migration.replace(/^--.*$/gm, '');
    assert.doesNotMatch(sql, /\bDROP\b/i);
    assert.doesNotMatch(sql, /ALTER TABLE "(?!Clipping"|ClippingClip")/);
    assert.equal(sql.match(/CREATE TABLE/g)?.length, 2);
  });
});

// Same loader hook as the media specs: the service imports the upload code,
// which reaches `file-type`. On a Node without registerHooks it is skipped.
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

// Upstream holds clipping back in the trial. Here that is TRIAL_FEATURE_LOCKS,
// like Seedance: off (the default) a trial clips on its credits.
describe('Clipping during the trial', { skip: !canLoadService }, () => {
  const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY', 'TRIAL_FEATURE_LOCKS'];
  const saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  let ClippingService: any;
  let UploadFactory: any;
  let clippingEnabled: any;
  before(async () => {
    ({ ClippingService } = await import('./clipping.service.ts'));
    ({ UploadFactory } = await import('../../../upload/upload.factory.ts'));
    // No processor is built in yet, so clipping is off whatever the
    // environment says; the trial check comes after that one.
    clippingEnabled = UploadFactory.clippingEnabled;
    UploadFactory.clippingEnabled = () => true;
    process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
    process.env.STRIPE_SECRET_KEY = 'spec';
  });
  after(() => {
    if (UploadFactory) {
      UploadFactory.clippingEnabled = clippingEnabled;
    }
    for (const key of KEYS) {
      if (saved[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = saved[key];
      }
    }
  });

  // A Stripe trial, with no minutes left: past the trial check, the balance
  // check refuses, which tells the two apart.
  const start = () => {
    const service = Object.create(ClippingService.prototype);
    service.storage = {
      signDownloadUrl: () => '',
      signUploadUrl: () => '',
      publicUrl: () => '',
      writeFile: async () => '',
    };
    service._organizationService = {
      getOrgByIdWithSubscription: async () => ({
        id: 'org-1',
        isTrailing: true,
        createdAt: new Date('2026-01-01T00:00:00Z'),
        subscription: { isLifetime: false },
      }),
    };
    service._subscriptionService = { checkCredits: async () => ({ credits: 0 }) };
    return service.startClipping({ id: 'org-1' }, {
      url: 'https://www.youtube.com/watch?v=abc',
    });
  };

  it('goes past the trial with TRIAL_FEATURE_LOCKS off', async () => {
    delete process.env.TRIAL_FEATURE_LOCKS;
    await assert.rejects(start(), (err: any) => {
      // the balance check, the one after the trial's
      assert.equal(err.constructor.name, 'SubscriptionException');
      return true;
    });
  });

  it('is refused with the end-trial 406 with TRIAL_FEATURE_LOCKS on', async () => {
    process.env.TRIAL_FEATURE_LOCKS = 'true';
    await assert.rejects(start(), (err: any) => {
      assert.equal(err.getStatus(), 406);
      assert.match(err.message, /Clipping is not available during the trial/);
      return true;
    });
  });
});

// A record past STALE_HOURS is closed and refunded. Its workflow may still be
// alive behind a worker that is away, and would go on rendering clips the
// minutes were given back for, so it is cancelled first.
describe('A clipping that never finished', { skip: !canLoadService }, () => {
  let ClippingService: any;
  before(async () => {
    ({ ClippingService } = await import('./clipping.service.ts'));
  });

  const reap = async (hours: number, cancel: () => Promise<void>) => {
    const calls: string[] = [];
    const service = Object.create(ClippingService.prototype);
    service._temporalService = {
      client: {
        getRawClient: () => ({
          workflow: {
            getHandle: (workflowId: string) => {
              calls.push(`cancel ${workflowId}`);
              return { cancel };
            },
          },
        }),
      },
    };
    service._clippingRepository = {
      getClipping: async () => ({
        id: 'c-1',
        status: 'clipping',
        createdAt: new Date(Date.now() - hours * 3600 * 1000),
        clips: [],
      }),
    };
    service.failClipping = async (id: string, error: string, customer: boolean) => {
      calls.push(`fail ${id} ${error} ${customer}`);
    };
    await service.getClipping('org-1', 'c-1');
    return calls;
  };

  it('cancels its workflow, then closes and refunds it', async () => {
    assert.deepEqual(await reap(15, async () => {}), [
      'cancel clipping_c-1',
      'fail c-1 The clipping never finished true',
    ]);
  });

  it('still closes it when the workflow is already gone', async () => {
    const gone = async () => {
      throw Object.assign(new Error('workflow not found'), {
        name: 'WorkflowNotFoundError',
      });
    };
    assert.deepEqual(await reap(15, gone), [
      'cancel clipping_c-1',
      'fail c-1 The clipping never finished true',
    ]);
  });

  // A live clipping that uses up every timeout and retry runs about 13 hours
  it('leaves one alone that can still be running', async () => {
    assert.deepEqual(await reap(13, async () => {}), []);
  });
});
