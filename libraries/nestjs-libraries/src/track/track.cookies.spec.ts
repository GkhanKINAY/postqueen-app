import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TrackService } from './track.service.ts';
import { PixelProviderManager } from './pixel.provider.manager.ts';
import { XPixelProvider } from './providers/x.pixel.provider.ts';
import { adsConsent, SITE_CONSENT_VERSION } from './track.cookies.ts';
import './providers/facebook.pixel.provider.ts';
import './providers/linkedin.pixel.provider.ts';
import './providers/tiktok.pixel.provider.ts';

const env = { ...process.env };
let set: Record<string, { value: string; options: any }>;
const res = {
  cookie: (name: string, value: string, options: any) => {
    set[name] = { value, options };
  },
} as any;
const req = (cookies: Record<string, string> = {}) => ({ cookies }) as any;
const service = () =>
  new TrackService(
    new PixelProviderManager({ get: (target: any) => new target() } as any),
    { alertOnce: async () => false } as any
  );

beforeEach(() => {
  set = {};
  for (const key of [
    'FACEBOOK_PIXEL_ACCESS_TOKEN',
    'NEXT_PUBLIC_FACEBOOK_PIXEL',
    'X_PIXEL_ACCESS_TOKEN',
    'NEXT_PUBLIC_X_PIXEL',
    'LINKEDIN_PIXEL_ACCESS_TOKEN',
    'NEXT_PUBLIC_LINKEDIN_PIXEL',
    'TIKTOK_PIXEL_ACCESS_TOKEN',
    'TIKTOK_PIXEL_ID',
    'NOT_SECURED',
  ]) {
    delete process.env[key];
  }
  process.env.FRONTEND_URL = 'https://app.example.com';
});
afterEach(() => {
  process.env = { ...env };
});

const meta = () => {
  process.env.FACEBOOK_PIXEL_ACCESS_TOKEN = 'token';
  process.env.NEXT_PUBLIC_FACEBOOK_PIXEL = '123';
};
const x = () => {
  process.env.X_PIXEL_ACCESS_TOKEN = 'x-token';
  process.env.NEXT_PUBLIC_X_PIXEL = 'px1';
};

