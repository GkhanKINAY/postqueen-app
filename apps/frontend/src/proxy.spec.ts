import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

const redirectsTo = (res: Response, pathname: string) =>
  res.status === 307 &&
  new URL(res.headers.get('location') || '').pathname === pathname;

describe('?loggedAuth= in the proxy', () => {
  // A signed-out visit lands on sign-up, as upstream's does. The consent page
  // is opened by someone connecting a client to an account they have.
  for (const [path, target] of [
    ['/launches', '/auth'],
    ['/settings', '/auth'],
    ['/oauth/authorize?client_id=x', '/auth/login'],
  ]) {
    it(`does not open ${path.split('?')[0]}`, async () => {
      const glue = path.includes('?') ? '&' : '?';
      const res = await open(`${path}${glue}loggedAuth=token-1`);
      assert.ok(
        redirectsTo(res, target),
        `${res.status} ${res.headers.get('location')}`
      );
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

describe('a signed-out visit', () => {
  it('lands on the sign-up page and keeps the address it asked for', async () => {
    const res = await open('/launches?display=week');
    assert.ok(redirectsTo(res, '/auth'), `${res.status} ${res.headers.get('location')}`);
    const location = new URL(res.headers.get('location') || '');
    assert.equal(location.searchParams.get('display'), 'week');
  });

  it('names no provider for a plain /settings link, which would leave sign-up spinning', async () => {
    const res = await open('/settings?tab=account&setPassword=abc');
    assert.ok(redirectsTo(res, '/auth'), `${res.status} ${res.headers.get('location')}`);
    const location = new URL(res.headers.get('location') || '');
    assert.equal(location.searchParams.get('provider'), null);
    assert.equal(location.searchParams.get('tab'), 'account');
  });

  it('names the provider for an OAuth sign-in that returns with its code', async () => {
    const res = await open('/settings?code=xyz');
    assert.ok(redirectsTo(res, '/auth'), `${res.status} ${res.headers.get('location')}`);
    const location = new URL(res.headers.get('location') || '');
    assert.match(location.searchParams.get('provider') || '', /^(GITHUB|GENERIC)$/);
    assert.equal(location.searchParams.get('code'), 'xyz');
  });

  it('shows sign-up on `/` itself, not a redirect a crawler cannot read', async () => {
    const res = await open('/');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('location'), null);
    assert.match(res.headers.get('x-middleware-rewrite') || '', /\/auth$/);
  });

  it('still opens Sign in and the sign-up page themselves', async () => {
    for (const path of ['/auth', '/auth/login']) {
      const res = await open(path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('location'), null, path);
    }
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

describe('the invite notice on the way home', () => {
  // every refusal /user/join-org names, each of which InviteNotice explains
  for (const reason of ['other_email', 'expired', 'used', 'no_team_seats']) {
    it(`keeps ?invite=${reason} when / sends a signed-in person on`, async () => {
      const res = await open(`/?invite=${reason}`, { cookie: 'auth=token-1' });
      assert.equal(res.status, 307);
      const location = new URL(res.headers.get('location') || '');
      assert.notEqual(location.pathname, '/');
      assert.equal(location.searchParams.get('invite'), reason);
    });
  }

  it('says something for each of them', () => {
    const notice = readFileSync(
      new URL('./components/layout/invite.notice.tsx', import.meta.url),
      'utf8'
    );
    for (const reason of ['other_email', 'expired', 'used', 'no_team_seats']) {
      assert.match(notice, new RegExp(`\\[\\s*'${reason}',\\s*t\\(`), reason);
    }
  });

  it('carries nothing else through', async () => {
    const res = await open('/?invite=elsewhere&x=1', {
      cookie: 'auth=token-1',
    });
    const location = new URL(res.headers.get('location') || '');
    assert.equal(location.searchParams.get('invite'), null);
    assert.equal(location.searchParams.get('x'), null);
  });
});
