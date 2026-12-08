import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, beforeEach, describe, it } from 'node:test';

// As in no.auth.integrations.controller.spec.ts: tsx follows tsconfig's
// mapping of `file-type` and `mime` to their declarations, so the code the
// controller imports is pointed at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

const KEYS = ['DATABASE_URL', 'STORAGE_PROVIDER', 'UPLOAD_DIRECTORY', 'FRONTEND_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

let PublicController: any;
let fetched: string[];
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  // Local storage serves its files under FRONTEND_URL/uploads. An address
  // literal, so the SSRF check that follows answers without a DNS lookup
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  process.env.FRONTEND_URL = 'https://127.0.0.1';
  if (canLoad) {
    ({ PublicController } = await import('./public.controller.ts'));
  }
  // Nothing in this spec may reach the network
  globalThis.fetch = (async (url: string) => {
    fetched.push(String(url));
    throw new Error('no network in this spec');
  }) as any;
});
beforeEach(() => {
  fetched = [];
});
after(() => {
  globalThis.fetch = realFetch;
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

// GET /public/stream?url=…, and what it answered
const stream = async (url: string) => {
  const answered: [number, string][] = [];
  const res = {
    status: (code: number) => ({
      send: (body: string) => answered.push([code, body]),
    }),
    on: () => undefined,
    setHeader: () => undefined,
  };
  const req = { on: () => undefined };
  await new PublicController({}, {}, {}, {}, {}, {}, {})
    .streamFile({ url }, res, req)
    .catch(() => undefined);
  return answered;
};

describe('/public/stream', { skip: !canLoad }, () => {
  it('refuses a video that is not a file of this storage, before fetching it', async () => {
    for (const url of [
      'https://1.1.1.1/video.mp4',
      'https://cdn.example.com/uploads/video.mp4',
      'https://127.0.0.1.example.com/uploads/video.mp4',
    ]) {
      assert.deepEqual(await stream(url), [[400, 'Invalid video URL']], url);
    }
    assert.deepEqual(fetched, []);
  });

  it('lets a file of this storage through to the address checks', async () => {
    // past the own-file check; 127.0.0.1 is then refused as a private address
    assert.deepEqual(await stream('https://127.0.0.1/uploads/2026/12/08/clip.mp4'), [
      [400, 'Blocked URL'],
    ]);
    assert.deepEqual(fetched, []);
  });
});
