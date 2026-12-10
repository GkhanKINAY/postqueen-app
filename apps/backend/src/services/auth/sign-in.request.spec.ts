import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';

// What the password sign-in and sign-up routes accept before they look at an
// account: a JSON body only, and an email sign-up always carries a valid
// address and password, whatever else is in the body.

const ENV = ['JWT_SECRET', 'FRONTEND_URL', 'DATABASE_URL'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

let AuthController: any;
let CreateOrgUserDto: any;
let validate: any;
let plainToInstance: any;

before(async () => {
  process.env.JWT_SECRET ||= 'sign-in-request-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthController } = await import('../../api/routes/auth.controller.ts'));
  ({ CreateOrgUserDto } = await import(
    '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto'
  ));
  ({ validate } = await import('class-validator'));
  ({ plainToInstance } = await import('class-transformer'));
});

after(() => {
  for (const k of ENV) {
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

// A service that signs anyone in, so only the controller's own checks decide.
const makeController = () => {
  const routed: unknown[] = [];
  const controller = new AuthController(
    {
      getOrgFromCookie: () => false,
      routeAuth: async (...args: unknown[]) => {
        routed.push(args);
        return { jwt: 'session-token', addedOrg: false };
      },
      checkExists: async (...args: unknown[]) => {
        routed.push(args);
        return { jwt: 'session-token', addedOrg: false };
      },
    },
    { hasProvider: () => false },
    { challenge: async () => ({ allow: true }) },
    // no ads platform configured
    { isEnabled: () => false },
  );
  return { controller, routed };
};

const body = {
  email: 'member@example.com',
  password: 'correct horse battery',
  provider: 'LOCAL',
  company: 'Acme',
};

const call = async (
  route: 'login' | 'register',
  headers: Record<string, string>,
) => {
  const { controller, routed } = makeController();
  const res = fakeResponse();
  // Express's own request, so `req.is` reads the type as it does in the app.
  const req = Object.assign(Object.create(express.request), {
    headers: { 'content-length': '96', ...headers },
    cookies: {},
  });
  await controller[route](
    req,
    { ...body },
    res,
    '203.0.113.7',
    'spec',
  );
  return { res, routed };
};

describe('password sign-in and sign-up take a JSON body only', () => {
  for (const route of ['login', 'register'] as const) {
    for (const type of [
      'application/x-www-form-urlencoded',
      'multipart/form-data; boundary=x',
      'text/plain',
      // A simple request a page on another site can send without asking.
      'text/plain;application/json',
    ]) {
      it(`/auth/${route} refuses ${type}`, async () => {
        const { res, routed } = await call(route, { 'content-type': type });
        assert.equal(res.statusCode, 400);
        assert.deepEqual(routed, []);
        assert.deepEqual(res.cookies, {});
      });
    }

    it(`/auth/${route} refuses a body with no content type`, async () => {
      const { res, routed } = await call(route, {});
      assert.equal(res.statusCode, 400);
      assert.deepEqual(routed, []);
    });

    for (const type of ['application/json', 'application/json; charset=utf-8']) {
      it(`/auth/${route} signs in from ${type}, as our forms send it`, async () => {
        const { res, routed } = await call(route, { 'content-type': type });
        assert.equal(res.statusCode, 200);
        assert.equal(routed.length, 1);
        assert.equal(res.cookies.auth, 'session-token');
      });
    }
  }
});

describe('the provider sign-in answer takes a JSON body only', () => {
  const exists = async (type: string) => {
    const { controller, routed } = makeController();
    const res = fakeResponse();
    const req = Object.assign(Object.create(express.request), {
      headers: { 'content-type': type, 'content-length': '64' },
      cookies: { oauth_state: 'login-abc' },
    });
    await controller.oauthExists(
      req,
      'code',
      undefined,
      'login-abc',
      'GITHUB',
      '203.0.113.7',
      'spec',
      res,
    );
    return { res, routed };
  };

  for (const type of ['text/plain;application/json', 'text/plain']) {
    it(`/auth/oauth/:provider/exists refuses ${type}`, async () => {
      const { res, routed } = await exists(type);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(routed, []);
    });
  }

  it('/auth/oauth/:provider/exists answers JSON', async () => {
    const { res, routed } = await exists('application/json');
    assert.equal(res.statusCode, 200);
    assert.equal(routed.length, 1);
  });
});

describe('the activation link and the emailed code take a JSON body only', () => {
  // Both sign the browser in, as /auth/login does.
  const signIns: unknown[] = [];
  const controller = () =>
    new AuthController(
      {
        getOrgFromCookie: () => false,
        activate: async () => {
          signIns.push('activate');
          return 'session-token';
        },
        verifyOtp: async () => {
          signIns.push('otp');
          return { jwt: 'session-token', isNew: false, addedOrg: false };
        },
      },
      { hasProvider: () => false },
      { challenge: async () => ({ allow: true }) },
      { isEnabled: () => false },
    );
  const request = (type?: string) =>
    Object.assign(Object.create(express.request), {
      headers: {
        'content-length': '64',
        ...(type ? { 'content-type': type } : {}),
      },
      cookies: {},
    });
  const activate = async (type?: string) => {
    const res = fakeResponse();
    await controller().activate(request(type), 'link', '', res);
    return res;
  };
  const verify = async (type?: string) => {
    const res = fakeResponse();
    await controller().otpVerify(
      request(type),
      { email: 'member@example.com', code: '123456' },
      '203.0.113.7',
      'spec',
      res,
    );
    return res;
  };

  const saved = process.env.PASSWORDLESS_LOGIN;
  before(() => {
    process.env.PASSWORDLESS_LOGIN = 'true';
  });
  after(() => {
    if (saved === undefined) {
      delete process.env.PASSWORDLESS_LOGIN;
    } else {
      process.env.PASSWORDLESS_LOGIN = saved;
    }
  });

  for (const type of [
    'application/x-www-form-urlencoded',
    'text/plain;application/json',
    undefined,
  ]) {
    it(`/auth/activate refuses ${type || 'no content type'}`, async () => {
      signIns.length = 0;
      const res = await activate(type);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.cookies, {});
      assert.deepEqual(signIns, []);
    });

    it(`/auth/otp/verify refuses ${type || 'no content type'}`, async () => {
      signIns.length = 0;
      const res = await verify(type);
      assert.equal(res.statusCode, 400);
      assert.deepEqual(res.cookies, {});
      assert.deepEqual(signIns, []);
    });
  }

  it('/auth/activate signs in from JSON, as the activation page sends it', async () => {
    const res = await activate('application/json');
    assert.deepEqual(res.body, { can: true });
    assert.equal(res.cookies.auth, 'session-token');
  });

  it('/auth/otp/verify signs in from JSON, as the code form sends it', async () => {
    const res = await verify('application/json');
    assert.deepEqual(res.body, { login: true, isNew: false });
    assert.equal(res.cookies.auth, 'session-token');
  });
});

const errorsOn = async (plain: Record<string, unknown>) =>
  (await validate(plainToInstance(CreateOrgUserDto, plain))).map(
    (e: any) => e.property,
  );

describe('the sign-up body', () => {
  it('checks the address and password of an email sign-up that carries a provider token', async () => {
    const errors = await errorsOn({
      provider: 'LOCAL',
      providerToken: 'anything',
      email: 'not-an-address',
      password: 'a',
      company: 'Acme',
    });
    assert.ok(errors.includes('email'));
    assert.ok(errors.includes('password'));
  });

  it('keeps the eight-character minimum', async () => {
    const errors = await errorsOn({ ...body, password: 'seven77' });
    assert.deepEqual(errors, ['password']);
  });

  it('takes a valid email sign-up', async () => {
    assert.deepEqual(await errorsOn(body), []);
  });

  it('drops an answer on ads measurement that is neither yes nor no, and an ad id too long for Stripe', async () => {
    const plain = {
      ...body,
      ads_consent: 'yes',
      attribution: { fbc: 'f'.repeat(501), fbp: 'fb.1.2.def' },
    };
    assert.deepEqual(await errorsOn(plain), []);
    const dto = plainToInstance(CreateOrgUserDto, plain);
    assert.equal(dto.ads_consent, undefined);
    assert.equal(dto.attribution.fbc, undefined);
    assert.equal(dto.attribution.fbp, 'fb.1.2.def');
    assert.equal(
      plainToInstance(CreateOrgUserDto, { ...body, ads_consent: '0' })
        .ads_consent,
      '0',
    );
  });

  it('takes a provider sign-up with only a handle and a company, as the form after a provider sends it', async () => {
    for (const provider of ['GITHUB', 'GENERIC', 'FARCASTER', 'WALLET']) {
      assert.deepEqual(
        await errorsOn({
          provider,
          providerToken: 'A'.repeat(64),
          company: 'Acme',
        }),
        [],
      );
    }
  });
});

describe('the routes that check a link or a provider code are capped per client address', () => {
  // The real routes behind their guards, the services faked: the status and
  // the limit header of each of `times` requests
  const send = async (path: string, times: number) => {
    const { Module } = await import('@nestjs/common');
    const { NestFactory } = await import('@nestjs/core');
    const { ThrottlerModule } = await import('@nestjs/throttler');
    const { MemoryThrottlerStorage } = await import(
      '@gitroom/nestjs-libraries/throttler/throttler.storage'
    );

    @Module({
      imports: [
        ThrottlerModule.forRoot({
          throttlers: [{ ttl: 3600000, limit: 1000 }],
          storage: new MemoryThrottlerStorage(),
        }),
      ],
      controllers: [AuthController],
    })
    class CappedModule {}

    const app = await NestFactory.create(CappedModule, { logger: false });
    // tsx emits no constructor metadata for Nest to inject by, so the
    // services are handed to the controller instance
    Object.assign(app.get(AuthController), {
      _authService: {
        getOrgFromCookie: () => false,
        forgotReturn: async () => false,
        activate: async () => false,
        checkExists: async () => ({ token: 'link-token' }),
      },
      _trackService: { isEnabled: () => false },
    });
    try {
      await app.listen(0, '127.0.0.1');
      const url = `${await app.getUrl()}${path}`;
      const answers = new Map<string, number>();
      for (let i = 0; i < times; i++) {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'c', token: 't', password: 'p' }),
        });
        const answer = `${res.status} ${res.headers.get('x-ratelimit-limit')}`;
        answers.set(answer, (answers.get(answer) || 0) + 1);
      }
      return Object.fromEntries(answers);
    } finally {
      await app.close();
    }
  };

  it('/auth/forgot-return takes 30 an hour', async () => {
    assert.deepEqual(await send('/auth/forgot-return', 31), {
      '201 30': 30,
      '429 null': 1,
    });
  });

  it('/auth/activate takes 30 an hour', async () => {
    assert.deepEqual(await send('/auth/activate', 31), {
      '200 30': 30,
      '429 null': 1,
    });
  });

  it('/auth/oauth/:provider/exists takes 120 an hour', async () => {
    assert.deepEqual(await send('/auth/oauth/GITHUB/exists', 121), {
      '201 120': 120,
      '429 null': 1,
    });
  });
});
