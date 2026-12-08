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
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  // the issuer every authorization response names
  process.env.NEXT_PUBLIC_BACKEND_URL ||= 'https://app.example/api';
  if (!canLoad) {
    return;
  }
  ({ OAuthAuthorizedController } = await import('./oauth.controller.ts'));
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
