import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { HttpException } from '@nestjs/common';

// Same loader hook as media.upload.status.spec.ts, for the upload code the
// service imports.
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

let MediaService: any;
let redis: any;
// Redis as the service uses it: SET with NX and a lifetime, GET, DEL.
let store: Map<string, string>;
before(async () => {
  if (canLoadService) {
    ({ MediaService } = await import('./media.service.ts'));
    ({ ioRedis: redis } = (await import(
      '../../../redis/redis.service.ts'
    )) as any);
    redis.set = async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && store.has(key)) {
        return null;
      }
      store.set(key, value);
      return 'OK';
    };
    redis.get = async (key: string) => store.get(key) ?? null;
    redis.del = async (key: string) => (store.delete(key) ? 1 : 0);
    // The one script the service runs: delete the key if it still holds ARGV[1].
    redis.eval = async (_script: string, _keys: number, key: string, value: string) =>
      store.get(key) === value && store.delete(key) ? 1 : 0;
  }
});

const org = { id: 'org-1', isTrailing: false };
const body = { type: 'seedance', output: 'vertical', customParams: {} };

// The service with its collaborators faked. `jobs` is the workflow runner:
// the jobs it was asked to start, each with the status `describe` answers
// and what `result` gives back.
let started: string[];
let jobs: Map<string, { status: string; result: () => Promise<unknown> }>;
let saved: unknown[][];
let balanceShort: boolean;
let runnerDown: boolean;
const service = () => {
  const instance = Object.create(MediaService.prototype);
  instance._creditsService = {
    creditPricing: async () => 'v2',
    assertAvailable: async () => {
      if (balanceShort) {
        throw new HttpException('Not enough credits', 402);
      }
    },
    withCredits: async (_org: string, _spend: unknown, work: () => unknown) =>
      work(),
    refund: async () => true,
  };
  instance._videoManager = {
    getVideoByName: () => ({
      trial: true,
      instance: {
        processAndValidate: async () => undefined,
        cost: () => 2000,
      },
    }),
  };
  const handle = (jobId: string) => {
    if (runnerDown) {
      throw Object.assign(new Error('14 UNAVAILABLE'), { name: 'ServiceError' });
    }
    const job = jobs.get(jobId);
    if (!job) {
      const err = new Error(`workflow ${jobId} not found`);
      err.name = 'WorkflowNotFoundError';
      throw err;
    }
    return job;
  };
  instance._temporalService = {
    client: {
      getRawClient: () => ({
        workflow: {
          start: async (_name: string, options: { workflowId: string }) => {
            started.push(options.workflowId);
            jobs.set(options.workflowId, {
              status: 'RUNNING',
              result: async () => ({
                id: 'media-1',
                path: 'https://cdn.example/v.mp4',
                aiGenerated: true,
              }),
            });
          },
          getHandle: (jobId: string) => ({
            result: async () => handle(jobId).result(),
          }),
        },
      }),
      getWorkflowHandle: async (jobId: string) => ({
        describe: async () => ({ status: { name: handle(jobId).status } }),
        result: async () => handle(jobId).result(),
      }),
    },
  };
  instance._mediaRepository = {
    getMediaById: async (id: string) => ({
      id,
      thumbnail: null,
      alt: null,
      aiGenerated: true,
    }),
    saveFile: async (...args: unknown[]) => {
      saved.push(args);
      return { id: 'media-1', path: args[2], aiGenerated: args[6] === true };
    },
  };
  return instance;
};

beforeEach(() => {
  store = new Map();
  started = [];
  jobs = new Map();
  saved = [];
  balanceShort = false;
  runnerDown = false;
});


