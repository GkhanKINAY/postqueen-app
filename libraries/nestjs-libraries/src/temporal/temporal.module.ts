import { TemporalModule } from 'nestjs-temporal-core';
import { socialIntegrationList } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { emailQueues } from '@gitroom/nestjs-libraries/temporal/email.queues';

// How long a stopping worker lets the activities it is running finish before
// the SDK cancels them (its default is 0: cancelled at once). The
// orchestrator's main.ts waits 5 s longer on SIGTERM/SIGINT, so an activity
// that honours the cancel can still report back, and the whole stop fits in
// the 30 s pm2 gives it (kill_timeout).
export const WORKER_SHUTDOWN_GRACE_MS = 20000;

// How many pollers each worker runs, set to what SDK 1.22 used, so the move to
// 1.27 polls every queue as hard as before. 1.22 always ran
// min(10, maxConcurrent*Executions) pollers. Since 1.26 a worker that sets no
// poller options gets a fixed 5 instead, or autoscaling if the server enrols
// it, and 1.27 is the first release that honours these two options (1.22
// accepted and ignored them).
// https://github.com/temporalio/sdk-typescript/blob/v1.27.0/CHANGELOG.md
const workerPollers = (maxConcurrentActivityTaskExecutions: number) => ({
  // min(10, maxConcurrentWorkflowTaskExecutions), which none of these sets
  // (the SDK's default is 40).
  maxConcurrentWorkflowTaskPolls: 10,
  maxConcurrentActivityTaskPolls: Math.min(
    10,
    maxConcurrentActivityTaskExecutions
  ),
});

export const getTemporalModule = (
  isWorkers: boolean,
  path?: string,
  activityClasses?: any[]
) => {
  // Queues this worker server should NOT run, comma-separated
  // (e.g. EXCLUDE_QUEUE="x,twitch"). Use it to pin a queue to a single
  // server: exclude it on every server except the one that should own it.
  // Meant for the providers whose concurrency is too low to split (limit 1).
  const excludeQueues = (process.env.EXCLUDE_QUEUE || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // How many worker servers share each (non-excluded) queue. Per-server
  // concurrency is divided by this so the GLOBAL concurrency stays correct.
  // 1 server => 1 (full), 2 servers => 2 (half each), 3 servers => 3, etc.
  const divider = Math.max(
    1,
    Number(process.env.WORKER_CONCURRENCY_DIVIDER) || 1
  );

  return TemporalModule.register({
    isGlobal: true,
    connection: {
      address: process.env.TEMPORAL_ADDRESS || 'localhost:7233',
      ...(process.env.TEMPORAL_TLS === 'true' ? { tls: true } : {}),
      ...(process.env.TEMPORAL_API_KEY
        ? { apiKey: process.env.TEMPORAL_API_KEY }
        : {}),
      namespace: process.env.TEMPORAL_NAMESPACE || 'default',
    },
    taskQueue: 'main',
    logLevel: 'error',
    ...(isWorkers
      ? {
          workers: [
            ...[
              { identifier: 'main', maxConcurrentJob: undefined },
              // Video normalizing: one encode at a time by default, so the
              // cores stay with the publish activities. Raise it on a server
              // with cores to spare, or pin it with EXCLUDE_QUEUE=media.
              {
                identifier: 'media',
                maxConcurrentJob: Number(process.env.MEDIA_PROCESSING_CONCURRENCY) || 1,
              },
              // Video clipping: the jobs a clipping processor runs (fetching a
              // window of a video, rendering a clip). One at a time by default
              // for the same reason as media when the processor is ffmpeg on
              // this server; a remote processor only waits, and can be given
              // more. EXCLUDE_QUEUE=clipping keeps a server out of it.
              {
                identifier: 'clipping',
                maxConcurrentJob: Number(process.env.CLIPPING_CONCURRENCY) || 1,
              },
              ...socialIntegrationList,
            ]
              .filter((f) => f.identifier.indexOf('-') === -1)
              .map((integration) => ({
                integration,
                taskQueue: integration.identifier.split('-')[0],
              }))
              .filter(({ taskQueue }) => !excludeQueues.includes(taskQueue))
              .map(({ integration, taskQueue }) => {
                // Split the per-provider cap across the servers sharing this
                // queue. Floor (never below 1) so the global total never exceeds
                // the provider's limit. Providers whose limit is smaller than the
                // server count must be pinned via EXCLUDE_QUEUE instead.
                const concurrency = integration.maxConcurrentJob
                  ? Math.max(
                      1,
                      Math.floor(integration.maxConcurrentJob / divider)
                    )
                  : undefined;
                const executions = concurrency || 1000000;

                // Workflows only ever run on the `main` queue; the other Workers
                // are activity-only, so skip the workflow bundle (webpack build,
                // workflow thread + V8 isolate, sticky cache) on them.
                return {
                  taskQueue,
                  ...(taskQueue === 'main' ? { workflowsPath: path! } : {}),
                  activityClasses: activityClasses!,
                  autoStart: true,
                  workerOptions: {
                    maxConcurrentActivityTaskExecutions: executions,
                    ...workerPollers(executions),
                    // By default the SDK throttles heartbeat sends to 60s, so
                    // against the workflow's heartbeatTimeout one dropped send
                    // or a minute of event-loop lag eats most of the margin.
                    // Sending every 15s keeps the recorded heartbeat fresh even
                    // when individual sends fail or fire late.
                    maxHeartbeatThrottleInterval: '15s' as const,
                    shutdownGraceTime: WORKER_SHUTDOWN_GRACE_MS,
                  },
                };
              }),
            // Activity-only Workers for emails, rate limited by the Temporal
            // server across all workers to stay under the Resend limit.
            ...Object.values(emailQueues)
              .filter(({ taskQueue }) => !excludeQueues.includes(taskQueue))
              .map(({ taskQueue, perSecond }) => ({
                taskQueue,
                activityClasses: activityClasses!,
                autoStart: true,
                workerOptions: {
                  maxConcurrentActivityTaskExecutions: 10,
                  ...workerPollers(10),
                  maxTaskQueueActivitiesPerSecond: perSecond,
                  shutdownGraceTime: WORKER_SHUTDOWN_GRACE_MS,
                },
              })),
          ],
        }
      : {}),
  });
};
