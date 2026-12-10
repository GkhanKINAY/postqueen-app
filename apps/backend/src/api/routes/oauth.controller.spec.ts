import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

// As in no.auth.integrations.controller.spec.ts: the controller imports the
// OAuth service, whose media service imports `file-type` and `mime`, which
// tsx would otherwise resolve to their declarations.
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

let OAuthAuthorizedController: any;
let OAuthController: any;
let ApprovedAppsController: any;
let OAuthService: any;
let OAuthRepository: any;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  // the issuer every authorization response names
  process.env.NEXT_PUBLIC_BACKEND_URL ||= 'https://app.example/api';
  if (!canLoad) {
    return;
  }
  ({ OAuthAuthorizedController, OAuthController } = await import(
    './oauth.controller.ts'
  ));
  ({ ApprovedAppsController } = await import('./approved-apps.controller.ts'));
  ({ OAuthService } = await import(
    '../../../../../libraries/nestjs-libraries/src/database/prisma/oauth/oauth.service.ts'
  ));
  ({ OAuthRepository } = await import(
    '../../../../../libraries/nestjs-libraries/src/database/prisma/oauth/oauth.repository.ts'
  ));
});

// A static app approved by a member whose active workspace is org-1, an
// admin unless the role says otherwise. The policy answers as
// PermissionsService does for Sections.ADMIN.
const approve = async (body: Record<string, unknown>, role = 'ADMIN') => {
  const codes: string[] = [];
  const asked: unknown[] = [];
  const controller = new OAuthAuthorizedController({
    validateAuthorizationRequest: async () => ({
      id: 'app-1',
      clientId: 'pca_app',
      dynamic: false,
      redirectUrl: 'https://client.example/callback',
    }),
    pkceBinding: () => undefined,
    createAuthorizationCode: async (
      _app: string,
      _user: string,
      org: string
    ) => {
      codes.push(org);
      return 'the-code';
    },
  }, {
    check: async (
      _org: string,
      _createdAt: Date,
      permission: string,
      policies: unknown[]
    ) => {
      asked.push(...policies);
      return { can: () => ['ADMIN', 'SUPERADMIN'].includes(permission) };
    },
  });
  try {
    const result = await controller.approveOrDeny(
      { client_id: 'pca_app', state: 's', ...body },
      { id: 'user-1' },
      { id: 'org-1', users: [{ role }] }
    );
    return { result, codes, asked };
  } catch (err: any) {
    if (typeof err?.getStatus !== 'function') {
      throw err;
    }
    return { status: err.getStatus(), codes, asked };
  }
};

describe('approving an OAuth app', { skip: !canLoad }, () => {
  it('grants the workspace the consent screen named', async () => {
    const { result, codes } = await approve({
      action: 'approve',
      organization_id: 'org-1',
    });
    assert.match(result.redirect, /^https:\/\/client\.example\/callback\?code=the-code/);
    assert.deepEqual(codes, ['org-1']);
  });

  it('answers 409, and grants nothing, once the active workspace is another', async () => {
    const { status, codes } = await approve({
      action: 'approve',
      organization_id: 'org-2',
    });
    assert.equal(status, 409);
    assert.deepEqual(codes, []);
  });

  it('keeps working for a client that names no workspace', async () => {
    const { result, codes } = await approve({ action: 'approve' });
    assert.ok(result.redirect);
    assert.deepEqual(codes, ['org-1']);
  });

  it('still lets the person deny', async () => {
    const { result, codes } = await approve({
      action: 'deny',
      organization_id: 'org-2',
    });
    assert.match(result.redirect, /error=access_denied/);
    assert.deepEqual(codes, []);
  });

  // The token is the whole organization's: only an admin hands it out
  it('refuses a member who is not an admin, and grants nothing', async () => {
    const { status, codes, asked } = await approve(
      { action: 'approve', organization_id: 'org-1' },
      'USER'
    );
    // a role, not the plan: nothing paying would change
    assert.equal(status, 403);
    assert.deepEqual(codes, []);
    assert.deepEqual(asked, [['create', 'admin']]);
  });

  // Denying hands out nothing. Refused as well, the member was stuck on the
  // page and the client waited for an answer that never came.
  it('lets a member who is not an admin deny, and tells the client', async () => {
    const { result, codes } = await approve(
      { action: 'deny', organization_id: 'org-1' },
      'USER'
    );
    assert.match(
      result.redirect,
      /^https:\/\/client\.example\/callback\?error=access_denied&state=s&iss=/
    );
    assert.deepEqual(codes, []);
  });

  it('no longer puts the admin policy on the whole route', async () => {
    const { CHECK_POLICIES_KEY } = await import(
      '../../services/auth/permissions/permissions.ability.ts'
    );
    assert.equal(
      Reflect.getMetadata(
        CHECK_POLICIES_KEY,
        OAuthAuthorizedController.prototype.approveOrDeny
      ),
      undefined
    );
  });
});