describe('Video jobs and the Idempotency-Key', { skip: !canLoadService }, () => {
  it('starts a new job for every request that sends no key', async () => {
    const { jobId: first } = await service().startGenerateVideo(org, body);
    const { jobId: second } = await service().startGenerateVideo(org, body);
    assert.notEqual(first, second);
    assert.deepEqual(started, [first, second]);
    assert.equal(store.size, 0);
  });

  it('answers a retry with the job the key started, running or finished', async () => {
    const { jobId } = await service().startGenerateVideo(org, body, 'run-1');
    assert.match(jobId, /^video_org-1_/);
    assert.deepEqual(
      await service().startGenerateVideo(org, body, ' run-1 '),
      { jobId }
    );
    jobs.get(jobId)!.status = 'COMPLETED';
    assert.deepEqual(await service().startGenerateVideo(org, body, 'run-1'), {
      jobId,
    });
    assert.deepEqual(started, [jobId]);
    // Another key, or another organization's, is a video of its own.
    await service().startGenerateVideo(org, body, 'run-2');
    await service().startGenerateVideo({ id: 'org-2' }, body, 'run-1');
    assert.equal(started.length, 3);
  });

  // The retry a proxy cut off is the case this is for: the balance went on
  // the job it is asking about.
  it('answers a retry with its job even when the balance is spent', async () => {
    const { jobId } = await service().startGenerateVideo(org, body, 'run-1');
    balanceShort = true;
    assert.deepEqual(await service().startGenerateVideo(org, body, 'run-1'), {
      jobId,
    });
    await assert.rejects(
      service().startGenerateVideo(org, body, 'run-2'),
      (err: any) => err.getStatus() === 402
    );
    assert.deepEqual(started, [jobId]);
  });

  it('starts nothing while the runner cannot say how the key\'s job is doing', async () => {
    await service().startGenerateVideo(org, body, 'run-1');
    runnerDown = true;
    await assert.rejects(
      service().startGenerateVideo(org, body, 'run-1'),
      (err: any) => err.getStatus() === 503
    );
    assert.equal(started.length, 1);
  });

  it('waits a minute for the job of a fresh claim, then lets the claim go', async () => {
    const slot = `videoIdempotency:org-1:${createHash('sha256')
      .update('run-1')
      .digest('hex')}`;
    const request = service().videoRequestHash(body);
    store.set(slot, `video_org-1_starting ${Date.now() - 5000} ${request}`);
    assert.deepEqual(await service().startGenerateVideo(org, body, 'run-1'), {
      jobId: 'video_org-1_starting',
    });
    assert.deepEqual(started, []);
    store.set(slot, `video_org-1_never ${Date.now() - 2 * 60 * 1000} ${request}`);
    const { jobId } = await service().startGenerateVideo(org, body, 'run-1');
    assert.deepEqual(started, [jobId]);
    assert.match(store.get(slot)!, new RegExp(`^${jobId} `));
  });

  it('refuses the same key with another request while its job holds it', async () => {
    const { jobId } = await service().startGenerateVideo(org, body, 'run-1');
    const other = {
      ...body,
      customParams: { prompt: 'a different harbour' },
    };
    await assert.rejects(
      service().startGenerateVideo(org, other, 'run-1'),
      (err: any) =>
        err instanceof HttpException &&
        err.getStatus() === 422 &&
        /already used with a different request/.test(err.message)
    );
    // the same request with its keys in another order is the same request
    assert.deepEqual(
      await service().startGenerateVideo(
        org,
        { customParams: {}, output: 'vertical', type: 'seedance' },
        'run-1'
      ),
      { jobId }
    );
    // a job that failed frees the key, for this request or another
    jobs.get(jobId)!.status = 'FAILED';
    const { jobId: next } = await service().startGenerateVideo(org, other, 'run-1');
    assert.deepEqual(started, [jobId, next]);
  });

  it('frees a key without a Redis server, which runs no scripts', async () => {
    const script = redis.eval;
    try {
      redis.eval = undefined;
      const instance = service();
      store.set('slot', 'video_org-1_new 1');
      assert.equal(await instance.releaseVideoSlot('slot', 'video_org-1_old 1'), 0);
      assert.equal(store.get('slot'), 'video_org-1_new 1');
      assert.equal(await instance.releaseVideoSlot('slot', 'video_org-1_new 1'), 1);
      assert.equal(store.size, 0);
      // and a failed job's key is still freed for the retry
      const { jobId } = await service().startGenerateVideo(org, body, 'run-1');
      jobs.get(jobId)!.status = 'FAILED';
      const { jobId: retried } = await service().startGenerateVideo(org, body, 'run-1');
      assert.notEqual(retried, jobId);
    } finally {
      redis.eval = script;
    }
  });

  it('frees a key only while it still holds the claim it read', async () => {
    const instance = service();
    store.set('slot', 'video_org-1_new 1');
    assert.equal(await instance.releaseVideoSlot('slot', 'video_org-1_old 1'), 0);
    assert.equal(store.get('slot'), 'video_org-1_new 1');
    assert.equal(await instance.releaseVideoSlot('slot', 'video_org-1_new 1'), 1);
    assert.equal(store.size, 0);
  });

  it('makes the video again for a key whose job failed', async () => {
    const { jobId: failed } = await service().startGenerateVideo(
      org,
      body,
      'run-1'
    );
    jobs.get(failed)!.status = 'FAILED';
    const { jobId: retried } = await service().startGenerateVideo(
      org,
      body,
      'run-1'
    );
    assert.notEqual(retried, failed);
    assert.deepEqual(started, [failed, retried]);
  });

  it('frees the key when the job could not be started', async () => {
    const instance = service();
    const runner = instance._temporalService.client.getRawClient();
    instance._temporalService.client.getRawClient = () => ({
      ...runner,
      workflow: {
        ...runner.workflow,
        start: async () => {
          throw new Error('runner down');
        },
      },
    });
    await assert.rejects(
      instance.startGenerateVideo(org, body, 'run-1'),
      /runner down/
    );
    assert.equal(store.size, 0);
  });

  it('refuses a key that is too long or not printable ASCII', async () => {
    for (const key of ['x'.repeat(256), 'clé']) {
      await assert.rejects(
        service().startGenerateVideo(org, body, key),
        (err: any) => err instanceof HttpException && err.getStatus() === 400
      );
    }
    assert.deepEqual(started, []);
  });

  it('waits for the video on the synchronous route, and a retry gets the same one', async () => {
    const first = await service().generateVideoOnce(org, body, 'run-1');
    const second = await service().generateVideoOnce(org, body, 'run-1');
    assert.deepEqual(first, {
      id: 'media-1',
      path: 'https://cdn.example/v.mp4',
      aiGenerated: true,
    });
    assert.deepEqual(second, first);
    assert.equal(started.length, 1);
  });

  it("answers a job's failure as the route did, a safety refusal as a 422", async () => {
    const instance = service();
    const runner = instance._temporalService.client.getRawClient();
    instance._temporalService.client.getRawClient = () => ({
      ...runner,
      workflow: {
        ...runner.workflow,
        getHandle: () => ({
          result: async () => {
            throw Object.assign(new Error('Workflow execution failed'), {
              cause: new Error(
                'Your request was rejected by the AI safety system. Please adjust your prompt and try again.'
              ),
            });
          },
        }),
      },
    });
    await assert.rejects(
      instance.generateVideoOnce(org, body, 'run-1'),
      (err: any) =>
        err instanceof HttpException &&
        err.getStatus() === 422 &&
        /safety system/.test(err.message)
    );
  });

  it('says on the status of a finished job that one of our generators made it', async () => {
    const { jobId } = await service().startGenerateVideo(org, body);
    jobs.get(jobId)!.status = 'COMPLETED';
    const status = await service().getGenerateVideoStatus(org, jobId);
    assert.equal(status.status, 'completed');
    assert.equal(status.aiGenerated, true);
  });
});

