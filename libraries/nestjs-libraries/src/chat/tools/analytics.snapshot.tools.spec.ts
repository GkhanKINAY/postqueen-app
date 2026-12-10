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
