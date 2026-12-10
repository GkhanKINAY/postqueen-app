import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';
import * as React from 'react';

// The ads tags as they run in a browser: a jsdom page that runs the inline
// scripts the components inject (the vendors' files never load), with the
// visitor's answer in the site's pq_consent cookie.
const dom = new JSDOM(
  '<!doctype html><html><head><script></script></head><body></body></html>',
  {
    url: 'https://app.postqueen.ai/launches',
    runScripts: 'dangerously',
    pretendToBeVisual: true,
  },
);
const g = globalThis as any;
g.window = dom.window;
g.document = dom.window.document;
g.sessionStorage = dom.window.sessionStorage;
g.localStorage = dom.window.localStorage;
g.IS_REACT_ACT_ENVIRONMENT = true;
// The components render through the classic JSX transform here, which looks
// React up as a global.
g.React = React;
const w = dom.window as any;
// A plain copy of what the page's scripts built (another realm's arrays and
// objects never deep-equal this one's)
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

const APP = 'https://app.postqueen.ai';
const at = (path: string) => dom.reconfigure({ url: `${APP}${path}` });
const cookie = (name: string) =>
  document.cookie
    .split('; ')
    .find((pair) => pair.startsWith(`${name}=`))
    ?.slice(name.length + 1);
const clearCookies = () => {
  for (const pair of document.cookie.split('; ').filter(Boolean)) {
    const name = pair.split('=')[0];
    for (const domain of ['', '; domain=.postqueen.ai']) {
      document.cookie = `${name}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/${domain}`;
    }
  }
};
const answer = (marketing: 0 | 1, analytics: 0 | 1 = marketing) => {
  document.cookie = `pq_consent=v=4&marketing=${marketing}&analytics=${analytics}; path=/; domain=.postqueen.ai`;
};
// The site's answer changed in another tab, and this tab comes back
const answerAndReturn = async (marketing: 0 | 1) => {
  answer(marketing);
  await act(async () => {
    document.dispatchEvent(new w.Event('visibilitychange'));
  });
  await flush();
};

let act: typeof import('react').act;
let createRoot: typeof import('react-dom/client').createRoot;
let VariableContextComponent: any;
let UserContext: any;
// The shared library (use.track.tsx) loads the user context as CommonJS, the
// app's components as an ES module: two copies, both given the person.
let SharedUserContext: any;
let PathnameContext: any;
let ads: typeof import('./ads.consent.ts');
let meta: typeof import('./facebook.component.tsx');
let tiktok: typeof import('./tiktok.pixel.component.tsx');
let google: typeof import('./gtm.component.tsx');
let track: typeof import('@gitroom/react/helpers/use.track');
let TrackEnum: typeof import('@gitroom/nestjs-libraries/user/track.enum').TrackEnum;

// react-use-cookie and SWR decide once, when they load, that they run in a
// browser: everything is loaded after the page above exists.
before(async () => {
  ({ act } = await import('react'));
  ({ createRoot } = await import('react-dom/client'));
  ({ VariableContextComponent } =
    await import('@gitroom/react/helpers/variable.context'));
  ({ UserContext } =
    await import('@gitroom/frontend/components/layout/user.context'));
  ({ UserContext: SharedUserContext } = createRequire(import.meta.url)(
    '@gitroom/frontend/components/layout/user.context',
  ));
  ({ PathnameContext } =
    await import('next/dist/shared/lib/hooks-client-context.shared-runtime.js'));
  ads = await import('./ads.consent.ts');
  meta = await import('./facebook.component.tsx');
  tiktok = await import('./tiktok.pixel.component.tsx');
  google = await import('./gtm.component.tsx');
  track = await import('@gitroom/react/helpers/use.track');
  ({ TrackEnum } = await import('@gitroom/nestjs-libraries/user/track.enum'));
});

beforeEach(() => {
  clearCookies();
  sessionStorage.clear();
  localStorage.clear();
  at('/launches');
});

const flush = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
// Until the page has done what the test waits for (hashing is asynchronous)
const settle = async (done: () => boolean) => {
  for (let i = 0; i < 50 && !done(); i++) {
    await flush();
  }
};

