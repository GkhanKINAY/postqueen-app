import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnalyticsSummaryTool } from './analytics.summary.tool.ts';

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

describe('analyticsSummaryTool', () => {
  // The output schema is what an MCP client gets: a field the service
  // returns but the schema leaves out never reaches the agent
  it('passes on the per-channel totals, the weekdays and the engagement mix', async () => {
    const summary = {
      syncing: false,
      date: 30,
      posts: 3,
      reactions: 12,
      comments: null,
      impressions: 400,
      channels: [
        {
          integrationId: 'int-1',
          platform: 'x',
          channelName: 'PostQueen',
          posts: 3,
          impressions: 400,
        },
      ],
      weekdays: [1, 0, 2, 0, 0, 0, 0],
      engagementMix: { reactions: 12, comments: null },
    };
    const run = new AnalyticsSummaryTool({
      summary: async () => summary,
    } as any).run() as any;

    const { output } = await run.execute({}, context());

    assert.deepEqual(output.channels, summary.channels);
    assert.deepEqual(output.weekdays, summary.weekdays);
    assert.deepEqual(output.engagementMix, summary.engagementMix);
  });
});
