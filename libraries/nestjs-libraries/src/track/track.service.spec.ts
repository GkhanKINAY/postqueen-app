import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { TrackService } from './track.service.ts';
import { PixelProviderManager } from './pixel.provider.manager.ts';
import { FacebookPixelProvider } from './providers/facebook.pixel.provider.ts';
import './providers/x.pixel.provider.ts';
import './providers/linkedin.pixel.provider.ts';
import './providers/tiktok.pixel.provider.ts';
import { TrackEnum } from '../user/track.enum.ts';

const realFetch = globalThis.fetch;
const realWarn = Logger.warn;
const env = { ...process.env };
let sent: { url: string; headers: any; body: any }[];
let warned: string[];
let alerted: [string, number, string][];
let answer: () => Response;

// The request sent to this host, matched on the whole host name
const sentTo = (host: string) =>
  sent.find((s) => new URL(s.url).hostname === host)!;

// The providers as Nest builds them, without the container, and an alerts
// channel that records what it is told
const service = () =>
  new TrackService(
    new PixelProviderManager({ get: (target: any) => new target() } as any),
    {
      alertOnce: async (key: string, seconds: number, text: string) => {
        alerted.push([key, seconds, text]);
        return true;
      },
    } as any
  );

const PIXEL_ENV = [
  'FACEBOOK_PIXEL_ACCESS_TOKEN',
  'NEXT_PUBLIC_FACEBOOK_PIXEL',
  'X_PIXEL_ACCESS_TOKEN',
  'NEXT_PUBLIC_X_PIXEL',
  'NEXT_PUBLIC_X_PIXEL_EVENTS',
  'LINKEDIN_PIXEL_ACCESS_TOKEN',
  'NEXT_PUBLIC_LINKEDIN_PIXEL',
  'LINKEDIN_PIXEL_API_EVENTS',
  'FACEBOOK_PIXEL_TEST_EVENT_CODE',
  'TIKTOK_PIXEL_ID',
  'TIKTOK_PIXEL_ACCESS_TOKEN',
  'TIKTOK_PIXEL_TEST_EVENT_CODE',
];

beforeEach(() => {
  sent = [];
  warned = [];
  alerted = [];
  for (const key of PIXEL_ENV) {
    delete process.env[key];
  }
  process.env.FRONTEND_URL = 'https://app.example.com';
  answer = () => new Response('{}', { status: 200 });
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent.push({
      url,
      headers: init.headers,
      body: JSON.parse(String(init.body)),
    });
    return answer();
  }) as typeof fetch;
  Logger.warn = ((message: string) => {
    warned.push(String(message));
  }) as any;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  Logger.warn = realWarn;
  process.env = { ...env };
});

const meta = () => {
  process.env.FACEBOOK_PIXEL_ACCESS_TOKEN = 'token';
  process.env.NEXT_PUBLIC_FACEBOOK_PIXEL = '123';
};
const x = () => {
  process.env.X_PIXEL_ACCESS_TOKEN = 'x-token';
  process.env.NEXT_PUBLIC_X_PIXEL = 'px1';
  process.env.NEXT_PUBLIC_X_PIXEL_EVENTS =
    'CompleteRegistration:o1, StartTrial:tw-px1-o2,Purchase:o3,InitiateCheckout:o4';
};

const linkedin = () => {
  process.env.LINKEDIN_PIXEL_ACCESS_TOKEN = 'li-token';
  process.env.NEXT_PUBLIC_LINKEDIN_PIXEL = '777';
  process.env.LINKEDIN_PIXEL_API_EVENTS =
    'CompleteRegistration:11,InitiateCheckout:12,StartTrial:13,Purchase:14,Subscribe:15';
};

const tiktok = () => {
  process.env.TIKTOK_PIXEL_ACCESS_TOKEN = 'tt-token';
  process.env.TIKTOK_PIXEL_ID = 'TT123';
};

const user = {
  id: 'u1',
  email: ' A@B.co ',
  ip: '203.0.113.1',
  agent: 'UA',
} as any;
// trimmed and lowercased before hashing, as every platform asks
const HASHED = createHash('sha256').update('a@b.co').digest('hex');

