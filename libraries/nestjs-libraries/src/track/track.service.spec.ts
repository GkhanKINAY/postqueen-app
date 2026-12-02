import 'reflect-metadata';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { TrackService } from './track.service.ts';
import { PixelProviderManager } from './pixel.provider.manager.ts';
import './providers/facebook.pixel.provider.ts';
import './providers/x.pixel.provider.ts';
import { TrackEnum } from '../user/track.enum.ts';

const realFetch = globalThis.fetch;
const realWarn = Logger.warn;
const env = { ...process.env };
let sent: { url: string; headers: any; body: any }[];
let warned: string[];
let answer: () => Response;

// The providers as Nest builds them, without the container
const service = () =>
  new TrackService(
    new PixelProviderManager({ get: (target: any) => new target() } as any)
  );

const PIXEL_ENV = [
  'FACEBOOK_PIXEL_ACCESS_TOKEN',
  'NEXT_PUBLIC_FACEBOOK_PIXEL',
  'X_PIXEL_ACCESS_TOKEN',
  'NEXT_PUBLIC_X_PIXEL',
  'NEXT_PUBLIC_X_PIXEL_EVENTS',
];

beforeEach(() => {
  sent = [];
  warned = [];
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

const user = {
  id: 'u1',
  email: ' A@B.co ',
  ip: '203.0.113.1',
  agent: 'UA',
} as any;
// trimmed and lowercased before hashing, as every platform asks
const HASHED = createHash('sha256').update('a@b.co').digest('hex');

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
        identifiers: { fbc: 'abc', twclid: 'tw' },
      });
    }
    assert.equal(sent.length, 0);
  });

  it('need the token and the id together', async () => {
    process.env.NEXT_PUBLIC_FACEBOOK_PIXEL = '123';
    process.env.NEXT_PUBLIC_X_PIXEL = 'px1';
    process.env.NEXT_PUBLIC_X_PIXEL_EVENTS = 'Purchase:o3';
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
    const track = service();
    for (const event of [TrackEnum.StartTrial, TrackEnum.Purchase]) {
      // a browser sends the number, or the number as a string
      for (const tt of [event, String(event)]) {
        await track.trackBrowserEvent({
          eventId: 'e1',
          event: tt as any,
          ip: '203.0.113.1',
          userAgent: 'UA',
          value: 999,
          identifiers: { twclid: 'tw' },
        });
      }
    }
    assert.equal(sent.length, 0);

    await track.trackBrowserEvent({
      eventId: 'e2',
      event: String(TrackEnum.InitiateCheckout) as any,
      ip: '203.0.113.1',
      userAgent: 'UA',
      identifiers: { twclid: 'tw' },
    });
    assert.deepEqual(sent.map((s) => new URL(s.url).hostname).sort(), [
      'ads-api.x.com',
      'graph.facebook.com',
    ]);
    const toMeta = sent.find((s) => s.url.includes('graph.facebook.com'))!;
    assert.equal(toMeta.body.data[0].event_name, 'InitiateCheckout');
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
