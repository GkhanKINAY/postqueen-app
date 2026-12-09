import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { StoredTokenExchange } from './stored.token.exchange.ts';

/**
 * The exchange of stored tokens a platform retires (X's OAuth 1.0a) starts
 * when the orchestrator boots, and only there: the backend and the command
 * line load the same service. Boot never waits on it, and never fails on it.
 */
describe('The stored token exchange at orchestrator boot', () => {
  it('starts the exchange without waiting on it', async () => {
    let started = 0;
    let finish!: () => void;
    new StoredTokenExchange({
      exchangeStoredTokens: () => {
        started++;
        return new Promise<void>((resolve) => (finish = resolve));
      },
    } as any).onApplicationBootstrap();
    assert.equal(started, 1);
    finish();
  });

  it('logs a failure instead of failing the boot', async () => {
    new StoredTokenExchange({
      exchangeStoredTokens: async () => {
        throw new Error('database went away');
      },
    } as any).onApplicationBootstrap();
    // the rejection is handled: an unhandled one would fail this test run
    await new Promise((resolve) => setImmediate(resolve));
  });

  it('is a provider of the orchestrator', () => {
    const appModule = readFileSync(
      new URL('./app.module.ts', import.meta.url),
      'utf8'
    );
    assert.match(
      appModule,
      /providers: \[\.\.\.activities, AutopostService, StoredTokenExchange\]/
    );
  });
});