// SHA-256 test vectors, worked out apart from the code (printf '%s' value |
// shasum -a 256), for what each normalized value must hash to
const SHA256 = {
  'a@b.co': '80305c9bb1bb2480e03894350e0a8a366dcbdeb302e69e0817aa0743abd77054',
  u1: 'bb82030dbc2bcaba32a90bf2e207a84a856fc5f033b77c480836ab6f77f40f19',
  // the example Meta's documentation gives for fn
  john: '96d9632f363564cc3032521409cf22a852f2032eec099ed5967c0d000cec607a',
  gökhan: 'a625a0c6217921cc57613cc5985185951d98fa62efdfdc114a7d6f5b7e381b89',
  obriensmith:
    '16765783f9c8c8a3accf27f1abb877688cb5904c21a4a7afb5f125bcfcb246ba',
  sanfrancisco:
    '1a6bd4d9d79dc0a79b53795c70d3349fa9e38968a3fbefbfe8783efb1d2b6aac',
  stjohns: '2019e98e51ffecdc3bfa8879524f5c7b8553b94a8bbb0d5fad3649f627dc0dba',
  ca: '6959097001d10501ac7d54c0bdb8db61420f658f2922cc26e46d536119a31126',
  '94035': '1794327a4d443904421f5ca1f3d72d0a62ba2f0770d80755ec2220fc0efb052e',
  sw1a1aa: '830e1d4b9838bab1f5c2acdb23e0b502ff13a9832c4632e8d67a1d43d3b7f614',
  '10115': 'ac7bb74de6884ffce919c15fef4193749d4588026c643973946713ac46da540d',
  us: '79adb2a2fce5c6ba215fe5f27f532d4e7edbac4b6a5e09e1ef3a08084a904621',
  gb: '0b407281768f0e833afef47ed464b6571d01ca4d53c12ce5c51d1462f4ad6677',
  // Meta's own UK example
  m11ae: '1dc694c2070e697769fb959b50671d76cafd430d8ca191fbdd0affcaea344ac5',
  bayern: '52b07f18c831ba4b08ba0b8bc84c6e023a825dfd385d20d8dcbf410d11c546e7',
  // composed î (U+00EE)
  îledefrance:
    '7f2f97f2a36f4cae0d099b382c08f83ec00532733befa7a2831942ab70360a48',
  on: 'b8d31e852725afb1e26d53bab6095b2bff1749c9275be13ed1c05a56ed31ec09',
  nsw: 'd3ef3c33db1fb92a87bc9b67e495a01e181a1c47c22e3aa32158e4500eeab448',
};

describe('ads pixels with no id set', () => {
  it('are all off, and nothing is sent for any event', async () => {
    const track = service();
    assert.equal(track.isEnabled(), false);
    for (const event of [
      TrackEnum.CompleteRegistration,
      TrackEnum.StartTrial,
      TrackEnum.Purchase,
    ]) {
      await track.track({
        eventId: 'e1',
        event,
        ip: '203.0.113.1',
        userAgent: 'UA',
        user,
        value: 49,
        identifiers: { fbc: 'abc', twclid: 'tw', li_fat_id: 'li' },
      });
    }
    assert.equal(sent.length, 0);
  });

  it('need the token and the id together', async () => {
    process.env.NEXT_PUBLIC_FACEBOOK_PIXEL = '123';
    process.env.NEXT_PUBLIC_X_PIXEL = 'px1';
    process.env.NEXT_PUBLIC_X_PIXEL_EVENTS = 'Purchase:o3';
    process.env.NEXT_PUBLIC_LINKEDIN_PIXEL = '777';
    process.env.LINKEDIN_PIXEL_API_EVENTS = 'Purchase:14';
    assert.equal(service().isEnabled(), false);
    await service().track({
      eventId: 'e1',
      event: TrackEnum.Purchase,
      user,
      identifiers: {},
    });
    assert.equal(sent.length, 0);
  });
});

