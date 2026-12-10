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

describe('the invite notice', () => {
  // every refusal /user/join-org names, which InviteJoin hands on as ?invite=
  it('says something for each of them', () => {
    const notice = readFileSync(
      new URL('./components/layout/invite.notice.tsx', import.meta.url),
      'utf8'
    );
    for (const reason of ['other_email', 'expired', 'used', 'no_team_seats']) {
      assert.match(notice, new RegExp(`\\[\\s*'${reason}',\\s*t\\(`), reason);
    }
  });
});

describe('an invite link', () => {
  const invite = 'invite.token.signed';

  it('asks a signed-in person first, and joins nothing on the visit', async () => {
    const res = await open(`/?org=${invite}`, { cookie: 'auth=token-1' });
    assert.equal(res.status, 307);
    const location = new URL(res.headers.get('location') || '');
    assert.notEqual(location.pathname, '/');
    // InviteJoin asks, and joins on the click
    assert.equal(location.searchParams.get('join'), invite);
    assert.equal(location.searchParams.get('org'), null);
    assert.doesNotMatch(res.headers.get('set-cookie') || '', /showorg=/);
  });

  it('keeps the invite for sign-up when nobody is signed in', async () => {
    const res = await open(`/?org=${invite}`);
    assert.ok(redirectsTo(res, '/auth'), `${res.status} ${res.headers.get('location')}`);
    const location = new URL(res.headers.get('location') || '');
    assert.equal(location.searchParams.get('org'), invite);

    // the sign-up page holds it in the cookie sign-in and sign-up join with
    const held = await open(`/auth?org=${invite}`);
    assert.equal(held.status, 307);
    assert.match(held.headers.get('set-cookie') || '', new RegExp(`org=${invite}`));
  });

  // Signing in joins nothing with a copied link and leaves its cookie: the
  // first app page after the sign-in asks, as for someone signed in already.
  it('is asked about on the first page after signing in, and the cookie goes', async () => {
    const res = await open('/analytics?tour=true', {
      cookie: `auth=token-1; org=${invite}`,
    });
    assert.equal(res.status, 307);
    const location = new URL(res.headers.get('location') || '');
    // the page it was going to, with the question added
    assert.equal(location.pathname, '/analytics');
    assert.equal(location.searchParams.get('tour'), 'true');
    assert.equal(location.searchParams.get('join'), invite);
    const cleared = res.headers.get('set-cookie') || '';
    assert.match(cleared, /org=;.*Expires=Thu, 01 Jan 1970/);
    // on the path it was set on, so it is the same cookie
    const held = await open(`/auth?org=${invite}`);
    const path = (cookie: string) => cookie.match(/Path=[^;]*/i)?.[0];
    assert.equal(path(cleared), path(held.headers.get('set-cookie') || ''));
    assert.equal(path(cleared), 'Path=/');
  });

  // A navigation inside a page keeps the tags that page loaded, which would
  // read the new address; a prefetch may never be opened at all.
  it('is handed on to a full page load only', async () => {
    for (const headers of [
      { rsc: '1' },
      { rsc: '1', 'next-router-prefetch': '1' },
    ]) {
      const res = await proxy(
        new NextRequest('https://app.example.com/launches', {
          headers: { cookie: `auth=token-1; org=${invite}`, ...headers },
        })
      );
      assert.equal(res.headers.get('location'), null, JSON.stringify(headers));
      assert.equal(res.headers.get('set-cookie'), null, JSON.stringify(headers));
    }
  });

  it('sends `/` to the app home to ask, as a signed-in visit to the link does', async () => {
    const res = await open('/', { cookie: `auth=token-1; org=${invite}` });
    assert.equal(res.status, 307);
    const location = new URL(res.headers.get('location') || '');
    assert.notEqual(location.pathname, '/');
    assert.equal(location.searchParams.get('join'), invite);
  });

  it('waits on pages that cannot ask, and behind a question already open', async () => {
    for (const path of [
      '/oauth/authorize?client_id=x',
      '/modal/dark/x',
      '/launches?join=another.token',
    ]) {
      const res = await open(path, { cookie: `auth=token-1; org=${invite}` });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('location'), null, path);
      assert.equal(res.headers.get('set-cookie'), null, path);
    }
  });

  it('is not asked about while signed out: it waits for the sign-in', async () => {
    const res = await open('/auth/login', { cookie: `org=${invite}` });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('location'), null);
  });

  it('is asked about on the page before anything is posted', () => {
    const notice = readFileSync(
      new URL('./components/layout/invite.notice.tsx', import.meta.url),
      'utf8'
    );
    const join = notice.slice(notice.indexOf('export const InviteJoin'));
    assert.ok(join.indexOf('await deleteDialog(') > 0);
    assert.ok(
      join.indexOf('await deleteDialog(') < join.indexOf("'/user/join-org'")
    );
  });
});

describe('signing out', () => {
  it('happens on /auth/logout itself', async () => {
    const res = await open('/auth/logout', { cookie: 'auth=token-1' });
    assert.ok(redirectsTo(res, '/auth/login'), `${res.status} ${res.headers.get('location')}`);
    assert.match(res.headers.get('set-cookie') || '', /auth=;/);
  });

  it('does not happen on a page whose address merely contains it', async () => {
    for (const path of [
      '/launches?next=/auth/logout',
      '/settings?tab=%2Fauth%2Flogout',
      '/media/auth/logout-notes',
    ]) {
      const res = await open(path, { cookie: 'auth=token-1' });
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('location'), null, path);
      assert.doesNotMatch(res.headers.get('set-cookie') || '', /auth=;/, path);
    }
  });
});
