import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';

// A browser's cookie jar, as far as the probe sees it: a cookie on a public
// suffix (or on another site) is refused, any other domain of the page's
// host is kept, and one that expired is gone.
let jar: Map<string, string>;
let hostname: string;
let publicSuffixes: string[];
const browser = (host: string, suffixes: string[]) => {
  jar = new Map();
  hostname = host;
  publicSuffixes = suffixes;
  return jar;
};
(globalThis as any).window = {
  get location() {
    return { hostname };
  },
};
(globalThis as any).document = {
  get cookie() {
    return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  },
  set cookie(value: string) {
    const [pair, ...attributes] = value.split(';').map((p) => p.trim());
    const [name, content] = pair.split('=');
    const domain = attributes
      .find((a) => a.startsWith('domain='))
      ?.slice('domain=.'.length);
    const expires = attributes.find((a) => a.startsWith('expires='));
    if (
      domain &&
      (publicSuffixes.includes(domain) ||
        !(hostname === domain || hostname.endsWith(`.${domain}`)))
    ) {
      return;
    }
    if (expires && Date.parse(expires.slice('expires='.length)) < Date.now()) {
      jar.delete(name);
    } else {
      jar.set(name, content);
    }
  },
};

// react-use-cookie decides once, when it loads, whether it runs in a browser.
let rootDomain: () => string;
before(async () => {
  ({ rootDomain } = await import('./datafast.component.tsx'));
});

describe('the domain DataFast is given', () => {
  // https://datafa.st/docs/subdomain-tracking: the root domain, not the
  // subdomain the app runs on
  it('is the root domain of the page, never a public suffix', () => {
    browser('app.postqueen.ai', ['ai']);
    assert.equal(rootDomain(), 'postqueen.ai');

    browser('social.agency.co.uk', ['uk', 'co.uk']);
    assert.equal(rootDomain(), 'agency.co.uk');
  });

  it('is the host itself for localhost and a bare domain', () => {
    browser('localhost', []);
    assert.equal(rootDomain(), 'localhost');

    browser('example.com', ['com']);
    assert.equal(rootDomain(), 'example.com');
  });

  it('leaves no probe cookie behind', () => {
    const cookies = browser('app.postqueen.ai', ['ai']);
    rootDomain();
    assert.equal(cookies.size, 0);
  });
});
