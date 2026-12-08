import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

// The production image runs every service with SENTRY_ENVIRONMENT set and
// the backend and orchestrator without NODE_ENV, so each service reports
// SENTRY_ENVIRONMENT first and its NODE_ENV only when that is unset.
describe('the environment reported to Sentry', () => {
  it('is SENTRY_ENVIRONMENT, else NODE_ENV, in the browser of every layout', () => {
    for (const layout of [
      './app/(app)/layout.tsx',
      './app/(extension)/layout.tsx',
      './app/(provider)/layout.tsx',
    ]) {
      const source = read(layout);
      assert.match(
        source,
        /environment=\{process\.env\.SENTRY_ENVIRONMENT \|\| process\.env\.NODE_ENV!\}/,
        layout
      );
      assert.doesNotMatch(source, /environment=\{process\.env\.NODE_ENV!\}/, layout);
    }
  });

  it('is the same on the Next.js server and edge runtimes', () => {
    assert.match(
      read('./sentry.server.config.ts'),
      /initializeSentryServer\(process\.env\.SENTRY_ENVIRONMENT \|\| process\.env\.NODE_ENV!,/
    );
    assert.match(
      read('./sentry.edge.config.ts'),
      /initializeSentryServer\(process\.env\.SENTRY_ENVIRONMENT \|\| process\.env\.NODE_ENV,/
    );
  });

  it('is the same on the backend and the orchestrator', () => {
    assert.match(
      read('../../../libraries/nestjs-libraries/src/sentry/initialize.sentry.ts'),
      /process\.env\.SENTRY_ENVIRONMENT \|\| process\.env\.NODE_ENV \|\| 'development'/
    );
  });
});
