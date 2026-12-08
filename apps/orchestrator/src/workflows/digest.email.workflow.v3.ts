import {
  condition,
  continueAsNew,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';
import { digestItemsSignal } from '@gitroom/orchestrator/signals/email.v2.signal';
import { EmailActivity } from '@gitroom/orchestrator/activities/email.activity';
import {
  DigestItem,
  digestEmail,
  emailContent,
} from '@gitroom/nestjs-libraries/emails/email.content';

const { getUserOrgs, sendEmailAsync, claimReviewAskEmail } =
  proxyActivities<EmailActivity>({
    startToCloseTimeout: '10 minute',
    taskQueue: 'main',
    cancellationType: 'ABANDON',
    retry: {
      maximumAttempts: 3,
      backoffCoefficient: 1,
      initialInterval: '2 minutes',
    },
  });

/**
 * digestEmailWorkflowV2 with the review ask at the bottom of the email. The
 * same items, the same hourly rhythm and the same email; only a person due an
 * ask gets the extra block, and with REVIEW_ASK_URL unset nobody is.
 *
 * It runs under its own id (`digest_email_v3_<org>`). Every v2 execution keeps
 * what it already holds and sends it at the end of its hour, as before; new
 * items come here only, so no item is sent twice or dropped. A v2 execution
 * that has sent its last hour waits, empty, for a signal nothing sends it.
 */
export async function digestEmailWorkflowV3({
  organizationId,
  queue = [],
}: {
  organizationId: string;
  queue?: DigestItem[];
}) {
  setHandler(digestItemsSignal, (data) => {
    queue.push(...data);
  });

  while (true) {
    await condition(() => queue.length > 0);
    await sleep(3600000);

    // Take a snapshot batch and immediately clear queue.
    const batch = queue.splice(0, queue.length);
    queue = [];

    const org = await getUserOrgs(organizationId);

    for (const user of org?.users || []) {
      const toSend = batch.filter(
        (item) =>
          item.type === 'info' ||
          (item.type === 'fail' && user.user.sendFailureEmails) ||
          (item.type === 'success' && user.user.sendSuccessEmails),
      );

      if (toSend.length === 0) continue;

      const { subject, content } = digestEmail(toSend);

      // The ask never holds the digest back: a failed claim sends it without.
      const ask = await claimReviewAskEmail(user.user.id).catch(() => null);

      await sendEmailAsync(
        user.user.email,
        subject,
        // A copy: one item's own email is the same object for every member,
        // and only this person's ask may go in it.
        emailContent(
          ask ? { ...content, blocks: [...content.blocks, ask] } : content,
        ),
        'bottom',
      );
    }

    return await continueAsNew({
      organizationId,
      queue,
    });
  }
}