const user = {
  id: '3F2504E0-4F89-11D3-9A0C-0305E82C3301',
  email: 'Jane.Doe@Example.com',
  name: 'Jane Doe',
};
const vars = (extra: Record<string, unknown> = {}) => ({
  frontEndUrl: APP,
  facebookPixel: '111',
  tiktokPixel: 'TT123',
  googleAdsId: 'AW-123',
  googleAdsTrialTracking: 'trialLabel',
  ...extra,
});

// Renders the component as the app does: this install's variables, the
// signed-in person, the page's path
const mount = async (
  component: React.ReactElement,
  {
    variables = vars(),
    signedIn = user as any,
    pathname = '/launches',
  }: { variables?: any; signedIn?: any; pathname?: string } = {},
) => {
  const tree = (path: string) =>
    React.createElement(
      VariableContextComponent,
      variables,
      React.createElement(
        UserContext.Provider,
        { value: signedIn },
        React.createElement(
          SharedUserContext.Provider,
          { value: signedIn },
          React.createElement(
            PathnameContext.Provider,
            { value: path },
            component,
          ),
        ),
      ),
    );
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(tree(pathname)));
  await flush();
  return {
    navigate: async (path: string) => {
      await act(async () => root.render(tree(path)));
      await flush();
    },
    unmount: () => act(async () => root.unmount()),
  };
};

describe("the app's copy of the decision (pq_ads_consent)", () => {
  let requests: { url: string; options: any }[];
  beforeEach(() => {
    requests = [];
    g.fetch = async (url: string, options: any) => {
      requests.push({ url, options });
      return new Response('{}', { status: 200 });
    };
  });

  it('is 1 with the yes', async () => {
    answer(1);
    const page = await mount(React.createElement(ads.AdsConsentSaver));
    assert.equal(cookie('pq_ads_consent'), '1');
    // the server is told nothing
    assert.deepEqual(requests, []);
    await page.unmount();
  });

  it('is 0 with the no, which also removes the ad clicks the app kept', async () => {
    for (const name of [
      '_fbc',
      '_fbp',
      'ttclid',
      '_twclid',
      'li_fat_id',
      'gclid',
      'wbraid',
      'gbraid',
    ]) {
      document.cookie = `${name}=kept; path=/; domain=.postqueen.ai`;
    }
    answer(0);
    const page = await mount(React.createElement(ads.AdsConsentSaver));
    assert.equal(cookie('pq_ads_consent'), '0');
    assert.deepEqual(
      document.cookie
        .split('; ')
        .map((pair) => pair.split('=')[0])
        .sort(),
      ['pq_ads_consent', 'pq_consent'],
    );
    // and has the server remove the visitor id the page cannot reach
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/public\/t$/);
    assert.equal(requests[0].options.method, 'POST');
    assert.equal(requests[0].options.credentials, 'include');
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      ads_consent: '0',
    });
    await page.unmount();
  });

  it('tells the server once, not on every page', async () => {
    answer(0);
    const first = await mount(React.createElement(ads.AdsConsentSaver));
    await first.unmount();
    const second = await mount(React.createElement(ads.AdsConsentSaver));
    await second.unmount();
    assert.equal(requests.length, 1);
  });

  it('tells the server again on the next page when it could not be told, keeping the no', async () => {
    answer(0);
    const failures = [
      async () => new Response('', { status: 429 }),
      async () => {
        throw new TypeError('Failed to fetch');
      },
    ];
    for (const failure of failures) {
      g.fetch = async (url: string, options: any) => {
        requests.push({ url, options });
        return failure();
      };
      const page = await mount(React.createElement(ads.AdsConsentSaver));
      await page.unmount();
      // the no stays, so no request can read an older yes instead
      assert.equal(cookie('pq_ads_consent'), '0');
    }
    g.fetch = async (url: string, options: any) => {
      requests.push({ url, options });
      return new Response('{}', { status: 200 });
    };
    const told = await mount(React.createElement(ads.AdsConsentSaver));
    await told.unmount();
    assert.equal(requests.length, 3);
    // told: the next pages ask nothing
    const after = await mount(React.createElement(ads.AdsConsentSaver));
    await after.unmount();
    assert.equal(requests.length, 3);
    assert.ok(
      requests.every(
        ({ options }) => JSON.parse(options.body).ads_consent === '0',
      ),
    );
  });

  it('writes nothing and asks nothing where no ads tag is set up', async () => {
    const noTags = vars({
      facebookPixel: '',
      tiktokPixel: '',
      googleAdsId: '',
    });
    for (const marketing of [0, 1] as const) {
      answer(marketing);
      const page = await mount(React.createElement(ads.AdsConsentSaver), {
        variables: noTags,
      });
      await page.unmount();
      assert.equal(cookie('pq_ads_consent'), undefined);
    }
    assert.deepEqual(requests, []);
  });
});