describe('the /t allow-list', () => {
  it('takes only the events a browser sees, on every platform', async () => {
    meta();
    x();
    linkedin();
    const track = service();
    // a sale comes from the Stripe webhooks and a sign-up from the account's
    // creation, never from a browser
    for (const event of [
      TrackEnum.CompleteRegistration,
      TrackEnum.StartTrial,
      TrackEnum.Purchase,
    ]) {
      // a browser sends the number, or the number as a string
      for (const tt of [event, String(event)]) {
        await track.trackBrowserEvent({
          eventId: 'e1',
          event: tt as any,
          ip: '203.0.113.1',
          userAgent: 'UA',
          value: 999,
          user,
          identifiers: { twclid: 'tw', li_fat_id: 'li' },
        });
      }
    }
    assert.equal(sent.length, 0);

    await track.trackBrowserEvent({
      eventId: 'e2',
      event: String(TrackEnum.InitiateCheckout) as any,
      ip: '203.0.113.1',
      userAgent: 'UA',
      identifiers: { twclid: 'tw', li_fat_id: 'li' },
    });
    assert.deepEqual(sent.map((s) => new URL(s.url).hostname).sort(), [
      'ads-api.x.com',
      'api.linkedin.com',
      'graph.facebook.com',
    ]);
    const toMeta = sentTo('graph.facebook.com');
    assert.equal(toMeta.body.data[0].event_name, 'InitiateCheckout');
  });

  it('keeps an event whose value or currency a browser sent badly', async () => {
    meta();
    x();
    await service().trackBrowserEvent({
      eventId: 'e1',
      event: TrackEnum.InitiateCheckout,
      ip: '203.0.113.1',
      userAgent: 'UA',
      value: '49' as any,
      currency: { evil: true } as any,
      identifiers: { twclid: 'tw' },
    });
    assert.equal(sent.length, 2);
    const toMeta = sentTo('graph.facebook.com');
    assert.deepEqual(toMeta.body.data[0].custom_data, {
      value: 49,
      currency: 'USD',
    });
    const toX = sentTo('ads-api.x.com');
    assert.equal(toX.body.conversions[0].price_currency, 'USD');
    // neither platform threw on the currency
    assert.ok(!warned.some((w) => /could not send/.test(w)));
  });

  it('drops a value or a currency out of bounds, and sends the event', async () => {
    meta();
    const checkout = (value: unknown, currency: unknown) =>
      service().trackBrowserEvent({
        eventId: 'e1',
        event: TrackEnum.InitiateCheckout,
        ip: '203.0.113.1',
        userAgent: 'UA',
        value: value as any,
        currency: currency as any,
        identifiers: {},
      });
    const customData = () => sent.pop()!.body.data[0].custom_data;

    await checkout(49, 'eur');
    assert.deepEqual(customData(), { value: 49, currency: 'EUR' });
    await checkout(100000, 'USD');
    assert.deepEqual(customData(), { value: 100000, currency: 'USD' });
    for (const value of [-1, 100001, Infinity, NaN, 'abc', {}, [5, 6]]) {
      await checkout(value, 'USD');
      assert.equal(customData(), undefined, String(value));
    }
    for (const currency of ['US', 'USDT', 'u$d', '', 978, null]) {
      await checkout(49, currency);
      // the default currency instead
      assert.deepEqual(customData(), { value: 49, currency: 'USD' }, String(currency));
    }
  });

  it('sends nothing for an event the app does not know', async () => {
    meta();
    x();
    await service().trackBrowserEvent({
      eventId: 'e1',
      event: undefined as any,
      ip: '203.0.113.1',
      userAgent: 'UA',
      identifiers: {},
    });
    await service().track({
      eventId: 'e1',
      event: 42 as any,
      ip: '203.0.113.1',
      userAgent: 'UA',
      identifiers: {},
    });
    assert.equal(sent.length, 0);
  });
});

describe('the Meta Conversions API', () => {
  it('sends one event with hashed email and the click ids', async () => {
    meta();
    await service().track({
      eventId: 'e1',
      event: TrackEnum.Purchase,
      user,
      value: 49,
      currency: 'usd',
      identifiers: { fbc: 'abc', fbp: 'fb.1.2.def' },
    });

    assert.equal(sent.length, 1);
    assert.match(
      sent[0].url,
      /^https:\/\/graph\.facebook\.com\/v[\d.]+\/123\/events$/
    );
    const [event] = sent[0].body.data;
    assert.equal(event.event_name, 'Purchase');
    assert.equal(event.event_id, 'e1');
    assert.equal(event.user_data.client_ip_address, '203.0.113.1');
    assert.equal(event.user_data.client_user_agent, 'UA');
    assert.deepEqual(event.user_data.em, [HASHED]);
    assert.match(event.user_data.fbc, /^fb\.1\.\d+\.abc$/);
    assert.equal(event.user_data.fbp, 'fb.1.2.def');
    assert.deepEqual(event.custom_data, { value: 49, currency: 'USD' });
  });

  it('never throws, and logs Meta codes, not its message', async () => {
    meta();
    answer = () =>
      new Response(
        JSON.stringify({
          error: { message: 'Invalid em for a@b.co', code: 100, fbtrace_id: 't1' },
        }),
        { status: 400 }
      );
    await assert.doesNotReject(
      service().track({
        eventId: 'e1',
        event: TrackEnum.Purchase,
        ip: '1.1.1.1',
        userAgent: 'UA',
        identifiers: {},
      })
    );
    assert.equal(warned.length, 1);
    assert.match(warned[0], /Meta refused Purchase: 400/);
    assert.match(warned[0], /"code":100/);
    assert.doesNotMatch(warned[0], /a@b\.co|Invalid em/);

    globalThis.fetch = (async () => {
      throw new Error('network down');
    }) as typeof fetch;
    await assert.doesNotReject(
      service().track({
        eventId: 'e1',
        event: TrackEnum.Purchase,
        ip: '1.1.1.1',
        userAgent: 'UA',
        identifiers: {},
      })
    );
  });
});

