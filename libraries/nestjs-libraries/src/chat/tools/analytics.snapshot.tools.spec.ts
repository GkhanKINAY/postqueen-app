import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AnalyticsSummaryTool } from './analytics.summary.tool.ts';
import { AnalyticsPostsTool } from './analytics.posts.tool.ts';
import { AnalyticsPostTool } from './analytics.post.tool.ts';

// These answer from stored numbers, but stored numbers older than the sync
// window start a sync that reads the networks and can renew a channel's
// token (PostMetricsService.maybeEnqueueStaleSync), so an MCP client is not
// told they stay inside PostQueen.
describe('analytics tools that read stored numbers', () => {
  for (const Tool of [AnalyticsSummaryTool, AnalyticsPostsTool, AnalyticsPostTool]) {
    it(`${Tool.name} says it can reach the networks`, () => {
      const run = new Tool({} as any).run() as any;
      assert.equal(run.mcp.annotations.readOnlyHint, false);
      assert.equal(run.mcp.annotations.openWorldHint, true);
      assert.equal(run.mcp.annotations.destructiveHint, false);
    });
  }
});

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

// Provider identifiers are lower case, and GetAnalyticsPostsDto trims and
// lower-cases the platform for the API: "X" from an agent matched no post.
describe('analytics tools with a platform filter', () => {
  it('read the platform as the API does', async () => {
    const asked: unknown[] = [];
    const metrics = {
      summary: async (_org: string, query: { platform?: string }) => {
        asked.push(query.platform);
        return {
          syncing: false,
          date: 30,
          posts: 0,
          reactions: null,
          comments: null,
          impressions: null,
          channels: [],
          weekdays: [0, 0, 0, 0, 0, 0, 0],
          engagementMix: null,
        };
      },
      listPosts: async (_org: string, query: { platform?: string }) => {
        asked.push(query.platform);
        return {
          syncing: false,
          date: 30,
          total: 0,
          page: 0,
          limit: 5,
          posts: [],
          topReactions: [],
          topComments: [],
        };
      },
    };
    for (const Tool of [AnalyticsSummaryTool, AnalyticsPostsTool]) {
      const run = new Tool(metrics as any).run() as any;
      for (const platform of [' X ', 'LinkedIn-Page', undefined]) {
        await run.execute(platform === undefined ? {} : { platform }, context());
      }
    }
    assert.deepEqual(asked, [
      'x',
      'linkedin-page',
      undefined,
      'x',
      'linkedin-page',
      undefined,
    ]);
  });
});
