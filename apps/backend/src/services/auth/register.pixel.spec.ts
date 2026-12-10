import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';

// The sign-up goes to the ads platforms from the server, where the email is
// known: from the sign-up form when the web app asks for it (`trackSignup`),
// which it does only while a pixel id is set, and from Google, Apple and the
// emailed code while a platform is configured. Without either the routes
// answer and set cookies exactly as before, and a visitor who said no to ads
// measurement (`ads_consent` '0') is never identified.

const ENV = [
  'JWT_SECRET',
  'FRONTEND_URL',
  'DATABASE_URL',
  'PASSWORDLESS_LOGIN',
];
// Read on the paths that make an account; cleared so a developer's shell
// cannot close registration or reach a real newsletter list.
const CLEARED = [
  'DISABLE_REGISTRATION',
  'RESEND_CONTACTS_API_KEY',
  'BEEHIIVE_API_KEY',
  'LISTMONK_API_KEY',
  'NOT_SECURED',
];
const saved = Object.fromEntries(
  [...ENV, ...CLEARED].map((k) => [k, process.env[k]]),
);

let AuthService: any;
let AuthController: any;
let AuthChecker: any;
let TrackEnum: any;

before(async () => {
  process.env.JWT_SECRET ||= 'register-pixel-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthService } = await import('./auth.service.ts'));
  ({ AuthController } = await import('../../api/routes/auth.controller.ts'));
  ({ TrackEnum } = await import('@gitroom/nestjs-libraries/user/track.enum'));
  ({ AuthService: AuthChecker } =
    await import('@gitroom/helpers/auth/auth.service'));
  for (const k of CLEARED) {
    delete process.env[k];
  }
});