describe('the visitor cookies of /t', () => {
  it('sets only the visitor id while no pixel is on', () => {
    const ids = service().identify(req(), res, {
      fbclid: 'abc',
      twclid: 'tw',
      li_fat_id: 'li',
    });
    assert.deepEqual(Object.keys(set), ['track']);
    assert.deepEqual(ids.identifiers, {});
    assert.equal(set.track.value, ids.uniqueId);
    assert.equal(set.track.options.httpOnly, true);
    assert.equal(set.track.options.secure, true);
    assert.equal(set.track.options.sameSite, 'none');
    // the root domain of FRONTEND_URL, shared by the app and the API
    assert.equal(set.track.options.domain, '.example.com');
  });

  it('keeps a returning visitor and sets nothing new', () => {
    const ids = service().identify(req({ track: 't1' }), res, {});
    assert.deepEqual(set, {});
    assert.equal(ids.uniqueId, 't1');
  });

  it('gives every event its own id, under the visitor', () => {
    const first = service().identify(req({ track: 't1' }), res, {});
    const second = service().identify(req({ track: 't1' }), res, {});
    assert.match(first.eventId, /^t1-[A-Za-z0-9]{8}$/);
    assert.match(second.eventId, /^t1-[A-Za-z0-9]{8}$/);
    // two checkouts of one visitor are two events to the platforms
    assert.notEqual(first.eventId, second.eventId);

    const fresh = service().identify(req(), res, {});
    assert.equal(fresh.eventId.split('-')[0], fresh.uniqueId);
  });

  it("writes Meta's cookies once the pixel and its token are set", () => {
    meta();
    const { identifiers } = service().identify(req(), res, { fbclid: 'abc' });
    assert.deepEqual(Object.keys(set).sort(), ['_fbc', '_fbp', 'track']);
    assert.match(identifiers.fbc!, /^fb\.1\.\d+\.abc$/);
    assert.match(identifiers.fbp!, /^fb\.1\.\d+\.\d+$/);
    // the pixel reads them, so they are not httpOnly
    assert.equal(set._fbc.options.httpOnly, false);
    assert.equal(set._fbp.options.httpOnly, false);
    assert.equal(set._fbc.options.domain, '.example.com');
  });

  it('keeps the same Meta ad click and replaces a new one', () => {
    meta();
    const cookies = { track: 't1', _fbc: 'fb.1.5.abc', _fbp: 'fb.1.5.9' };
    assert.equal(
      service().identify(req(cookies), res, { fbclid: 'abc' }).identifiers
        .fbc,
      'fb.1.5.abc'
    );
    assert.deepEqual(set, {});
    assert.match(
      service().identify(req(cookies), res, { fbclid: 'xyz' }).identifiers
        .fbc!,
      /\.xyz$/
    );
    assert.deepEqual(Object.keys(set), ['_fbc']);
  });

  it('takes no Meta ad click that does not fit the Stripe metadata', () => {
    meta();
    const { identifiers } = service().identify(req({ track: 't1', _fbp: 'fb.1.5.9' }), res, {
      fbclid: 'a'.repeat(501),
    });
    assert.deepEqual(set, {});
    assert.equal(identifiers.fbc, undefined);
    service().identify(req({ track: 't1', _fbp: 'fb.1.5.9' }), res, {
      fbclid: { not: 'a click' },
    });
    assert.deepEqual(set, {});
  });

  it("writes X's ad click cookie in X's format once X is on", () => {
    x();
    const { identifiers } = service().identify(req({ track: 't1' }), res, {
      twclid: 'tw1',
    });
    assert.deepEqual(Object.keys(set), ['_twclid']);
    assert.equal(JSON.parse(set._twclid.value).twclid, 'tw1');
    assert.equal(set._twclid.options.httpOnly, false);
    assert.equal(set._twclid.options.domain, '.example.com');
    assert.equal(identifiers.twclid, 'tw1');

    // the same click is not written again, and the cookie is read back
    set = {};
    const cookie = JSON.stringify({ twclid: 'tw1' });
    assert.equal(
      service().identify(req({ track: 't1', _twclid: cookie }), res, {
        twclid: 'tw1',
      }).identifiers.twclid,
      'tw1'
    );
    assert.deepEqual(set, {});

    // a value that does not fit the Stripe metadata is not a click
    service().identify(req({ track: 't1' }), res, { twclid: 'a'.repeat(501) });
    assert.deepEqual(set, {});
  });

  it("writes LinkedIn's ad click cookie once LinkedIn is on", () => {
    process.env.LINKEDIN_PIXEL_ACCESS_TOKEN = 'li-token';
    process.env.NEXT_PUBLIC_LINKEDIN_PIXEL = '777';
    const { identifiers } = service().identify(req({ track: 't1' }), res, {
      li_fat_id: 'li1',
    });
    assert.deepEqual(Object.keys(set), ['li_fat_id']);
    assert.equal(set.li_fat_id.value, 'li1');
    assert.equal(set.li_fat_id.options.httpOnly, false);
    assert.equal(set.li_fat_id.options.domain, '.example.com');
    assert.equal(identifiers.li_fat_id, 'li1');

    set = {};
    assert.equal(
      service().identify(req({ track: 't1', li_fat_id: 'li1' }), res, {})
        .identifiers.li_fat_id,
      'li1'
    );
    assert.deepEqual(set, {});
  });

  it("writes TikTok's ad click cookie once TikTok is on, and reads its browser id", () => {
    process.env.TIKTOK_PIXEL_ACCESS_TOKEN = 'tt-token';
    process.env.TIKTOK_PIXEL_ID = 'TT123';
    const { identifiers } = service().identify(
      req({ track: 't1', _ttp: 'ttp1' }),
      res,
      { ttclid: 'ttc1' }
    );
    assert.deepEqual(Object.keys(set), ['ttclid']);
    assert.equal(set.ttclid.value, 'ttc1');
    assert.equal(set.ttclid.options.httpOnly, false);
    assert.equal(set.ttclid.options.domain, '.example.com');
    assert.deepEqual(identifiers, { ttclid: 'ttc1', ttp: 'ttp1' });

    // the same click is not written again, and _ttp is only the pixel's
    set = {};
    assert.deepEqual(
      service().identify(req({ track: 't1', ttclid: 'ttc1' }), res, {})
        .identifiers,
      { ttclid: 'ttc1', ttp: '' }
    );
    assert.deepEqual(set, {});
    service().identify(req({ track: 't1' }), res, { ttclid: 'a'.repeat(501) });
    assert.deepEqual(set, {});
  });

  it('loses only the ids of a platform that fails', () => {
    meta();
    x();
    const real = XPixelProvider.prototype.identify;
    XPixelProvider.prototype.identify = () => {
      throw new Error('broken');
    };
    try {
      const { identifiers } = service().identify(req({ track: 't1' }), res, {
        fbclid: 'abc',
        twclid: 'tw1',
      });
      assert.match(identifiers.fbc!, /\.abc$/);
      assert.equal(identifiers.twclid, undefined);
    } finally {
      XPixelProvider.prototype.identify = real;
    }
  });

  it('drops the cookie flags only when NOT_SECURED is "true"', () => {
    process.env.NOT_SECURED = 'false';
    service().identify(req(), res, {});
    assert.equal(set.track.options.secure, true);
    process.env.NOT_SECURED = 'true';
    service().identify(req(), res, {});
    assert.equal(set.track.options.secure, undefined);
    assert.equal(set.track.options.sameSite, undefined);
  });

  it('keeps the cookies on the host for localhost', () => {
    process.env.FRONTEND_URL = 'http://localhost:4200';
    service().identify(req(), res, {});
    assert.equal(set.track.options.domain, 'localhost');
  });
});