// A client that registered itself named itself, as does an app a workspace
// admin created; the consent screen says so and names where the answer goes
describe('the consent screen of an app nobody checked', { skip: !canLoad }, () => {
  const consent = async (app: Record<string, unknown>, redirectUri?: string) =>
    (
      await new OAuthController({
        validateAuthorizationRequest: async () => ({
          ...oauthApp,
          picture: null,
          ...app,
        }),
      }).authorize({
        client_id: 'pcd_app',
        response_type: 'code',
        redirect_uri: redirectUri,
      })
    ).app;

  it('names the host the answer goes to', async () => {
    const cases: [string, string][] = [
      ['https://claude.ai/api/mcp/auth_callback', 'claude.ai'],
      ['http://127.0.0.1:33418/callback', '127.0.0.1:33418'],
      ['cursor://anysphere.cursor-mcp/oauth/callback', 'cursor://anysphere.cursor-mcp'],
    ];
    for (const [redirectUri, host] of cases) {
      const app = await consent({ dynamic: true, redirectUrl: redirectUri }, redirectUri);
      assert.equal(app.dynamic, true);
      assert.equal(app.redirectHost, host, redirectUri);
    }
  });

  // Any workspace admin can create one in Settings > Developers and name it
  // as they like: the screen names where its answer goes as well.
  it('names the host of an app registered in Settings', async () => {
    const app = await consent({ dynamic: false });
    assert.equal(app.dynamic, false);
    assert.equal(app.firstParty, false);
    assert.equal(app.redirectHost, 'client.example');
  });

  it('says nothing more of the apps this install connects itself', async () => {
    const saved = {
      openAi: process.env.OPENAI_OAUTH_CLIENT_ID,
      hubspot: process.env.HUBSPOT_OAUTH_CLIENT_ID,
    };
    process.env.OPENAI_OAUTH_CLIENT_ID = 'pca_chatgpt';
    process.env.HUBSPOT_OAUTH_CLIENT_ID = 'pca_hubspot';
    try {
      for (const clientId of ['pca_chatgpt', 'pca_hubspot']) {
        const app = await consent({ dynamic: false, clientId });
        assert.equal(app.firstParty, true, clientId);
        assert.equal(app.redirectHost, undefined, clientId);
      }
      // a client that registered itself under one of those ids is not one
      const named = await consent(
        { dynamic: true, clientId: 'pca_chatgpt' },
        'https://claude.ai/api/mcp/auth_callback'
      );
      assert.equal(named.firstParty, false);
      assert.equal(named.redirectHost, 'claude.ai');
    } finally {
      for (const [key, value] of [
        ['OPENAI_OAUTH_CLIENT_ID', saved.openAi],
        ['HUBSPOT_OAUTH_CLIENT_ID', saved.hubspot],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });
});

// The real route behind its guard, the service faked: the status and the
// limit header of each of `times` requests, with `env` set to `limit`
const capped = async (
  path: string,
  env: string,
  limit: string | undefined,
  times: number,
  service: Record<string, unknown>,
  body: Record<string, unknown>
) => {
  const { Module } = await import('@nestjs/common');
  const { NestFactory } = await import('@nestjs/core');
  const { ThrottlerModule } = await import('@nestjs/throttler');
  const { MemoryThrottlerStorage } = await import(
    '../../../../../libraries/nestjs-libraries/src/throttler/throttler.storage.ts'
  );
  const previous = process.env[env];
  if (limit === undefined) {
    delete process.env[env];
  } else {
    process.env[env] = limit;
  }

  @Module({
    imports: [
      ThrottlerModule.forRoot({
        throttlers: [{ ttl: 3600000, limit: 1000 }],
        storage: new MemoryThrottlerStorage(),
      }),
    ],
    controllers: [OAuthController],
  })
  class CappedModule {}

  const app = await NestFactory.create(CappedModule, { logger: false });
  // tsx emits no constructor metadata for Nest to inject by, so the
  // service is handed to the controller instance
  app.get(OAuthController)._oauthService = service;
  try {
    await app.listen(0, '127.0.0.1');
    const url = `${await app.getUrl()}${path}`;
    const answers: string[] = [];
    for (let i = 0; i < times; i++) {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      answers.push(`${res.status} ${res.headers.get('x-ratelimit-limit')}`);
    }
    return answers;
  } finally {
    await app.close();
    if (previous === undefined) {
      delete process.env[env];
    } else {
      process.env[env] = previous;
    }
  }
};

describe('dynamic client registration', { skip: !canLoad }, () => {
  const register = (limit: string | undefined, times: number) =>
    capped(
      '/oauth/register',
      'OAUTH_REGISTER_LIMIT',
      limit,
      times,
      { registerDynamicClient: async () => ({ client_id: 'pcd_x' }) },
      { redirect_uris: ['https://client.example/cb'] }
    );

  it('is capped per client address, 60 an hour unless OAUTH_REGISTER_LIMIT says otherwise', async () => {
    assert.deepEqual(await register(undefined, 1), ['201 60']);
    assert.deepEqual(await register('', 1), ['201 60']);
    assert.deepEqual(await register('abc', 1), ['201 60']);
    assert.deepEqual(await register('2', 3), ['201 2', '201 2', '429 null']);
  });

  it('takes up to ten redirect URIs of a URL length, and a sane name', async () => {
    const { RegisterClientDto } = await import(
      '../../../../../libraries/nestjs-libraries/src/dtos/oauth/register-client.dto.ts'
    );
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const errors = async (body: Record<string, unknown>) =>
      (await validate(plainToInstance(RegisterClientDto, body))).map(
        (error) => error.property
      );
    const uri = 'https://client.example/callback';

    assert.deepEqual(
      await errors({ redirect_uris: Array(10).fill(uri), client_name: 'Claude' }),
      []
    );
    assert.deepEqual(await errors({ redirect_uris: Array(11).fill(uri) }), [
      'redirect_uris',
    ]);
    assert.deepEqual(
      await errors({ redirect_uris: [`${uri}?${'a'.repeat(2048)}`] }),
      ['redirect_uris']
    );
    assert.deepEqual(
      await errors({ redirect_uris: [uri], client_name: 'n'.repeat(257) }),
      ['client_name']
    );
  });
});

// A media row as Prisma stores it, the owner's organization included
const picture = {
  id: 'media-1',
  organizationId: 'org-owner',
  name: 'logo.png',
  path: 'https://uploads.example/logo.png',
  deletedAt: null,
};
const oauthApp = {
  id: 'app-1',
  organizationId: 'org-owner',
  name: 'Client',
  description: 'Posts for you',
  clientId: 'pca_app',
  clientSecret: 'encrypted-client-secret',
  redirectUrl: 'https://client.example/callback',
  dynamic: false,
  picture,
};

// What Prisma answers for a select, so a field the query does not ask for is
// not in the answer; an include answers the whole row
const answer = (row: any, args: any): any => {
  if (!args?.select) {
    return row;
  }
  return Object.fromEntries(
    Object.entries(args.select).map(([key, value]: [string, any]) => [
      key,
      value === true || row[key] == null ? row[key] : answer(row[key], value),
    ])
  );
};

const fields = (value: unknown): string[] =>
  value && typeof value === 'object'
    ? Object.entries(value).flatMap(([key, inner]) => [key, ...fields(inner)])
    : [];

describe('what the OAuth routes answer', { skip: !canLoad }, () => {
  it("shows the consent screen the app's picture, not its media row", async () => {
    const controller = new OAuthController({
      validateAuthorizationRequest: async () => oauthApp,
    });
    const { app } = await controller.authorize({
      client_id: 'pca_app',
      response_type: 'code',
    });
    assert.deepEqual(app.picture, { path: 'https://uploads.example/logo.png' });
    assert.ok(!fields(app).includes('organizationId'));
    assert.ok(!fields(app).includes('clientSecret'));

    const bare = await new OAuthController({
      validateAuthorizationRequest: async () => ({ ...oauthApp, picture: null }),
    }).authorize({ client_id: 'pca_app', response_type: 'code' });
    assert.equal(bare.app.picture, null);
  });

  // with the name of the workspace each approval is for: the same app
  // approved in two workspaces is two rows
  it('lists approved apps without their tokens, codes or client secrets', async () => {
    const row = {
      id: 'auth-1',
      userId: 'user-1',
      organizationId: 'org-1',
      oauthAppId: 'app-1',
      accessToken: 'encrypted-access-token',
      authorizationCode: 'encrypted-code',
      codeChallenge: 'challenge',
      createdAt: new Date('2026-12-01T00:00:00Z'),
      revokedAt: null,
      oauthApp,
      organization: { id: 'org-1', name: 'Acme', apiKey: 'encrypted-api-key' },
    };
    const repository = new OAuthRepository(
      {},
      {
        model: {
          oAuthAuthorization: {
            findMany: async (args: any) => [answer(row, args)],
          },
        },
      }
    );
    const [listed] = await new ApprovedAppsController(
      new OAuthService(repository, {}, {})
    ).list({ id: 'user-1' });

    assert.deepEqual(listed, {
      id: 'auth-1',
      createdAt: row.createdAt,
      oauthApp: {
        name: 'Client',
        description: 'Posts for you',
        picture: { path: 'https://uploads.example/logo.png' },
      },
      organization: { name: 'Acme' },
    });
  });
});

describe('the OAuth token route', { skip: !canLoad }, () => {
  // What reached the service, or the status the route answered
  const token = async (
    body: Record<string, unknown>,
    authorization?: string
  ) => {
    const calls: unknown[][] = [];
    const controller = new OAuthController({
      refreshAccessToken: async (...args: unknown[]) => {
        calls.push(['refresh', ...args]);
        return { access_token: 'pos_x' };
      },
      exchangeCodeForToken: async (...args: unknown[]) => {
        calls.push(['code', ...args]);
        return { access_token: 'pos_y' };
      },
    });
    try {
      await controller.token(body, authorization);
      return calls;
    } catch (err: any) {
      return `${err.getStatus()} ${err.getResponse()?.error}`;
    }
  };

  it('hands the refresh grant to the service with the client and its secret', async () => {
    assert.deepEqual(
      await token({
        grant_type: 'refresh_token',
        client_id: 'pca_app',
        client_secret: 'pcs_secret',
        refresh_token: 'pos_x',
      }),
      [['refresh', 'pca_app', 'pos_x', 'pcs_secret']]
    );
    const basic = `Basic ${Buffer.from('pca_app:pcs_secret').toString('base64')}`;
    assert.deepEqual(
      await token({ grant_type: 'refresh_token', refresh_token: 'pos_x' }, basic),
      [['refresh', 'pca_app', 'pos_x', 'pcs_secret']]
    );
  });

  it('refuses a refresh without a client before the service is asked', async () => {
    assert.equal(
      await token({ grant_type: 'refresh_token', refresh_token: 'pos_x' }),
      '401 invalid_client'
    );
  });

  it('takes a refresh grant without a code, and a code grant only with one', async () => {
    const { TokenExchangeDto } = await import(
      '../../../../../libraries/nestjs-libraries/src/dtos/oauth/token-exchange.dto.ts'
    );
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const errors = async (body: Record<string, unknown>) =>
      (await validate(plainToInstance(TokenExchangeDto, body))).map(
        (error) => error.property
      );
    assert.deepEqual(
      await errors({ grant_type: 'refresh_token', refresh_token: 'pos_x' }),
      []
    );
    assert.deepEqual(await errors({ grant_type: 'authorization_code' }), [
      'code',
    ]);
  });

  it('still refuses any other grant', async () => {
    assert.equal(
      await token({ grant_type: 'client_credentials', client_id: 'pca_app' }),
      '400 unsupported_grant_type'
    );
  });

  it('is capped per client address, 120 an hour unless OAUTH_TOKEN_LIMIT says otherwise', async () => {
    const exchange = (limit: string | undefined, times: number) =>
      capped(
        '/oauth/token',
        'OAUTH_TOKEN_LIMIT',
        limit,
        times,
        { exchangeCodeForToken: async () => ({ access_token: 'pos_y' }) },
        { grant_type: 'authorization_code', client_id: 'pca_app', code: 'c' }
      );
    assert.deepEqual(await exchange(undefined, 1), ['200 120']);
    assert.deepEqual(await exchange('abc', 1), ['200 120']);
    assert.deepEqual(await exchange('2', 3), ['200 2', '200 2', '429 null']);
  });
});
