import 'reflect-metadata';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { before, describe, it } from 'node:test';

// Same loader hook as posts/create.post.spec.ts, for the upload code the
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

let service: any;
let UnreadableMediaError: any;
let MediaProcessingError: any;
let FfmpegError: any;
let FfmpegService: any;
before(async () => {
  if (canLoadService) {
    let MediaService: any;
    ({ MediaService, UnreadableMediaError, MediaProcessingError } = await import(
      './media.service.ts'
    ));
    ({ FfmpegError, FfmpegService } = await import(
      '../../../media/ffmpeg.service.ts'
    ));
    service = Object.create(MediaService.prototype);
  }
});

const row = (name: string, status: string, processingError?: string) => ({
  id: 'media-1',
  name,
  path: `https://cdn.example/${name}`,
  status,
  processingError: processingError ?? null,
});

describe('What MCP callers see of an upload', { skip: !canLoadService }, () => {
  it('passes processing and ready through', () => {
    assert.deepEqual(service.toUploadStatus(row('a.mp4', 'processing')), {
      id: 'media-1',
      path: 'https://cdn.example/a.mp4',
      status: 'processing',
    });
    assert.deepEqual(service.toUploadStatus(row('a.png', 'ready')), {
      id: 'media-1',
      path: 'https://cdn.example/a.png',
      status: 'ready',
    });
  });

  // failProcessing keeps an mp4 the normalizer gave up on, and publishing
  // uses it as it is
  it('calls a failed mp4 ready, with a warning', () => {
    const status = service.toUploadStatus(row('a.mp4', 'failed', 'ffmpeg exited'));
    assert.equal(status.status, 'ready');
    assert.match(status.warning, /original file was kept/);
    assert.equal(status.error, undefined);
  });

  // and drops a .mov, which no platform takes
  it('keeps a failed .mov failed, with the reason', () => {
    assert.deepEqual(service.toUploadStatus(row('a.mov', 'failed', 'ffmpeg exited')), {
      id: 'media-1',
      path: 'https://cdn.example/a.mov',
      status: 'failed',
      error: 'ffmpeg exited',
    });
  });
});

// GET /public/v1/media/:id/status: the row exactly as it always was (n8n,
// the SDK and callers' scripts branch on `status`), with what MCP callers are
// told added beside it
describe('What the public API says of an upload', { skip: !canLoadService }, () => {
  const publicStatus = async (media: Record<string, unknown>) => {
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = {
      getMediaStatus: async (org: string, id: string) =>
        org === 'org-1' && id === 'media-1' ? media : null,
    };
    return instance.getPublicMediaStatus('org-1', 'media-1');
  };
  const full = (name: string, status: string, processingError?: string) => ({
    ...row(name, status, processingError),
    originalName: `original-${name}`,
    thumbnail: null,
    alt: null,
  });

  it('keeps a failed mp4 failed, and adds that it is ready, with the warning', async () => {
    const media = full('a.mp4', 'failed', 'ffmpeg exited');
    const { ready, warning, ...rest } = await publicStatus(media);
    assert.deepEqual(rest, media);
    assert.equal(ready, true);
    assert.match(warning, /original file was kept/);
  });

  it('keeps a failed .mov failed, not ready, with the reason as error too', async () => {
    const media = full('a.mov', 'failed', 'ffmpeg exited');
    const { ready, error, ...rest } = await publicStatus(media);
    assert.deepEqual(rest, media);
    assert.equal(ready, false);
    assert.equal(error, 'ffmpeg exited');
  });

  it('only adds ready to a file that is processing or ready', async () => {
    assert.deepEqual(await publicStatus(full('a.mp4', 'processing')), {
      ...full('a.mp4', 'processing'),
      ready: false,
    });
    assert.deepEqual(await publicStatus(full('a.png', 'ready')), {
      ...full('a.png', 'ready'),
      ready: true,
    });
  });

  it('answers 404 for media of another workspace, as before', async () => {
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = { getMediaStatus: async () => null };
    await assert.rejects(
      instance.getPublicMediaStatus('org-2', 'media-1'),
      (err: any) => err.getStatus() === 404
    );
  });
});

