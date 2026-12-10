import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  decideAdsConsent,
  isEuropeanTimeZone,
  parseConsentCookie,
} from './ads.consent.ts';

describe("the site's pq_consent cookie", () => {
  it('reads the query string the site writes', () => {
    assert.deepEqual(parseConsentCookie('v=4&marketing=1&analytics=0'), {
      marketing: true,
      analytics: false,
    });
    assert.deepEqual(parseConsentCookie('v=4&marketing=0&analytics=1'), {
      marketing: false,
      analytics: true,
    });
  });

  it('reads it URI-encoded, or as JSON', () => {
    assert.deepEqual(
      parseConsentCookie(encodeURIComponent('v=4&marketing=1&analytics=1')),
      { marketing: true, analytics: true },
    );
    assert.deepEqual(
      parseConsentCookie(
        encodeURIComponent(JSON.stringify({ v: 4, marketing: true })),
      ),
      { marketing: true, analytics: false },
    );
    assert.deepEqual(
      parseConsentCookie(
        '{"version":4,"marketing":false,"analytics":"granted"}',
      ),
      { marketing: false, analytics: true },
    );
  });

  it('is no answer without a marketing answer, or when it cannot be read', () => {
    for (const raw of [
      '',
      undefined,
      null,
      'v=4',
      'v=4&analytics=1',
      'v=4&marketing=maybe',
      '{"marketing":',
      '%E0%A4%A',
      'garbage',
    ]) {
      assert.equal(parseConsentCookie(raw), null, String(raw));
    }
  });

  it('is no answer from a dialog older than version 4, as for the server', () => {
    for (const raw of [
      'marketing=1&analytics=1',
      'v=3&marketing=1&analytics=1',
      'v=&marketing=1',
      'v=x&marketing=1',
      '{"marketing":true}',
      '{"v":2,"marketing":true}',
    ]) {
      assert.equal(parseConsentCookie(raw), null, raw);
    }
    assert.deepEqual(parseConsentCookie('v=5&marketing=0&analytics=1'), {
      marketing: false,
      analytics: true,
    });
  });

  it('takes a missing analytics answer as a no', () => {
    assert.deepEqual(parseConsentCookie('v=4&marketing=1'), {
      marketing: true,
      analytics: false,
    });
  });
});

describe('the time zones counted as Europe', () => {
  it('are every Europe/ zone and the European ones elsewhere', () => {
    for (const zone of [
      'Europe/Tallinn',
      'Europe/London',
      'Europe/Zurich',
      'Europe/Istanbul',
      'Europe/Oslo',
      'Asia/Nicosia',
      'Asia/Famagusta',
      'Atlantic/Canary',
      'Atlantic/Madeira',
      'Atlantic/Azores',
      'Atlantic/Reykjavik',
      'Atlantic/Faroe',
      'Arctic/Longyearbyen',
      'Africa/Ceuta',
      'Indian/Reunion',
    ]) {
      assert.equal(isEuropeanTimeZone(zone), true, zone);
    }
  });

  it('is a zone the browser does not give, the safe side', () => {
    assert.equal(isEuropeanTimeZone(''), true);
    assert.equal(isEuropeanTimeZone(undefined), true);
  });

  it('are not the rest of the world', () => {
    for (const zone of [
      'America/New_York',
      'America/Sao_Paulo',
      'Asia/Tokyo',
      'Asia/Dubai',
      'Africa/Cairo',
      'Australia/Sydney',
      'Etc/UTC',
      'UTC',
    ]) {
      assert.equal(isEuropeanTimeZone(zone), false, zone);
    }
  });
});

describe('the decision', () => {
  const europe = 'Europe/Berlin';
  const elsewhere = 'America/New_York';

  it("follows the site's yes and no wherever the browser is", () => {
    for (const timeZone of [europe, elsewhere]) {
      assert.deepEqual(
        decideAdsConsent({ cookie: 'v=4&marketing=1&analytics=1', timeZone }),
        { marketing: true, analytics: true },
      );
      assert.deepEqual(
        decideAdsConsent({ cookie: 'v=4&marketing=0&analytics=0', timeZone }),
        { marketing: false, analytics: false },
      );
      assert.deepEqual(
        decideAdsConsent({ cookie: 'v=4&marketing=1&analytics=0', timeZone }),
        { marketing: true, analytics: false },
      );
    }
  });

  it('without a cookie: no ads tags in Europe, ads tags elsewhere, never DataFast', () => {
    assert.deepEqual(decideAdsConsent({ cookie: '', timeZone: europe }), {
      marketing: false,
      analytics: false,
    });
    assert.deepEqual(decideAdsConsent({ cookie: '', timeZone: elsewhere }), {
      marketing: true,
      analytics: false,
    });
    assert.deepEqual(
      decideAdsConsent({ cookie: 'unreadable', timeZone: 'Asia/Nicosia' }),
      { marketing: false, analytics: false },
    );
  });

  it('is nothing at all for a browser that sends Global Privacy Control', () => {
    for (const cookie of ['', 'v=4&marketing=1&analytics=1']) {
      assert.deepEqual(
        decideAdsConsent({
          cookie,
          timeZone: elsewhere,
          globalPrivacyControl: true,
        }),
        { marketing: false, analytics: false },
      );
    }
  });
});
