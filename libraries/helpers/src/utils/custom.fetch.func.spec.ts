import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { customFetch } from './custom.fetch.func.ts';

// `?loggedAuth=` puts a session token in the address. Only the /provider/
// pages read it: on any other page a link could make the app act as another
// account.

const originalFetch = globalThis.fetch;
let sent: Record<string, string>;

before(() => {
  globalThis.fetch = (async (_url: string, init: any) => {
    sent = init.headers;
    return new Response('{}');
  }) as typeof fetch;
  (globalThis as any).document = { cookie: '' };
});

after(() => {
  globalThis.fetch = originalFetch;
  delete (globalThis as any).window;
  delete (globalThis as any).document;
});

const openAt = async (address: string) => {
  const url = new URL(address);
  (globalThis as any).window = {
    location: { href: url.href, pathname: url.pathname },
  };
  sent = {};
  await customFetch({ baseUrl: 'https://app.example.com/api' })('/user/self');
  return sent;
};

describe('?loggedAuth=', () => {
  it('signs in a /provider/ page', async () => {
    const headers = await openAt(
      'https://app.example.com/provider/x?loggedAuth=token-1',
    );
    assert.equal(headers.auth, 'token-1');
  });

  for (const path of [
    '/launches',
    '/oauth/authorize',
    '/integrations/social/x',
    '/p/abc',
    '/modal/dark/all',
    '/providers',
  ]) {
    it(`is ignored on ${path}`, async () => {
      const headers = await openAt(
        `https://app.example.com${path}?loggedAuth=token-1`,
      );
      assert.equal(headers.auth, undefined);
    });
  }
});

describe('the workspace header', () => {
  it('can be blanked by the caller, as joining a workspace does', async () => {
    (globalThis as any).window = {
      location: { href: 'https://app.example.com/', pathname: '/' },
    };
    sent = {};
    await customFetch(
      { baseUrl: 'https://app.example.com/api' },
      'session-token',
      'org-stale',
    )('/user/join-org', { method: 'POST', headers: { showorg: '' } });
    assert.equal(sent.showorg, '');
    assert.equal(sent.auth, 'session-token');
  });
});
