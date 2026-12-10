import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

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
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let OAuthService: any;
before(async () => {
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'spec-secret';
  if (canLoadService) {
    ({ OAuthService } = await import('./oauth.service.ts'));
  }
});

// An access token approved by user-1 for org-1, and the approver's membership
// there as it is now.
const service = (membership: Record<string, unknown> | null) =>
  new OAuthService(
    {
      findByAccessToken: async () => ({
        id: 'auth-1',
        userId: 'user-1',
        organizationId: 'org-1',
        oauthApp: { clientId: 'pca_app', dynamic: false },
        user: { id: 'user-1', email: 'admin@example.com' },
      }),
    },
    {},
    {
      getMembership: async (orgId: string, userId: string) =>
        orgId === 'org-1' && userId === 'user-1' ? membership : null,
    }
  );
const lookup = (membership: Record<string, unknown> | null) =>
  service(membership).getOrgByOAuthToken('pos_token');
const grant = (membership: Record<string, unknown> | null) =>
  service(membership).getOAuthGrant('pos_token');

const member = (extra: Record<string, unknown> = {}) => ({
  role: 'ADMIN',
  disabled: false,
  user: { deletedAt: null },
  ...extra,
});

describe('the person an OAuth token acts for', { skip: !canLoadService }, () => {
  for (const role of ['ADMIN', 'SUPERADMIN']) {
    it(`lets the token act while its approver is ${role}`, async () => {
      const authorization = await lookup(member({ role }));
      assert.equal(authorization?.organizationId, 'org-1');
    });
  }

  it('stops the token once its approver is no longer an admin, and says so', async () => {
    assert.equal(await lookup(member({ role: 'USER' })), null);
    assert.deepEqual(await grant(member({ role: 'USER' })), {
      refused: 'not_admin',
    });
  });

  it('stops the token once its approver left, was disabled or deleted the account', async () => {
    assert.deepEqual(await grant(null), { refused: 'invalid' });
    assert.equal(await lookup(null), null);
    assert.equal(await lookup(member({ disabled: true })), null);
    assert.equal(
      await lookup(member({ user: { deletedAt: new Date() } })),
      null
    );
  });
});
