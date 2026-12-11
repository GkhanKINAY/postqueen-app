import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { request as httpRequest } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';

// "Sign out of all devices" in Settings > Account. The real User controller
// behind the real AuthMiddleware, as session.csrf.spec.ts boots them, and
// the real UsersService, UsersRepository and session signing (AuthService)
// over one account kept in memory: every session signed until then stops
// working, and the browser that asked is handed a new one. A password change
// ends the sessions the same way, and keeps the browser that made it signed
// in too.

// As in session.csrf.spec.ts: tsx follows tsconfig's mapping of `file-type`
// and `mime` to their declarations, so the code the controller imports is
// pointed at the packages' own entries.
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

const FRONTEND = 'https://app.example.com';
const KEYS = ['DATABASE_URL', 'JWT_SECRET', 'FRONTEND_URL', 'NOT_SECURED'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

let app: any;
let port = 0;
let AuthChecker: any;
// The account, as the database holds it.
let row: any;
let oldHash = '';
// What the abuse guard was asked, and whether it lets the request through.
let challenges: { action: string; email: string }[] = [];
let allow = true;

before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.JWT_SECRET ||= 'sign-out-all-spec-secret';
  process.env.FRONTEND_URL = FRONTEND;
  delete process.env.NOT_SECURED;
  if (!canLoad) {
    return;
  }

  const { Module, ValidationPipe } = await import('@nestjs/common');
  const { NestFactory } = await import('@nestjs/core');
  const { ThrottlerModule } = await import('@nestjs/throttler');
  const cookieParser = (await import('cookie-parser')).default;
  const { AuthMiddleware } = await import('./auth.middleware.ts');
  const { AuthService } = await import('./auth.service.ts');
  ({ AuthService: AuthChecker } =
    await import('@gitroom/helpers/auth/auth.service'));
  oldHash = await AuthChecker.hashPasswordAsync('the old password');
  const { UsersController } =
    await import('../../api/routes/users.controller.ts');
  const { UsersService } =
    await import('@gitroom/nestjs-libraries/database/prisma/users/users.service');
  const { UsersRepository } =
    await import('@gitroom/nestjs-libraries/database/prisma/users/users.repository');
  const { HttpExceptionFilter } =
    await import('@gitroom/nestjs-libraries/services/exception.filter');

  const repository = new UsersRepository(
    {
      model: {
        user: {
          findFirst: async ({ where }: any) =>
            where.id === row.id ? { ...row } : null,
          update: async ({ where, data }: any) => {
            assert.equal(where.id, row.id);
            Object.assign(row, data);
            // the whole row, its password hash included, as Prisma answers
            return { ...row };
          },
        },
      },
    },
    {},
    {},
  );
  const users = new UsersService(repository, {}, {}, {}, {});
  const auth = new AuthService({}, {}, {}, {}, {}, {}, {}, {});

  const org = {
    id: 'org-1',
    name: 'Acme',
    apiKey: 'encrypted-api-key',
    users: [{ disabled: false, role: 'SUPERADMIN' }],
  };

  // As in session.csrf.spec.ts: tsx emits no decorator metadata, so every
  // constructor is handed this one object in every position.
  class Services {}
  const services = {
    // OrganizationService
    getOrgsByUserId: async () => [org],
    // UsersService
    getUserById: async (id: string) => (id === row.id ? { ...row } : null),
    markOnline: async () => undefined,
    endSessions: (id: string) => users.endSessions(id),
    changePassword: (id: string, body: any, stepUp: boolean) =>
      users.changePassword(id, body, stepUp),
    // AuthService
    jwt: (user: any) => auth.jwt(user),
    isFreshOauth: () => false,
    // AbuseGuardService
    challenge: async ({ action, email }: any) => {
      challenges.push({ action, email });
      return { allow };
    },
  };
  for (const target of [AuthMiddleware, UsersController]) {
    Reflect.defineMetadata(
      'design:paramtypes',
      Array(target.length).fill(Services),
      target,
    );
  }

  @Module({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
    controllers: [UsersController],
    providers: [AuthMiddleware, { provide: Services, useValue: services }],
  })
  class SpecModule {
    configure(consumer: any) {
      consumer.apply(AuthMiddleware).forRoutes(UsersController);
    }
  }

  app = await NestFactory.create(SpecModule, { logger: false });
  app.useGlobalPipes(new ValidationPipe({ transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.use(cookieParser());
  await app.listen(0, '127.0.0.1');
  port = app.getHttpServer().address().port;
});

after(async () => {
  await app?.close();
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

beforeEach(() => {
  row = {
    id: 'user-1',
    email: 'owner@example.com',
    password: oldHash,
    activated: true,
    isSuperAdmin: false,
    sessionsNotBefore: null,
  };
  challenges = [];
  allow = true;
  delete process.env.NOT_SECURED;
});

// A session as sign-in signs it, `secondsAgo` seconds ago.
const session = (secondsAgo: number) =>
  AuthChecker.signJWT(
    { id: row.id, iat: Math.floor(Date.now() / 1000) - secondsAgo },
    { expiresIn: '365d' },
  );

const send = (
  method: string,
  path: string,
  headers: Record<string, string>,
  body = method === 'POST' ? '{}' : '',
) =>
  new Promise<{ status: number; headers: any; body: string }>(
    (resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: {
            'content-type': 'application/json',
            ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
            ...headers,
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () =>
            resolve({
              status: res.statusCode!,
              headers: res.headers,
              body: data,
            }),
          );
        },
      );
      req.on('error', reject);
      req.end(body);
    },
  );

const signOutAll = (headers: Record<string, string>) =>
  send('POST', '/user/logout-all', { origin: FRONTEND, ...headers });
// Any authenticated read: whether a session still gets in.
const read = (token: string) =>
  send('GET', '/user/organizations', { cookie: `auth=${token}` });
// The session the answer hands this browser.
const handedOut = (res: { headers: any }) => {
  const cookie = [res.headers['set-cookie'] || []]
    .flat()
    .find((line: string) => line.startsWith('auth='));
  return cookie ? cookie.slice('auth='.length, cookie.indexOf(';')) : '';
};

describe('signing out of all devices', { skip: !canLoad }, () => {
  it('ends the sessions signed before it, on every device', async () => {
    const here = session(120);
    const phone = session(60_000);
    assert.equal((await read(phone)).status, 200);

    const res = await signOutAll({ cookie: `auth=${here}` });
    assert.equal(res.status, 201);
    assert.deepEqual(JSON.parse(res.body), { signedOut: true });
    assert.ok(row.sessionsNotBefore instanceof Date);
    assert.ok(Date.now() - row.sessionsNotBefore.getTime() < 5_000);

    for (const token of [phone, here]) {
      const refused = await read(token);
      assert.equal(refused.status, 401);
      assert.equal(refused.headers.logout, 'true');
    }
  });

  it('keeps this browser signed in with a new session, and no password in it', async () => {
    const res = await signOutAll({ cookie: `auth=${session(120)}` });
    const fresh = handedOut(res);
    assert.ok(fresh, String(res.headers['set-cookie']));
    assert.match(String(res.headers['set-cookie']), /HttpOnly/i);
    // the app is not told to sign out or reload
    assert.equal(res.headers.logout, undefined);
    assert.equal(res.headers.reload, undefined);

    assert.equal((await read(fresh)).status, 200);
    const payload = AuthChecker.verifyJWT(fresh);
    assert.equal(payload.id, row.id);
    assert.equal(payload.password, undefined);
    assert.equal(typeof payload.exp, 'number');
  });

  it('hands the new session over in a header without secured cookies', async () => {
    process.env.NOT_SECURED = 'true';
    // the app's pages send the session they keep as a header then
    const res = await signOutAll({ auth: session(120) });
    assert.equal(res.status, 201);
    assert.ok(res.headers.auth);
    assert.equal((await read(res.headers.auth)).status, 200);
  });

  it('runs through the abuse guard, and changes nothing when it refuses', async () => {
    const here = session(120);
    await signOutAll({ cookie: `auth=${here}` });
    assert.deepEqual(challenges, [
      { action: 'sign_out_all', email: 'owner@example.com' },
    ]);

    row.sessionsNotBefore = null;
    allow = false;
    const res = await signOutAll({ cookie: `auth=${here}` });
    assert.equal(res.status, 429);
    assert.equal(row.sessionsNotBefore, null);
    assert.equal(handedOut(res), '');
  });

  it('refuses a call that is not signed in', async () => {
    for (const headers of [{}, { cookie: 'auth=not-a-session' }]) {
      const res = await signOutAll(headers);
      assert.equal(res.status, 401);
      assert.equal(handedOut(res), '');
    }
    assert.equal(row.sessionsNotBefore, null);
    assert.deepEqual(challenges, []);
  });

  it('refuses a session it already ended', async () => {
    const here = session(120);
    await signOutAll({ cookie: `auth=${here}` });
    const before = row.sessionsNotBefore;
    const res = await signOutAll({ cookie: `auth=${here}` });
    assert.equal(res.status, 401);
    assert.equal(row.sessionsNotBefore, before);
  });

  it('refuses another site and an impersonation, and changes nothing', async () => {
    const here = session(120);
    const crossSite = await signOutAll({
      cookie: `auth=${here}`,
      origin: 'https://evil.example',
    });
    assert.equal(crossSite.status, 403);

    // staff opening this account would be handed its session
    const impersonating = await signOutAll({
      cookie: `auth=${here}; impersonate=user-2`,
    });
    assert.equal(impersonating.status, 400);
    assert.equal(handedOut(impersonating), '');

    assert.equal(row.sessionsNotBefore, null);
  });
});

describe('changing the password', { skip: !canLoad }, () => {
  const change = (token: string, currentPassword: string) =>
    send(
      'POST',
      '/user/password',
      { origin: FRONTEND, cookie: `auth=${token}` },
      JSON.stringify({
        currentPassword,
        password: 'a new password',
        repeatPassword: 'a new password',
      }),
    );

  it('ends the other sessions, and keeps this browser signed in', async () => {
    const here = session(120);
    const phone = session(60_000);
    const res = await change(here, 'the old password');
    assert.equal(res.status, 201);
    assert.deepEqual(JSON.parse(res.body), { changed: true });
    assert.notEqual(row.password, oldHash);

    assert.equal((await read(phone)).status, 401);
    assert.equal((await read(here)).status, 401);
    const fresh = handedOut(res);
    assert.ok(fresh, String(res.headers['set-cookie']));
    assert.equal((await read(fresh)).status, 200);
    assert.equal(AuthChecker.verifyJWT(fresh).password, undefined);
  });

  it('hands out nothing when the current password is wrong', async () => {
    const here = session(120);
    const res = await change(here, 'not the password');
    assert.equal(res.status, 400);
    assert.equal(handedOut(res), '');
    assert.equal(row.sessionsNotBefore, null);
    assert.equal((await read(here)).status, 200);
  });
});
