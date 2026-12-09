import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { NotificationService } from './notification.service.ts';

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
