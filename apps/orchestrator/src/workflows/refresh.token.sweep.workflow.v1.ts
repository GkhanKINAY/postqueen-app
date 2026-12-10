import { continueAsNew, proxyActivities, sleep } from '@temporalio/workflow';
import type { IntegrationsActivity } from '@gitroom/orchestrator/activities/integrations.activity';

const { resumeRefreshWorkflows } = proxyActivities<IntegrationsActivity>({
  startToCloseTimeout: '10 minute',
  retry: {
    maximumAttempts: 3,
    backoffCoefficient: 1,
    initialInterval: '2 minutes',
  },
});

// Every six hours, starts refreshTokenWorkflowV2 again for each live channel
// whose token renewal workflow has ended (see `resumeRefreshWorkflows`): a v1
// that returned after a renewal the platform did not answer, a v2 that gave
// up after its grace, a run that failed. A running one is never ended or
// started twice. Six hours plus v2's 36 hours of tries stay inside the two
// days the providers with refreshCron keep between the expiry they store and
// the platform's own (58 of 60 days today). Same shape as
// `postingCapWorkflowV1`: a failed run is swallowed so the next one still
// happens, and the history is handed over with `continueAsNew`.
const RUNS_BEFORE_RESET = 4 * 30;

export async function refreshTokenSweepWorkflowV1() {
  for (let run = 0; run < RUNS_BEFORE_RESET; run++) {
    try {
      await resumeRefreshWorkflows();
    } catch (err) {}
    await sleep('6 hours');
  }
  return await continueAsNew();
}
