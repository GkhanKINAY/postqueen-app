import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { before, describe, it } from 'node:test';
import { Logger } from '@nestjs/common';
import { fileURLToPath } from 'node:url';

process.env.JWT_SECRET ||= 'invite-email-spec-secret';
process.env.FRONTEND_URL ||= 'https://app.example.com';

let OrganizationService: any;
before(async () => {
  ({ OrganizationService } = await import('./organization.service.ts'));
});

const org = { id: 'org-1', name: 'Acme' } as any;
const user = { id: 'user-ada', name: 'Ada', email: 'ada@example.com' } as any;

// The service over a repository with no member yet, and a notification
// service whose sendEmail does what `send` does.
const invite = (body: object, send: () => Promise<unknown>) => {
  const sent: unknown[][] = [];
  const service = new OrganizationService(
    { findOrgMemberByEmail: async () => null },
    {
      sendEmail: async (...args: unknown[]) => {
        sent.push(args);
        return send();
      },
    }
  );
  return {
    sent,
    result: service.inviteTeamMember(org, user, {
      email: 'new@example.com',
      role: 'USER',
      ...body,
    }),
  };
};

describe('the team invite link', () => {
  it('names the admin who made it', async () => {
    const { AuthService } = await import(
      '../../../../../helpers/src/auth/auth.service.ts'
    );
    const { result } = invite({ sendEmail: false }, async () => undefined);
    const token = new URL((await result).url).searchParams.get('org')!;
    const claims: any = AuthService.verifyJWT(token);
    assert.equal(claims.invitedBy, 'user-ada');
    assert.equal(claims.orgId, 'org-1');
  });
});

describe('team invite whose email cannot be queued', () => {
  it('answers with the link and emailFailed instead of failing', async (t) => {
    const error = t.mock.method(Logger.prototype, 'error', () => undefined);
    const { sent, result } = invite({ sendEmail: true }, async () => {
      throw new Error('Temporal is unreachable');
    });
    const answer = await result;
    assert.equal(sent.length, 1);
    assert.equal(answer.emailFailed, true);
    assert.match(answer.url, /^https:\/\/app\.example\.com\/\?org=/);
    // Logged with the workspace, never the invitee's address or the link.
    assert.equal(error.mock.callCount(), 1);
    const line = String(error.mock.calls[0].arguments[0]);
    assert.match(line, /org-1/);
    assert.doesNotMatch(line, /new@example\.com|\?org=/);
  });

  it('answers with the link alone when the email is queued', async () => {
    const { sent, result } = invite({ sendEmail: true }, async () => undefined);
    const answer = await result;
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(answer), ['url']);
  });

  it('sends nothing and answers with the link when no email is asked for', async () => {
    const { sent, result } = invite({ sendEmail: false }, async () => {
      throw new Error('not called');
    });
    const answer = await result;
    assert.equal(sent.length, 0);
    assert.deepEqual(Object.keys(answer), ['url']);
  });

  it('copies the link and warns on the teams screen', () => {
    const teams = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../../apps/frontend/src/components/settings/teams.component.tsx',
          import.meta.url
        )
      ),
      'utf8'
    );
    const at = teams.indexOf('if (emailFailed && url) {');
    assert.notEqual(at, -1);
    const branch = teams.slice(at);
    // Copied and warned before the "Invitation link sent" toast can run.
    assert.ok(
      branch.indexOf('copy(url);') < branch.indexOf("'invitation_link_sent'")
    );
    assert.match(
      branch,
      /'invitation_email_failed_link_copied',[\s\S]*?\),\s*'warning'\s*\);\s*onDone\(\);\s*return;/
    );
  });
});
