import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, mock } from 'node:test';
import { NotificationService } from './notification.service.ts';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';

/**
 * The hand-over from digestEmailWorkflowV2 to V3. Every new digest item goes
 * to the v3 execution of its organization, under its own id, and none to v2:
 * a running v2 execution keeps only what it held before the deploy and sends
 * that at the end of its hour, so no item is sent twice or lost.
 */
const signalled: { type: string; options: any }[] = [];
const service = new NotificationService(
  { createNotification: async () => undefined } as any,
  {} as any,
  {} as any,
  {
    client: {
      getRawClient: () => ({
        workflow: {
          signalWithStart: async (type: string, options: any) => {
            signalled.push({ type, options });
          },
        },
      }),
    },
  } as any,
);

describe('the hourly digest', () => {
  it('signals v3 under its own id, and starts it if it is not running', async () => {
    signalled.length = 0;
    await service.inAppNotification(
      'org1',
      'Post went live',
      'Post went live at https://example.com/p/1',
      true,
      true,
      'success',
      'https://example.com/p/1',
    );

    assert.equal(signalled.length, 1);
    const [{ type, options }] = signalled;
    assert.equal(type, 'digestEmailWorkflowV3');
    assert.equal(options.workflowId, 'digest_email_v3_org1');
    assert.equal(options.signal, 'email');
    assert.equal(options.taskQueue, 'main');
    assert.equal(options.workflowIdConflictPolicy, 'USE_EXISTING');
    assert.deepEqual(options.args, [{ organizationId: 'org1' }]);
    assert.deepEqual(options.signalArgs, [
      [
        {
          title: 'Post went live',
          message: 'Post went live at https://example.com/p/1',
          type: 'success',
          link: 'https://example.com/p/1',
          email: undefined,
          row: undefined,
        },
      ],
    ]);
  });

  it('keeps v3 on the signal v2 listens to, so an item reads the same', () => {
    const read = (rel: string) =>
      readFileSync(
        fileURLToPath(
          new URL(
            `../../../../../../apps/orchestrator/src/${rel}`,
            import.meta.url,
          ),
        ),
        'utf8',
      );
    for (const workflow of [
      'workflows/digest.email.workflow.v2.ts',
      'workflows/digest.email.workflow.v3.ts',
    ]) {
      assert.match(
        read(workflow),
        /setHandler\(digestItemsSignal,/,
        `${workflow} listens to digestItemsSignal`,
      );
    }
    assert.match(
      read('signals/email.v2.signal.ts'),
      /defineSignal<\[DigestItem\[\]\]>\('email'\)/,
    );
  });
});

// The orchestrator's activities make most notices. Its Redis client holds a
// command until Redis answers, so the push must never be waited on there.
describe('the push of a new notification', () => {
  it('is sent without holding the caller', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./notification.service.ts', import.meta.url)),
      'utf8',
    );
    assert.match(source, /void liveNotifications\.publish\(orgId, created\);/);
    assert.doesNotMatch(source, /await liveNotifications\.publish/);
  });
});

// Two runs that reach one channel's notice at the same moment: the first to
// hold it for two minutes sends it. A Redis that does not answer holds
// nothing back, so the notice goes out as before.
describe('the hold on a channel notice', () => {
  const holding = new NotificationService({} as any, {} as any, {} as any, {} as any);

  it('is held by the first caller only, for two minutes', async (t) => {
    let held = false;
    const set = t.mock.method(ioRedis, 'set', async () => {
      if (held) {
        return null;
      }
      held = true;
      return 'OK';
    });
    assert.equal(await holding.claimChannelNotice('org1', 'i1', 'reconnect'), true);
    assert.equal(await holding.claimChannelNotice('org1', 'i1', 'reconnect'), false);
    assert.deepEqual(set.mock.calls[0].arguments, [
      'channel-notice:org1:i1:reconnect',
      '1',
      'EX',
      120,
      'NX',
    ]);
  });

  it('holds nothing back when Redis fails or does not answer', async (t) => {
    t.mock.method(ioRedis, 'set', async () => {
      throw new Error('Redis is down');
    });
    assert.equal(await holding.claimChannelNotice('org1', 'i1', 'disabled'), true);
    mock.restoreAll();
    t.mock.method(ioRedis, 'set', () => new Promise(() => undefined));
    assert.equal(await holding.claimChannelNotice('org1', 'i1', 'disabled'), true);
  });
});