after(() => {
  for (const k of [...ENV, ...CLEARED]) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

const fakeResponse = () => {
  const res: any = {
    cookies: {} as Record<string, unknown>,
    headers: {} as Record<string, string>,
    statusCode: 200,
    body: undefined as unknown,
    cookie: (name: string, value: string) => {
      res.cookies[name] = value;
      return res;
    },
    header: (name: string, value: string) => {
      res.headers[name] = value;
      return res;
    },
    status: (code: number) => {
      res.statusCode = code;
      return res;
    },
    json: (body: unknown) => {
      res.body = body;
      return res;
    },
    type: () => res,
    send: (body: unknown) => {
      res.body = body;
      return res;
    },
  };
  return res;
};

const register = async (
  extra: Record<string, unknown>,
  cookies: Record<string, string> = {},
) => {
  const routed: unknown[][] = [];
  const identified: unknown[] = [];
  const pixel = {
    uniqueId: 'visitor1',
    eventId: 'visitor1-ev000001',
    identifiers: { twclid: 'tw1' },
  };
  const controller = new AuthController(
    {
      getOrgFromCookie: () => false,
      routeAuth: async (...args: unknown[]) => {
        routed.push(args);
        return { jwt: 'session-token', addedOrg: false };
      },
    },
    { hasProvider: () => false },
    { challenge: async () => ({ allow: true }) },
    {
      identify: (...args: unknown[]) => {
        identified.push(args);
        return pixel;
      },
    },
  );
  const res = fakeResponse();
  const req = Object.assign(Object.create(express.request), {
    headers: {
      'content-type': 'application/json',
      'content-length': '96',
    },
    cookies,
  });
  await controller.register(
    req,
    {
      email: 'member@example.com',
      password: 'correct horse battery',
      provider: 'LOCAL',
      company: 'Acme',
      ...extra,
    },
    res,
    '203.0.113.7',
    'spec',
  );
  return { res, routed, identified, pixel };
};

describe('the sign-up and the ads pixels', () => {
  it('leaves the visitor alone when the app does not ask', async () => {
    const { res, routed, identified } = await register({});
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { register: true });
    assert.deepEqual(identified, []);
    assert.deepEqual(Object.keys(res.cookies), ['auth']);
    // no visitor ids go to the account creation
    assert.equal(routed[0][5], undefined);
  });

  it('identifies the visitor and gives the browser pixels its event id', async () => {
    const { res, routed, identified, pixel } = await register({
      trackSignup: true,
      ads_consent: '1',
    });
    assert.equal(identified.length, 1);
    // the event's own id, the one the server sends CompleteRegistration with
    assert.deepEqual(res.body, { register: true, track: 'visitor1-ev000001' });
    assert.equal(routed[0][5], pixel);
  });

  it('leaves a visitor alone without a yes to ads measurement', async () => {
    for (const [body, cookies] of [
      [{}, {}],
      [{ ads_consent: '0' }, {}],
      [{ ads_consent: '0' }, { pq_ads_consent: '1' }],
      [{}, { pq_consent: 'v=4&marketing=0&analytics=1' }],
      // a yes under an older consent version is no answer
      [{}, { pq_consent: 'v=1&marketing=1&analytics=1' }],
    ] as const) {
      const { res, routed, identified } = await register(
        { trackSignup: true, ...body },
        { ...cookies },
      );
      assert.deepEqual(identified, []);
      assert.deepEqual(res.body, { register: true });
      assert.deepEqual(Object.keys(res.cookies), ['auth']);
      assert.equal(routed[0][5], undefined);
    }
  });

  it("takes the yes from the body, the app's cookie or the website's", async () => {
    for (const [body, cookies] of [
      [{ ads_consent: '1' }, {}],
      [{}, { pq_ads_consent: '1' }],
      [{}, { pq_consent: 'v=4&marketing=1&analytics=0' }],
    ] as const) {
      const { identified, res } = await register(
        { trackSignup: true, ...body },
        { ...cookies },
      );
      assert.equal(identified.length, 1);
      assert.equal(res.body.track, 'visitor1-ev000001');
    }
  });

  it('sends CompleteRegistration with the new user, only with the ids', async () => {
    const tracked: any[] = [];
    const service = new AuthService(
      {},
      {},
      {},
      {},
      {},
      {},
      {},
      {
        track: async (event: unknown) => {
          tracked.push(event);
        },
      },
    );
    const user = { id: 'u1', email: 'member@example.com' };

    service.trackRegistration(user, '203.0.113.7', 'UA', undefined);
    assert.deepEqual(tracked, []);

    service.trackRegistration(user, '203.0.113.7', 'UA', {
      uniqueId: 'visitor1',
      eventId: 'visitor1-ev000001',
      identifiers: { twclid: 'tw1' },
    });
    assert.deepEqual(tracked, [
      {
        eventId: 'visitor1-ev000001',
        event: TrackEnum.CompleteRegistration,
        ip: '203.0.113.7',
        userAgent: 'UA',
        user,
        identifiers: { twclid: 'tw1' },
      },
    ]);
  });
});

// The AuthService over fakes of what Google, Apple and the emailed code reach
// when they open an account, recording the events and what is kept.
const makeSignUps = (existing = false) => {
  const tracked: any[] = [];
  const kept: unknown[][] = [];
  const newUser = {
    id: 'user-new',
    email: 'new.person@example.com',
    activated: true,
    providerName: 'GOOGLE',
  };
  const users = {
    getUserByEmail: async () => (existing ? { ...newUser } : null),
    getUserByEmailAnyProvider: async () => null,
    getUserByProvider: async () => (existing ? { ...newUser } : null),
    ensureIdentity: async () => undefined,
    attachProviderId: async () => undefined,
    activateUser: async () => undefined,
    markEmailVerified: async () => undefined,
    proveEmail: async (user: any) => user,
    keepSignupAttribution: async (...args: unknown[]) => {
      kept.push(args);
    },
  };
  const service = new AuthService(
    users,
    {
      getCount: async () => 1,
      createOrgAndUser: async (body: any) => ({
        id: 'org-new',
        users: [{ user: { ...newUser, email: body.email } }],
      }),
    },
    {},
    { sendEmail: async () => undefined, hasProvider: () => true },
    {
      getProvider: () => ({
        getToken: async () => 'token',
        getUser: async () => ({
          id: 'google-1',
          email: 'new.person@example.com',
          emailVerified: true,
        }),
      }),
    },
    {
      getLatestActive: async () => ({
        id: 'otp-1',
        attempts: 0,
        expiresAt: new Date(Date.now() + 60_000),
        codeHash: await AuthChecker.hashPasswordAsync('123456'),
      }),
      consume: async () => undefined,
    },
    {
      challenge: async () => ({ allow: true }),
      succeeded: async () => undefined,
    },
    {
      // the routes read the visitor only while a platform is on
      isEnabled: () => true,
      track: async (event: unknown) => {
        tracked.push(event);
      },
    },
  );
  return { service, tracked, kept, newUser };
};

const visitor = {
  uniqueId: 'visitor1',
  eventId: 'visitor1-ev000002',
  identifiers: { fbc: 'fb.1.1.abc', fbp: 'fb.1.2.def' },
};

const google = (service: any, pixel?: unknown) =>
  service.checkExists(
    'GOOGLE',
    'code',
    // the mobile flow's redirect, so no state cookie is asked for
    'postqueen://auth/callback',
    undefined,
    undefined,
    '203.0.113.7',
    'UA',
    undefined,
    undefined,
    pixel,
  );
const emailedCode = (service: any, pixel?: unknown) =>
  service.verifyOtp(
    'new.person@example.com',
    '123456',
    '203.0.113.7',
    'UA',
    undefined,
    pixel,
  );

describe('a sign-up through Google, Apple or an emailed code', () => {
  for (const [name, signUp] of [
    ['Google', google],
    ['the emailed code', emailedCode],
  ] as const) {
    it(`sends CompleteRegistration for ${name}, and keeps the ad ids`, async () => {
      const { service, tracked, kept, newUser } = makeSignUps();
      const answer = await signUp(service, visitor);
      assert.equal(answer.isNew, true);
      assert.deepEqual(tracked, [
        {
          eventId: 'visitor1-ev000002',
          event: TrackEnum.CompleteRegistration,
          ip: '203.0.113.7',
          userAgent: 'UA',
          user: newUser,
          identifiers: visitor.identifiers,
        },
      ]);
      // for a checkout on another device
      assert.deepEqual(kept, [['user-new', undefined, visitor.identifiers]]);
    });

    it(`sends nothing for ${name} without the visitor's ids, or for a sign-in`, async () => {
      const unknown = makeSignUps();
      await signUp(unknown.service);
      assert.deepEqual(unknown.tracked, []);
      assert.deepEqual(unknown.kept, []);

      const returning = makeSignUps(true);
      const answer = await signUp(returning.service, visitor);
      assert.equal(answer.isNew, false);
      assert.deepEqual(returning.tracked, []);
      assert.deepEqual(returning.kept, []);
    });
  }
});

describe('the Google, Apple and emailed code routes', () => {
  const routes = (enabled: boolean, cookies: Record<string, string> = {}) => {
    const handed: unknown[][] = [];
    const identified: unknown[][] = [];
    const service = {
      getOrgFromCookie: () => false,
      checkExists: async (...args: unknown[]) => {
        handed.push(args);
        return { jwt: 'session-token', isNew: true, addedOrg: false };
      },
      verifyOtp: async (...args: unknown[]) => {
        handed.push(args);
        return { jwt: 'session-token', isNew: true, addedOrg: false };
      },
    };
    const controller = new AuthController(
      service,
      { hasProvider: () => true },
      { challenge: async () => ({ allow: true }) },
      {
        isEnabled: () => enabled,
        identify: (...args: unknown[]) => {
          identified.push(args);
          return visitor;
        },
      },
    );
    const req = () =>
      Object.assign(Object.create(express.request), {
        headers: { 'content-type': 'application/json', 'content-length': '64' },
        cookies,
      });
    const call = async () => {
      process.env.PASSWORDLESS_LOGIN = 'true';
      const google = fakeResponse();
      await controller.oauthExists(
        req(),
        'code',
        undefined,
        'login-abc',
        'google',
        '203.0.113.7',
        'UA',
        google,
      );
      const code = fakeResponse();
      await controller.otpVerify(
        req(),
        { email: 'new.person@example.com', code: '123456' },
        '203.0.113.7',
        'UA',
        code,
      );
      return { google, code };
    };
    return { call, handed, identified };
  };

  it('read the visitor while a platform is on and the visitor said yes, and give the new account its event id', async () => {
    const { call, handed, identified } = routes(true, { pq_ads_consent: '1' });
    const { google, code } = await call();
    assert.equal(identified.length, 2);
    // nothing of the body: there is no sign-up form here
    assert.deepEqual(
      identified.map((args) => args[2]),
      [{}, {}],
    );
    assert.equal(handed[0][9], visitor);
    assert.equal(handed[1][5], visitor);
    assert.deepEqual(google.body, {
      login: true,
      isNew: true,
      track: 'visitor1-ev000002',
    });
    assert.deepEqual(code.body, {
      login: true,
      isNew: true,
      track: 'visitor1-ev000002',
    });
  });

  it('leave the visitor alone while no platform is on, or without a yes', async () => {
    for (const [enabled, cookies] of [
      [false, { pq_ads_consent: '1' }],
      [true, {}],
      [true, { pq_ads_consent: '0' }],
      [true, { pq_consent: 'v=4&marketing=0&analytics=1' }],
      [true, { pq_consent: 'v=3&marketing=1&analytics=1' }],
    ] as const) {
      const { call, handed, identified } = routes(enabled, { ...cookies });
      const { google, code } = await call();
      assert.deepEqual(identified, []);
      assert.equal(handed[0][9], undefined);
      assert.equal(handed[1][5], undefined);
      assert.deepEqual(google.body, { login: true, isNew: true });
      assert.deepEqual(code.body, { login: true, isNew: true });
    }
  });
});
