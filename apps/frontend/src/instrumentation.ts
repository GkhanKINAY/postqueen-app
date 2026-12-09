import type { Instrumentation } from 'next';

export async function register() {
  // Before anything fetches; see http1.fetch. The edge runtime has no undici.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { keepFetchOnHttp1 } = await import(
      '@gitroom/helpers/utils/http1.fetch'
    );
    keepFetchOnHttp1();
  }
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) {
    return;
  }
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    await import('./sentry.server.config');
  }
  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

// Errors thrown on the server while Server Components render, or in the proxy:
// Next.js hands them to this hook rather than letting them reach the SDK's own
// handlers, so without it they never get to Sentry. Loaded only with a DSN, as
// the configs above are; the event goes through the same scrub as the rest.
// https://docs.sentry.io/platforms/javascript/guides/nextjs/manual-setup/#register-server-side-sdk
export const onRequestError: Instrumentation.onRequestError = async (
  ...args
) => {
  if (!process.env.NEXT_PUBLIC_SENTRY_DSN) {
    return;
  }
  const { captureRequestError } = await import('@sentry/nextjs');
  captureRequestError(...args);
};
