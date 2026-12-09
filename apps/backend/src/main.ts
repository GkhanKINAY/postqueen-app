import { initializeSentry } from '@gitroom/nestjs-libraries/sentry/initialize.sentry';
initializeSentry('backend', true);
import { keepFetchOnHttp1 } from '@gitroom/helpers/utils/http1.fetch';
keepFetchOnHttp1();
import compression from 'compression';

import { loadSwagger } from '@gitroom/helpers/swagger/load.swagger';
import { PublicApiModule } from '@gitroom/backend/public-api/public.api.module';
import { json } from 'express';
import { constants } from 'node:os';
import * as Sentry from '@sentry/nestjs';
import { Runtime } from '@temporalio/worker';
Runtime.install({ shutdownSignals: [] });

process.env.TZ = 'UTC';

import cookieParser from 'cookie-parser';
import { Logger, ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { TRUSTED_PROXIES } from '@gitroom/nestjs-libraries/user/client.ip';
import { AppModule } from './app.module';

import { SubscriptionExceptionFilter } from '@gitroom/backend/services/auth/permissions/subscription.exception';
import { PostValidationExceptionFilter } from '@gitroom/backend/api/routes/posts.validation.exception';
import { HttpExceptionFilter } from '@gitroom/nestjs-libraries/services/exception.filter';
import { ConfigurationChecker } from '@gitroom/helpers/configuration/configuration.checker';
import { startMcp } from '@gitroom/nestjs-libraries/chat/start.mcp';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';
import { copilotJsonOnly } from '@gitroom/backend/services/auth/copilot.json.middleware';
import { automationsRawBody } from '@gitroom/backend/services/auth/automations.raw.body.middleware';
import { localToolOrigins } from '@gitroom/helpers/auth/same-origin';
import { liveNotifications } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';

async function start() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true,
    cors: {
      // Always allow credentials for the FRONTEND_URL allowlist. Uppy's local
      // XHR upload hard-codes withCredentials, and without
      // Access-Control-Allow-Credentials the browser surfaces that as a
      // generic "network error" — especially under NOT_SECURED local HTTP,
      // where cookie Secure flags are off but CORS credentials used to be
      // gated off with them. Cookie Secure / httpOnly / sameSite stay gated
      // on areCookiesSecured(); this flag only answers the CORS handshake.
      credentials: true,
      allowedHeaders: [
        'Content-Type',
        'Authorization',
        'auth',
        'showorg',
        'impersonate',
        'x-copilotkit-runtime-client-gql-version',
      ],
      exposedHeaders: [
        'reload',
        'onboarding',
        'activate',
        'x-copilotkit-runtime-client-gql-version',
        ...(!areCookiesSecured() ? ['auth', 'showorg', 'impersonate'] : []),
      ],
      origin: [
        process.env.FRONTEND_URL,
        // The MCP Inspector, on a local install only
        ...localToolOrigins(),
        ...(process.env.MAIN_URL ? [process.env.MAIN_URL] : []),
        // Optional: a Canva app calls the public API from its iframe origin
        // (browsers send it lowercase, e.g. https://app-aabbcc.canva-apps.com)
        ...(process.env.CANVA_APP_ORIGIN
          ? [
              process.env.CANVA_APP_ORIGIN.trim()
                .replace(/\/+$/, '')
                .toLowerCase(),
            ]
          : []),
      ],
    },
  });

  // `req.ip` is the client, not our own proxies: see TRUSTED_PROXIES. Every
  // per-address limit (the abuse guard, the throttlers) reads it through
  // ClientIp or req.ip.
  app.set('trust proxy', TRUSTED_PROXIES);

  await startMcp(app);

  app.useGlobalPipes(
    new ValidationPipe({
      transform: true,
    })
  );

  app.use('/copilot/{*splat}', copilotJsonOnly);

  app.use(['/copilot/{*splat}', '/posts'], (req: any, res: any, next: any) => {
    json({ limit: '50mb' })(req, res, next);
  });

  app.use('/public/automations', automationsRawBody);

  app.use(cookieParser());
  app.use(
    compression({
      // The Copilot runtime answers with a text/event-stream and never calls
      // res.flush(), so gzip held every token in its window and the reply
      // landed in bursts. The filter runs at header time, when the handler
      // has already set the content type.
      filter: (req, res) =>
        String(res.getHeader('Content-Type') || '').includes(
          'text/event-stream'
        )
          ? false
          : compression.filter(req, res),
    })
  );
  app.useGlobalFilters(new SubscriptionExceptionFilter());
  app.useGlobalFilters(new PostValidationExceptionFilter());
  app.useGlobalFilters(new HttpExceptionFilter());

  loadSwagger(app, [PublicApiModule]);

  const port = process.env.PORT || 3000;

  try {
    await app.listen(port);
    console.log('Backend started successfully on port ' + port);
    closeOnSignal(app);

    checkConfiguration(); // Do this last, so that users will see obvious issues at the end of the startup log without having to scroll up.

    Logger.log(`🚀 Backend is running on: http://localhost:${port}`);
  } catch (e) {
    Logger.error(`Backend failed to start on port ${port}`, e);
  }
}

// pm2 stops the backend with SIGTERM (the image's entrypoint runs `pm2 kill` on
// docker stop) and SIGKILLs it 30 s later (kill_timeout). With no handler Node
// exited on the spot and cut every request in flight, an upload on its way to
// storage among them. So stop taking connections, give the open ones up to
// 25 s, then close Nest and exit: what `next start` does for the frontend.
function closeOnSignal(app: NestExpressApplication) {
  let closing = false;
  const close = async (signal: NodeJS.Signals) => {
    // pm2 signals the whole process tree, so the signal can arrive twice.
    if (closing) {
      return;
    }
    closing = true;
    Logger.log(`${signal}: finishing open requests`, 'Backend');
    // The notification streams never finish on their own, so they would hold
    // the close below for its whole 25 s. Ended, each tab reconnects once the
    // backend is back.
    liveNotifications.closeAll();
    await Promise.race([
      new Promise((resolve) => app.getHttpServer().close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 25000)),
    ]);
    // Bounded too: Prisma's disconnect waits for the queries of a request
    // that is still open, and pm2 SIGKILLs at 30 s anyway.
    try {
      await Promise.race([
        app.close(),
        new Promise((resolve) => setTimeout(resolve, 2000)),
      ]);
    } catch (err) {
      Logger.error(`Shutdown failed: ${err}`, 'Backend');
    }
    await Sentry.flush(1000);
    // 128 + the signal, as `next start` exits; see the orchestrator's main.ts.
    process.exit(128 + constants.signals[signal]);
  };
  process.on('SIGTERM', close);
  process.on('SIGINT', close);
}

function checkConfiguration() {
  const checker = new ConfigurationChecker();
  checker.readEnvFromProcess();
  checker.check();

  if (checker.hasIssues()) {
    for (const issue of checker.getIssues()) {
      Logger.warn(issue, 'Configuration issue');
    }

    Logger.warn('Configuration issues found: ' + checker.getIssuesCount());
  } else {
    Logger.log('Configuration check completed without any issues');
  }
}

start();
