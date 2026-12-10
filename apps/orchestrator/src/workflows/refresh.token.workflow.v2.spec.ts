import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

/**
 * refreshTokenWorkflowV2 is refreshTokenWorkflow with two changes: it renews
 * at once when it finds the token past its stored expiry, and after a renewal
 * that left the channel neither renewed nor flagged, between steps or
 * removed, it tries again with a backoff for 36 hours. Both run here against
 * a stand-in for the Temporal workflow runtime, on a clock that only the
 * workflow's sleeps move, with a stored channel that each renewal changes as
 * the refresh service would.
 */
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 1);

type Row = {
  id: string;
  deletedAt: string | null;
  inBetweenSteps: boolean;
  refreshNeeded: boolean;
  tokenExpiration: string | null;
};

const runtime: {
  activities: Record<string, (...args: any[]) => Promise<any>>;
  sleeps: Array<number | string>;
  afterSleep?: (count: number) => void;
  continued: boolean;
} = { activities: {}, sleeps: [], continued: false };

const workflowRuntime = {
  sleep: async (ms: number | string) => {
    runtime.sleeps.push(ms);
    if (typeof ms === 'number') {
      mock.timers.tick(ms);
    }
    runtime.afterSleep?.(runtime.sleeps.length);
  },
  continueAsNew: async () => {
    runtime.continued = true;
  },
  log: { warn: () => undefined, error: () => undefined },
  proxyActivities: () =>
    new Proxy(
      {},
      {
        get:
          (_target, name: string) =>
          (...args: any[]) =>
            runtime.activities[name](...args),
      }
    ),
};

// Installed before the workflows are loaded, in place of the real module,
// which only runs inside a Temporal worker's sandbox.
const load = createRequire(import.meta.url);
const workflowPath = load.resolve('@temporalio/workflow');
load.cache[workflowPath] = {
  id: workflowPath,
  filename: workflowPath,
  loaded: true,
  exports: workflowRuntime,
} as any;
const { refreshTokenWorkflow } = load('./refresh.token.workflow.ts');
const { refreshTokenWorkflowV2 } = load('./refresh.token.workflow.v2.ts');
const { refreshTokenSweepWorkflowV1 } = load(
  './refresh.token.sweep.workflow.v1.ts'
);

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: T0 });
});
afterEach(() => {
  mock.timers.reset();
});

const channel = (expiresIn: number): Row => ({
  id: 'ch-1',
  deletedAt: null,
  inBetweenSteps: false,
  refreshNeeded: false,
  tokenExpiration: new Date(T0 + expiresIn).toISOString(),
});

// A renewal the platform answered with fresh tokens: 58 days, as the
// providers with refreshCron store.
const renewed = (row: Row) => {
  row.tokenExpiration = new Date(Date.now() + 58 * DAY).toISOString();
};

const run = async (
  workflow: (args: {
    organizationId: string;
    integrationId: string;
  }) => Promise<unknown>,
  row: Row | null,
  // What the n-th renewal (from 0) does to the stored channel. Nothing is a
  // renewal the platform did not answer (RefreshUnavailable).
  renew: (row: Row, n: number) => void = () => undefined,
  afterSleep?: (row: Row, count: number) => void
) => {
  mock.timers.setTime(T0);
  const tries: number[] = [];
  runtime.sleeps = [];
  runtime.afterSleep = afterSleep ? (count) => afterSleep(row!, count) : undefined;
  runtime.activities = {
    // As Temporal hands it over: JSON, with the dates as strings.
    getIntegrationsById: async (id: string, orgId: string) => {
      assert.equal(id, 'ch-1');
      assert.equal(orgId, 'org-1');
      return row && JSON.parse(JSON.stringify(row));
    },
    refreshToken: async (integration: Row) => {
      assert.equal(integration.id, 'ch-1');
      tries.push(Date.now() - T0);
      renew(row!, tries.length - 1);
      return false;
    },
  };
  const result = await workflow({
    organizationId: 'org-1',
    integrationId: 'ch-1',
  });
  return { result, tries, sleeps: runtime.sleeps };
};