describe('the X Conversions API', () => {
  it('sends the conversion X matches, with its token in the header', async () => {
    x();
    await service().track({
      eventId: 'e1',
      event: TrackEnum.StartTrial,
      ip: '::ffff:203.0.113.9',
      userAgent: 'UA',
      user,
      value: 49,
      currency: 'eur',
      identifiers: { twclid: 'tw1', fbc: 'not-for-x' },
    });

    assert.equal(sent.length, 1);
    assert.equal(
      sent[0].url,
      'https://ads-api.x.com/12/measurement/conversions/px1'
    );
    assert.equal(sent[0].headers['X-Pixel-Token'], 'x-token');
    const [conversion] = sent[0].body.conversions;
    // the env can hold the code Events Manager shows or the bare id
    assert.equal(conversion.event_id, 'tw-px1-o2');
    assert.equal(conversion.conversion_id, 'e1');
    assert.deepEqual(conversion.identifiers, [
      { twclid: 'tw1' },
      { hashed_email: HASHED },
      { ip_address: '203.0.113.9', user_agent: 'UA' },
    ]);
    assert.equal(conversion.value, '49.00');
    assert.equal(conversion.price_currency, 'EUR');
    assert.doesNotMatch(JSON.stringify(sent[0].body), /a@b\.co|not-for-x/i);
  });

  it('skips an event that is not mapped, and one it has nothing to match', async () => {
    x();
    process.env.NEXT_PUBLIC_X_PIXEL_EVENTS = 'Purchase:o3';
    await service().track({
      eventId: 'e1',
      event: TrackEnum.CompleteRegistration,
      ip: '203.0.113.9',
      userAgent: 'UA',
      user,
      identifiers: { twclid: 'tw1' },
    });
    // an IPv6 address alone is not sent, and there is no click or email
    await service().track({
      eventId: 'e1',
      event: TrackEnum.Purchase,
      ip: '2001:db8::1',
      userAgent: 'UA',
      identifiers: {},
    });
    assert.equal(sent.length, 0);
  });

  it('logs X codes and the debug id, never its answer', async () => {
    x();
    answer = () =>
      new Response(
        JSON.stringify({
          errors: [{ code: 'INVALID_PARAMETER', message: 'bad twclid tw1' }],
        }),
        { status: 400 }
      );
    await service().track({
      eventId: 'e1',
      event: TrackEnum.Purchase,
      user,
      identifiers: { twclid: 'tw1' },
    });
    answer = () =>
      new Response(
        JSON.stringify({
          request: { params: { email: 'a@b.co' } },
          data: { conversions_processed: 0, debug_id: 'dbg1' },
        }),
        { status: 200 }
      );
    await service().track({
      eventId: 'e1',
      event: TrackEnum.Purchase,
      user,
      identifiers: { twclid: 'tw1' },
    });

    assert.equal(warned.length, 2);
    assert.match(warned[0], /X refused Purchase: 400 \["INVALID_PARAMETER"\]/);
    assert.match(warned[1], /X did not process Purchase: debug_id dbg1/);
    assert.doesNotMatch(warned.join('\n'), /tw1|a@b\.co|x-token/);
  });
});

