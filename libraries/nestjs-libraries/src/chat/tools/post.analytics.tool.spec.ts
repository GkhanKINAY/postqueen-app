import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PostAnalyticsTool } from './post.analytics.tool.ts';

// The organization comes from the request context, the way the MCP server
// and the app's Copilot set it
const context = () => {
  const values = new Map<string, string>([
    ['organization', JSON.stringify({ id: 'org-1' })],
  ]);
  return {
    requestContext: {
      get: (key: string) => values.get(key),
      set: (key: string, value: string) => values.set(key, value),
    },
  };
};

const tool = (answer: () => Promise<any>) => {
  const calls: unknown[][] = [];
  const instance = new PostAnalyticsTool({
    postAnalytics: async (...args: unknown[]) => {
      calls.push(args);
      return answer();
    },
  } as any);
  return { run: instance.run() as any, calls };
};

describe('postAnalyticsTool', () => {
  // PostMetricsService.postAnalytics is what keeps X to its stored
  // snapshots: the tool asks it, never the platform
  it("reads one post's statistics in the caller's organization", async () => {
    const { run, calls } = tool(async () => [
      {
        label: 'Views',
        percentageChange: 5,
        total: 30,
        data: [{ total: 12, date: '2026-11-20' }],
      },
    ]);

    assert.deepEqual(await run.execute({ id: 'post-1' }, context()), {
      output: {
        analytics: [
          {
            label: 'Views',
            percentageChange: 5,
            total: '30',
            data: [{ total: '12', date: '2026-11-20' }],
          },
        ],
      },
    });
    await run.execute({ id: 'post-1', days: 30 }, context());
    assert.deepEqual(calls, [
      ['org-1', 'post-1', 7],
      ['org-1', 'post-1', 30],
    ]);
  });

  it('says so when the post is not linked to its post on the platform', async () => {
    const { run } = tool(async () => ({ missing: true }));
    const { output } = await run.execute({ id: 'post-1' }, context());
    assert.match(output.errors, /not linked to its post on the platform/);
  });

  it('answers an empty list as it is', async () => {
    const { run } = tool(async () => []);
    assert.deepEqual(await run.execute({ id: 'post-1' }, context()), {
      output: { analytics: [] },
    });
  });

  it('keeps the window to what the app offers', () => {
    const { run } = tool(async () => []);
    assert.equal(
      run.inputSchema.safeParse({ id: 'p', days: 91 }).success,
      false
    );
    assert.equal(
      run.inputSchema.safeParse({ id: 'p', days: 0 }).success,
      false
    );
    assert.equal(
      run.inputSchema.safeParse({ id: 'p', days: 90 }).success,
      true
    );
  });
});
