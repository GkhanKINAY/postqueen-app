import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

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

// A static app approved by a member whose active workspace is org-1
const approve = async (body: Record<string, unknown>) => {
  const codes: string[] = [];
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
  });
  try {
    const result = await controller.approveOrDeny(
      { client_id: 'pca_app', state: 's', ...body },
      { id: 'user-1' },
      { id: 'org-1' }
    );
    return { result, codes };
  } catch (err: any) {
    if (typeof err?.getStatus !== 'function') {
      throw err;
    }
    return { status: err.getStatus(), codes };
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
});
