import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import express from 'express';

// The sign-up goes to the ads platforms from the server, where the email is
// known, and only when the web app asks for it (`trackSignup`), which it does
// only while a pixel id is set. Without it the route answers and sets cookies
// exactly as before.

const ENV = ['JWT_SECRET', 'FRONTEND_URL', 'DATABASE_URL'];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

let AuthService: any;
let AuthController: any;
let TrackEnum: any;

before(async () => {
  process.env.JWT_SECRET ||= 'register-pixel-spec-secret';
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  ({ AuthService } = await import('./auth.service.ts'));
  ({ AuthController } = await import('../../api/routes/auth.controller.ts'));
  ({ TrackEnum } = await import('@gitroom/nestjs-libraries/user/track.enum'));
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

const register = async (extra: Record<string, unknown>) => {
  const routed: unknown[][] = [];
  const identified: unknown[] = [];
  const pixel = { uniqueId: 'visitor1', identifiers: { twclid: 'tw1' } };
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
    cookies: {},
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
    });
    assert.equal(identified.length, 1);
    assert.deepEqual(res.body, { register: true, track: 'visitor1' });
    assert.equal(routed[0][5], pixel);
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
      identifiers: { twclid: 'tw1' },
    });
    assert.deepEqual(tracked, [
      {
        eventId: 'visitor1',
        event: TrackEnum.CompleteRegistration,
        ip: '203.0.113.7',
        userAgent: 'UA',
        user,
        identifiers: { twclid: 'tw1' },
      },
    ]);
  });
});
