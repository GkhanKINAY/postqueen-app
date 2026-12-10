import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import express from 'express';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// An email+password sign-up is not usable until its inbox is proven, as
// upstream does it, whenever the install can send the link. A sign-in that
// proves the inbox itself (an emailed code, Google or Apple with a verified
// address) never waits on it. These run the sign-up, the activation link,
// the resend and the sign-in code's refusals on fakes of what they reach.

const ENV = ['JWT_SECRET', 'NOT_SECURED', 'FRONTEND_URL', 'DATABASE_URL'];
const CLEARED = [
  'DISABLE_REGISTRATION',
  'RESEND_CONTACTS_API_KEY',
  'BEEHIIVE_API_KEY',
  'LISTMONK_API_KEY',
  'REQUIRE_EMAIL_ACTIVATION',
];
const saved = Object.fromEntries(
  [...ENV, ...CLEARED].map((k) => [k, process.env[k]]),
);

let AuthService: any;
let AuthController: any;
let AuthChecker: any;
let UsersService: any;
let OrganizationService: any;
let CreateOrgUserDto: any;
let isEmailActivationRequired: () => boolean;
let ioRedis: any;

before(async () => {
  process.env.JWT_SECRET ||= 'email-activation-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthService } = await import('./auth.service.ts'));
  ({ AuthController } = await import('../../api/routes/auth.controller.ts'));
  ({ AuthService: AuthChecker } = await import(
    '@gitroom/helpers/auth/auth.service'
  ));
  ({ UsersService } = await import(
    '@gitroom/nestjs-libraries/database/prisma/users/users.service'
  ));
  ({ OrganizationService } = await import(
    '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service'
  ));
  ({ CreateOrgUserDto } = await import(
    '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto'
  ));
  ({ isEmailActivationRequired } = await import(
    '@gitroom/helpers/utils/activation.required'
  ));
  ({ ioRedis } = (await import(
    '@gitroom/nestjs-libraries/redis/redis.service'
  )) as any);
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

let redis: Map<string, string>;
let ttls: Map<string, number>;
let originalRedis: Record<'get' | 'set' | 'del', any>;
beforeEach(() => {
  delete process.env.NOT_SECURED;
  for (const k of CLEARED) {
    delete process.env[k];
  }
  redis = new Map();
  ttls = new Map();
  originalRedis = { get: ioRedis.get, set: ioRedis.set, del: ioRedis.del };
  ioRedis.get = async (key: string) => redis.get(key) ?? null;
  ioRedis.set = async (key: string, value: string, ex?: string, ttl?: number) => {
    redis.set(key, value);
    if (ex === 'EX') {
      ttls.set(key, ttl!);
    }
    return 'OK';
  };
  ioRedis.del = async (key: string) => (redis.delete(key) ? 1 : 0);
});
afterEach(() => {
  Object.assign(ioRedis, originalRedis);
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

const jsonRequest = () =>
  Object.assign(Object.create(express.request), {
    headers: { 'content-type': 'application/json', 'content-length': '96' },
    cookies: {},
  });

describe('whether a password sign-up waits on its activation link', () => {
  it('does unless the install opts out', () => {
    assert.equal(isEmailActivationRequired(), true);
    process.env.REQUIRE_EMAIL_ACTIVATION = 'true';
    assert.equal(isEmailActivationRequired(), true);
    process.env.REQUIRE_EMAIL_ACTIVATION = 'false';
    assert.equal(isEmailActivationRequired(), false);
  });

  it('writes the account unactivated only when the link can be delivered', async () => {
    const mustActivate = async (canSend: boolean) => {
      const calls: unknown[][] = [];
      await new OrganizationService(
        {
          createOrgAndUser: async (...args: unknown[]) => {
            calls.push(args);
            return {};
          },
        },
        { hasEmailProvider: () => canSend },
      ).createOrgAndUser(
        { email: 'new@example.com', password: 'pw', provider: 'LOCAL', company: 'Acme' },
        '203.0.113.7',
        'spec',
      );
      return calls[0][1];
    };
    assert.equal(await mustActivate(true), true);
    assert.equal(await mustActivate(false), false);
    process.env.REQUIRE_EMAIL_ACTIVATION = 'false';
    assert.equal(await mustActivate(true), false);
  });
});

describe('POST /auth/register', () => {
  const register = async (canSend: boolean) => {
    const controller = new AuthController(
      {
        getOrgFromCookie: () => false,
        routeAuth: async () => ({ jwt: 'session-token', addedOrg: false }),
      },
      { hasProvider: () => canSend },
      { challenge: async () => ({ allow: true }) },
      {},
    );
    const res = fakeResponse();
    await controller.register(
      jsonRequest(),
      {
        email: 'member@example.com',
        password: 'correct horse battery',
        provider: 'LOCAL',
        company: 'Acme',
      },
      res,
      '203.0.113.7',
      'spec',
    );
    return res;
  };

  it('sends a password sign-up to check its email, with no session', async () => {
    const res = await register(true);
    assert.deepEqual(res.body, { activate: true });
    assert.equal(res.headers.activate, 'true');
    assert.equal(res.cookies.auth, undefined);
    assert.equal(res.headers.onboarding, undefined);
  });

  it('signs it in at once where nothing could deliver the link, or the install opts out', async () => {
    for (const setup of [
      () => register(false),
      () => {
        process.env.REQUIRE_EMAIL_ACTIVATION = 'false';
        return register(true);
      },
    ]) {
      const res = await setup();
      assert.equal(res.cookies.auth, 'session-token');
      assert.equal(res.headers.onboarding, 'true');
      assert.equal(res.headers.activate, undefined);
    }
  });
});

// The AuthService over fakes of what a sign-up, the activation link and a
// checkout reach.
// `measuring`: an ads platform is configured (TrackService.isEnabled)
const makeAuth = (canSend = true, measuring = true) => {
  const sent: { to: string; subject: string }[] = [];
  const rows: Record<string, any> = {};
  const proven: string[] = [];
  const usersService = new UsersService({}, {}, {}, {}, {});
  const users = Object.assign(Object.create(usersService), {
    getUserByEmail: async () => null,
    getUserByEmailWithPassword: async () => null,
    getUserByEmailAnyProvider: async () => null,
    getUserById: async (id: string) => (rows[id] ? { ...rows[id] } : null),
    activateUser: async (id: string) => {
      rows[id].activated = true;
    },
    markEmailVerified: async (id: string) => {
      proven.push(id);
    },
  });
  const organizations = {
    acceptInvite: async () => false,
    getCount: async () => 1,
    createOrgAndUser: async (body: any) => {
      rows['user-new'] = {
        id: 'user-new',
        email: body.email,
        providerName: body.provider,
        activated: !canSend,
      };
      return { id: 'org-new', users: [{ user: { ...rows['user-new'] } }] };
    },
  };
  const email = {
    sendEmail: async (to: string, subject: string) => {
      sent.push({ to, subject });
    },
    sendEmailSync: async (to: string, subject: string) => {
      sent.push({ to, subject });
    },
    hasProvider: () => canSend,
  };
  const service = new AuthService(
    users,
    organizations,
    {},
    email,
    {},
    {},
    { challenge: async () => ({ allow: true }) },
    { track: async () => undefined, isEnabled: () => measuring },
  );
  return { service, usersService, sent, rows, proven };
};

const signUp = (service: any, attribution?: Record<string, unknown>) =>
  service.routeAuth(
    'LOCAL',
    Object.assign(new CreateOrgUserDto(), {
      email: 'new.person@example.com',
      password: 'correct horse battery',
      provider: 'LOCAL',
      company: 'Acme',
      ...(attribution ? { attribution } : {}),
    }),
    '203.0.113.7',
    'spec',
    false,
  );

describe('a password sign-up', () => {
  it('gets the activation link, and its welcome only once activated', async () => {
    const { service, sent } = makeAuth(true);
    await signUp(service);
    assert.deepEqual(sent.map(({ subject }) => subject), [
      'Activate your PostQueen account',
    ]);
  });

  it('gets its welcome at once where nothing could deliver a link', async () => {
    const { service, sent } = makeAuth(false);
    await signUp(service);
    assert.deepEqual(sent.map(({ subject }) => subject), ['Welcome to PostQueen']);
  });
});

describe('the activation link', () => {
  const linkFor = (id: string) =>
    AuthChecker.signJWT(
      { id, email: 'new.person@example.com', purpose: 'activate' },
      { expiresIn: '7d' },
    );

  it('opens the account, proves its inbox and signs it in', async () => {
    const { service, rows, proven } = makeAuth(true);
    await signUp(service);
    assert.equal(rows['user-new'].activated, false);

    const jwt = await service.activate(linkFor('user-new'), '');

    assert.ok(jwt);
    assert.equal(AuthChecker.verifyJWT(jwt).id, 'user-new');
    assert.equal(rows['user-new'].activated, true);
    assert.deepEqual(proven, ['user-new']);
  });
});

describe('the visit a sign-up came from', () => {
  const visit = {
    utm: 'newsletter',
    utm_campaign: 'december',
    referrer: 'www.google.com',
    landing: '/pricing',
    dub: 'dub-click-1',
    datafast_visitor_id: 'df-visitor',
    datafast_session_id: 'df-session',
  };

  it('is kept for the checkout while the activation link waits', async () => {
    const { service, usersService } = makeAuth(true);
    await signUp(service, { ...visit, billing: 'ULTIMATE', withdrawalWaiver: true });

    const key = 'signupAttribution:user-new';
    assert.deepEqual(JSON.parse(redis.get(key)!), visit);
    assert.equal(ttls.get(key), 30 * 24 * 60 * 60);

    // A checkout in another browser, which has none of it.
    assert.deepEqual(
      await usersService.withSignupAttribution('user-new', {
        billing: 'PRO',
        period: 'MONTHLY',
      }),
      { billing: 'PRO', period: 'MONTHLY', ...visit },
    );
  });

  it('never wins over what the browser at checkout sends', async () => {
    const { service, usersService } = makeAuth(true);
    await signUp(service, visit);
    const filled = await usersService.withSignupAttribution('user-new', {
      billing: 'PRO',
      utm: 'from-this-browser',
      dub: 'this-browser-click',
    });
    assert.equal(filled.utm, 'from-this-browser');
    assert.equal(filled.dub, 'this-browser-click');
    assert.equal(filled.utm_campaign, 'december');
  });

  it('is kept where the sign-up goes straight in too: the checkout may be on another device', async () => {
    const { service } = makeAuth(false);
    await signUp(service, visit);
    assert.deepEqual(JSON.parse(redis.get('signupAttribution:user-new')!), visit);
  });

  it('keeps nothing when the sign-up knew nothing of its visit', async () => {
    const { service } = makeAuth(false);
    await signUp(service);
    assert.equal(redis.size, 0);
  });

  it("keeps the form's ad ids only with the visitor's yes to ads measurement", async () => {
    const { service } = makeAuth(true);
    // no yes: the routes do not read the visitor, so there is no `pixel`
    await signUp(service, {
      ...visit,
      fbc: 'fb.1.1.from-form',
      fbp: 'fb.1.2.from-form',
      twclid: 'tw1',
      li_fat_id: 'li1',
      ttclid: 'ttc1',
      ttp: 'ttp1',
      gclid: 'g1',
      wbraid: 'w1',
      gbraid: 'gb1',
    });
    // the visit's attribution as before, none of the ad ids
    assert.deepEqual(JSON.parse(redis.get('signupAttribution:user-new')!), visit);
  });

  it('takes the ad ids the server read, under what the form sent', async () => {
    const { service, usersService } = makeAuth(true);
    await service.routeAuth(
      'LOCAL',
      Object.assign(new CreateOrgUserDto(), {
        email: 'new.person@example.com',
        password: 'correct horse battery',
        provider: 'LOCAL',
        company: 'Acme',
        // an answer on ads measurement is each browser's own, never kept
        attribution: { utm: 'newsletter', fbc: 'fb.1.1.from-form', ads_consent: '1' },
      }),
      '203.0.113.7',
      'spec',
      undefined,
      {
        uniqueId: 'visitor1',
        eventId: 'visitor1-ev',
        // a cookie no DTO capped: longer than a Stripe metadata value
        identifiers: {
          fbc: 'fb.1.2.from-cookie',
          fbp: 'fb.1.3.browser',
          ttclid: '',
          twclid: 't'.repeat(501),
        },
      },
    );
    assert.deepEqual(JSON.parse(redis.get('signupAttribution:user-new')!), {
      utm: 'newsletter',
      fbc: 'fb.1.1.from-form',
      fbp: 'fb.1.3.browser',
    });
    // and they fill a checkout in a browser that has none of them
    const filled = await usersService.withSignupAttribution('user-new', {
      billing: 'PRO',
    });
    assert.equal(filled.fbp, 'fb.1.3.browser');
    assert.equal('ads_consent' in filled, false);
  });

  it('keeps no ad id, read or sent, while no ads platform is configured', async () => {
    // the form asks for the visitor while a browser pixel is set up, which
    // needs no server token: a yes, and no platform to send the ids to
    const { service } = makeAuth(true, false);
    await service.routeAuth(
      'LOCAL',
      Object.assign(new CreateOrgUserDto(), {
        email: 'new.person@example.com',
        password: 'correct horse battery',
        provider: 'LOCAL',
        company: 'Acme',
        attribution: { ...visit, fbc: 'fb.1.1.from-form', gclid: 'g1' },
      }),
      '203.0.113.7',
      'spec',
      undefined,
      {
        uniqueId: 'visitor1',
        eventId: 'visitor1-ev',
        identifiers: { fbp: 'fb.1.3.browser' },
      },
    );
    assert.deepEqual(JSON.parse(redis.get('signupAttribution:user-new')!), visit);
  });

  it('reaches the activation, for the sign-up goal, when that browser has none', async () => {
    const { service } = makeAuth(true);
    await signUp(service, visit);
    const tracked: string[] = [];
    service._track = async (_name: string, _email: string, visitor: string) => {
      tracked.push(visitor);
    };
    const link = AuthChecker.signJWT(
      { id: 'user-new', purpose: 'activate' },
      { expiresIn: '7d' },
    );
    await service.activate(link, '');
    assert.deepEqual(tracked, ['df-visitor']);
  });

  it('leaves a checkout alone when there is nothing kept, or Redis fails', async () => {
    const { usersService } = makeAuth(true);
    const body = { billing: 'PRO', period: 'MONTHLY' };
    assert.deepEqual(await usersService.withSignupAttribution('nobody', body), body);
    ioRedis.get = async () => {
      throw new Error('Redis is down');
    };
    assert.deepEqual(await usersService.withSignupAttribution('nobody', body), body);
  });
});

describe('POST /auth/resend-activation', () => {
  const resend = async (allow: boolean) => {
    const resent: string[] = [];
    const challenges: unknown[] = [];
    const controller = new AuthController(
      {
        resendActivationEmail: async (email: string) => {
          resent.push(email);
        },
      },
      {},
      {
        challenge: async (input: unknown) => {
          challenges.push(input);
          return { allow };
        },
      },
      {},
    );
    const result = await controller.resendActivation(
      { email: 'new.person@example.com' },
      '203.0.113.7',
    );
    return { result, resent, challenges };
  };

  it('is capped per address and sender, like the other sign-in emails', async () => {
    const { result, resent, challenges } = await resend(true);
    assert.deepEqual(result, { success: true });
    assert.deepEqual(resent, ['new.person@example.com']);
    assert.deepEqual(challenges, [
      {
        action: 'resend_activation',
        email: 'new.person@example.com',
        ip: '203.0.113.7',
      },
    ]);
  });

  it('answers the same when over the cap, and sends nothing', async () => {
    const { result, resent } = await resend(false);
    assert.deepEqual(result, { success: true });
    assert.deepEqual(resent, []);
  });
});

describe('POST /auth/activate', () => {
  it('signs the account in, and counts the new user the sign-up did not', async () => {
    const controller = new AuthController(
      { activate: async () => 'session-token' },
      {},
      {},
      {},
    );
    const res = fakeResponse();
    await controller.activate(jsonRequest(), 'link', '', res);
    assert.deepEqual(res.body, { can: true });
    assert.equal(res.cookies.auth, 'session-token');
    assert.equal(res.headers.onboarding, 'true');

    // Sentry's metrics are a module namespace here and cannot be stubbed:
    // the route's own text is held to counting on a link that worked.
    const source = readFileSync(
      fileURLToPath(new URL('../../api/routes/auth.controller.ts', import.meta.url)),
      'utf8',
    );
    const route = source.slice(
      source.indexOf("@Post('/activate')"),
      source.indexOf("@Post('/resend-activation')"),
    );
    assert.match(
      route,
      /if \(!activate\) \{[\s\S]*?Sentry\.metrics\.count\('new_user', 1\);\s*response\.header\('onboarding', 'true'\);/,
    );
  });
});

describe('asking for a sign-in code', () => {
  const refusedWith = async (reason: string) => {
    const service = new AuthService(
      {},
      {},
      {},
      { hasProvider: () => true },
      {},
      {},
      { challenge: async () => ({ allow: false, reason }) },
    );
    return service
      .requestOtp('person@example.com', '203.0.113.7', 'token')
      .catch((err: Error) => err.message);
  };

  it('says which check stopped it', async () => {
    assert.equal(
      await refusedWith('captcha_failed'),
      "We couldn't check the verification, please try again",
    );
    assert.equal(
      await refusedWith('captcha_required'),
      'Please complete the verification and try again',
    );
    assert.equal(
      await refusedWith('rate_limited'),
      'Too many requests, please try again later',
    );
  });
});