describe('the Meta pixel', () => {
  it("loads Postiz's base code with a PageView, keeps ?fbclid, and stops on a refusal", async () => {
    answer(1);
    at('/auth/login?fbclid=IwAR0abc');
    const page = await mount(React.createElement(meta.FacebookComponent));
    assert.deepEqual(plain(w.fbq.queue.map((call: any) => Array.from(call))), [
      ['init', '111'],
      ['track', 'PageView'],
    ]);
    assert.match(cookie('_fbc') || '', /^fb\.1\.\d{13}\.IwAR0abc$/);

    await answerAndReturn(0);
    assert.deepEqual(plain(Array.from(w.fbq.queue.at(-1))), [
      'consent',
      'revoke',
    ]);
    await page.unmount();
  });

  it('keeps no ?fbclid without the yes', async () => {
    answer(0);
    at('/auth/login?fbclid=IwAR0abc');
    const page = await mount(React.createElement(meta.FacebookComponent));
    assert.equal(cookie('_fbc'), undefined);
    await page.unmount();
  });
});

describe('the TikTok pixel', () => {
  it('holds, loads without its history observer, reports the page and grants, then reports each page and stops on a refusal', async () => {
    answer(1);
    const page = await mount(React.createElement(tiktok.TikTokPixelComponent));
    const queue = () =>
      plain(Array.from(w.ttq).map((call: any) => Array.from(call)));
    assert.deepEqual(queue(), [['holdConsent'], ['page'], ['grantConsent']]);
    assert.deepEqual(plain(w.ttq._o.TT123), { historyObserver: false });
    assert.ok(
      document.querySelector('script[src="/t.js?sdkid=TT123&lib=ttq"]'),
    );

    await page.navigate('/analytics');
    assert.deepEqual(queue().at(-1), ['page']);
    await page.navigate('/analytics');
    assert.equal(queue().length, 4);

    await answerAndReturn(0);
    assert.deepEqual(queue().at(-1), ['revokeConsent']);
    await page.unmount();
  });
});