describe('the LinkedIn Conversions API', () => {
  it('sends the conversion with the hashed email and the ad click', async () => {
    linkedin();
    await service().track({
      eventId: 'visitor1',
      event: TrackEnum.Purchase,
      ip: '203.0.113.9',
      userAgent: 'UA',
      user,
      value: 49,
      currency: 'usd',
      identifiers: { li_fat_id: 'li1', twclid: 'not-for-linkedin' },
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://api.linkedin.com/rest/conversionEvents');
    assert.equal(sent[0].headers.Authorization, 'Bearer li-token');
    assert.match(sent[0].headers['LinkedIn-Version'], /^\d{6}$/);
    assert.equal(sent[0].headers['X-Restli-Protocol-Version'], '2.0.0');
    const body = sent[0].body;
    assert.equal(body.conversion, 'urn:lla:llaPartnerConversion:14');
    // the visitor id is shared by all their events, the type tells them apart
    assert.equal(body.eventId, 'visitor1-Purchase');
    assert.deepEqual(body.user, {
      userIds: [
        { idType: 'SHA256_EMAIL', idValue: HASHED },
        { idType: 'LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID', idValue: 'li1' },
        // in plain text, LinkedIn hashes it with its own salt
        { idType: 'PLAINTEXT_IP_ADDRESS', idValue: '203.0.113.9' },
      ],
    });
    assert.deepEqual(body.conversionValue, { currencyCode: 'USD', amount: '49.00' });
    // no user agent or other platform's ids go to LinkedIn
    assert.doesNotMatch(JSON.stringify(body), /UA|not-for-linkedin|a@b\.co/i);
  });

  it('adds the person only with both names, and the company and country with them', async () => {
    linkedin();
    const at = Math.floor(Date.now() / 1000) - 120;
    const subscribe = (customer: Record<string, string>) =>
      service().track({
        eventId: 'in_1',
        event: TrackEnum.Subscribe,
        ip: '2001:db8::1',
        user,
        eventTime: at,
        customer,
        identifiers: {},
      });

    await subscribe({
      firstName: ' John ',
      lastName: 'Smith',
      company: 'Acme',
      country: 'gb',
    });
    await subscribe({ firstName: 'John', company: 'Acme', country: 'GB' });

    assert.deepEqual(sent[0].body, {
      conversion: 'urn:lla:llaPartnerConversion:15',
      conversionHappenedAt: at * 1000,
      eventId: 'in_1-Subscribe',
      user: {
        // an IPv6 address is not sent
        userIds: [{ idType: 'SHA256_EMAIL', idValue: HASHED }],
        userInfo: {
          firstName: 'John',
          lastName: 'Smith',
          companyName: 'Acme',
          countryCode: 'GB',
        },
      },
    });
    assert.equal('userInfo' in sent[1].body.user, false);
  });

  it('skips an unmapped event and one with no email, ad click or IPv4', async () => {
    linkedin();
    process.env.LINKEDIN_PIXEL_API_EVENTS = 'Purchase:14';
    await service().track({
      eventId: 'v1',
      event: TrackEnum.StartTrial,
      user,
      identifiers: { li_fat_id: 'li1' },
    });
    await service().track({
      eventId: 'v1',
      event: TrackEnum.Purchase,
      ip: '2001:db8::1',
      userAgent: 'UA',
      identifiers: {},
    });
    assert.equal(sent.length, 0);
  });

  it('logs LinkedIn codes, never its message', async () => {
    linkedin();
    answer = () =>
      new Response(
        JSON.stringify({
          status: 422,
          code: 'UNPROCESSABLE_ENTITY',
          serviceErrorCode: 100,
          message: 'idValue li1 for a@b.co is invalid',
        }),
        { status: 422 }
      );
    await service().track({
      eventId: 'v1',
      event: TrackEnum.Purchase,
      user,
      identifiers: { li_fat_id: 'li1' },
    });
    assert.equal(warned.length, 1);
    assert.match(warned[0], /LinkedIn refused Purchase: 422/);
    assert.match(warned[0], /UNPROCESSABLE_ENTITY/);
    assert.doesNotMatch(warned[0], /li1|a@b\.co|li-token/);
  });
});

describe('the hashed match keys', () => {
  // The normalizers every provider shares, read from one of them
  const keys = new FacebookPixelProvider() as any;

  it('hash an email and an account id trimmed and lowercased', () => {
    assert.equal(keys.hashValue(' A@B.co '), SHA256['a@b.co']);
    assert.equal(keys.hashValue('U1'), SHA256.u1);
  });

  it('hash a name or a city composed, lowercased, letters and digits only', () => {
    assert.equal(keys.hashText('John'), SHA256.john);
    // decomposed ö (o + U+0308) is composed first
    assert.equal(keys.hashText('  Gökhan '), SHA256['gökhan']);
    assert.equal(keys.hashText('GÖKHAN'), SHA256['gökhan']);
    assert.equal(keys.hashText("O'Brien-Smith"), SHA256.obriensmith);
    assert.equal(keys.hashText('San Francisco'), SHA256.sanfrancisco);
    assert.equal(keys.hashText("St. John's"), SHA256.stjohns);
    for (const empty of [' .,-! ', '', null, undefined]) {
      assert.equal(keys.hashText(empty), undefined, String(empty));
    }
  });

  it('hash a US state only as its two letter code', () => {
    assert.equal(keys.hashState('CA', 'US'), SHA256.ca);
    assert.equal(keys.hashState(' ca ', 'us'), SHA256.ca);
    for (const name of ['California', 'C1', 'C', '', null]) {
      assert.equal(keys.hashState(name, 'US'), undefined, String(name));
    }
  });

  it('hash a state outside the US lowercased, without punctuation, special characters or spaces', () => {
    assert.equal(keys.hashState('Bayern', 'DE'), SHA256.bayern);
    // decomposed î (i + U+0302) is composed first
    assert.equal(keys.hashState('I\u0302le-de-France', 'FR'), SHA256['îledefrance']);
    assert.equal(keys.hashState('ON', 'CA'), SHA256.on);
    // no country: a code or a name, normalized the same way
    assert.equal(keys.hashState('NSW'), SHA256.nsw);
    assert.equal(keys.hashState(' - ', 'DE'), undefined);
  });

  it('hash a postal code without spaces or dashes, a US one by its first five digits', () => {
    assert.equal(keys.hashPostalCode('94035-1234', 'US'), SHA256['94035']);
    assert.equal(keys.hashPostalCode('94035', 'us'), SHA256['94035']);
    assert.equal(keys.hashPostalCode('SW1A 1AA', 'GB'), SHA256.sw1a1aa);
    // the format of Meta's example for the UK ("m11ae")
    assert.equal(keys.hashPostalCode('M1 1AE', 'GB'), SHA256.m11ae);
    assert.equal(keys.hashPostalCode('10115', 'DE'), SHA256['10115']);
    assert.equal(keys.hashPostalCode(' - ', 'US'), undefined);
    assert.equal(keys.hashPostalCode(null, 'US'), undefined);
  });

  it('hash a country as its two letter code', () => {
    assert.equal(keys.hashCountry('US'), SHA256.us);
    assert.equal(keys.hashCountry(' gb '), SHA256.gb);
    for (const name of ['USA', 'United States', '', null]) {
      assert.equal(keys.hashCountry(name), undefined, String(name));
    }
  });
});

describe('the Meta match keys and custom data', () => {
  it('sends every key it has, hashed as Meta asks, and the ids as they are', async () => {
    meta();
    const at = Math.floor(Date.now() / 1000) - 60;
    await service().track({
      eventId: 'in_1',
      event: TrackEnum.Subscribe,
      ip: '203.0.113.1',
      userAgent: 'UA',
      user,
      value: 49,
      currency: 'usd',
      eventTime: at,
      customer: {
        firstName: 'John',
        lastName: "O'Brien-Smith",
        city: 'San Francisco',
        state: 'CA',
        postalCode: '94035-1234',
        country: 'US',
        company: 'Acme',
      },
      subscriptionId: 'sub_1',
      contentId: 'PRO',
      orderId: 'in_1',
      identifiers: { fbc: 'fb.1.1.abc', fbp: 'fb.1.2.def', twclid: 'not-for-meta' },
    });

    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0].body, {
      access_token: 'token',
      data: [
        {
          event_name: 'Subscribe',
          event_time: at,
          event_id: 'in_1',
          event_source_url: 'https://app.example.com',
          action_source: 'website',
          user_data: {
            client_user_agent: 'UA',
            client_ip_address: '203.0.113.1',
            em: [SHA256['a@b.co']],
            external_id: [SHA256.u1],
            fn: [SHA256.john],
            ln: [SHA256.obriensmith],
            ct: [SHA256.sanfrancisco],
            st: [SHA256.ca],
            zp: [SHA256['94035']],
            country: [SHA256.us],
            fbc: 'fb.1.1.abc',
            fbp: 'fb.1.2.def',
            subscription_id: 'sub_1',
          },
          custom_data: {
            value: 49,
            currency: 'USD',
            content_ids: ['PRO'],
            content_type: 'product',
            order_id: 'in_1',
          },
        },
      ],
    });
  });

  it('leaves out a key it has nothing for, and a US state that is not a code', async () => {
    meta();
    await service().track({
      eventId: 'v1-abc',
      event: TrackEnum.InitiateCheckout,
      ip: '203.0.113.1',
      userAgent: 'UA',
      customer: { state: 'California', city: ' ', country: 'US' },
      identifiers: {},
    });
    assert.deepEqual(sent[0].body.data[0].user_data, {
      client_user_agent: 'UA',
      client_ip_address: '203.0.113.1',
      country: [SHA256.us],
    });
    assert.equal('custom_data' in sent[0].body.data[0], false);
  });

  it('sends the test event code while one is set', async () => {
    meta();
    const send = () =>
      service().track({
        eventId: 'e1',
        event: TrackEnum.Purchase,
        user,
        identifiers: {},
      });
    await send();
    process.env.FACEBOOK_PIXEL_TEST_EVENT_CODE = 'TEST123';
    await send();
    assert.equal('test_event_code' in sent[0].body, false);
    assert.equal(sent[1].body.test_event_code, 'TEST123');
  });

  it('dates an event by when it happened, while Meta still takes that', async () => {
    meta();
    x();
    const now = Math.floor(Date.now() / 1000);
    const at = now - 6 * 24 * 60 * 60;
    for (const eventTime of [at, now - 8 * 24 * 60 * 60, now + 3600]) {
      await service().track({
        eventId: 'e1',
        event: TrackEnum.StartTrial,
        user,
        eventTime,
        identifiers: { twclid: 'tw1' },
      });
    }
    const toMeta = sent.filter((s) => s.url.includes('graph.facebook.com'));
    const toX = sent.filter((s) => s.url.includes('ads-api.x.com'));
    assert.equal(toMeta[0].body.data[0].event_time, at);
    assert.equal(toX[0].body.conversions[0].conversion_time, new Date(at * 1000).toISOString());
    // older than seven days, or ahead of the clock: now
    for (const late of [toMeta[1], toMeta[2]]) {
      assert.ok(Math.abs(late.body.data[0].event_time - now) <= 2);
    }
  });
});

