import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

// No other site may frame a page of the app, the OAuth consent page and the
// composer included: a hidden frame could trick a signed-in person into a
// click. Our own pages may still frame each other.

const headersFor = async (path: string) => {
  const { default: config } = (await import('../next.config.js')) as any;
  const rules: { source: string; headers: { key: string; value: string }[] }[] =
    await config.headers();
  // Every rule here matches all paths; a narrower one would need a matcher.
  for (const rule of rules) {
    assert.equal(rule.source, '/:path*', `a rule for ${rule.source} and ${path}`);
  }
  return Object.fromEntries(
    rules.flatMap((rule) => rule.headers.map((h) => [h.key, h.value])),
  );
};

describe('frame protection', () => {
  for (const path of [
    '/',
    '/oauth/authorize',
    '/launches',
    '/modal/dark/all',
    '/modal/dark/x',
    '/p/abc',
    '/integrations/connect/abc',
  ]) {
    it(`lets only our own pages frame ${path}`, async () => {
      const headers = await headersFor(path);
      assert.equal(headers['Content-Security-Policy'], "frame-ancestors 'self'");
      assert.equal(headers['X-Frame-Options'], 'SAMEORIGIN');
    });
  }
});

describe('referrer and browser features', () => {
  it('tells other sites our origin only, and keeps the Origin our POSTs carry', async () => {
    // no-referrer would send `Origin: null`, which the backend refuses on
    // every change made with the session cookie
    assert.equal(
      (await headersFor('/'))['Referrer-Policy'],
      'strict-origin-when-cross-origin',
    );
  });

  it('switches off the features the app never asks for, and only those', async () => {
    const policy = (await headersFor('/'))['Permissions-Policy'];
    const features = Object.fromEntries(
      policy.split(',').map((entry: string) => entry.trim().split('=')),
    );
    for (const feature of ['microphone', 'geolocation', 'display-capture', 'usb']) {
      assert.equal(features[feature], '()', feature);
    }
    // Wallet sign-in: Keystone scans a QR code, Ledger talks WebHID
    for (const feature of ['camera', 'hid']) {
      assert.equal(features[feature], '(self)', feature);
    }
    // Stripe's wallets, and the onboarding video in its frame
    for (const feature of ['payment', 'autoplay', 'fullscreen', 'encrypted-media', 'picture-in-picture']) {
      assert.equal(features[feature], undefined, feature);
    }
  });
});
