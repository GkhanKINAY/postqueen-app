import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VariableContextComponent } from '@gitroom/react/helpers/variable.context';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';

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
(globalThis as any).document = {
  ...listeners,
  get cookie() {
    return cookies;
  },
  set cookie(_value: string) {},
};

let usePixelEvent: typeof import('@gitroom/react/helpers/use.track').usePixelEvent;
let useAdIds: typeof import('@gitroom/react/helpers/use.track').useAdIds;
before(async () => {
  ({ usePixelEvent, useAdIds } =
    await import('@gitroom/react/helpers/use.track'));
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

    // Meta: the person's details first (Advanced Matching, which the pixel
    // hashes), then the event
    assert.deepEqual(calls.fbq, [
      ['init', '111', { em: 'jane@example.com', external_id: 'user-1' }],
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
  });

  it('identifies the person to TikTok right before, in plain text the pixel hashes', () => {
    hook(usePixelEvent)(TrackEnum.CompleteRegistration, undefined, 'ev1', {
      email: 'Jane@Example.com',
      id: 'user-1',
    });
    assert.deepEqual(calls.identify, [
      [{ email: 'jane@example.com', phone_number: '', external_id: 'user-1' }],
    ]);
    assert.deepEqual(calls.ttq, [
      ['CompleteRegistration', {}, { event_id: 'ev1' }],
    ]);
  });

  it("gives Meta's pixel the person's details once a page: fbevents.js takes them only while it has none", () => {
    // the first test of this file gave them already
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