describe('the TikTok Events API', () => {
  it('sends the web event with the hashed email and account id, and the ids as they are', async () => {
    tiktok();
    const at = Math.floor(Date.now() / 1000) - 30;
    await service().track({
      eventId: 'cs_1',
      event: TrackEnum.Purchase,
      ip: '203.0.113.1',
      userAgent: 'UA',
      user,
      value: 60,
      currency: 'eur',
      eventTime: at,
      contentId: 'credits_500',
      orderId: 'in_9',
      identifiers: { ttclid: 'ttc1', ttp: 'ttp1', fbc: 'not-for-tiktok' },
    });

    assert.equal(sent.length, 1);
    assert.equal(sent[0].url, 'https://business-api.tiktok.com/open_api/v1.3/event/track/');
    assert.equal(sent[0].headers['Access-Token'], 'tt-token');
    assert.deepEqual(sent[0].body, {
      event_source: 'web',
      event_source_id: 'TT123',
      data: [
        {
          event: 'Purchase',
          event_time: at,
          event_id: 'cs_1',
          user: {
            email: SHA256['a@b.co'],
            external_id: SHA256.u1,
            ttclid: 'ttc1',
            ttp: 'ttp1',
            ip: '203.0.113.1',
            user_agent: 'UA',
          },
          page: { url: 'https://app.example.com' },
          // as TikTok's own server tag builds them: the content type on the
          // content, and no order id
          properties: {
            value: 60,
            currency: 'EUR',
            contents: [
              {
                content_id: 'credits_500',
                content_type: 'product',
                quantity: 1,
                price: 60,
              },
            ],
          },
        },
      ],
    });
  });

  it('sends every event under its own name, and the test event code while one is set', async () => {
    tiktok();
    process.env.TIKTOK_PIXEL_TEST_EVENT_CODE = 'TEST9';
    for (const event of [
      TrackEnum.CompleteRegistration,
      TrackEnum.InitiateCheckout,
      TrackEnum.StartTrial,
      TrackEnum.Subscribe,
    ]) {
      await service().track({ eventId: 'e1', event, user, identifiers: {} });
    }
    assert.deepEqual(
      sent.map((s) => s.body.data[0].event),
      ['CompleteRegistration', 'InitiateCheckout', 'StartTrial', 'Subscribe']
    );
    assert.ok(sent.every((s) => s.body.test_event_code === 'TEST9'));
  });

  it("reads TikTok's answer, which refuses under a 200, and logs only its code", async () => {
    tiktok();
    answer = () =>
      new Response(
        JSON.stringify({ code: 40002, message: 'bad email a@b.co', request_id: 'r1' }),
        { status: 200 }
      );
    await service().track({ eventId: 'e1', event: TrackEnum.Purchase, user, identifiers: {} });
    assert.equal(sent.length, 1);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /TikTok refused Purchase: \{"code":40002,"request_id":"r1"\}/);
    assert.doesNotMatch(warned[0], /a@b\.co|bad email|tt-token/);
    assert.deepEqual(alerted, []);

    // a token TikTok no longer takes
    answer = () =>
      new Response(JSON.stringify({ code: 40105, message: 'token' }), { status: 200 });
    await service().track({ eventId: 'e1', event: TrackEnum.Purchase, user, identifiers: {} });
    assert.deepEqual(
      alerted.map(([key, seconds]) => [key, seconds]),
      [['pixel-auth-tiktok', 86400]]
    );
  });

  it('is off without the pixel id and the token together', async () => {
    process.env.TIKTOK_PIXEL_ID = 'TT123';
    assert.equal(service().isEnabled(), false);
    await service().track({ eventId: 'e1', event: TrackEnum.Purchase, user, identifiers: {} });
    assert.equal(sent.length, 0);
  });
});

