import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// The service worker sends the Skool session cookies to the API that stored a
// refresh entry. It must only ever be the API this build was made for, not
// one a page names, nor one an older version stored.
//
// The worker reads its addresses from `import.meta.env`, which Vite writes in
// at build time. Here the source is loaded with those values written in the
// same way, against a stand-in `chrome`.

const srcDir = fileURLToPath(new URL('.', import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'pq-extension-spec-'));

const BUILD_ENV = {
  FRONTEND_URL: 'https://app.example.com',
  NEXT_PUBLIC_BACKEND_URL: 'https://app.example.com/api',
  DEV: false,
};

let storage: Record<string, any> = {};
let posted: { url: string; body: any }[] = [];
let onMessageExternal: (message: any, sender: any, reply: any) => unknown;
let onAlarm: (alarm: { name: string }) => void;
const originalFetch = globalThis.fetch;

before(async () => {
  (globalThis as any).chrome = {
    runtime: {
      getManifest: () => ({ version: '2.0.2' }),
      onMessageExternal: {
        addListener: (fn: typeof onMessageExternal) => (onMessageExternal = fn),
      },
    },
    alarms: {
      get: async (): Promise<undefined> => undefined,
      create: (): undefined => undefined,
      clear: async () => true,
      onAlarm: { addListener: (fn: typeof onAlarm) => (onAlarm = fn) },
    },
    storage: {
      local: {
        get: async (key: string) => ({ [key]: storage[key] }),
        set: async (value: Record<string, unknown>) =>
          Object.assign(storage, value),
      },
    },
    cookies: {
      getAll: async () => [
        { name: 'client_id', value: 'client' },
        { name: 'auth_token', value: 'session' },
      ],
    },
  };
  globalThis.fetch = (async (url: string, init: any) => {
    posted.push({ url: String(url), body: JSON.parse(init.body) });
    return new Response('{}');
  }) as typeof fetch;

  const source = readFileSync(join(srcDir, 'background.ts'), 'utf8')
    .replaceAll('import.meta.env', `(${JSON.stringify(BUILD_ENV)})`)
    .replaceAll("from './", `from '${pathToFileURL(srcDir).href}`);
  const file = join(tmp, 'background.ts');
  writeFileSync(file, source);
  await import(pathToFileURL(file).href);
});

after(() => {
  globalThis.fetch = originalFetch;
  delete (globalThis as any).chrome;
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  storage = {};
  posted = [];
});

const send = (message: Record<string, unknown>) =>
  new Promise<any>((resolve) => {
    onMessageExternal(message, { origin: 'https://app.example.com' }, resolve);
  });

const store = (backendUrl: unknown) =>
  send({
    type: 'STORE_REFRESH_TOKEN',
    provider: 'skool',
    integrationId: 'integration-1',
    jwt: 'refresh-jwt',
    backendUrl,
  });

const refresh = async () => {
  onAlarm({ name: 'cookie-refresh' });
  // The alarm handler does not wait for the refresh it starts.
  for (let i = 0; i < 20 && !posted.length; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  await new Promise((r) => setTimeout(r, 20));
};

describe('the API the refreshed cookies go to', () => {
  it('stores an entry for the API this build was made for', async () => {
    assert.deepEqual(await store('https://app.example.com/api'), {
      success: true,
    });
    assert.equal(
      storage.refreshEntries['integration-1'].backendUrl,
      'https://app.example.com/api',
    );
    // The same address with a trailing slash is the same API, stored without.
    assert.deepEqual(await store('https://app.example.com/api/'), {
      success: true,
    });
    assert.equal(
      storage.refreshEntries['integration-1'].backendUrl,
      'https://app.example.com/api',
    );
  });

  for (const backendUrl of [
    'https://attacker.example/api',
    'https://app.example.com.attacker.example/api',
    'https://app.example.com/api/../../elsewhere',
    'http://app.example.com/api',
    'http://localhost:3000',
    undefined,
    42,
  ]) {
    it(`refuses to store ${String(backendUrl)}`, async () => {
      assert.deepEqual(await store(backendUrl), { success: false });
      assert.equal(storage.refreshEntries, undefined);
    });
  }

  it('sends the cookies to its own API on the daily refresh', async () => {
    storage.refreshEntries = {
      'integration-1': {
        jwt: 'refresh-jwt',
        backendUrl: 'https://app.example.com/api',
        provider: 'skool',
      },
    };
    await refresh();
    assert.deepEqual(
      posted.map((p) => p.url),
      ['https://app.example.com/api/integrations/extension-refresh'],
    );
    assert.equal(posted[0].body.jwt, 'refresh-jwt');
  });

  it('refreshes an older entry stored with a trailing slash at the same path', async () => {
    storage.refreshEntries = {
      'integration-1': {
        jwt: 'refresh-jwt',
        backendUrl: 'https://app.example.com/api/',
        provider: 'skool',
      },
    };
    await refresh();
    assert.deepEqual(
      posted.map((p) => p.url),
      ['https://app.example.com/api/integrations/extension-refresh'],
    );
  });

  it('skips an entry an older version stored for another server', async () => {
    storage.refreshEntries = {
      elsewhere: {
        jwt: 'refresh-jwt',
        backendUrl: 'https://attacker.example',
        provider: 'skool',
      },
      own: {
        jwt: 'own-jwt',
        backendUrl: 'https://app.example.com/api',
        provider: 'skool',
      },
    };
    await refresh();
    assert.deepEqual(
      posted.map((p) => p.url),
      ['https://app.example.com/api/integrations/extension-refresh'],
    );
    assert.equal(posted[0].body.jwt, 'own-jwt');
  });
});