// A truncated mp4 ("moov atom not found") or one with sound only is no video
// at all: unlike an mp4 that only failed to convert, it could not be
// published as it is either, so it is failed and removed as a .mov is.
describe('An mp4 that is no readable video', { skip: !canLoadService }, () => {
  const removed = new Date('2026-12-12T10:00:00Z');

  it('is failed for MCP callers, with the reason, once it was removed', () => {
    assert.deepEqual(
      service.toUploadStatus({
        ...row('a.mp4', 'failed', 'The file has no video stream'),
        deletedAt: removed,
      }),
      {
        id: 'media-1',
        path: 'https://cdn.example/a.mp4',
        status: 'failed',
        error: 'The file has no video stream',
      }
    );
    // one kept after a failed conversion is still ready
    assert.equal(
      service.toUploadStatus({ ...row('a.mp4', 'failed', 'ffmpeg exited'), deletedAt: null })
        .status,
      'ready'
    );
  });

  it('is not ready on the public API, and the row it answers is as it was', async () => {
    const instance = Object.create(Object.getPrototypeOf(service));
    const media = {
      ...row('a.mp4', 'failed', 'ffprobe could not read the file\nmoov atom not found'),
      originalName: 'clip.mp4',
      thumbnail: null,
      alt: null,
    };
    instance._mediaRepository = {
      getMediaStatus: async () => ({ ...media, deletedAt: removed }),
    };
    const { ready, error, ...rest } = await instance.getPublicMediaStatus(
      'org-1',
      'media-1'
    );
    assert.deepEqual(rest, media);
    assert.equal(ready, false);
    assert.match(error, /moov atom not found/);
  });

  const failing = (name: string) => {
    const calls: unknown[][] = [];
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = {
      getMediaById: async () => ({
        id: 'media-1',
        organizationId: 'org-1',
        name,
        path: `https://cdn.example/${name}`,
        status: 'processing',
      }),
      finishProcessing: async (...args: unknown[]) => {
        calls.push(['finishProcessing', ...args]);
        return { id: 'media-1', status: 'failed' };
      },
      deleteMedia: async (...args: unknown[]) => calls.push(['deleteMedia', ...args]),
    };
    instance.storage = {
      removeFile: async (path: string) => calls.push(['removeFile', path]),
    };
    return { instance, calls };
  };

  // Out of the library first: a status read between the two writes finds it
  // still processing, never failed and not yet removed, which reads as kept.
  // Its stored file stays: the verdict rests on one read of it.
  it('is taken out of the library when it fails as unusable, and keeps its stored file', async () => {
    const { instance, calls } = failing('a.mp4');
    await instance.failProcessing('media-1', 'The file has no video stream', true);
    assert.deepEqual(calls, [
      ['deleteMedia', 'org-1', 'media-1'],
      ['finishProcessing', 'org-1', 'media-1', { error: 'The file has no video stream' }],
    ]);
  });

  it('leaves a .mov as it was: out of the library, and its stored file removed', async () => {
    for (const unusable of [false, true]) {
      const { instance, calls } = failing('a.mov');
      await instance.failProcessing('media-1', 'ffmpeg exited with 1', unusable);
      assert.deepEqual(calls, [
        ['deleteMedia', 'org-1', 'media-1'],
        ['finishProcessing', 'org-1', 'media-1', { error: 'ffmpeg exited with 1' }],
        ['removeFile', 'https://cdn.example/a.mov'],
      ]);
    }
  });

  it('is kept when only its conversion failed', async () => {
    const { instance, calls } = failing('a.mp4');
    await instance.failProcessing('media-1', 'The conversion did not finish in time');
    assert.deepEqual(calls, [
      ['finishProcessing', 'org-1', 'media-1', { error: 'The conversion did not finish in time' }],
    ]);
  });

  const probing = (probe: () => Promise<unknown>) => {
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._ffmpeg = { probe };
    return instance.normalizeLocalFile('/scratch', '/scratch/source.mp4', '.mp4');
  };

  it('is told apart by the probe: refused, or no picture in it', async () => {
    await assert.rejects(
      probing(async () => {
        throw new FfmpegError(
          'ffprobe could not read the file',
          '[mov,mp4] moov atom not found\n/scratch/source.mp4: Invalid data found when processing input',
          false,
          1
        );
      }),
      (err: any) => {
        assert.ok(err instanceof UnreadableMediaError);
        assert.equal(err.message, 'ffprobe could not read the file');
        assert.match(err.stderrTail, /moov atom not found/);
        return true;
      }
    );
    await assert.rejects(
      probing(async () => ({ acodec: 'aac', width: 0, height: 0 })),
      (err: any) =>
        err instanceof UnreadableMediaError &&
        err.message === 'The file has no video stream'
    );
    // A video stream ffprobe could not fully read is a conversion that
    // failed, which an mp4 survives as it always did.
    await assert.rejects(
      probing(async () => ({ vcodec: undefined, width: 1280, height: 720 })),
      (err: any) =>
        err instanceof MediaProcessingError && !(err instanceof UnreadableMediaError)
    );
  });

  it('is not what a probe that never finished says', async () => {
    for (const failure of [
      // timed out, stopped by the orchestrator, killed, or never started
      new FfmpegError('ffprobe could not read the file', '', true, null, 'SIGTERM'),
      new FfmpegError('ffprobe could not read the file', '', false, null, 'SIGTERM'),
      new FfmpegError('ffprobe could not read the file', '', false, null, 'SIGKILL'),
      new FfmpegError('ffprobe could not read the file', '', false, null, null),
      // a binary that does not run (the loader failing after an image change)
      new FfmpegError('ffprobe could not read the file', '', false, 127),
    ]) {
      await assert.rejects(
        probing(async () => {
          throw failure;
        }),
        (err: any) => err === failure && !(err instanceof UnreadableMediaError)
      );
    }
  });

  // The same with a real ffprobe, on the two files the audit named.
  const ffmpeg = process.env.FFMPEG_PATH || 'ffmpeg';
  const ffprobeAvailable =
    spawnSync(ffmpeg, ['-version']).status === 0 &&
    spawnSync(process.env.FFPROBE_PATH || 'ffprobe', ['-version']).status === 0;
  it(
    'is what ffprobe makes of a truncated mp4 and of one with sound only',
    { skip: !ffprobeAvailable },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'pq-unreadable-spec-'));
      try {
        const whole = join(dir, 'whole.mp4');
        // Encoders every ffmpeg build has
        execFileSync(ffmpeg, ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30', '-t', '1', '-c:v', 'mpeg4', whole]);
        const truncated = join(dir, 'truncated.mp4');
        writeFileSync(truncated, readFileSync(whole).subarray(0, 2000));
        const audio = join(dir, 'audio.mp4');
        execFileSync(ffmpeg, ['-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=f=440', '-t', '1', '-c:a', 'aac', audio]);

        const instance = Object.create(Object.getPrototypeOf(service));
        instance._ffmpeg = new FfmpegService();
        await assert.rejects(
          instance.normalizeLocalFile(dir, truncated, '.mp4'),
          (err: any) =>
            err instanceof UnreadableMediaError && /moov atom not found/.test(err.stderrTail)
        );
        await assert.rejects(
          instance.normalizeLocalFile(dir, audio, '.mp4'),
          (err: any) =>
            err instanceof UnreadableMediaError &&
            err.message === 'The file has no video stream'
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  );
});

// The normalizer itself fails a file that is no video as unusable, before
// the workflow's failMediaProcessing (whose arguments cannot change) gets to
// it, and that call then finds the row final.
describe('Normalizing a file that is no video', { skip: !canLoadService }, () => {
  // The copy read back is 64 bytes; `fileSize` is what the row was saved with.
  const normalizing = (failWrite = false, fileSize = 64) => {
    const failed: unknown[][] = [];
    const instance = Object.create(Object.getPrototypeOf(service));
    instance.logger = { error: () => undefined };
    instance._mediaRepository = {
      getMediaById: async () => ({
        id: 'media-1',
        organizationId: 'org-1',
        name: 'a.mp4',
        path: 'https://cdn.example/a.mp4',
        status: 'processing',
        fileSize,
      }),
    };
    instance.storage = { readFile: async () => Readable.from([Buffer.alloc(64)]) };
    const failure = new UnreadableMediaError(
      'ffprobe could not read the file',
      '[mov,mp4 @ 0x1] moov atom not found\n/tmp/pq-media-media-1-abc/source.mp4: Invalid data found when processing input'
    );
    instance.normalizeLocalFile = async () => {
      throw failure;
    };
    instance.failProcessing = async (...args: unknown[]) => {
      failed.push(args);
      if (failWrite) {
        throw new Error('database down');
      }
    };
    return { run: instance.normalizeMedia('media-1'), failed, failure };
  };

  it('fails it as unusable with ffprobe’s reason, then throws as before', async () => {
    const { run, failed, failure } = normalizing();
    await assert.rejects(run, (err) => err === failure);
    assert.deepEqual(failed, [
      [
        'media-1',
        'ffprobe could not read the file\n[mov,mp4 @ 0x1] moov atom not found\nsource.mp4: Invalid data found when processing input',
        true,
      ],
    ]);
  });

  it('still throws the file’s failure when that write does not go through', async () => {
    const { run, failed, failure } = normalizing(true);
    await assert.rejects(run, (err) => err === failure);
    assert.equal(failed.length, 1);
  });

  // Rows saved before sizes were recorded say 0: the verdict stands.
  it('gives the verdict on a row with no size recorded', async () => {
    const { run, failed, failure } = normalizing(false, 0);
    await assert.rejects(run, (err) => err === failure);
    assert.equal(failed.length, 1);
  });

  // A copy of another size than the saved file is a read that went wrong:
  // an ordinary error the activity retries, and no unusable verdict.
  it('gives no verdict on a copy whose size is not the saved file’s', async () => {
    const { run, failed } = normalizing(false, 4096);
    await assert.rejects(
      run,
      (err: any) =>
        !(err instanceof MediaProcessingError) &&
        err.message ===
          'The file read back from storage was 64 bytes, not the 4096 it was saved with'
    );
    assert.deepEqual(failed, []);
  });
});

// A video that needed nothing done keeps the file it came as, so the size
// read off the download is its size. A video imported or generated from an
// address was saved without one, and the library showed no size for it.
describe('A video that needed no conversion', { skip: !canLoadService }, () => {
  it('gets the size of the file it was read from', async () => {
    const bytes = Buffer.alloc(4321, 0x41);
    const finished: unknown[][] = [];
    const instance = Object.create(Object.getPrototypeOf(service));
    instance.logger = { log: () => undefined };
    instance._mediaRepository = {
      getMediaById: async () => ({
        id: 'media-1',
        organizationId: 'org-1',
        name: 'a.mp4',
        path: 'https://cdn.example/a.mp4',
        status: 'processing',
      }),
      finishProcessing: async (...args: unknown[]) => {
        finished.push(args);
        return { id: 'media-1', status: 'ready' };
      },
    };
    instance.storage = { readFile: async () => Readable.from([bytes]) };
    instance.normalizeLocalFile = async (dir: string, sourcePath: string) => ({
      action: 'none',
      outputPath: sourcePath,
      posterPath: join(dir, 'poster.jpg'),
    });
    instance.uploadPoster = async () => 'https://cdn.example/poster.jpg';
    await instance.normalizeMedia('media-1');
    assert.deepEqual(finished, [
      [
        'org-1',
        'media-1',
        { thumbnail: 'https://cdn.example/poster.jpg', fileSize: bytes.length },
      ],
    ]);
  });
});

describe('Saving media settings', { skip: !canLoadService }, () => {
  const withRows = (owned: string[]) => {
    const saved: string[] = [];
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = {
      findOwnedMediaIds: async (_org: string, ids: string[]) =>
        ids.filter((id) => owned.includes(id)).map((id) => ({ id })),
      saveMediaInformation: async (_org: string, data: { id: string }) => {
        saved.push(data.id);
        return { id: data.id };
      },
    };
    return { instance, saved };
  };

  it('saves a library row', async () => {
    const { instance, saved } = withRows(['media-1']);
    assert.deepEqual(
      await instance.saveMediaInformation('org-1', { id: 'media-1', alt: 'A' }),
      { id: 'media-1' }
    );
    assert.deepEqual(saved, ['media-1']);
  });

  // an agent or the public API attaches by URL with an id of its own
  it('answers 404 for an id that is no library row of the organization', async () => {
    const { instance, saved } = withRows([]);
    await assert.rejects(
      instance.saveMediaInformation('org-1', { id: 'AbCdEfGhIj', alt: 'A' }),
      (err: any) => err.getStatus() === 404
    );
    assert.deepEqual(saved, []);
  });
});