describe('an event a platform could not take', () => {
  it('is tried once more after an outage, with the same event id', async () => {
    meta();
    const answers = [503, 200];
    answer = () => new Response('{}', { status: answers.shift() ?? 200 });
    const eventTime = Math.floor(Date.now() / 1000) - 5;
    await service().track({
      eventId: 'e1',
      event: TrackEnum.Purchase,
      user,
      eventTime,
      identifiers: {},
    });
    assert.equal(sent.length, 2);
    // the same event, so Meta keeps one copy should the first have landed
    assert.deepEqual(sent[0].body, sent[1].body);
    assert.equal(sent[1].body.data[0].event_id, 'e1');
    assert.deepEqual(alerted, []);
  });

  it('is tried only once more when the platform does not answer', async () => {
    linkedin();
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      sent.push({ url, headers: init.headers, body: JSON.parse(String(init.body)) });
      throw new TypeError('fetch failed');
    }) as typeof fetch;
    await assert.doesNotReject(
      service().track({ eventId: 'e1', event: TrackEnum.Purchase, user, identifiers: {} })
    );
    assert.equal(sent.length, 2);
  });

  it('is not tried again when refused, and a refused token is said once a day', async () => {
    meta();
    linkedin();
    answer = () =>
      new Response(JSON.stringify({ error: { code: 100 }, status: 422 }), { status: 400 });
    await service().track({ eventId: 'e1', event: TrackEnum.Purchase, user, identifiers: {} });
    assert.equal(sent.length, 2);
    assert.deepEqual(alerted, []);

    // Meta's code 190 under a 400, LinkedIn's 401
    sent = [];
    answer = () =>
      new Response(JSON.stringify({ error: { code: 190 } }), {
        status: sent.at(-1)?.url.includes('linkedin') ? 401 : 400,
      });
    await service().track({ eventId: 'e1', event: TrackEnum.Purchase, user, identifiers: {} });
    assert.equal(sent.length, 2);
    assert.deepEqual(
      alerted.map(([key, seconds]) => [key, seconds]).sort(),
      [
        ['pixel-auth-facebook', 86400],
        ['pixel-auth-linkedin', 86400],
      ]
    );
    // the alert names the platform, never a token or the person
    assert.doesNotMatch(alerted.map(([, , text]) => text).join('\n'), /token'|li-token|a@b\.co/);
  });
});
