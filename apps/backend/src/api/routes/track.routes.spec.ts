import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';

// As in public.controller.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the controllers
// import is pointed at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

const KEYS = ['DATABASE_URL', 'STORAGE_PROVIDER', 'UPLOAD_DIRECTORY', 'FRONTEND_URL'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

let PublicController: any;
let UsersController: any;
let ThrottlerRealIpGuard: any;
let TrackService: any;
let PixelProviderManager: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  process.env.FRONTEND_URL = 'https://app.example.com';
  if (canLoad) {
    ({ PublicController } = await import('./public.controller.ts'));
    ({ UsersController } = await import('./users.controller.ts'));
    ({ ThrottlerRealIpGuard } = await import(
      '@gitroom/nestjs-libraries/throttler/throttler.provider'
    ));
    ({ TrackService } = await import(
      '@gitroom/nestjs-libraries/track/track.service'
    ));
    ({ PixelProviderManager } = await import(
      '@gitroom/nestjs-libraries/track/pixel.provider.manager'
    ));
    await import('@gitroom/nestjs-libraries/track/providers/facebook.pixel.provider');
  }
});
after(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

// A TrackService that records what the route asked of it
const fakeTrack = () => {
  const calls = { browser: [] as any[], track: [] as any[], identify: 0 };
  return {
    calls,
    service: {
      identify: () => {
        calls.identify++;
        return {
          uniqueId: 'visitor1',
          eventId: 'visitor1-event001',
          identifiers: { twclid: 'tw' },
        };
      },
      trackBrowserEvent: async (event: any) => {
        calls.browser.push(event);
      },
      track: async (event: any) => {
        calls.track.push(event);
      },
    },
  };
};
const response = () => {
  const res: any = {
    body: undefined,
    status: () => res,
    json: (body: unknown) => {
      res.body = body;
      return res;
    },
  };
  return res;
};

// Each /t route as the app calls it: [controller, call]
const routes = () => {
  const publicTrack = fakeTrack();
  const userTrack = fakeTrack();
  const publicController = new PublicController(publicTrack.service);
  const usersController = new UsersController(
    {},
    {},
    {},
    {},
    {},
    {},
    userTrack.service,
    {}
  );
  return [
    {
      name: '/public/t',
      track: publicTrack,
      call: (res: any, body: any, cookies: Record<string, string> = {}) =>
        publicController.trackEvent(res, { cookies }, '203.0.113.7', 'UA', body),
      handler: PublicController.prototype.trackEvent,
    },
    {
      name: '/user/t',
      track: userTrack,
      call: (res: any, body: any, cookies: Record<string, string> = {}) =>
        usersController.trackEvent(
          res,
          { cookies },
          { id: 'u1', email: 'a@b.co' },
          '203.0.113.7',
          'UA',
          body
        ),
      handler: UsersController.prototype.trackEvent,
    },
  ];
};

describe('the /t routes', { skip: !canLoad }, () => {
  it('hand a browser event only to the allow-list, never to track()', async () => {
    for (const route of routes()) {
      for (const tt of [4, '4', 3, 1]) {
        const res = response();
        await route.call(res, {
          tt,
          twclid: 'tw',
          additional: { value: 999, currency: 'usd' },
          ads_consent: '1',
        });
        // the event's own id, not the visitor's
        assert.deepEqual(res.body, { track: 'visitor1-event001' }, route.name);
      }
      assert.equal(route.track.calls.track.length, 0, route.name);
      assert.deepEqual(
        route.track.calls.browser.map((e) => e.event),
        [4, '4', 3, 1],
        route.name
      );
      const [first] = route.track.calls.browser;
      assert.equal(first.eventId, 'visitor1-event001');
      assert.equal(first.ip, '203.0.113.7');
      assert.deepEqual(first.identifiers, { twclid: 'tw' });
      assert.equal(first.value, 999);
      assert.equal(first.currency, 'usd');
    }
  });

  it('send nothing, set nothing and give no id without a yes to ads measurement', async () => {
    for (const route of routes()) {
      for (const [body, cookies] of [
        [{}, {}],
        [{ ads_consent: '0' }, { pq_ads_consent: '1' }],
        [{}, { pq_ads_consent: '0' }],
        [{}, { pq_consent: 'v=4&marketing=0&analytics=1' }],
        [{}, { pq_consent: 'v=1&marketing=1&analytics=1' }],
      ] as const) {
        const res = response();
        await route.call(res, { tt: 2, ...body }, { ...cookies });
        assert.deepEqual(res.body, {}, route.name);
      }
      assert.equal(route.track.calls.identify, 0, route.name);
      assert.equal(route.track.calls.browser.length, 0, route.name);
    }
  });

  it("take a yes from the app's cookie or the website's", async () => {
    for (const route of routes()) {
      for (const cookies of [
        { pq_ads_consent: '1' },
        { pq_consent: 'v=4&marketing=1&analytics=0' },
      ]) {
        const res = response();
        await route.call(res, { tt: 2 }, cookies);
        assert.deepEqual(res.body, { track: 'visitor1-event001' }, route.name);
      }
      assert.equal(route.track.calls.browser.length, 2, route.name);
    }
  });

  it("give the browser pixels the id of the event Meta got from the server", async () => {
    const env = { ...process.env };
    process.env.FACEBOOK_PIXEL_ACCESS_TOKEN = 'token';
    process.env.NEXT_PUBLIC_FACEBOOK_PIXEL = '123';
    const realFetch = globalThis.fetch;
    const sent: any[] = [];
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const track = new TrackService(
        new PixelProviderManager({ get: (target: any) => new target() }),
        { alertOnce: async () => false }
      );
      const controller = new PublicController(track);
      // without a yes, not one call reaches Meta
      const refused = Object.assign(response(), { cookie: () => refused });
      await controller.trackEvent(
        refused,
        { cookies: { track: 'visitor1' } },
        '203.0.113.7',
        'UA',
        { tt: 2 }
      );
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(sent, []);
      assert.deepEqual(refused.body, {});

      const answers: string[] = [];
      for (let i = 0; i < 2; i++) {
        const res = Object.assign(response(), { cookie: () => res });
        await controller.trackEvent(
          res,
          { cookies: { track: 'visitor1', pq_ads_consent: '1' } },
          '203.0.113.7',
          'UA',
          { tt: 2 }
        );
        answers.push(res.body.track);
      }
      // the server event is sent in the background
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(
        sent.map((body) => body.data[0].event_id),
        answers
      );
      // two checkouts of one visitor stay two events
      assert.notEqual(answers[0], answers[1]);
      assert.ok(answers.every((id) => id.startsWith('visitor1-')));
    } finally {
      globalThis.fetch = realFetch;
      process.env = env;
    }
  });

  it('are capped per client address', () => {
    for (const route of routes()) {
      const keys = Reflect.getMetadataKeys(route.handler).map(String);
      assert.ok(
        keys.some((key) => /THROTTLER:LIMIT/.test(key)),
        `${route.name}: ${keys.join(', ')}`
      );
      assert.ok(
        (Reflect.getMetadata('__guards__', route.handler) || []).includes(
          ThrottlerRealIpGuard
        ),
        route.name
      );
    }
  });
});