describe('Media our generators made', { skip: !canLoadService }, () => {
  // With its size: the picture is stored as the model's bytes ("hello"
  // here), so the library row can say how large it is.
  it('is saved as made with AI, with its size', async () => {
    const instance = service();
    instance.generateImage = async () => 'aGVsbG8=';
    instance.storage = {
      uploadSimple: async () => 'https://cdn.example/uploads/abc.png',
    };
    const row = await instance.generateImageToLibrary(org, 'a harbour');
    assert.deepEqual(saved, [
      [
        'org-1',
        'abc.png',
        'https://cdn.example/uploads/abc.png',
        undefined,
        5,
        undefined,
        true,
      ],
    ]);
    assert.equal(row.aiGenerated, true);
  });

  it('gives the charge back when the image does not reach the library, and says so by its type', async () => {
    const instance = service();
    const refunded: unknown[][] = [];
    instance._creditsService.refund = async (...args: unknown[]) => {
      refunded.push(args);
      return true;
    };
    instance.generateImage = async () => 'aGVsbG8=';
    const failure = new Error('connect ECONNREFUSED storage.internal:443');
    instance.storage = {
      uploadSimple: async () => {
        throw failure;
      },
    };
    const { LibrarySaveError } = await import('./media.service.ts');
    await assert.rejects(
      instance.generateImageToLibrary(org, 'a harbour'),
      (err: any) =>
        err instanceof LibrarySaveError &&
        err.cause === failure &&
        err.message === failure.message
    );
    assert.equal(refunded.length, 1);
    assert.equal(refunded[0][0], 'org-1');
    assert.match(String(refunded[0][1]), /^image:/);
  });

  it('leaves a file saved any other way unmarked', async () => {
    await service().saveFile('org-1', 'a.png', 'https://cdn.example/a.png');
    assert.equal(saved[0][6], undefined);
  });
});

