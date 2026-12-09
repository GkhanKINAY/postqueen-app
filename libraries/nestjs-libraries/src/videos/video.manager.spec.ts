import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { VideoAbstract } from './video.interface.ts';
import { VideoManager } from './video.manager.ts';

// The list the app's Generate video window, the MCP tool generateVideoOptions
// and the Copilot read: its `trial` says whether a workspace on its free trial
// can use a generator now. Seedance is registered with `trial: false`.
describe('The video generators a trial can use', () => {
  const previousLocks = process.env.TRIAL_FEATURE_LOCKS;
  const previousMetadata = Reflect.getMetadata('video', VideoAbstract);

  beforeEach(() => {
    Reflect.defineMetadata(
      'video',
      [
        { identifier: 'seedance', available: true, trial: false, tools: [] },
        { identifier: 'image-text-slides', available: true, trial: true, tools: [] },
        { identifier: 'unconfigured', available: false, trial: true, tools: [] },
      ],
      VideoAbstract
    );
  });

  afterEach(() => {
    Reflect.defineMetadata('video', previousMetadata, VideoAbstract);
    if (previousLocks === undefined) {
      delete process.env.TRIAL_FEATURE_LOCKS;
    } else {
      process.env.TRIAL_FEATURE_LOCKS = previousLocks;
    }
  });

  const trialFlags = () =>
    Object.fromEntries(
      new VideoManager({} as any)
        .getAllVideos()
        .map((video) => [video.identifier, video.trial])
    );

  it('says every generator is open in the trial with TRIAL_FEATURE_LOCKS off', () => {
    delete process.env.TRIAL_FEATURE_LOCKS;
    assert.deepEqual(trialFlags(), {
      seedance: true,
      'image-text-slides': true,
    });
  });

  it('says Seedance waits for the first payment with TRIAL_FEATURE_LOCKS on', () => {
    process.env.TRIAL_FEATURE_LOCKS = 'true';
    assert.deepEqual(trialFlags(), {
      seedance: false,
      'image-text-slides': true,
    });
  });

  // The gate itself reads the registered flag with the switch (media.service.ts),
  // so a generator looked up by name keeps it as registered.
  it('leaves the registered flag alone where a generator is looked up by name', () => {
    delete process.env.TRIAL_FEATURE_LOCKS;
    const manager = new VideoManager({ get: () => ({}) } as any);
    assert.equal(manager.getVideoByName('seedance')?.trial, false);
  });
});
