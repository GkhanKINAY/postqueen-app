import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { proxy } from './proxy.ts';

// A page opens only for a session the browser holds (its cookie, or the
// header a server-side fetch sends). `?loggedAuth=` in the address is not
// one: it signs in the /provider/ pages only, which need no session here.

const open = (path: string, init: { cookie?: string } = {}) =>
  proxy(
    new NextRequest(`https://app.example.com${path}`, {
      headers: init.cookie ? { cookie: init.cookie } : {},
    }),
  );

const isLoginRedirect = (res: Response) =>
  res.status === 307 &&
  new URL(res.headers.get('location') || '').pathname === '/auth/login';

describe('?loggedAuth= in the proxy', () => {
  for (const path of ['/launches', '/settings', '/oauth/authorize?client_id=x']) {
    it(`does not open ${path.split('?')[0]}`, async () => {
      const glue = path.includes('?') ? '&' : '?';
      const res = await open(`${path}${glue}loggedAuth=token-1`);
      assert.ok(isLoginRedirect(res), `${res.status} ${res.headers.get('location')}`);
    });
  }

  it('does not count as a session on the sign-in page', async () => {
    const res = await open('/auth/login?loggedAuth=token-1');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('location'), null);
  });

  it('lets a /provider/ page through, which reads it itself', async () => {
    const res = await open('/provider/x?loggedAuth=token-1');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('location'), null);
  });

  it('opens the app for the session cookie', async () => {
    const res = await open('/launches', { cookie: 'auth=token-1' });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('location'), null);
  });
});

describe('pages an email opens without a session', () => {
  for (const path of [
    '/unsubscribe?token=t',
    '/review-ask/review?user=u&sig=s',
    '/review-ask/stop?user=u&sig=s',
  ]) {
    it(`lets ${path.split('?')[0]} through`, async () => {
      const res = await open(path);
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('location'), null);
    });
  }
});
