import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, describe, it, mock } from 'node:test';
import { InstagramStandaloneProvider } from './instagram.standalone.provider.ts';

/**
 * A failed scope check logs what Instagram answered, to tell an unusable
 * token from a missing permission, and never a token itself.
 */
const SHORT = 'IGQshort000000000000000000000000000000';
const LONG = 'IGQlong0000000000000000000000000000000';

const answer = (shortLived: unknown, longLived: unknown) => {
  const bodies = [shortLived, longLived];
  mock.method(globalThis, 'fetch', async () => ({
    json: async () => bodies.shift(),
  }));
};

const logged = async () => {
  const lines: string[] = [];
  mock.method(console, 'error', (...args: unknown[]) =>
    lines.push(args.map(String).join(' '))
  );
  await assert.rejects(
    new InstagramStandaloneProvider().authenticate({
      code: 'code',
      codeVerifier: '',
      refresh: '',
    })
  );
  return lines.join('\n');
};

describe('Instagram (Standalone) scope check log', () => {
  afterEach(() => mock.restoreAll());

  it('says whether each token came, not what it is', async () => {
    answer(
      { access_token: SHORT, user_id: null, permissions: [] },
      { access_token: LONG, token_type: 'bearer', expires_in: 5183944 }
    );
    const line = await logged();
    assert.match(line, /scope check failed/);
    assert.match(line, /"hasShortLivedToken":true/);
    assert.match(line, /"hasToken":true/);
    assert.match(line, /"expires_in":5183944/);
    assert.doesNotMatch(line, new RegExp(`${SHORT}|${LONG}`));
  });

  it('hides a token in any other shape of answer', async () => {
    // The token inside a `data` list: the exchange reads as failed.
    answer(
      { data: [{ access_token: SHORT, user_id: '1', permissions: '' }] },
      { access_token: LONG, token_type: 'bearer', expires_in: 5183944 }
    );
    let line = await logged();
    assert.match(line, /token exchange failed/);
    assert.match(line, /"access_token":"\[hidden\]"/);
    assert.doesNotMatch(line, new RegExp(`${SHORT}|${LONG}`));

    // A long-lived answer that echoes tokens beside its error.
    answer(
      { access_token: SHORT, user_id: null, permissions: [] },
      { error: { message: 'bad', access_token: LONG }, refresh_token: LONG }
    );
    line = await logged();
    assert.match(line, /scope check failed/);
    assert.match(line, /"hasShortLivedToken":true/);
    assert.doesNotMatch(line, new RegExp(`${SHORT}|${LONG}`));
  });

  it('adds whose token it is, from /me, through the same filter', async () => {
    const urls: string[] = [];
    const bodies: unknown[] = [
      { access_token: SHORT, user_id: null, permissions: [] },
      { access_token: LONG, token_type: 'bearer', expires_in: 5183944 },
      // An answer that echoes a token is hidden like the others.
      { user_id: '1784', username: 'queen', access_token: LONG },
    ];
    const signals: unknown[] = [];
    mock.method(globalThis, 'fetch', async (url: string, init?: any) => {
      urls.push(String(url));
      signals.push(init?.signal);
      return { json: async () => bodies.shift() };
    });
    let line = await logged();
    assert.match(urls[2], /\/me\?fields=user_id,username&/);
    // Bounded, as the person who is connecting waits on it.
    assert.ok(signals[2] instanceof AbortSignal);
    assert.match(line, /"me":\{"user_id":"1784","username":"queen"/);
    assert.match(line, /"access_token":"\[hidden\]"/);
    assert.doesNotMatch(line, new RegExp(`${SHORT}|${LONG}`));

    // A /me call that fails logs the kind of error, never its message, which
    // could hold the address with the token.
    mock.restoreAll();
    const exchange: unknown[] = [
      { access_token: SHORT, user_id: null, permissions: [] },
      { access_token: LONG, token_type: 'bearer', expires_in: 5183944 },
    ];
    mock.method(globalThis, 'fetch', async (url: string) => {
      if (String(url).includes('/me?')) {
        throw new TypeError(`fetch failed: ${url}`);
      }
      return { json: async () => exchange.shift() };
    });
    line = await logged();
    assert.match(line, /"me":\{"failed":"TypeError"\}/);
    assert.doesNotMatch(line, new RegExp(`${SHORT}|${LONG}`));

    // No long-lived token: nothing to ask about.
    mock.restoreAll();
    answer(
      { access_token: SHORT, user_id: null, permissions: [] },
      { error: { message: 'bad' } }
    );
    line = await logged();
    assert.doesNotMatch(line, /"me"/);
  });
});

describe('Instagram (Standalone) sign-in link', () => {
  it('stays in the browser on a phone that has the Instagram app', async () => {
    // The app claims every www.instagram.com link except /oauth/authorize/*
    // and links ending in #weblink. Without the slash the first page opened
    // the app on a missing profile; without #weblink someone signed in to
    // Instagram was redirected on to /consent/, which the app also claims.
    const { url, state } =
      await new InstagramStandaloneProvider().generateAuthUrl();
    const link = new URL(url);
    assert.equal(link.origin + link.pathname, 'https://www.instagram.com/oauth/authorize/');
    assert.equal(link.hash, '#weblink');
    assert.equal(link.searchParams.get('enable_fb_login'), '0');
    assert.equal(link.searchParams.get('response_type'), 'code');
    assert.equal(link.searchParams.get('state'), state);
    assert.match(
      link.searchParams.get('redirect_uri') || '',
      /\/integrations\/social\/instagram-standalone$/
    );
  });
});
