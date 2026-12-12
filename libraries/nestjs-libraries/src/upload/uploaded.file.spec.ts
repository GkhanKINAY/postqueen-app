import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, it, mock } from 'node:test';
import {
  Controller,
  Module,
  Post,
  UploadedFile,
  UseInterceptors,
  UsePipes,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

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
let CustomFileValidationPipe: any;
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
    ({ CustomFileValidationPipe } = await import(
      './custom.upload.validation.ts'
    ));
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

// The file's own name, as a browser, curl or the SDK sends it: raw UTF-8 in
// `filename="…"`. multer 2 reads that as latin1 unless told otherwise, and
// every upload route saved "Ã§iÃ§ek-ÄÃ¼Å.png" for "çiçek-ğüş.png".
describe('a multipart upload', { skip: !canLoad }, () => {
  const name = 'çiçek-ğüş.png';

  // A route built the way the upload routes are: the shared interceptor,
  // then the validation pipe that names the file by its real type.
  const upload = async (init: RequestInit) => {
    @Controller('/spec')
    class SpecController {
      @Post('/upload')
      @UseInterceptors(uploaded.spooledFileInterceptor())
      @UsePipes(new CustomFileValidationPipe())
      async upload(@UploadedFile() file: Express.Multer.File) {
        try {
          return { originalname: file.originalname, size: file.size };
        } finally {
          await uploaded.discardTempFile(file);
        }
      }
    }
    @Module({ controllers: [SpecController] })
    class SpecModule {}

    const app = await NestFactory.create(SpecModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    try {
      const response = await fetch(`${await app.getUrl()}/spec/upload`, {
        method: 'POST',
        ...init,
      });
      return { status: response.status, body: await response.json() };
    } finally {
      await app.close();
    }
  };

  it('keeps a UTF-8 file name as it was sent', async () => {
    const form = new FormData();
    form.append('file', new Blob([png(64)], { type: 'image/png' }), name);
    const { status, body } = await upload({ body: form });
    assert.equal(status, 201);
    assert.equal(body.originalname, name);
    assert.equal(body.size, png(64).length);
    assert.deepEqual(spooled(), []);
  });

  it('reads a name sent with its charset spelled out by that charset', async () => {
    // RFC 5987, as some clients send it
    const boundary = 'spec-boundary';
    const { body } = await upload({
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body: Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename*=UTF-8''${encodeURIComponent(name)}\r\nContent-Type: image/png\r\n\r\n`
        ),
        png(64),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
    assert.equal(body.originalname, name);
  });

  // Every route that takes a multipart file takes it through the interceptor
  // above, the MCP upload widget's included, so they all read names alike.
  it('is read the same way on every upload route', () => {
    const read = (rel: string) =>
      readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    const backend = '../../../../apps/backend/src/';
    const routes = {
      'api/routes/media.controller.ts': 2,
      'api/routes/media.widget.controller.ts': 1,
      'public-api/routes/v1/public.integrations.controller.ts': 1,
    };
    for (const [route, count] of Object.entries(routes)) {
      assert.equal(
        read(`${backend}${route}`).split(
          '@UseInterceptors(spooledFileInterceptor())'
        ).length - 1,
        count,
        route
      );
    }
    const sources = readdirSync(
      fileURLToPath(new URL(backend, import.meta.url)),
      { recursive: true, encoding: 'utf8' }
    ).filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'));
    for (const file of sources) {
      assert.doesNotMatch(
        read(`${backend}${file}`),
        /\b(File|Files|AnyFiles|FileFields)Interceptor\(|MulterModule|from 'multer'/,
        file
      );
    }
  });
});
