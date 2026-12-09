import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';

// A change made with the session cookie has to come from the app's own pages.
// These boot the real Billing and User controllers behind the real
// AuthMiddleware, wired as ApiModule wires them, and send what a browser
// sends: a form posted from another site carries the visitor's cookie (it is
// SameSite=None) and that site's Origin.

// As in track.routes.spec.ts: tsx follows tsconfig's mapping of `file-type`
// and `mime` to their declarations, so the code the controllers import is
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
const KEYS = [
  'DATABASE_URL',
  'JWT_SECRET',
  'FRONTEND_URL',
  'NOT_SECURED',
  'STRIPE_PUBLISHABLE_KEY',
  'STRIPE_SECRET_KEY',
];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

let app: any;
let port = 0;
let session = '';
// What reached the services, by name.
let calls: string[] = [];

before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.JWT_SECRET ||= 'session-csrf-spec-secret';
  process.env.FRONTEND_URL = FRONTEND;
  delete process.env.NOT_SECURED;
  // /billing/cancel answers 501 with billing off, before it does anything
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_unit_never_valid';
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_never_valid';
  if (!canLoad) {
    return;
  }

  const { Module, ValidationPipe } = await import('@nestjs/common');
  const { NestFactory } = await import('@nestjs/core');
  const { ThrottlerModule } = await import('@nestjs/throttler');
  const cookieParser = (await import('cookie-parser')).default;
  const { AuthMiddleware } = await import('./auth.middleware.ts');
  const { AuthService: AuthChecker } = await import(
    '@gitroom/helpers/auth/auth.service'
  );
  const { BillingController } = await import(
    '../../api/routes/billing.controller.ts'
  );
  const { UsersController } = await import(
    '../../api/routes/users.controller.ts'
  );
  const { PaymentController } = await import(
    '../../api/routes/payment.controller.ts'
  );
  const { HttpExceptionFilter } = await import(
    '@gitroom/nestjs-libraries/services/exception.filter'
  );

  const org = {
    id: 'org-1',
    name: 'Acme',
    apiKey: 'encrypted-api-key',
    paymentId: 'cus_spec',
    subscription: { subscriptionTier: 'PRO' },
    isTrailing: false,
    users: [{ disabled: false, role: 'SUPERADMIN' }],
  };
  const user = {
    id: 'user-1',
    email: 'owner@example.com',
    activated: true,
    isSuperAdmin: false,
    sessionsNotBefore: null,
  };

  // Every service these classes are built with, as one object. tsx (esbuild)
  // emits no decorator metadata, so Nest cannot read the constructor types;
  // each constructor is handed this object in every position instead, which
  // keeps the spec right whatever order the constructors list them in.
  class Services {}
  const services = {
    // OrganizationService
    getOrgsByUserId: async () => [org],
    // As OrganizationRepository.updateApiKey selects it: the id alone
    updateApiKey: async () => {
      calls.push('updateApiKey');
      return { id: org.id };
    },
    // UsersService
    getUserById: async () => ({ ...user }),
    markOnline: async () => undefined,
    // SubscriptionService
    getSubscriptionByOrganizationId: async () => null,
    // PaymentService
    getProviderForOrganization: async () => ({
      setToCancel: async () => {
        calls.push('setToCancel');
        return { cancel_at: null };
      },
    }),
    getSubscription: async () => null,
    webhook: async (provider: string) => {
      calls.push(`webhook:${provider}`);
      return { received: true };
    },
  };
  for (const target of [
    AuthMiddleware,
    BillingController,
    UsersController,
    PaymentController,
  ]) {
    Reflect.defineMetadata(
      'design:paramtypes',
      Array(target.length).fill(Services),
      target
    );
  }

  // ApiModule's wiring: the session middleware on the authenticated
  // controllers, nothing on the webhook.
  @Module({
    imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: 1000 }])],
    controllers: [BillingController, UsersController, PaymentController],
    providers: [AuthMiddleware, { provide: Services, useValue: services }],
  })
  class SpecModule {
    configure(consumer: any) {
      consumer.apply(AuthMiddleware).forRoutes(BillingController, UsersController);
    }
  }

  app = await NestFactory.create(SpecModule, { logger: false, rawBody: true });
  app.useGlobalPipes(new ValidationPipe({ transform: true }));
  // As main.ts registers it: a refused session answers 401 and signs out,
  // which a refused origin must not do.
  app.useGlobalFilters(new HttpExceptionFilter());
  app.use(cookieParser());
  await app.listen(0, '127.0.0.1');
  port = app.getHttpServer().address().port;
  session = AuthChecker.signJWT({ id: user.id });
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
  calls = [];
});

// node:http rather than fetch: a browser decides Origin, Referer and Cookie,
// and this has to send exactly what one would.
const send = (
  method: string,
  path: string,
  headers: Record<string, string>,
  body = ''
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
            ...(body ? { 'content-length': Buffer.byteLength(body) } : {}),
            ...headers,
          },
        },
        (res) => {
          let data = '';
          res.on('data', (chunk) => (data += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode!, headers: res.headers, body: data })
          );
        }
      );
      req.on('error', reject);
      req.end(body);
    }
  );

