import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

// As in media.upload.status.spec.ts: the service reaches `file-type`, which
// tsx would resolve to its declarations.
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let MediaActivity: any;
let UnreadableMediaError: any;
let FfmpegError: any;
before(async () => {
  if (canLoad) {
    ({ MediaActivity } = await import('./media.activity.ts'));
    ({ UnreadableMediaError } = await import(
      '../../../../libraries/nestjs-libraries/src/database/prisma/media/media.service.ts'
    ));
    ({ FfmpegError } = await import(
      '../../../../libraries/nestjs-libraries/src/media/ffmpeg.service.ts'
    ));
  }
});

// What the activity throws when the normalizer fails with `failure`.
const normalize = (failure: Error) =>
  new MediaActivity({
    normalizeMedia: async () => {
      throw failure;
    },
  })
    .normalizeMedia('media-1')
    .then(
      () => assert.fail('the activity succeeded'),
      (err: unknown) => err as any
    );

describe('normalizeMedia on a file ffmpeg gave up on', { skip: !canLoad }, () => {
  // ffprobe's own words say what was wrong with the file; the workflow
  // writes the reason, without the scratch paths, and does not retry
  it('fails without a retry, with ffprobe’s reason, when the file is no video', async () => {
    const thrown = await normalize(
      new UnreadableMediaError(
        'ffprobe could not read the file',
        '[mov,mp4 @ 0x1] moov atom not found\n/tmp/pq-media-media-1-abc/source.mp4: Invalid data found when processing input'
      )
    );
    assert.equal(thrown.type, 'MediaProcessingError');
    assert.equal(thrown.nonRetryable, true);
    assert.equal(
      thrown.message,
      'ffprobe could not read the file\n[mov,mp4 @ 0x1] moov atom not found\nsource.mp4: Invalid data found when processing input'
    );
  });

  it('fails without a retry when only the conversion failed, as before', async () => {
    const thrown = await normalize(
      new FfmpegError('ffmpeg exited with 1', 'Conversion failed!', false, 1)
    );
    assert.equal(thrown.type, 'MediaProcessingError');
    assert.equal(thrown.nonRetryable, true);
    assert.equal(thrown.message, 'ffmpeg exited with 1\nConversion failed!');
  });

  // The orchestrator stopping is not the file's fault: the attempt is retried
  it('passes a stop through to be retried', async () => {
    const stop = new FfmpegError('ffmpeg exited with 255', '', false, 255);
    assert.equal(await normalize(stop), stop);
  });
});