// Removes the channel once the workflow has slept `count` times, so a run
// that keeps renewing has an end.
const removedAfter =
  (count: number) => (row: Row, slept: number) => {
    if (slept === count) {
      row.deletedAt = new Date().toISOString();
    }
  };

describe('refreshTokenWorkflowV2', () => {
  it('sleeps until the stored expiry, renews, and waits for the new one', async () => {
    const { result, tries, sleeps } = await run(
      refreshTokenWorkflowV2,
      channel(10 * DAY),
      renewed,
      removedAfter(2)
    );
    assert.equal(result, false);
    assert.deepEqual(tries, [10 * DAY]);
    assert.deepEqual(sleeps, [10 * DAY, 58 * DAY]);
  });

  it('renews at once when it starts past the stored expiry, where v1 returned', async () => {
    const v1 = await run(refreshTokenWorkflow, channel(-3 * DAY), renewed);
    assert.equal(v1.result, false);
    assert.deepEqual(v1.tries, []);

    const { result, tries, sleeps } = await run(
      refreshTokenWorkflowV2,
      channel(-3 * DAY),
      renewed,
      removedAfter(1)
    );
    assert.equal(result, false);
    assert.deepEqual(tries, [0]);
    assert.deepEqual(sleeps, [58 * DAY]);
  });

  it('tries an unanswered renewal again for 36 hours, where v1 returned after one', async () => {
    const v1 = await run(refreshTokenWorkflow, channel(DAY));
    assert.equal(v1.result, false);
    assert.deepEqual(v1.tries, [DAY]);

    const { result, tries, sleeps } = await run(
      refreshTokenWorkflowV2,
      channel(DAY)
    );
    assert.equal(result, false);
    assert.equal(tries[0], DAY);
    const gaps = tries.slice(1).map((at, i) => at - tries[i]);
    // 15 minutes, doubling to an hour
    assert.deepEqual(gaps.slice(0, 4), [15 * MINUTE, 30 * MINUTE, HOUR, HOUR]);
    assert.ok(gaps.slice(3).every((gap) => gap === HOUR));
    // none later than 36 hours after the first, and no wait after the last
    assert.equal(tries.at(-1)! - tries[0], 35 * HOUR + 45 * MINUTE);
    assert.equal(tries.length, 38);
    assert.deepEqual(sleeps, [DAY, ...gaps]);
  });

  it('goes back to sleeping once a retry renews, and backs off from 15 minutes again', async () => {
    // Unanswered, unanswered, renewed; at the next expiry unanswered, renewed.
    const { result, tries, sleeps } = await run(
      refreshTokenWorkflowV2,
      channel(DAY),
      (row, n) => {
        if (n === 2 || n === 4) {
          renewed(row);
        }
      },
      removedAfter(6)
    );
    assert.equal(result, false);
    assert.equal(tries.length, 5);
    assert.deepEqual(sleeps, [
      DAY,
      15 * MINUTE,
      30 * MINUTE,
      58 * DAY,
      15 * MINUTE,
      58 * DAY,
    ]);
  });

  it('gives a later failure its own 36 hours after a renewal', async () => {
    // Unanswered, then renewed; at the next expiry never answered again.
    const { result, tries } = await run(
      refreshTokenWorkflowV2,
      channel(DAY),
      (row, n) => n === 1 && renewed(row)
    );
    assert.equal(result, false);
    const second = tries.slice(2);
    assert.equal(second[0], tries[1] + 58 * DAY);
    assert.equal(second.length, 38);
    assert.equal(second.at(-1)! - second[0], 35 * HOUR + 45 * MINUTE);
  });

  it('takes a renewal whose activity failed as one that did not take', async () => {
    let calls = 0;
    const { result, tries, sleeps } = await run(
      refreshTokenWorkflowV2,
      channel(DAY),
      (row) => {
        calls++;
        if (calls === 1) {
          throw new Error('Activity task timed out');
        }
        renewed(row);
      },
      removedAfter(3)
    );
    assert.equal(result, false);
    assert.equal(tries.length, 2);
    assert.deepEqual(sleeps, [DAY, 15 * MINUTE, 58 * DAY]);
  });

  for (const [what, change] of [
    ['flags the channel', (row: Row) => (row.refreshNeeded = true)],
    ['puts the channel between steps', (row: Row) => (row.inBetweenSteps = true)],
    ['finds the channel removed', (row: Row) => (row.deletedAt = new Date().toISOString())],
  ] as const) {
    it(`returns without trying again when a renewal ${what}`, async () => {
      const { result, tries, sleeps } = await run(
        refreshTokenWorkflowV2,
        channel(DAY),
        change
      );
      assert.equal(result, false);
      assert.deepEqual(tries, [DAY]);
      assert.deepEqual(sleeps, [DAY]);
    });

    it(`returns without renewing when it ${what} after a sleep`, async () => {
      const { result, tries } = await run(
        refreshTokenWorkflowV2,
        channel(DAY),
        renewed,
        (row, slept) => slept === 1 && change(row)
      );
      assert.equal(result, false);
      assert.deepEqual(tries, []);
    });
  }

  it('returns at once for a channel flagged, between steps, removed, gone or without an expiry', async () => {
    const rows: Array<Row | null> = [
      { ...channel(-DAY), refreshNeeded: true },
      { ...channel(-DAY), inBetweenSteps: true },
      { ...channel(-DAY), deletedAt: new Date(T0).toISOString() },
      null,
      { ...channel(0), tokenExpiration: null },
    ];
    for (const row of rows) {
      const { result, tries, sleeps } = await run(refreshTokenWorkflowV2, row);
      assert.equal(result, false);
      assert.deepEqual(tries, []);
      assert.deepEqual(sleeps, []);
    }
  });
});

