import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { Logger } from '@nestjs/common';
import { fileURLToPath } from 'node:url';

process.env.JWT_SECRET ||= 'team-members-spec-secret';
process.env.FRONTEND_URL ||= 'https://app.example.com';

let OrganizationService: any;
before(async () => {
  ({ OrganizationService } = await import('./organization.service.ts'));
});

// The workspace as the auth middleware hands it over: the caller's own
// membership is users[0].
const orgAs = (role: string) =>
  ({ id: 'org-1', name: 'Acme', users: [{ role }] }) as any;

const member = (role: string) => ({
  role,
  disabled: false,
  user: {
    id: 'member-1',
    email: 'member@example.com',
    name: 'Member',
    deletedAt: null,
  },
});

// The service over a repository holding one member, and a notification
// service whose sendEmail does what `send` does.
const service = (
  target: ReturnType<typeof member>,
  send: () => Promise<unknown> = async () => undefined,
  superAdmins = 1
) => {
  const sent: unknown[][] = [];
  const updated: unknown[][] = [];
  const deleted: unknown[][] = [];
  return {
    sent,
    updated,
    deleted,
    service: new OrganizationService(
      {
        getMembership: async () => target,
        updateMemberRole: async (...args: unknown[]) => {
          updated.push(args);
        },
        getOrgsByUserId: async () => [
          { id: 'org-1', users: [{ role: target.role }] },
        ],
        countSuperAdmins: async () => superAdmins,
        deleteTeamMember: async (...args: unknown[]) => {
          deleted.push(args);
          return { id: 'membership-1' };
        },
      },
      {
        sendEmail: async (...args: unknown[]) => {
          sent.push(args);
          return send();
        },
      }
    ),
  };
};

describe('changing a team member role', () => {
  it('lets only the Super Admin change it', async () => {
    for (const role of ['ADMIN', 'USER']) {
      const { service: s, updated, sent } = service(member('USER'));
      await assert.rejects(
        s.changeTeamRole(orgAs(role), 'member-1', 'ADMIN'),
        (err: any) =>
          err.getStatus() === 403 &&
          /Only the Super Admin can change team member roles/.test(err.message)
      );
      assert.equal(updated.length, 0);
      assert.equal(sent.length, 0);
    }
  });

  it('never changes the Super Admin role', async () => {
    const { service: s, updated } = service(member('SUPERADMIN'));
    await assert.rejects(
      s.changeTeamRole(orgAs('SUPERADMIN'), 'member-1', 'ADMIN'),
      (err: any) =>
        err.getStatus() === 403 &&
        /The Super Admin role cannot be changed/.test(err.message)
    );
    assert.equal(updated.length, 0);
  });

  it('changes it and emails the member', async () => {
    const { service: s, updated, sent } = service(member('USER'));
    const answer = await s.changeTeamRole(
      orgAs('SUPERADMIN'),
      'member-1',
      'ADMIN'
    );
    assert.deepEqual(answer, { role: 'ADMIN' });
    assert.deepEqual(updated, [['org-1', 'member-1', 'ADMIN']]);
    assert.equal(sent.length, 1);
    const [to, subject, html] = sent[0] as string[];
    assert.equal(to, 'member@example.com');
    assert.equal(subject, 'Your role in Acme changed');
    assert.match(html, /Admin/);
  });

  it('sends nothing when the role is already the one asked for', async () => {
    const { service: s, updated, sent } = service(member('ADMIN'));
    const answer = await s.changeTeamRole(
      orgAs('SUPERADMIN'),
      'member-1',
      'ADMIN'
    );
    assert.deepEqual(answer, { role: 'ADMIN' });
    assert.equal(updated.length, 0);
    assert.equal(sent.length, 0);
  });

  it('keeps the change and answers emailFailed when the email cannot be queued', async (t) => {
    const error = t.mock.method(Logger.prototype, 'error', () => undefined);
    const { service: s, updated } = service(member('ADMIN'), async () => {
      throw new Error('Temporal is unreachable');
    });
    const answer = await s.changeTeamRole(
      orgAs('SUPERADMIN'),
      'member-1',
      'USER'
    );
    assert.deepEqual(answer, { role: 'USER', emailFailed: true });
    assert.equal(updated.length, 1);
    // Logged with the workspace, never the member's address.
    const line = String(error.mock.calls[0].arguments[0]);
    assert.match(line, /org-1/);
    assert.doesNotMatch(line, /member@example\.com/);
  });

  it('shows the role picker to the Super Admin only and warns on emailFailed', () => {
    const teams = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../../apps/frontend/src/components/settings/teams.component.tsx',
          import.meta.url
        )
      ),
      'utf8'
    );
    assert.match(
      teams,
      /const canChangeRole =\s*user\?\.role === 'SUPERADMIN' && p\.role !== 'SUPERADMIN';/
    );
    assert.match(teams, /\{canChangeRole \? \(\s*<select/);
    assert.match(teams, /'role_updated_email_failed'/);
  });
});

describe('removing a team member', () => {
  it('lets an admin remove another admin', async () => {
    const { service: s, deleted } = service(member('ADMIN'));
    await s.deleteTeamMember(orgAs('ADMIN'), 'member-1', 'caller-1');
    assert.deepEqual(deleted, [['org-1', 'member-1']]);
  });

  it('refuses an admin removing the Super Admin', async () => {
    const { service: s, deleted } = service(member('SUPERADMIN'), undefined, 2);
    await assert.rejects(
      s.deleteTeamMember(orgAs('ADMIN'), 'member-1', 'caller-1'),
      (err: any) => err.getStatus() === 403
    );
    assert.equal(deleted.length, 0);
  });

  it('still refuses removing yourself and the last Super Admin', async () => {
    const self = service(member('ADMIN'));
    await assert.rejects(
      self.service.deleteTeamMember(orgAs('ADMIN'), 'member-1', 'member-1'),
      /Use leave workspace to remove yourself/
    );
    assert.equal(self.deleted.length, 0);

    const last = service(member('SUPERADMIN'), undefined, 1);
    await assert.rejects(
      last.service.deleteTeamMember(
        orgAs('SUPERADMIN'),
        'member-1',
        'caller-1'
      ),
      /The last Super Admin cannot be removed/
    );
    assert.equal(last.deleted.length, 0);
  });
});
