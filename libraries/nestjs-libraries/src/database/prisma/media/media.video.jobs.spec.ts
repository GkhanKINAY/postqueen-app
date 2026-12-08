import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';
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
const service = () => {
  const instance = Object.create(MediaService.prototype);
  instance._creditsService = {
    creditPricing: async () => 'v2',
    assertAvailable: async () => undefined,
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
  it('is saved as made with AI', async () => {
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
        undefined,
        undefined,
        true,
      ],
    ]);
    assert.equal(row.aiGenerated, true);
  });

  it('leaves a file saved any other way unmarked', async () => {
    await service().saveFile('org-1', 'a.png', 'https://cdn.example/a.png');
    assert.equal(saved[0][6], undefined);
  });
});