describe('who an email sent at once goes to', () => {
  const members = [
    { role: 'SUPERADMIN', disabled: false, user: { email: 'owner@example.com', deletedAt: null, sendSuccessEmails: true, sendFailureEmails: true } },
    { role: 'ADMIN', disabled: false, user: { email: 'admin@example.com', deletedAt: null, sendSuccessEmails: true, sendFailureEmails: true } },
    { role: 'USER', disabled: false, user: { email: 'member@example.com', deletedAt: null, sendSuccessEmails: true, sendFailureEmails: false } },
    // A seat switched off after a downgrade, and a deleted account (its
    // address is anonymized): neither is written to.
    { role: 'ADMIN', disabled: true, user: { email: 'off@example.com', deletedAt: null, sendSuccessEmails: true, sendFailureEmails: true } },
    { role: 'USER', disabled: false, user: { email: 'deleted_0f3c_ab12c', deletedAt: new Date(), sendSuccessEmails: true, sendFailureEmails: true } },
  ];
  const sentTo = async (sendEmail: boolean | 'admins', type: 'info' | 'fail' = 'info') => {
    const to: string[] = [];
    const notifying = new NotificationService(
      { createNotification: async () => undefined } as any,
      { sendEmail: async (address: string) => { to.push(address); } } as any,
      { getAllUsersOrgs: async () => ({ users: members }) } as any,
      {} as any,
    );
    await notifying.inAppNotification('org1', 'Subject', 'Message', sendEmail, false, type, '/billing');
    return to;
  };

  it('writes to every active member, never to a switched-off seat or a deleted account', async () => {
    assert.deepEqual(await sentTo(true), [
      'owner@example.com',
      'admin@example.com',
      'member@example.com',
    ]);
  });

  it('keeps each member’s own email settings', async () => {
    assert.deepEqual(await sentTo(true, 'fail'), [
      'owner@example.com',
      'admin@example.com',
    ]);
  });

  // Channel status emails carry the 'channel' footer, and only they read
  // sendInfoEmails: a plan, trial or billing notice, or any other 'info'
  // email, still goes to everyone.
  it('skips a channel status email for members who turned those off, and nothing else', async () => {
    const team = [
      { role: 'SUPERADMIN', disabled: false, user: { email: 'owner@example.com', deletedAt: null, sendSuccessEmails: true, sendFailureEmails: true, sendInfoEmails: true } },
      { role: 'USER', disabled: false, user: { email: 'quiet@example.com', deletedAt: null, sendSuccessEmails: true, sendFailureEmails: true, sendInfoEmails: false } },
    ];
    const sent = async (footer: string) => {
      const to: string[] = [];
      const notifying = new NotificationService(
        { createNotification: async () => undefined } as any,
        { sendEmail: async (address: string) => { to.push(address); } } as any,
        { getAllUsersOrgs: async () => ({ users: team }) } as any,
        {} as any,
      );
      await notifying.inAppNotification(
        'org1',
        'Subject',
        'Message',
        true,
        false,
        'info',
        '/channels',
        { stream: 'notifications', category: 'x', preheader: 'x', tone: 'warn', icon: 'plug', title: 'x', blocks: [], footer } as any,
      );
      return to;
    };
    assert.deepEqual(await sent('channel'), ['owner@example.com']);
    for (const footer of ['alert', 'billing', 'general']) {
      assert.deepEqual(await sent(footer), ['owner@example.com', 'quiet@example.com'], footer);
    }
  });

  it('writes about the plan to the admins and super admins only', async () => {
    assert.deepEqual(await sentTo('admins'), [
      'owner@example.com',
      'admin@example.com',
    ]);
  });

  it('writes to nobody when the email is not asked for', async () => {
    assert.deepEqual(await sentTo(false), []);
  });
});
