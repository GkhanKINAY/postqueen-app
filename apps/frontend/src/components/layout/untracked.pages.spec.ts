import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isUntrackedPage } from './untracked.pages.ts';

const at = (href: string) => {
  const url = new URL(href, 'https://app.example.com');
  return isUntrackedPage(url.pathname, url.searchParams);
};
const source = (file: string) =>
  readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');

// Every page under the root layout, as a URL path: route groups dropped,
// dynamic segments kept as written ("[token]").
const appRoutes = () => {
  const root = fileURLToPath(new URL('../../app/(app)', import.meta.url));
  const routes: string[] = [];
  const walk = (dir: string, path: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        const group = /^\(.*\)$/.test(name) || name.startsWith('@');
        walk(full, group ? path : `${path}/${name}`);
      } else if (name === 'page.tsx') {
        routes.push(path || '/');
      }
    }
  };
  walk(root, '');
  return routes;
};

describe('pages whose address carries a secret', () => {
  it('get no ads tag', () => {
    for (const href of [
      '/auth/forgot/reset-token',
      '/auth/activate/activation-code',
      '/integrations/connect/connect-token',
      '/integrations/social/x?code=abc&state=xyz',
      '/integrations/social/mewe',
      '/oauth/authorize?client_id=c&redirect_uri=https%3A%2F%2Fa.b&state=s',
      '/data-deletion/confirmation-code',
      '/agencies/action/approve/agency-token',
      '/unsubscribe?token=t',
      '/review-ask/stop?user=u&sig=s',
      '/p/post-id?share=true',
    ]) {
      assert.equal(at(href), true, href);
    }
  });

  it('get none on any page that carries a secret in its query', () => {
    for (const href of [
      '/auth?provider=GITHUB&code=abc&state=xyz',
      '/auth/login?code=abc&state=login-1',
      '/auth/login?returnUrl=%2Foauth%2Fauthorize%3Fstate%3Ds',
      '/settings?code=abc&state=link-1',
      '/settings?tab=account&confirmEmail=token',
      '/settings?tab=account&setPassword=token',
      '/?org=invite',
      '/billing?payment_intent_client_secret=pi_1_secret_2',
    ]) {
      assert.equal(at(href), true, href);
    }
  });

  it('leave the other pages alone', () => {
    for (const href of [
      '/',
      '/auth',
      '/auth/login',
      '/auth/forgot',
      '/auth/activate',
      '/launches?display=week',
      // the trial's return, where the Google Ads trial conversion fires
      '/launches?onboarding=true&trialStart=true&check=abc',
      '/billing',
      '/settings?tab=account',
      '/analytics',
      '/preview',
    ]) {
      assert.equal(at(href), false, href);
    }
  });

  // A new page with a value in its path has to be listed in
  // untracked.pages.ts or here.
  it('cover every page with a value in its path', () => {
    // a signed-in page of the account's own records, no secret in the path
    const ordinary = ['/agents/[id]'];
    const expected = appRoutes().filter(
      (r) => /\[[^\]]+\]/.test(r) && !ordinary.includes(r)
    );
    assert.ok(expected.length >= 5, expected.join(', '));
    for (const route of expected) {
      assert.equal(
        isUntrackedPage(route.replace(/\[[^\]]+\]/g, 'value'), null),
        true,
        route
      );
    }
  });
});

describe('every ads tag and DataFast asks first', () => {
  for (const file of [
    './facebook.component.tsx',
    './x.pixel.component.tsx',
    './linkedin.pixel.component.tsx',
    './gtm.component.tsx',
    './datafast.component.tsx',
  ]) {
    it(file, () => {
      const code = source(file);
      assert.match(code, /const trackingAllowed = useTrackingAllowed\(\);/);
      assert.match(code, /if \(![a-zA-Z]+ \|\| !trackingAllowed\) \{\s*return null;/);
    });
  }

  // DataFast used to be a plain <Script> in the root layout, on every page,
  // the reset and invite links included.
  it('leaves no DataFast script in the root layout', () => {
    const layout = source('../../app/(app)/layout.tsx');
    assert.doesNotMatch(layout, /datafa\.st/);
    assert.match(layout, /<DataFastComponent \/>/);
  });

  // The script runs after the page loaded: read at mount, the cookie was
  // missing on a first visit that starts on the sign-up form.
  it('carries the DataFast visitor into the sign-up when it is sent', () => {
    assert.match(
      source('../auth/register.tsx'),
      /datafast_visitor_id: getCookie\('datafast_visitor_id'\)/
    );
  });

  it('reads the page on every navigation, so a tag loads on the next page', () => {
    const code = source('./untracked.pages.ts');
    assert.match(code, /const pathname = usePathname\(\);/);
    assert.match(code, /const search = useSearchParams\(\);/);
  });

  // The address goes to X as in Postiz (owner, 2026-12-09); a page whose
  // address carries a secret never loads the pixel (the tests above).
  it('configures X as Postiz does, and keeps Meta automatic events off', () => {
    const x = source('./x.pixel.component.tsx');
    assert.match(x, /twq\('config',\$\{pixel\}\);/);
    assert.doesNotMatch(x, /hide_page_location/);
    assert.match(x, /if \(!xPixel \|\| !trackingAllowed\) \{/);
    assert.match(
      source('./facebook.component.tsx'),
      /fbq\('set', 'autoConfig', false, '\$\{facebookPixel\}'\);\nfbq\('init'/
    );
  });
});
