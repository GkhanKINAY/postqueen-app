import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VariableContextComponent } from '@gitroom/react/helpers/variable.context';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { createHash } from 'node:crypto';

// The components render through the classic JSX transform here, which looks
// React up as a global.
(globalThis as any).React = React;

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

// What each tag on the page was asked to do
let calls: Record<string, any[][]>;
let cookies: string;
const stub =
  (name: string) =>
  (...args: any[]) =>
    calls[name].push(args);
// SWR, which the user context loads, listens on both when it loads.
const listeners = { addEventListener() {}, removeEventListener() {} };
(globalThis as any).window = {
  ...listeners,
  location: { hostname: 'app.postqueen.ai', protocol: 'https:', search: '' },
};
const session = new Map<string, string>();
(globalThis as any).sessionStorage = {
  getItem: (key: string) => session.get(key) ?? null,
  setItem: (key: string, value: string) => session.set(key, value),
  removeItem: (key: string) => session.delete(key),
};
(globalThis as any).document = {
  ...listeners,
  get cookie() {
    return cookies;
  },
  set cookie(_value: string) {},
};

let track: typeof import('@gitroom/react/helpers/use.track');
let usePixelEvent: typeof track.usePixelEvent;
let useAdIds: typeof track.useAdIds;
before(async () => {
  track = await import('@gitroom/react/helpers/use.track');
  ({ usePixelEvent, useAdIds } = track);
});

beforeEach(() => {
  calls = { fbq: [], twq: [], lintrk: [], ttq: [], identify: [] };
  const w = (globalThis as any).window;
  w.fbq = stub('fbq');
  w.twq = stub('twq');
  w.lintrk = stub('lintrk');
  w.ttq = {
    track: stub('ttq'),
    identify: stub('identify'),
    page: () => {},
    grantConsent: () => {},
    revokeConsent: () => {},
  };
  cookies = 'pq_consent=v=4&marketing=1&analytics=0';
});

const vars = {
  facebookPixel: '111',
  xPixel: 'o1x2y',
  xPixelEvents: 'CompleteRegistration:o8z2x,InitiateCheckout:o8z31',
  linkedinPixel: '222',
  linkedinPixelEvents: 'CompleteRegistration:333,InitiateCheckout:444',
  tiktokPixel: 'TT123',
};

// A hook's answer, taken from a render with this install's variables
const hook = <T>(use: () => T): T => {
  let value: T | undefined;
  const Probe = () => {
    value = use();
    return null;
  };
  renderToStaticMarkup(
    React.createElement(
      VariableContextComponent as any,
      vars,
      React.createElement(Probe),
    ),
  );
  return value!;
};

describe('a browser event', () => {
  it("goes to every tag with the id of the server's copy, so each keeps one", () => {
    hook(usePixelEvent)(
      TrackEnum.InitiateCheckout,
      { value: 49, currency: 'USD' },
      'visitor1-ev42',
      { email: ' Jane@Example.com ', id: 'user-1' },
    );

    // Meta: the event alone, the signed-in app gave the person's details
    // already (PixelsUserData)
    assert.deepEqual(calls.fbq, [
      [
        'track',
        'InitiateCheckout',
        { value: 49, currency: 'USD' },
        { eventID: 'visitor1-ev42' },
      ],
    ]);

    assert.deepEqual(calls.twq, [
      [
        'event',
        'tw-o1x2y-o8z31',
        {
          value: 49,
          currency: 'USD',
          email_address: 'jane@example.com',
          conversion_id: 'visitor1-ev42',
        },
      ],
    ]);

    assert.deepEqual(calls.lintrk, [
      [
        'track',
        {
          conversion_id: '444',
          event_id: 'visitor1-ev42-InitiateCheckout',
          conversion_value: 49,
          conversion_currency: 'USD',
        },
      ],
    ]);

    assert.deepEqual(calls.ttq, [
      [
        'InitiateCheckout',
        { value: 49, currency: 'USD' },
        { event_id: 'visitor1-ev42' },
      ],
    ]);
    assert.deepEqual(calls.identify, []);
  });

  it('on the sign-up form, gives Meta and TikTok the email right before the event, in plain text the pixels hash', () => {
    hook(usePixelEvent)(TrackEnum.CompleteRegistration, undefined, 'ev1', {
      email: ' Jane@Example.com ',
    });
    assert.deepEqual(calls.fbq, [
      ['init', '111', { em: 'jane@example.com' }],
      ['track', 'CompleteRegistration', undefined, { eventID: 'ev1' }],
    ]);
    assert.deepEqual(calls.identify, [
      [{ email: 'jane@example.com', phone_number: '', external_id: '' }],
    ]);
    assert.deepEqual(calls.ttq, [
      ['CompleteRegistration', {}, { event_id: 'ev1' }],
    ]);
  });

  it("gives Meta's pixel the person's details once a page: fbevents.js takes them only while it has none", () => {
    // the test above gave them already
    hook(usePixelEvent)(TrackEnum.InitiateCheckout, undefined, 'ev2', {
      email: 'other@example.com',
    });
    assert.deepEqual(calls.fbq, [
      ['track', 'InitiateCheckout', undefined, { eventID: 'ev2' }],
    ]);
  });

  it('goes nowhere after a refusal on the site', () => {
    cookies = 'pq_consent=v=4&marketing=0&analytics=1';
    hook(usePixelEvent)(TrackEnum.CompleteRegistration, undefined, 'ev1', {
      email: 'jane@example.com',
    });
    assert.deepEqual(calls, {
      fbq: [],
      twq: [],
      lintrk: [],
      ttq: [],
      identify: [],
    });
  });
});

