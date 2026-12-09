import * as Sentry from '@sentry/nextjs';
import { initializeSentryBasic } from '@gitroom/react/sentry/initialize.sentry.next.basic';

export const setSentryUser = (
  user?: { id: string; email?: string; orgId: string } | null
) => {
  try {
    if (user?.id) {
      Sentry.setUser({
        id: user.id,
        ...(user.email ? { email: user.email } : {}),
      });
      Sentry.setTag('organization.id', user.orgId);
    } else {
      Sentry.setUser(null);
      Sentry.setTag('organization.id', undefined);
    }
  } catch (err) {
    /* never let telemetry break the app */
  }
};

// The browser client our own init created. A remounted layout must not set
// Sentry up a second time, but only this client counts: one created anywhere
// else would not go through scrubForSentry, so it must not stop ours.
let ownClient: ReturnType<typeof Sentry.getClient>;

export const initializeSentryClient = (environment: string, dsn: string) => {
  const before = Sentry.getClient();
  if (ownClient && before === ownClient) {
    return;
  }

  initializeSentryBasic(environment, dsn, {
    integrations: [
      // Add default integrations back
      Sentry.browserTracingIntegration(),
      Sentry.browserProfilingIntegration(),
      // No Session Replay. Upstream recorded 40% of sessions unmasked, which
      // carries post drafts, the API keys and MCP config blocks shown in
      // Settings, and whatever is typed. Even masked, it keeps a session
      // entry in the browser's storage, and the Cookie Policy on
      // postqueen.ai lists everything the app stores.
      Sentry.feedbackIntegration({
        // Disable the injection of the default widget
        autoInject: false,
        showEmail: false,
      }),
    ],

    // UI profiling: whether a page load is profiled is decided once, when the
    // SDK starts, and a profiled one records while a sampled trace runs. It
    // replaces the transaction-based `profilesSampleRate`, deprecated in SDK
    // 10. Needs the Document-Policy: js-profiling header (next.config.js).
    // https://docs.sentry.io/platforms/javascript/guides/nextjs/profiling/browser/
    profileSessionSampleRate: environment === 'development' ? 1.0 : 0.6,
    profileLifecycle: 'trace',
  });

  const after = Sentry.getClient();
  if (after && after !== before) {
    ownClient = after;
  }
};