describe('refreshTokenSweepWorkflowV1', () => {
  it('resumes the renewals every six hours, past a failed run, then continues as new', async () => {
    let calls = 0;
    runtime.sleeps = [];
    runtime.afterSleep = undefined;
    runtime.continued = false;
    runtime.activities = {
      resumeRefreshWorkflows: async () => {
        calls++;
        if (calls === 1) {
          throw new Error('Temporal is unavailable');
        }
      },
    };
    await refreshTokenSweepWorkflowV1();
    assert.equal(calls, 120);
    assert.deepEqual(new Set(runtime.sleeps), new Set(['6 hours']));
    assert.equal(runtime.sleeps.length, 120);
    assert.equal(runtime.continued, true);
  });
});

describe('Where the renewal workflows are started', () => {
  const read = (path: string) =>
    readFileSync(new URL(path, import.meta.url), 'utf8');
  const index = read('./index.ts');
  const register = read(
    '../../../../libraries/nestjs-libraries/src/temporal/infinite.workflow.register.ts'
  );
  const service = read(
    '../../../../libraries/nestjs-libraries/src/integrations/refresh.integration.service.ts'
  );
  const activity = read('../activities/integrations.activity.ts');

  it('keeps v1 registered for the runs in flight, next to v2 and the sweep', () => {
    assert.match(index, /export \* from '\.\/refresh\.token\.workflow';/);
    assert.match(index, /export \* from '\.\/refresh\.token\.workflow\.v2';/);
    assert.match(
      index,
      /export \* from '\.\/refresh\.token\.sweep\.workflow\.v1';/
    );
  });

  it('starts only v2, and the sweep with the other crons', () => {
    // what v2 is started with is checked by running the service in its spec
    assert.doesNotMatch(service, /['"`]refreshTokenWorkflow['"`]/);
    const from = register.indexOf('if (!!process.env.RUN_CRON) {');
    const to = register.indexOf('// Its own switch rather than RUN_CRON');
    assert.ok(from >= 0 && to > from, 'the RUN_CRON block');
    const cron = register.slice(from, to);
    assert.match(
      cron,
      /workflow\?\.start\('refreshTokenSweepWorkflowV1', \{\n\s+workflowId: 'refresh-token-sweep-v1',/
    );
    assert.match(
      activity,
      /@ActivityMethod\(\)\n\s+async resumeRefreshWorkflows\(\)/
    );
  });

  it('keeps Nest out of the new workflows', () => {
    // a value import would pull Nest into the workflow bundle
    for (const file of [
      './refresh.token.workflow.v2.ts',
      './refresh.token.sweep.workflow.v1.ts',
    ]) {
      assert.match(read(file), /import type \{ IntegrationsActivity \}/, file);
    }
  });
});
