import { log, proxyActivities, sleep } from '@temporalio/workflow';
import type { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';

const { getIntegrationsById, refreshToken } =
  proxyActivities<IntegrationsActivity>({
    startToCloseTimeout: '10 minute',
    retry: {
      maximumAttempts: 3,
      backoffCoefficient: 1,
      initialInterval: '2 minutes',
    },
  });

// refreshTokenWorkflow with two changes. A renewal the platform did not
// answer (RefreshUnavailable) leaves the channel as it was: not renewed and
// not flagged. v1 then found the token past its stored expiry and returned,
// nothing renewed the channel again, and it ran out without a word once the
// platform's own expiry, a little later than the stored one, came.
//
// v2 renews at once when it finds the token already past its stored expiry,
// as a run the refresh sweep starts for a channel whose v1 has ended does.
// And after a renewal that left the channel neither renewed nor waiting for
// its person (flagged, between steps or removed), it asks again, 15 minutes
// later, then twice as long each time up to an hour, for 36 hours from the
// first such try. Then it returns. The refresh sweep starts it again within
// six hours while the channel is still live, so the tries go on until the
// platform answers: a renewal, or a refusal once its own expiry has passed,
// which flags the channel.
const FIRST_RETRY_MS = 15 * 60 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;
const GRACE_MS = 36 * 60 * 60 * 1000;

export async function refreshTokenWorkflowV2({
  organizationId,
  integrationId,
}: {
  integrationId: string;
  organizationId: string;
}) {
  // When the first renewal that did not take was asked for (0 while none
  // has), when the last one was (0 once it has been read back), and the wait
  // before the next.
  let failingSince = 0;
  let triedAt = 0;
  let retryIn = FIRST_RETRY_MS;

  while (true) {
    // Read again before every step: while the workflow slept, the channel
    // may have been removed, flagged or renewed by another flow.
    const integration = await getIntegrationsById(
      integrationId,
      organizationId
    );
    if (
      !integration ||
      integration.deletedAt ||
      integration.inBetweenSteps ||
      integration.refreshNeeded ||
      !integration.tokenExpiration
    ) {
      return false;
    }

    const left =
      new Date(integration.tokenExpiration).getTime() - Date.now();
    if (left > 0) {
      // Renewed, by this run or another flow: any failure before is over.
      failingSince = 0;
      triedAt = 0;
      retryIn = FIRST_RETRY_MS;
      await sleep(left);
      continue;
    }

    if (triedAt) {
      // The last renewal left the token past its expiry, and the channel as
      // it was. No try is made later than GRACE_MS after the first of these.
      failingSince = failingSince || triedAt;
      if (Date.now() + retryIn - failingSince > GRACE_MS) {
        return false;
      }
      await sleep(retryIn);
      retryIn = Math.min(retryIn * 2, MAX_RETRY_MS);
      triedAt = 0;
      continue;
    }

    triedAt = Date.now();
    try {
      await refreshToken(integration);
    } catch (err) {
      // All three attempts failed (a timeout, the database). Whatever the
      // channel is now, the next read finds it, as after any other renewal.
      log.warn('Token renewal failed', {
        integrationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
