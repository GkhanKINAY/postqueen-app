import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, Injectable } from '@nestjs/common';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { PostMetricsService } from '@gitroom/nestjs-libraries/database/prisma/analytics/post-metrics.service';
import {
  agentAnalyticsSchema,
  toAgentAnalytics,
} from '@gitroom/nestjs-libraries/chat/tools/integration.analytics.tool';

// Upstream's postAnalyticsTool (12911db24): the per-day metrics of one
// published post, the same data as GET /public/v1/analytics/post/:id.
// analyticsPostTool stays beside it for the stored lifetime totals.
@Injectable()
export class PostAnalyticsTool implements AgentToolInterface {
  constructor(private _postMetricsService: PostMetricsService) {}
  name = 'postAnalyticsTool';

  run() {
    return createTool({
      id: 'postAnalyticsTool',
      mcp: {
        annotations: {
          title: 'Post Analytics',
          // It can refresh the channel's token, but changes no user data
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      description: `
Get the analytics of one published post over the last days, for example views, likes and comments per day (the same data as the "Post Analytics" API endpoint).
Find the post first (postsListTool or analyticsPostsTool) and pass its "id" here - a post created for several channels has a separate id on each channel.
For the current lifetime totals of a post use analyticsPostTool instead.
The metrics differ per platform - each one has a "label" and a list of data points, and usually a "total" for the whole period.
The data is loaded from the platform and kept for up to an hour, so calling again within the hour returns the same numbers.
A platform that bills every read (X) is never read by this tool: it returns what the Refresh button in the app's Analytics stored, and an empty list until someone presses it.
An empty list can also mean the post was not found, was not published yet, the platform has no post analytics, returned nothing for this period, or the channel has to be reconnected.
If the post is published but PostQueen does not know its id on the platform, the result contains output.errors.
`,
      inputSchema: z.object({
        id: z.string().describe('The "id" of the post'),
        days: z
          .number()
          .int()
          .min(1)
          .max(90)
          .optional()
          .describe(
            'How many days back to load: 7, 30 or 90. Another number loads the shortest of those that covers it. Defaults to 7'
          ),
      }),
      outputSchema: z.object({
        output: z
          .object({
            analytics: agentAnalyticsSchema,
          })
          .or(z.object({ errors: z.string() })),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;

        try {
          const analytics = await this._postMetricsService.postAnalytics(
            organizationId,
            inputData.id,
            inputData.days || 7
          );

          if (!Array.isArray(analytics)) {
            return {
              output: {
                errors:
                  'The post is published but it is not linked to its post on the platform. The user can link it with Connect Post in the post Statistics in the PostQueen app.',
              },
            };
          }

          return {
            output: {
              analytics: toAgentAnalytics(analytics),
            },
          };
        } catch (err: any) {
          // Only a refusal written for the user goes to the agent: any other
          // error carries paths, queries and addresses
          if (!(err instanceof HttpException)) {
            console.error('postAnalyticsTool failed:', err);
          }
          return {
            output: {
              errors:
                err instanceof HttpException
                  ? err.message
                  : 'Failed to load the analytics of this post',
            },
          };
        }
      },
    });
  }
}
