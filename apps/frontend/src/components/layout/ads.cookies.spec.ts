import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

// A browser's cookie jar, as far as the savers see it: a cookie on a public
// suffix (or on another site) is refused, any other domain of the page's
// host is kept with its attributes, and one that expired is gone.
interface Kept {
  value: string;
  domain?: string;
  days?: number;
  attributes: string[];
}
let jar: Map<string, Kept>;
let page: URL;
let publicSuffixes: string[];
const browser = (href: string, suffixes: string[]) => {
  jar = new Map();
  page = new URL(href);
  publicSuffixes = suffixes;
  return jar;
};
// SWR, which the user context loads, listens on both when it loads.
const listeners = { addEventListener() {}, removeEventListener() {} };
(globalThis as any).window = {
  ...listeners,
  get location() {
    return {
      hostname: page.hostname,
      protocol: page.protocol,
      search: page.search,
    };
  },
};
(globalThis as any).document = {
  ...listeners,
  get cookie() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v.value}`).join('; ');
  },
  set cookie(text: string) {
    const [pair, ...attributes] = text.split(';').map((p) => p.trim());
    const at = pair.indexOf('=');
    const name = pair.slice(0, at);
    const value = pair.slice(at + 1);
    const domain = attributes
      .find((a) => a.startsWith('domain='))
      ?.slice('domain=.'.length);
    const expires = attributes.find((a) => a.startsWith('expires='));
    const host = page.hostname;
    if (
      domain &&
      (publicSuffixes.includes(domain) ||
        !(host === domain || host.endsWith(`.${domain}`)))
    ) {
      return;
    }
    const until = expires ? Date.parse(expires.slice('expires='.length)) : 0;
    if (expires && until < Date.now()) {
      jar.delete(name);
      return;
    }
    jar.set(name, {
      value,
      domain,
      days: expires ? Math.round((until - Date.now()) / 864e5) : undefined,
      attributes,
    });
  },
};

// react-use-cookie decides once, when it loads, whether it runs in a browser.
let saveFacebookClickIdFromUrl: (frontEndUrl: string) => void;
let saveTikTokClickIdFromUrl: (frontEndUrl: string) => void;
let readCookie: (name: string) => string;
let setRootDomainCookie: (
  name: string,
  value: string,
  days: number,
  frontEndUrl: string,
) => void;
before(async () => {
  ({ saveFacebookClickIdFromUrl } = await import('./facebook.component.tsx'));
  ({ saveTikTokClickIdFromUrl } = await import('./tiktok.pixel.component.tsx'));
  ({ readCookie, setRootDomainCookie } =
    await import('./root.domain.cookie.ts'));
});

const APP = 'https://app.postqueen.ai';

describe('a cookie the backend reads too', () => {
  it('goes on the root domain of FRONTEND_URL, for its days, Lax and Secure on https', () => {
    const cookies = browser(`${APP}/launches`, ['ai']);
    setRootDomainCookie('pq_ads_consent', '1', 365, APP);
    const kept = cookies.get('pq_ads_consent')!;
    assert.equal(kept.value, '1');
    assert.equal(kept.domain, 'postqueen.ai');
    assert.equal(kept.days, 365);
    assert.ok(kept.attributes.includes('SameSite=Lax'));
    assert.ok(kept.attributes.includes('Secure'));
    assert.ok(kept.attributes.includes('path=/'));
  });

  it('never on a public suffix, and on the host for localhost', () => {
    let cookies = browser('https://social.agency.co.uk/launches', [
      'uk',
      'co.uk',
    ]);
    setRootDomainCookie('ttclid', 'abc', 30, 'https://social.agency.co.uk');
    assert.equal(cookies.get('ttclid')!.domain, 'agency.co.uk');

    cookies = browser('http://localhost:4200/launches', []);
    setRootDomainCookie('ttclid', 'abc', 30, 'http://localhost:4200');
    assert.equal(cookies.get('ttclid')!.domain, undefined);
    assert.ok(!cookies.get('ttclid')!.attributes.includes('Secure'));
  });

  it("is read whole, though react-use-cookie's getCookie stops at the first =", () => {
    const cookies = browser(`${APP}/launches`, ['ai']);
    cookies.set('pq_consent', {
      value: 'v=4&marketing=1&analytics=0',
      attributes: [],
    });
    assert.equal(readCookie('pq_consent'), 'v=4&marketing=1&analytics=0');
    assert.equal(readCookie('missing'), '');
  });
});

describe('the Meta ad click (?fbclid=)', () => {
  it('becomes _fbc in Meta format, fb.1.<ms>.<fbclid>, for 90 days on the root domain', () => {
    const cookies = browser(`${APP}/auth/register?fbclid=IwAR0abc`, ['ai']);
    const before = Date.now();
    saveFacebookClickIdFromUrl(APP);
    const kept = cookies.get('_fbc')!;
    const [prefix, index, created, fbclid] = kept.value.split('.');
    assert.equal(`${prefix}.${index}`, 'fb.1');
    assert.ok(Number(created) >= before && Number(created) <= Date.now());
    assert.equal(fbclid, 'IwAR0abc');
    assert.equal(kept.domain, 'postqueen.ai');
    assert.equal(kept.days, 90);
  });

  it('keeps the creation time of the same click, and a new click replaces it', () => {
    const cookies = browser(`${APP}/launches?fbclid=same`, ['ai']);
    cookies.set('_fbc', { value: 'fb.1.1700000000000.same', attributes: [] });
    saveFacebookClickIdFromUrl(APP);
    assert.equal(cookies.get('_fbc')!.value, 'fb.1.1700000000000.same');

    page = new URL(`${APP}/launches?fbclid=other`);
    saveFacebookClickIdFromUrl(APP);
    assert.match(cookies.get('_fbc')!.value, /^fb\.1\.\d{13}\.other$/);
  });

  it('is left alone when absent or too long for the Stripe metadata', () => {
    let cookies = browser(`${APP}/launches`, ['ai']);
    saveFacebookClickIdFromUrl(APP);
    assert.equal(cookies.size, 0);

    cookies = browser(`${APP}/launches?fbclid=${'a'.repeat(501)}`, ['ai']);
    saveFacebookClickIdFromUrl(APP);
    assert.equal(cookies.size, 0);
  });
});

describe('the TikTok ad click (?ttclid=)', () => {
  it('becomes the ttclid cookie TikTok reads, for 30 days on the root domain', () => {
    const cookies = browser(`${APP}/auth/register?ttclid=E.C.P.v3fQ2R`, ['ai']);
    saveTikTokClickIdFromUrl(APP);
    const kept = cookies.get('ttclid')!;
    assert.equal(decodeURIComponent(kept.value), 'E.C.P.v3fQ2R');
    assert.equal(kept.domain, 'postqueen.ai');
    assert.equal(kept.days, 30);
  });

  it('keeps a click up to the 1000 characters TikTok allows, and takes the latest', () => {
    const long = 'x'.repeat(1000);
    const cookies = browser(`${APP}/launches?ttclid=${long}`, ['ai']);
    saveTikTokClickIdFromUrl(APP);
    assert.equal(cookies.get('ttclid')!.value, long);

    page = new URL(`${APP}/launches?ttclid=newer`);
    saveTikTokClickIdFromUrl(APP);
    assert.equal(cookies.get('ttclid')!.value, 'newer');

    page = new URL(`${APP}/launches?ttclid=${'y'.repeat(1001)}`);
    saveTikTokClickIdFromUrl(APP);
    assert.equal(cookies.get('ttclid')!.value, 'newer');
  });
});
