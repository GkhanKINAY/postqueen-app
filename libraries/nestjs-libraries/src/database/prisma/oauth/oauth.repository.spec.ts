import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { OAuthRepository } from './oauth.repository.ts';

// Same loader hook as oauth.hubspot.spec.ts: the service imports the media
// service, whose upload code imports `file-type`.
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../../node_modules/file-type/source/index.js',
              import.meta.url,
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let OAuthService: any;
let AuthService: any;
before(async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'spec-secret';
  if (canLoadService) {
    ({ OAuthService } = await import('./oauth.service.ts'));
    ({ AuthService } =
      await import('../../../../../helpers/src/auth/auth.service.ts'));
  }
});

// The tables are in memory and answer the way Prisma does, as in
// sets.signatures.ids.spec.ts. Every call waits a turn first, so two
// requests running at once both read before either writes, as two token
// requests can on the server.
type Row = Record<string, any> & { id: string };

const matches = (row: Row, where: Record<string, any>) =>
  Object.entries(where).every(([key, value]) =>
    value && typeof value === 'object' && 'not' in value
      ? row[key] !== value.not
      : row[key] === value,
  );

const turn = () => new Promise((resolve) => setImmediate(resolve));

const table = (rows: Row[]) => {
  return {
    rows,
    findFirst: async ({ where }: any) => {
      await turn();
      return rows.find((row) => matches(row, where)) ?? null;
    },
    updateMany: async ({ where, data }: any) => {
      await turn();
      const found = rows.filter((row) => matches(row, where));
      found.forEach((row) => Object.assign(row, data));
      return { count: found.length };
    },
  };
};

const isNotFound = (err: unknown) => err instanceof NotFoundException;

describe('revoking an approved app', () => {
  let authorizations: ReturnType<typeof table>;
  const repository = () =>
    new OAuthRepository(
      {} as any,
      { model: { oAuthAuthorization: authorizations } } as any,
    );

  beforeEach(() => {
    authorizations = table([
      { id: 'auth-own', userId: 'user-1', revokedAt: null },
      {
        id: 'auth-revoked',
        userId: 'user-1',
        revokedAt: new Date('2026-12-01'),
      },
      { id: 'auth-other', userId: 'user-2', revokedAt: null },
    ]);
  });

  it('answers 404 for an id it does not have, one of another person, or one already revoked', async () => {
    for (const id of ['auth-missing', 'auth-other', 'auth-revoked']) {
      await assert.rejects(
        repository().revokeAuthorization('user-1', id),
        isNotFound,
        id,
      );
    }
    assert.equal(authorizations.rows[2].revokedAt, null);
    assert.deepEqual(authorizations.rows[1].revokedAt, new Date('2026-12-01'));
  });

  it('revokes its own', async () => {
    await repository().revokeAuthorization('user-1', 'auth-own');
    assert.ok(authorizations.rows[0].revokedAt instanceof Date);
  });
});

describe('the authorization code', { skip: !canLoadService }, () => {
  let apps: ReturnType<typeof table>;
  let authorizations: ReturnType<typeof table>;
  const service = () =>
    new OAuthService(
      new OAuthRepository(
        { model: { oAuthApp: apps } } as any,
        { model: { oAuthAuthorization: authorizations } } as any,
      ),
      {},
      {},
    );
  let answered: any;
  const exchange = () =>
    service()
      .exchangeCodeForToken('the-code', 'pca_app', 'pcs_secret')
      .then(
        (token: any) => {
          answered = token;
          return token.access_token as string;
        },
        (err: any) => {
          const { error, error_description } = err.getResponse();
          return `${err.getStatus()} ${error}${
            error_description ? `: ${error_description}` : ''
          }`;
        },
      );

  beforeEach(() => {
    apps = table([
      {
        id: 'app-1',
        clientId: 'pca_app',
        clientSecret: AuthService.fixedEncryption('pcs_secret'),
        dynamic: false,
        tokenEndpointAuthMethod: null,
        deletedAt: null,
      },
    ]);
    authorizations = table([
      {
        id: 'auth-1',
        oauthAppId: 'app-1',
        organizationId: 'org-1',
        organization: { paymentId: 'cus_1' },
        authorizationCode: AuthService.fixedEncryption('the-code'),
        codeExpiresAt: new Date(Date.now() + 60_000),
        codeChallenge: null,
        redirectUri: null,
        accessToken: null,
        revokedAt: null,
      },
    ]);
  });

  it('is exchanged once, and the token stored is the one handed out', async () => {
    const token = await exchange();
    assert.match(token, /^pos_/);
    // the workspace and its customer, read with the code
    assert.equal(answered.id, 'org-1');
    assert.equal(answered.cus, 'cus_1');
    assert.equal(
      authorizations.rows[0].accessToken,
      AuthService.fixedEncryption(token),
    );
    assert.equal(authorizations.rows[0].authorizationCode, null);
    assert.equal(await exchange(), '400 invalid_grant');
  });

  // Both requests found the row before either wrote: the update went by id
  // alone, so both got a token. Now one does, and the other is refused.
  it('hands out one token when it is exchanged twice at once', async () => {
    const results = await Promise.all([exchange(), exchange()]);
    const tokens = results.filter((r) => r.startsWith('pos_'));
    assert.equal(tokens.length, 1);
    assert.deepEqual(
      results.filter((r) => !r.startsWith('pos_')),
      ['400 invalid_grant: Code has already been used'],
    );
    assert.equal(
      authorizations.rows[0].accessToken,
      AuthService.fixedEncryption(tokens[0]),
    );
  });

  // A new consent between the read and the write puts a new code on the
  // row: the old code must not take the token that belongs to it
  it('is refused once a new consent replaced it', async () => {
    const read = authorizations.findFirst;
    authorizations.findFirst = async (args: any) => {
      const row = await read(args);
      authorizations.rows[0].authorizationCode =
        AuthService.fixedEncryption('a-newer-code');
      return row;
    };
    assert.equal(
      await exchange(),
      '400 invalid_grant: Code has already been used',
    );
    assert.equal(authorizations.rows[0].accessToken, null);
    assert.equal(
      authorizations.rows[0].authorizationCode,
      AuthService.fixedEncryption('a-newer-code'),
    );
  });
});