describe('the Google tag', () => {
  it('starts denied in Europe, granted elsewhere, follows the answer, keeps the ad clicks, and hears a refusal', async () => {
    answer(1, 0);
    at('/auth/login?gclid=G1&wbraid=W1&gbraid=B1');
    const page = await mount(
      React.createElement(google.GoogleTagManagerComponent, {
        gtmId: 'AW-123',
      }),
    );
    const layer = () => plain(w.dataLayer.map((call: any) => Array.from(call)));
    const [regional, global, update, js, config] = layer();
    assert.deepEqual(regional.slice(0, 2), ['consent', 'default']);
    assert.equal(regional[2].ad_storage, 'denied');
    assert.equal(regional[2].wait_for_update, 500);
    assert.ok(regional[2].region.includes('DE'));
    assert.ok(regional[2].region.includes('GB'));
    assert.ok(regional[2].region.includes('CH'));
    assert.deepEqual(global, [
      'consent',
      'default',
      {
        ad_storage: 'granted',
        ad_user_data: 'granted',
        ad_personalization: 'granted',
        analytics_storage: 'granted',
      },
    ]);
    assert.deepEqual(update, [
      'consent',
      'update',
      {
        ad_storage: 'granted',
        ad_user_data: 'granted',
        ad_personalization: 'granted',
        analytics_storage: 'denied',
      },
    ]);
    assert.equal(js[0], 'js');
    assert.deepEqual(config, ['config', 'AW-123']);
    assert.deepEqual(google.readGoogleClickIds(), {
      gclid: 'G1',
      wbraid: 'W1',
      gbraid: 'B1',
    });

    await answerAndReturn(0);
    assert.deepEqual(layer().at(-1), [
      'consent',
      'update',
      {
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
        analytics_storage: 'denied',
      },
    ]);
    await page.unmount();
  });

  it('hears a refusal on a tag that came after the first answer', async () => {
    // no Google tag on the page when the first answer is read
    w.gtag = undefined;
    answer(1);
    // a page whose address carries a secret: no tag yet
    at('/auth/forgot/abc');
    const page = await mount(
      React.createElement(google.GoogleTagManagerComponent, {
        gtmId: 'AW-123',
      }),
      { pathname: '/auth/forgot/abc' },
    );
    const calls: any[][] = [];
    w.gtag = (...args: any[]) => calls.push(args);
    await answerAndReturn(0);
    assert.deepEqual(calls.at(-1)?.slice(0, 2), ['consent', 'update']);
    w.gtag = undefined;
    await page.unmount();
  });

  it('keeps no ad click without the yes', async () => {
    answer(0);
    at('/auth/login?gclid=G1');
    const page = await mount(
      React.createElement(google.GoogleTagManagerComponent, {
        gtmId: 'AW-123',
      }),
    );
    assert.equal(cookie('gclid'), undefined);
    await page.unmount();
  });
});

describe('the Google Ads conversion of a payment', () => {
  const sha = (value: string) =>
    createHash('sha256').update(value).digest('hex');
  let calls: any[][];
  beforeEach(() => {
    calls = [];
    w.gtag = (...args: any[]) => calls.push(args);
  });

  it('is sent once per person, with the value of the checkout and the hashed email', async () => {
    answer(1);
    google.rememberCheckoutValue(49);
    at('/launches?onboarding=true&trialStart=true&check=abc');
    let page = await mount(React.createElement(google.TrialTracker));
    await settle(() => calls.length >= 2);
    assert.deepEqual(calls, [
      [
        'set',
        'user_data',
        { sha256_email_address: sha('jane.doe@example.com') },
      ],
      [
        'event',
        'conversion',
        {
          send_to: 'AW-123/trialLabel',
          transaction_id: user.id,
          value: 49,
          currency: 'USD',
        },
      ],
    ]);
    assert.equal(localStorage.getItem(`gtm_start_trial_${user.id}`), '1');
    await page.unmount();

    calls.length = 0;
    page = await mount(React.createElement(google.TrialTracker));
    assert.deepEqual(calls, []);
    await page.unmount();
  });

  it('goes only to an Ads id (AW-), and not without the yes', async () => {
    answer(1);
    at('/launches?trialStart=true&check=abc');
    let page = await mount(React.createElement(google.TrialTracker), {
      variables: vars({ googleAdsId: 'GTM-ABC' }),
    });
    assert.deepEqual(calls, []);
    await page.unmount();

    answer(0);
    page = await mount(React.createElement(google.TrialTracker));
    assert.deepEqual(calls, []);
    await page.unmount();
  });

  it("keeps the checkout's value only while the tag runs with the yes", () => {
    answer(0);
    google.rememberCheckoutValue(49);
    assert.equal(sessionStorage.getItem('pq-checkout-value'), null);

    answer(1);
    w.gtag = undefined;
    google.rememberCheckoutValue(49);
    assert.equal(sessionStorage.getItem('pq-checkout-value'), null);

    w.gtag = () => {};
    google.rememberCheckoutValue(49);
    assert.equal(
      JSON.parse(sessionStorage.getItem('pq-checkout-value')!).value,
      49,
    );
  });
});