const form = { 'content-type': 'application/x-www-form-urlencoded' };
const json = { 'content-type': 'application/json' };
const cookie = () => ({ cookie: `auth=${session}` });

describe('a change made with the session cookie', { skip: !canLoad }, () => {
  for (const [path, reached, body] of [
    ['/billing/cancel', 'setToCancel', 'feedback=bye'],
    ['/user/api-key/rotate', 'updateApiKey', ''],
  ] as const) {
    it(`is refused on ${path} when another site posts the form`, async () => {
      const res = await send(
        'POST',
        path,
        { ...form, ...cookie(), origin: 'https://evil.example' },
        body
      );
      assert.equal(res.status, 403);
      assert.deepEqual(calls, []);
      // refused, not signed out: the visitor's session stays
      assert.equal(res.headers.logout, undefined);
      assert.equal(res.headers['set-cookie'], undefined);
    });

    it(`is refused on ${path} with no Origin and no Referer`, async () => {
      const res = await send('POST', path, { ...form, ...cookie() }, body);
      assert.equal(res.status, 403);
      assert.deepEqual(calls, []);
    });

    it(`is refused on ${path} from an opaque origin`, async () => {
      const res = await send(
        'POST',
        path,
        { ...form, ...cookie(), origin: 'null' },
        body
      );
      assert.equal(res.status, 403);
      assert.deepEqual(calls, []);
    });

    it(`goes through on ${path} from the app's own pages`, async () => {
      const res = await send(
        'POST',
        path,
        { ...json, ...cookie(), origin: FRONTEND },
        '{}'
      );
      assert.equal(res.status, 201);
      assert.deepEqual(calls, [reached]);
    });

    it(`goes through on ${path} with only a Referer on the app`, async () => {
      const res = await send(
        'POST',
        path,
        { ...json, ...cookie(), referer: `${FRONTEND}/billing` },
        '{}'
      );
      assert.equal(res.status, 201);
      assert.deepEqual(calls, [reached]);
    });

    it(`goes through on ${path} signed in by the auth header`, async () => {
      // the mobile apps and the app's own server-side fetches
      const res = await send(
        'POST',
        path,
        { ...json, auth: session },
        '{}'
      );
      assert.equal(res.status, 201);
      assert.deepEqual(calls, [reached]);
    });

    it(`is refused on ${path} when a page on another origin adds the header`, async () => {
      // the CORS allow-list lets a few origins besides the app send it
      const res = await send(
        'POST',
        path,
        {
          ...json,
          ...cookie(),
          auth: 'anything',
          origin: 'http://localhost:6274',
        },
        '{}'
      );
      assert.equal(res.status, 403);
      assert.deepEqual(calls, []);
    });

    it(`goes through on ${path} with the header next to a stored cookie`, async () => {
      // a native client keeps the cookie it was handed at sign-in and sends
      // no Origin; a page on another site cannot add the header at all
      const res = await send(
        'POST',
        path,
        { ...json, ...cookie(), auth: session },
        '{}'
      );
      assert.equal(res.status, 201);
      assert.deepEqual(calls, [reached]);
    });
  }

  it('signs out a session that is not valid, from the app too (the control for "not signed out")', async () => {
    const res = await send(
      'POST',
      '/billing/cancel',
      { ...json, cookie: 'auth=not-a-session', origin: FRONTEND },
      '{}'
    );
    assert.equal(res.status, 401);
    assert.equal(res.headers.logout, 'true');
    assert.ok(
      String(res.headers['set-cookie']).startsWith('auth=;'),
      String(res.headers['set-cookie'])
    );
    assert.deepEqual(calls, []);
  });

  it('leaves reads alone, whoever asks', async () => {
    const res = await send('GET', '/billing/', {
      ...cookie(),
      origin: 'https://evil.example',
    });
    assert.equal(res.status, 200);
  });

  it('leaves a webhook alone, cookie or not', async () => {
    const res = await send(
      'POST',
      '/payment/stripe',
      { ...json, ...cookie(), origin: 'https://evil.example' },
      '{}'
    );
    assert.equal(res.status, 201);
    assert.deepEqual(calls, ['webhook:stripe']);
  });

  it('answers only the organization id when the key is rotated', async () => {
    const res = await send(
      'POST',
      '/user/api-key/rotate',
      { ...json, ...cookie(), origin: FRONTEND },
      '{}'
    );
    assert.equal(res.status, 201);
    assert.deepEqual(JSON.parse(res.body), { id: 'org-1' });

    // The answer is the repository's own: it selects the id and nothing else
    const repository = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../libraries/nestjs-libraries/src/database/prisma/organizations/organization.repository.ts',
          import.meta.url
        )
      ),
      'utf8'
    );
    const update = repository.slice(
      repository.indexOf('updateApiKey(orgId: string)'),
      repository.indexOf('async getOrgsByUserId(')
    );
    assert.match(update, /select: \{ id: true \}/);
  });
});