// A vendor that refuses PostQueen's own account fails every generation on it,
// and the person only reads "try again later", so the alerts channel hears.
describe('AI vendor outages', { skip: !canLoadService }, () => {
  let OpsAlertService: any;
  before(async () => {
    ({ OpsAlertService } = await import('../../../track/ops.alert.service.ts'));
  });
  const failingVideo = (err: Error) => {
    const instance = service();
    const alerts: unknown[][] = [];
    instance._opsAlertService = Object.assign(new OpsAlertService(), {
      alertOnce: async (...args: unknown[]) => {
        alerts.push(args);
        return true;
      },
    });
    instance._videoManager = {
      getVideoByName: () => ({
        trial: true,
        instance: {
          processAndValidate: async () => undefined,
          cost: () => 2000,
          process: async () => {
            throw err;
          },
        },
      }),
    };
    return { instance, alerts };
  };

  it('tells the alerts channel once an hour when a vendor refuses our balance', async () => {
    const { AiVendorError } = await import('../../../openai/generation.error.ts');
    const { instance, alerts } = failingVideo(
      new AiVendorError('EvoLink', 402, 'insufficient balance')
    );
    await assert.rejects(
      instance.generateVideo(org, body, 'job-1'),
      (err: unknown) =>
        err instanceof HttpException && err.getStatus() === 500
    );
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0][0], 'ai-vendor:evolink:insufficient_balance');
    assert.equal(alerts[0][1], 3600);
  });

  it('says nothing for a video the vendor refused for its own reasons', async () => {
    const { instance, alerts } = failingVideo(new Error('content rejected'));
    await assert.rejects(instance.generateVideo(org, body, 'job-1'));
    assert.deepEqual(alerts, []);
  });
});

// Seedance is the one generator marked `trial: false`. Whether that holds it
// back is TRIAL_FEATURE_LOCKS: off (the default) the trial is the whole
// product and the video spends the trial's credits; on, it waits for the first
// payment with the offer to end the trial.
describe('A generator held back for the trial', { skip: !canLoadService }, () => {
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
  const allowed = (trialing: object) => {
    const instance = Object.create(MediaService.prototype);
    instance._videoManager = {
      getVideoByName: () => ({ trial: false, instance: {} }),
    };
    return instance.generateVideoAllowed(trialing, 'seedance');
  };
  // A Stripe trial started weeks after signing up: the flag decides.
  const trialing = {
    id: 'org-1',
    isTrailing: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    subscription: { isLifetime: false },
  };

  beforeEach(() => {
    process.env.STRIPE_PUBLISHABLE_KEY = 'spec';
    process.env.STRIPE_SECRET_KEY = 'spec';
  });

  it('is open during the trial with the switch off', async () => {
    delete process.env.TRIAL_FEATURE_LOCKS;
    try {
      assert.equal(await allowed(trialing), true);
    } finally {
      restore();
    }
  });

  it('answers 406 with the end-trial offer with the switch on', async () => {
    process.env.TRIAL_FEATURE_LOCKS = 'true';
    try {
      await assert.rejects(allowed(trialing), (err: HttpException) => {
        assert.equal(err.getStatus(), 406);
        assert.match(err.message, /not available during the trial/);
        assert.match(err.message, /End free trial/);
        return true;
      });
      // and once the trial is over, the switch changes nothing
      assert.equal(await allowed({ ...trialing, isTrailing: false }), true);
    } finally {
      restore();
    }
  });
});