describe('the visitor cookies after a no', () => {
  const kept = {
    track: 't1',
    _fbc: 'fb.1.5.abc',
    _fbp: 'fb.1.5.9',
    fbclid: 'abc',
    _twclid: JSON.stringify({ twclid: 'tw1' }),
    li_fat_id: 'li1',
    ttclid: 'ttc1',
  };

  it('are removed where they were written, the visitor id with them', () => {
    meta();
    service().forget(req({ ...kept, _ttp: 'ttp1', pq_ads_consent: '0' }), res);
    // the ones the server writes, never the pixel's own (_ttp) or the answer
    assert.deepEqual(Object.keys(set).sort(), Object.keys(kept).sort());
    for (const [name, { value, options }] of Object.entries(set)) {
      assert.equal(value, '', name);
      assert.equal(options.domain, '.example.com', name);
      assert.equal(options.expires.getTime(), 0, name);
      assert.equal(options.maxAge, -1, name);
      assert.equal(options.secure, true, name);
      assert.equal(options.sameSite, 'none', name);
    }
    // the flags they were written with
    assert.equal(set.track.options.httpOnly, true);
    assert.equal(set._fbp.options.httpOnly, false);
  });

  it('are removed whatever this instance has configured since', () => {
    // no platform is on: an earlier configuration wrote them
    service().forget(req(kept), res);
    assert.deepEqual(Object.keys(set).sort(), Object.keys(kept).sort());
  });

  it('are left alone where the request has none', () => {
    service().forget(req({ pq_ads_consent: '0' }), res);
    service().forget({} as any, res);
    assert.deepEqual(set, {});
  });

  it('are removed on the host for localhost', () => {
    process.env.FRONTEND_URL = 'http://localhost:4200';
    service().forget(req({ track: 't1' }), res);
    assert.equal(set.track.options.domain, 'localhost');
  });
});

describe('the answer on ads measurement', () => {
  const ask = (body: unknown, cookies: Record<string, string> = {}) =>
    adsConsent({ cookies } as any, body as any);

  it('is no when nothing says yes', () => {
    assert.equal(ask(undefined), '0');
    assert.equal(ask({}), '0');
    // a value that is not a yes or a no is no answer
    assert.equal(ask({ ads_consent: 'yes' }, { pq_ads_consent: 'true' }), '0');
    assert.equal(ask({ ads_consent: 1 }), '0');
    assert.equal(ask({}, { pq_consent: 'v=4&analytics=1' }), '0');
  });

  it("takes the request's own answer first", () => {
    assert.equal(ask({ ads_consent: '1' }), '1');
    assert.equal(ask({ ads_consent: '1' }, { pq_ads_consent: '0' }), '1');
    assert.equal(ask({ ads_consent: '0' }, { pq_ads_consent: '1' }), '0');
  });

  it("then the app's cookie, then the website's marketing choice", () => {
    assert.equal(ask({}, { pq_ads_consent: '1' }), '1');
    assert.equal(
      ask({}, { pq_ads_consent: '0', pq_consent: 'v=4&marketing=1&analytics=1' }),
      '0'
    );
    assert.equal(ask({}, { pq_consent: 'v=4&marketing=1&analytics=0' }), '1');
    assert.equal(ask({}, { pq_consent: 'v=5&marketing=1&analytics=0' }), '1');
    assert.equal(ask({}, { pq_consent: 'v=4&marketing=0&analytics=1' }), '0');
  });

  it("counts the website's answer only from its current consent version", () => {
    assert.equal(SITE_CONSENT_VERSION, 4);
    // given to older wording, or with no version at all: no answer
    for (const cookie of [
      'v=1&marketing=1&analytics=1',
      'v=3&marketing=1&analytics=0',
      'marketing=1&analytics=1',
      'v=abc&marketing=1',
    ]) {
      assert.equal(ask({}, { pq_consent: cookie }), '0', cookie);
    }
    // and the app's own cookie still answers under an old site cookie
    assert.equal(
      ask({}, { pq_consent: 'v=1&marketing=0', pq_ads_consent: '1' }),
      '1'
    );
  });

  it("reads the request's body when it is not handed one", () => {
    assert.equal(adsConsent({ body: { ads_consent: '1' }, cookies: {} }), '1');
    assert.equal(adsConsent({ cookies: { pq_ads_consent: '1' } }), '1');
    assert.equal(adsConsent({} as any), '0');
  });
});
