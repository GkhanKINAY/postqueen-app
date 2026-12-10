import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it, mock } from 'node:test';

// What `uploadSimple` fetches before it stores anything: a capped, timed
// download to a spooled file, and a type read from the first bytes only.

// As in integration.plugs.spec.ts: tsx follows tsconfig's mapping of
// `file-type` to its declarations, so it is pointed at the package's entry.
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

let uploaded: any;
let LocalStorage: any;
const KEYS = ['UPLOAD_TMP_DIR', 'UPLOAD_DIRECTORY', 'FRONTEND_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
let spool: string;
let stored: string;

before(async () => {
  spool = mkdtempSync(join(tmpdir(), 'simple-spool-'));
  stored = mkdtempSync(join(tmpdir(), 'simple-stored-'));
  process.env.UPLOAD_TMP_DIR = spool;
  process.env.UPLOAD_DIRECTORY = stored;
  process.env.FRONTEND_URL = 'https://app.example.com';
  if (canLoad) {
    uploaded = await import('./uploaded.file.ts');
    ({ LocalStorage } = await import('./local.storage.ts'));
  }
});

after(() => {
  mock.restoreAll();
  rmSync(spool, { recursive: true, force: true });
  rmSync(stored, { recursive: true, force: true });
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

beforeEach(() => {
  mock.restoreAll();
});

// A public address by its literal IP, so the URL check needs no DNS; the
// response is whatever `answer` makes of the request.
const URL_ = 'https://93.184.216.34/avatar.png';
const serve = (answer: (init: RequestInit) => Response) => {
  const asked: RequestInit[] = [];
  mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    asked.push(init);
    return answer(init);
  });
  return asked;
};

// The bytes of a PNG signature and header, and then `size` bytes that are
// not a PNG at all.
const png = (size: number) =>
  Buffer.concat([
    Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489',
      'hex'
    ),
    Buffer.alloc(size, 0x41),
  ]);

const stream = (chunks: Buffer[], forever = false, signal?: AbortSignal) =>
  new ReadableStream({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) {
        controller.enqueue(chunk);
      } else if (!forever) {
        controller.close();
      }
    },
    start(controller) {
      signal?.addEventListener('abort', () =>
        controller.error(signal.reason)
      );
    },
  });

const spooled = () => readdirSync(spool);

describe('what uploadSimple fetches', { skip: !canLoad }, () => {
  const limits = { maxBytes: 1024 * 1024, timeoutMs: 60_000 };

  it('refuses a body its server says is over the limit, and keeps nothing', async () => {
    serve(
      () =>
        new Response(stream([png(10)]), {
          headers: { 'content-length': String(2 * 1024 * 1024) },
        })
    );
    await assert.rejects(
      uploaded.loadSimpleUpload(URL_, limits),
      uploaded.DownloadTooLargeError
    );
    assert.deepEqual(spooled(), []);
  });

  it('stops reading a body that runs past the limit without saying so', async () => {
    const chunk = Buffer.alloc(256 * 1024, 0x41);
    serve(() => new Response(stream([chunk, chunk, chunk, chunk, chunk])));
    await assert.rejects(
      uploaded.loadSimpleUpload(URL_, limits),
      uploaded.DownloadTooLargeError
    );
    assert.deepEqual(spooled(), []);
  });

  it('gives up on a server that never finishes', async () => {
    const asked = serve(
      (init) => new Response(stream([png(10)], true, init.signal!))
    );
    const started = Date.now();
    await assert.rejects(
      uploaded.loadSimpleUpload(URL_, { ...limits, timeoutMs: 100 })
    );
    assert.ok(Date.now() - started < 5000);
    assert.ok(asked[0].signal);
    assert.deepEqual(spooled(), []);
  });

  it('refuses a data URL over the limit', async () => {
    const big = `data:image/png;base64,${png(limits.maxBytes).toString('base64')}`;
    await assert.rejects(
      uploaded.loadSimpleUpload(big, limits),
      uploaded.DownloadTooLargeError
    );
  });

  it('holds a picture to 10 MB and a minute unless the caller copies a video', () => {
    assert.deepEqual(uploaded.SIMPLE_UPLOAD_PICTURE, {
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: 60_000,
    });
    assert.equal(uploaded.SIMPLE_UPLOAD_VIDEO.maxBytes, uploaded.MAX_UPLOAD_BYTES);
  });
});

describe('a file uploadSimple stores', { skip: !canLoad }, () => {
  it('is spooled, typed from its first bytes, stored and let go of', async () => {
    serve(() => new Response(stream([png(64)])));
    const url = await new LocalStorage(stored).uploadSimple(URL_);
    assert.match(url, /^https:\/\/app\.example\.com\/uploads\/.+\.png$/);
    assert.deepEqual(spooled(), []);
  });

  it('takes a data URL, as a generated image arrives', async () => {
    const url = await new LocalStorage(stored).uploadSimple(
      `data:image/png;base64,${png(64).toString('base64')}`
    );
    assert.match(url, /^https:\/\/app\.example\.com\/uploads\/.+\.png$/);
  });

  it('is refused when it is not an image, video or audio file', async () => {
    serve(() => new Response(stream([Buffer.from('<html><script></script>')])));
    await assert.rejects(
      new LocalStorage(stored).uploadSimple(URL_),
      /Unsupported file type/
    );
    assert.deepEqual(spooled(), []);
  });
});