describe('a sign-up or checkout body', () => {
  it('carries the ads ids with the yes', () => {
    cookies = [
      'pq_consent=v=4&marketing=1&analytics=0',
      '_fbc=fb.1.1700000000000.abc',
      '_fbp=fb.1.1700000000000.123',
      `_twclid=${encodeURIComponent(JSON.stringify({ twclid: 'tw1' }))}`,
      'li_fat_id=li1',
      'ttclid=E.C.P.tt1',
      '_ttp=ttp1',
    ].join('; ');
    assert.deepEqual(hook(useAdIds)(), {
      fbc: 'fb.1.1700000000000.abc',
      fbp: 'fb.1.1700000000000.123',
      twclid: 'tw1',
      li_fat_id: 'li1',
      ttclid: 'E.C.P.tt1',
      ttp: 'ttp1',
    });
  });

  it('carries none after a refusal', () => {
    cookies = 'pq_consent=v=4&marketing=0&analytics=0; _fbc=fb.1.1.abc';
    assert.deepEqual(hook(useAdIds)(), {});
  });
});

describe('the sign-up form', () => {
  it("sends the server the answer and the ids, and the pixels the server's event id with the email", () => {
    const register = read('../auth/register.tsx');
    assert.match(
      register,
      /ads_consent: adsConsentValue\(\),\s*\.\.\.readClickIdsFromUrl\(\),/,
    );
    assert.match(register, /attribution: \{[\s\S]*?\.\.\.adIds\(\),\s*\},/);
    assert.match(
      register,
      /const \{ track \} = await response\.json\(\)[\s\S]*?pixelEvent\(TrackEnum\.CompleteRegistration, undefined, track, \{\s*email: data\.email,\s*\}\);/,
    );
  });

  it('and so do the checkouts', () => {
    for (const file of [
      '../billing/first.billing.component.tsx',
      '../billing/main.billing.component.tsx',
      '../billing/credits.packs.tsx',
    ]) {
      assert.match(
        read(file),
        /\.\.\.adIds\(\),\s*ads_consent: adsConsentValue\(\),/,
        file,
      );
    }
  });
});

describe('the signed-in person, as the server sends them', () => {
  it('is SHA-256 of the trimmed, lowercased account id and email', async () => {
    const sha = (value: string) =>
      createHash('sha256').update(value).digest('hex');
    assert.equal(
      await track.hashLikeServer(' 3F2504E0-4F89-11D3-9A0C-0305E82C3301 '),
      sha('3f2504e0-4f89-11d3-9a0c-0305e82c3301'),
    );
    assert.equal(
      await track.hashLikeServer(' Jane.Doe@Example.com '),
      sha('jane.doe@example.com'),
    );
    assert.equal(await track.hashLikeServer(''), '');
  });

  it('goes to Meta and TikTok from the signed-in app, then a sign-up event that was waiting', () => {
    const code = read(
      '../../../../../libraries/react-shared-libraries/src/helpers/use.track.tsx',
    );
    assert.match(
      code,
      /Promise\.all\(\[hashLikeServer\(userId\), hashLikeServer\(email\)\]\)[\s\S]*?matchFacebookUser\(facebookPixel, user, externalId\);[\s\S]*?identifyTikTokUser\(tiktokPixel, \{\s*email: hashedEmail,\s*external_id: externalId,\s*\}\);[\s\S]*?const signup = takeSignupEvent\(\);[\s\S]*?pixelEvent\(TrackEnum\.CompleteRegistration, undefined, signup, user\);/,
    );
    assert.match(
      read('../new-layout/layout.component.tsx'),
      /<TrialTracker \/>\s*<PixelsUserData \/>/,
    );
  });
});

describe('a sign-up whose page is left at once', () => {
  it('keeps the event id of the server for the next page', () => {
    track.rememberSignupEvent('visitor1-ev7');
    assert.equal(session.get('pq-signup-event'), 'visitor1-ev7');
    track.rememberSignupEvent(undefined);
    track.rememberSignupEvent({});
    assert.equal(session.get('pq-signup-event'), 'visitor1-ev7');
  });

  it('Google, Apple and the emailed code say the answer and keep the id', () => {
    const register = read('../auth/register.tsx');
    assert.match(
      register,
      /code,\s*state,[\s\S]*?ads_consent: adsConsentValue\(\),\s*\}\),/,
    );
    assert.match(
      register,
      /const body = await res\.json\(\);[\s\S]*?rememberSignupEvent\(body\.track\);/,
    );
    assert.match(
      register,
      /if \(response\.headers\.get\('activate'\) !== 'true'\) \{\s*rememberSignupEvent\(track\);/,
    );
    const otp = read('../auth/otp-email-step.tsx');
    assert.match(
      otp,
      /JSON\.stringify\(\{ email, code, ads_consent: adsConsentValue\(\) \}\)/,
    );
    assert.match(otp, /if \(res\.status === 200\) \{\s*rememberSignupEvent\(/);
  });

  it('linking a Google or GitHub account in Settings says the answer too', () => {
    // the same route as the sign-in, which reads the visitor with a yes
    const account = read('../settings/user.account.component.tsx');
    assert.match(
      account,
      /fetch\(`\/auth\/oauth\/\$\{provider\}\/exists`[\s\S]*?JSON\.stringify\(\{ code, state, ads_consent: adsConsentValue\(\) \}\)/,
    );
  });
});
