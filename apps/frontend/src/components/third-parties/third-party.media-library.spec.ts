import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, before, beforeEach, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

// Import From → Import Selected. A provider's video is converted in the
// background and the library leaves it out until then, so the import used to
// say "imported successfully" over a library that did not show the video.

const source = readFileSync(
  fileURLToPath(new URL('./third-party.media-library.tsx', import.meta.url)),
  'utf8'
);

// Required rather than imported, as teams.component.spec.ts loads its
// component: the modules it reaches name lodash's CommonJS exports.
let refreshWhenProcessed: any;
before(() => {
  const require = createRequire(import.meta.url);
  // the media library it reaches imports DTOs that read decorator metadata
  require('reflect-metadata');
  ({ refreshWhenProcessed } = require(
    '@gitroom/frontend/components/third-parties/third-party.media-library'
  ));
});

// The status route as the server answers it, one reply per request for each
// id; a reply missing from the list is a request that did not get through.
// A reply is the row's status, or the row itself when more of it matters.
type Reply = string | Record<string, unknown> | null;
const server = (replies: Record<string, Reply[]>) => {
  const asked: string[] = [];
  const fetch = async (path: string) => {
    asked.push(path);
    const id = path.split('/')[2];
    const reply = replies[id]?.shift();
    if (reply === undefined) {
      throw new Error('fetch failed');
    }
    return reply === null
      ? new Response('{}', { status: 500 })
      : new Response(
          JSON.stringify(
            typeof reply === 'string' ? { id, status: reply } : { id, ...reply }
          ),
          { status: 200 }
        );
  };
  return { fetch, asked };
};
const none = () => undefined;

// Lets the helper's five-second waits pass one at a time.
const rounds = async (count: number) => {
  for (let i = 0; i < count; i++) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(5000);
    await new Promise((resolve) => setImmediate(resolve));
  }
};

describe('An import with videos still converting', () => {
  beforeEach(() => {
    mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it('says they appear once they are ready, and asks after them', () => {
    assert.match(source, /row\?\.status === 'processing'/);
    assert.match(
      source,
      /processing\.length\s*\?\s*t\(\s*'media_imported_processing',\s*'Media imported\. Videos appear in the library once they are ready\.'\s*\)\s*:\s*t\('media_imported_successfully'/
    );
    assert.match(
      source,
      /refreshWhenProcessed\(fetch, processing, onImported,/
    );
  });

  it('refreshes the library as each video is done, then stops asking', async () => {
    const { fetch, asked } = server({
      a: ['processing', 'ready'],
      b: ['processing', 'processing', 'failed'],
    });
    let refreshed = 0;
    const done = refreshWhenProcessed(fetch, ['a', 'b'], () => refreshed++, none);
    await rounds(1);
    assert.equal(refreshed, 0);
    await rounds(1);
    assert.equal(refreshed, 1);
    await rounds(1);
    await done;
    assert.equal(refreshed, 2);
    assert.deepEqual(asked, [
      '/media/a/status',
      '/media/b/status',
      '/media/a/status',
      '/media/b/status',
      '/media/b/status',
    ]);
  });

  // A file that is no video is removed rather than converted; it never
  // shows up in the library, so the person is told why. One kept as it came
  // (a failed conversion of an mp4) shows up, and says nothing.
  it('says why a video was removed instead of converted', async () => {
    const { fetch } = server({
      a: [
        {
          status: 'failed',
          processingError: 'The file has no video stream',
          deletedAt: '2026-12-12T10:00:00.000Z',
        },
      ],
      b: [{ status: 'failed', processingError: 'ffmpeg exited with 1', deletedAt: null }],
    });
    const reasons: (string | undefined)[] = [];
    let refreshed = 0;
    const done = refreshWhenProcessed(
      fetch,
      ['a', 'b'],
      () => refreshed++,
      (reason: string | undefined) => reasons.push(reason)
    );
    await rounds(1);
    await done;
    assert.deepEqual(reasons, ['The file has no video stream']);
    assert.equal(refreshed, 1);
  });

  it('gives up after five rounds without an answer, as the uploader does', async () => {
    const { fetch, asked } = server({ a: [null, null, null, null] });
    let refreshed = 0;
    const done = refreshWhenProcessed(fetch, ['a'], () => refreshed++, none);
    await rounds(5);
    await done;
    assert.equal(refreshed, 0);
    assert.equal(asked.length, 5);
  });

  it('gives up after the uploader’s 25 minutes', async () => {
    const { fetch, asked } = server({ a: new Array(400).fill('processing') });
    const done = refreshWhenProcessed(fetch, ['a'], none, none);
    await rounds(301);
    await done;
    assert.equal(asked.length, 300);
  });
});
