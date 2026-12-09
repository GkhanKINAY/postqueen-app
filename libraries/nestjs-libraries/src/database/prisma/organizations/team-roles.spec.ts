import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  canChangeRole,
  canLeaveWorkspace,
  canRemoveMember,
  canTransferOwnership,
  isLastSuperAdmin,
  roleLevel,
} from './team-roles.ts';

describe('roleLevel', () => {
  it('orders USER < ADMIN < SUPERADMIN', () => {
    assert.equal(roleLevel('USER'), 0);
    assert.equal(roleLevel('ADMIN'), 1);
    assert.equal(roleLevel('SUPERADMIN'), 2);
  });
});

describe('canRemoveMember', () => {
  it('lets SUPERADMIN remove USER and ADMIN', () => {
    assert.equal(canRemoveMember('SUPERADMIN', 'USER'), true);
    assert.equal(canRemoveMember('SUPERADMIN', 'ADMIN'), true);
  });

  // As upstream's `myLevel < userLevel`; the service still refuses the last
  // one (isLastSuperAdmin), so a workspace never loses its owner
  it('lets one of two SUPERADMINs remove the other', () => {
    assert.equal(canRemoveMember('SUPERADMIN', 'SUPERADMIN'), true);
  });

  // Upstream: an admin may remove another admin (owner, 2026-12-09)
  it('lets ADMIN remove USER and another ADMIN, never the SUPERADMIN', () => {
    assert.equal(canRemoveMember('ADMIN', 'USER'), true);
    assert.equal(canRemoveMember('ADMIN', 'ADMIN'), true);
    assert.equal(canRemoveMember('ADMIN', 'SUPERADMIN'), false);
  });

  it('never lets a USER remove anyone', () => {
    assert.equal(canRemoveMember('USER', 'USER'), false);
    assert.equal(canRemoveMember('USER', 'ADMIN'), false);
  });
});

describe('canChangeRole', () => {
  it('lets SUPERADMIN switch USER and ADMIN, never promote to SUPERADMIN', () => {
    assert.equal(
      canChangeRole({ myRole: 'SUPERADMIN', targetRole: 'USER', nextRole: 'ADMIN' }),
      true
    );
    assert.equal(
      canChangeRole({ myRole: 'SUPERADMIN', targetRole: 'ADMIN', nextRole: 'USER' }),
      true
    );
    assert.equal(
      canChangeRole({
        myRole: 'SUPERADMIN',
        targetRole: 'USER',
        nextRole: 'SUPERADMIN',
      }),
      false
    );
  });

  // Upstream: only the super admin changes roles (owner, 2026-12-09)
  it('forbids ADMIN and USER from changing any role', () => {
    assert.equal(
      canChangeRole({ myRole: 'ADMIN', targetRole: 'ADMIN', nextRole: 'USER' }),
      false
    );
    assert.equal(
      canChangeRole({ myRole: 'ADMIN', targetRole: 'USER', nextRole: 'ADMIN' }),
      false
    );
    assert.equal(
      canChangeRole({ myRole: 'USER', targetRole: 'USER', nextRole: 'ADMIN' }),
      false
    );
  });

  it('never changes a SUPERADMIN', () => {
    assert.equal(
      canChangeRole({
        myRole: 'SUPERADMIN',
        targetRole: 'SUPERADMIN',
        nextRole: 'ADMIN',
      }),
      false
    );
  });
});

describe('isLastSuperAdmin / leave / transfer', () => {
  it('refuses dropping the last SUPERADMIN', () => {
    assert.equal(isLastSuperAdmin(1, 'SUPERADMIN'), true);
    assert.equal(isLastSuperAdmin(2, 'SUPERADMIN'), false);
    assert.equal(canLeaveWorkspace({ myRole: 'SUPERADMIN', superAdminCount: 1 }), false);
    assert.equal(canLeaveWorkspace({ myRole: 'ADMIN', superAdminCount: 1 }), true);
  });

  it('transfers only SUPERADMIN → ADMIN with confirm', () => {
    assert.equal(
      canTransferOwnership({ myRole: 'SUPERADMIN', targetRole: 'ADMIN', confirm: true }),
      true
    );
    assert.equal(
      canTransferOwnership({ myRole: 'SUPERADMIN', targetRole: 'ADMIN', confirm: false }),
      false
    );
    assert.equal(
      canTransferOwnership({ myRole: 'SUPERADMIN', targetRole: 'USER', confirm: true }),
      false
    );
    assert.equal(
      canTransferOwnership({ myRole: 'ADMIN', targetRole: 'ADMIN', confirm: true }),
      false
    );
  });
});

describe('leaveWorkspace', () => {
  const service = readFileSync(
    fileURLToPath(new URL('./organization.service.ts', import.meta.url)),
    'utf8'
  );
  const leave = service.slice(
    service.indexOf('async leaveWorkspace('),
    service.indexOf('async updateOrganizationName(')
  );

  // The auth middleware needs one workspace to sign a request into, so an
  // account left with none is refused everywhere.
  it('refuses to leave the only workspace', () => {
    assert.match(leave, /getOrgsByUserId\(userId\)/);
    assert.match(leave, /f\.id !== org\.id && !f\.users\[0\]\?\.disabled/);
    assert.match(leave, /You cannot leave your only workspace/);
    assert.ok(
      leave.indexOf('only workspace') < leave.indexOf('deleteTeamMember('),
      'the check comes before the membership is removed'
    );
  });
});