describe('the signed-in person, for Meta and TikTok', () => {
  const sha = (value: string) =>
    createHash('sha256').update(value).digest('hex');

  it('is not told without the yes', async () => {
    answer(0);
    const calls: any[][] = [];
    w.fbq = (...args: any[]) => calls.push(['fbq', ...args]);
    w.ttq = { identify: (data: any) => calls.push(['identify', data]) };
    sessionStorage.setItem('pq-signup-event', 'visitor1-ev1');
    const page = await mount(React.createElement(track.PixelsUserData));
    await settle(() => false);
    assert.deepEqual(calls, []);
    assert.equal(sessionStorage.getItem('pq-signup-event'), 'visitor1-ev1');
    await page.unmount();
  });

  it("is told with the server's hashes, then a sign-up that was waiting fires", async () => {
    answer(1);
    const calls: any[][] = [];
    w.fbq = (...args: any[]) => calls.push(['fbq', ...args]);
    w.ttq = {
      identify: (data: any) => calls.push(['identify', data]),
      track: (...args: any[]) => calls.push(['ttq', ...args]),
    };
    sessionStorage.setItem('pq-signup-event', 'visitor1-ev1');
    const page = await mount(React.createElement(track.PixelsUserData));
    await settle(() => calls.length >= 4);
    const id = sha(user.id.toLowerCase());
    assert.deepEqual(calls, [
      [
        'fbq',
        'init',
        '111',
        { em: 'jane.doe@example.com', external_id: id, fn: 'jane', ln: 'doe' },
      ],
      [
        'identify',
        {
          email: sha('jane.doe@example.com'),
          phone_number: '',
          external_id: id,
        },
      ],
      [
        'fbq',
        'track',
        'CompleteRegistration',
        undefined,
        { eventID: 'visitor1-ev1' },
      ],
      ['ttq', 'CompleteRegistration', {}, { event_id: 'visitor1-ev1' }],
    ]);
    assert.equal(sessionStorage.getItem('pq-signup-event'), null);
    await page.unmount();
  });
});

describe("a browser event's server copy (/t)", () => {
  let requests: { url: string; body: any }[];
  beforeEach(() => {
    requests = [];
    g.fetch = async (url: string, options: any) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ track: 'visitor1-ev9' }), {
        status: 200,
      });
    };
  });

  const send = async () => {
    let fire: any;
    const Probe = () => {
      fire = track.useTrack();
      return null;
    };
    const page = await mount(React.createElement(Probe));
    await act(async () => {
      await fire(TrackEnum.InitiateCheckout, { value: 49, currency: 'USD' });
    });
    await page.unmount();
  };

  it('is not asked for without the yes', async () => {
    answer(0);
    await send();
    assert.deepEqual(requests, []);
  });

  it('is asked for with the yes, saying it', async () => {
    answer(1);
    await send();
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/user\/t$/);
    assert.equal(requests[0].body.ads_consent, '1');
    assert.equal(requests[0].body.tt, TrackEnum.InitiateCheckout);
  });
});

describe('the ad clicks in the address, for the server', () => {
  it('go only with the yes', () => {
    at('/auth?fbclid=F1&ttclid=T1&twclid=X1&li_fat_id=L1');
    answer(0);
    assert.deepEqual(track.readClickIdsFromUrl(), {});
    answer(1);
    assert.deepEqual(track.readClickIdsFromUrl(), {
      fbclid: 'F1',
      twclid: 'X1',
      li_fat_id: 'L1',
      ttclid: 'T1',
    });
  });
});

describe('the ids a sign-up or a checkout carries', () => {
  const ids = async () => {
    let read: any;
    const Probe = () => {
      read = track.useAdIds();
      return null;
    };
    const page = await mount(React.createElement(Probe));
    const value = read();
    await page.unmount();
    return value;
  };

  it('include the Google Ads clicks the app kept, with the yes only', async () => {
    for (const [name, value] of [
      ['gclid', 'G1'],
      ['wbraid', 'W1'],
      ['gbraid', 'B1'],
      ['ttclid', 'T1'],
    ]) {
      document.cookie = `${name}=${value}; path=/; domain=.postqueen.ai`;
    }
    answer(1);
    assert.deepEqual(await ids(), {
      ttclid: 'T1',
      gclid: 'G1',
      wbraid: 'W1',
      gbraid: 'B1',
    });
    answer(0);
    assert.deepEqual(await ids(), {});
  });
});
