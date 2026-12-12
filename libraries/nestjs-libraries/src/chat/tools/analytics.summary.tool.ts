import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, Injectable } from '@nestjs/common';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import {
  ANALYTICS_AGENT_NOTES,
  PostMetricsService,
} from '@gitroom/nestjs-libraries/database/prisma/analytics/post-metrics.service';

@Injectable()
export class AnalyticsSummaryTool implements AgentToolInterface {
  constructor(private _postMetricsService: PostMetricsService) {}
  name = 'analyticsSummaryTool';

  run() {
    return createTool({
      id: 'analyticsSummaryTool',
      mcp: {
        annotations: {
          title: 'Analytics Summary',
          // Stored numbers older than the sync window start a sync that reads
          // the networks and can renew a channel's token, but it changes no
          // user data
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      description: `
Workspace totals for published posts (the same numbers as Analytics → All channels → Summary).
"date" selects which posts appear by publish date (7, 30 or 90 days). The totals are current lifetime counts, not "likes that happened inside this window".
Null is unknown, never zero: Facebook comments are not returned, Pinterest has impressions only, Google Business has no per-post metrics.
Use this for questions like "how did we do this month" or "total impressions on Instagram".
`,
      inputSchema: z.object({
        date: z
          .union([z.literal(7), z.literal(30), z.literal(90)])
          .optional()
          .describe('Publish-date window in days. Default 30.'),
        integrationId: z
          .string()
          .optional()
          .describe('Optional channel id from integrationList, to limit to one channel'),
        platform: z
          .string()
          .optional()
          .describe('Optional provider identifier such as x, instagram, linkedin-page'),
      }),
      outputSchema: z.object({
        output: z.object({
          syncing: z.boolean(),
          date: z.number(),
          posts: z.number(),
          reactions: z.number().nullable(),
          comments: z.number().nullable(),
          impressions: z.number().nullable(),
          channels: z
            .array(
              z.object({
                integrationId: z.string(),
                platform: z.string(),
                channelName: z.string(),
                posts: z.number(),
                impressions: z.number().nullable(),
              })
            )
            .describe('Posts and impressions per channel'),
          weekdays: z
            .array(z.number())
            .describe('Posts by publish weekday in UTC, Monday first'),
          engagementMix: z
            .object({
              reactions: z.number().nullable(),
              comments: z.number().nullable(),
            })
            .nullable()
            .describe(
              'Reactions and comments of the posts that report them; null when none does'
            ),
          notes: z.any(),
        }),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;

        const summary = await this._postMetricsService
          .summary(organizationId, {
            date: inputData.date || 30,
            integrationIds: inputData.integrationId,
            // As GetAnalyticsPostsDto reads it for the API: provider
            // identifiers are lower case, and "X" or " instagram" matched none
            platform: inputData.platform?.trim().toLowerCase(),
          })
          // Only a refusal written for the user reaches the agent: any other
          // error carries paths, queries and addresses. The output has no
          // field for an error, so a sentence is thrown in its place.
          .catch((err: unknown) => {
            if (err instanceof HttpException) {
              throw err;
            }
            console.error('analyticsSummaryTool failed:', err);
            throw new Error('Failed to load the analytics summary');
          });

        return {
          output: {
            ...summary,
            notes: ANALYTICS_AGENT_NOTES,
          },
        };
      },
    });
  }
}
