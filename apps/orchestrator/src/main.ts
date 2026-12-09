import { initializeSentry } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
initializeSentry('orchestrator', true);
import { keepFetchOnHttp1 } from '@gitroom/helpers/utils/http1.fetch';
keepFetchOnHttp1();
// The same line as the backend's main.ts. Scheduling code parses naive date
// strings with a local-time parser, so it has to run in UTC; without this the
// orchestrator ran in whatever TZ its container was given.
process.env.TZ = 'UTC';
import 'source-map-support/register';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
dayjs.extend(utc);

import { NestFactory } from '@nestjs/core';
import { INestApplication, Logger } from '@nestjs/common';
import { TemporalService } from 'nestjs-temporal-core';
import { Worker } from '@temporalio/worker';
import * as Sentry from '@sentry/nestjs';
import { AppModule } from '@gitroom/orchestrator/app.module';
import { WORKER_SHUTDOWN_GRACE_MS } from '@gitroom/nestjs-libraries/temporal/temporal.module';
import * as dns from 'node:dns';
import { constants } from 'node:os';
dns.setDefaultResultOrder('ipv4first');

let stopping = false;
// Set once `listen` has returned: the app and its workers are up.
let running: INestApplication | undefined;

// nestjs-temporal-core starts its workers before `listen` returns, but never
// retries one that could not reach Temporal at boot: it logs the error and the
// process stays up with nothing polling. It gives up the same way after three
// failed restarts of a worker that stopped later. On 2026-10-17 the host
// restarted, this process came up before Temporal accepted connections, and no
// post was published for 86 minutes while /health/status, which only asks
// Temporal, answered ok. So once a minute, for the life of the process, no
// running worker means exit, and pm2 starts the process again.
function exitWithoutWorkers(app: INestApplication) {
  const temporal = app.get(TemporalService);
  setInterval(async () => {
    // Workers that are stopping on purpose are not running either.
    if (stopping) {
      return;
    }
    let running = 0;
    try {
      running = temporal.getAllWorkers()?.runningWorkers ?? 0;
    } catch {
      // not initialized, which reads the same as no worker
    }
    if (running) {
      return;
    }

    Logger.error(
      'No Temporal worker is running, exiting so the process is restarted',
      'Orchestrator'
    );
    // Logger writes to stderr, which Sentry does not see.
    Sentry.captureMessage(
      'Orchestrator restarted: no Temporal worker was running',
      'error'
    );
    await Sentry.flush(2000);
    process.exit(1);
  }, 60000).unref();
}

// pm2 stops this process with SIGTERM (the image's entrypoint runs `pm2 kill`
// on docker stop) and SIGKILLs it 30 s later (kill_timeout). Nest's own
// shutdown hooks only ask the workers to stop: they then close the Temporal
// connection and Prisma and re-raise the signal at once, which cut every
// activity in flight, a publish halfway through among them. So the signal is
// answered here: the workers stop polling, the activities they are running
// get DRAIN_MS to finish, and only then does Nest close.
//
// 128 + the signal is the exit code, as `next start` exits: the pnpm wrapper
// pm2 runs treats a 0 as a script that finished and stays up, so pm2 would
// never see the app go if anything but pm2 sent the signal.
const DRAIN_MS = WORKER_SHUTDOWN_GRACE_MS + 5000;
function drainOnSignal() {
  const drain = async (signal: NodeJS.Signals) => {
    // pm2 signals the whole process tree, so the signal can arrive twice.
    if (stopping) {
      return;
    }
    stopping = true;
    // Still booting: nothing to drain, so go now. Listening from the start
    // keeps the Temporal SDK's own listener from taking the signal, which
    // stops the workers and leaves the process up.
    const app = running;
    if (!app) {
      process.exit(128 + constants.signals[signal]);
    }
    const temporal = app.get(TemporalService);

    let workers: Worker[] = [];
    try {
      const queues = [...(temporal.getAllWorkers()?.workers.keys() ?? [])];
      workers = queues
        .map((queue) => temporal.getWorker(queue))
        .filter(Boolean);
    } catch {
      // not initialized: nothing is polling
    }
    for (const worker of workers) {
      if (worker.getState() === 'RUNNING') {
        worker.shutdown();
      }
    }

    Logger.log(
      `${signal}: ${workers.length} Temporal workers stopped polling, waiting up to ${DRAIN_MS / 1000}s for running activities`,
      'Orchestrator'
    );
    const started = Date.now();
    // A worker is done at STOPPED (or FAILED), once its last task resolved.
    const busy = () =>
      workers.filter(
        (w) => !['INITIALIZED', 'STOPPED', 'FAILED'].includes(w.getState())
      );
    while (busy().length && Date.now() - started < DRAIN_MS) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    const left = busy().length;
    Logger.log(
      left
        ? `${left} Temporal workers still busy after ${DRAIN_MS / 1000}s, closing anyway`
        : `Temporal workers stopped in ${Date.now() - started}ms`,
      'Orchestrator'
    );

    // Bounded: Prisma's disconnect waits for a query still running in an
    // activity that outlived the grace, and pm2 SIGKILLs at 30 s anyway.
    try {
      await Promise.race([
        app.close(),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch (err) {
      Logger.error(`Shutdown failed: ${err}`, 'Orchestrator');
    }
    await Sentry.flush(1000);
    process.exit(128 + constants.signals[signal]);
  };
  process.on('SIGTERM', drain);
  process.on('SIGINT', drain);
}

async function bootstrap() {
  drainOnSignal();
  const app = await NestFactory.create(AppModule);
  const port = process.env.ORCHESTRATOR_PORT || 3002;
  await app.listen(port);
  running = app;
  console.log(`Orchestrator health check listening on port ${port}`);
  exitWithoutWorkers(app);
}


bootstrap();
