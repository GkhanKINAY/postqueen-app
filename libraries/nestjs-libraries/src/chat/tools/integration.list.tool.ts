import {
  AgentToolInterface,
} from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { HttpException, Injectable } from '@nestjs/common';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { IntegrationManager } from '@gitroom/nestjs-libraries/integrations/integration.manager';
import z from 'zod';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';

@Injectable()
export class IntegrationListTool implements AgentToolInterface {
  constructor(
    private _integrationService: IntegrationService,
    private _integrationManager: IntegrationManager
  ) {}
  name = 'integrationList';

  run() {
    return createTool({
      id: 'integrationList',
      description: `This tool list available integrations to schedule posts to. Optionally pass a group id (from the groupList tool) to only list integrations belonging to that group. A channel that is switched off (disabled), has to be reconnected (refreshNeeded) or was never finished (inBetweenSteps) is listed too: a post to it is saved but fails at its time, so ask the user to fix the channel in PostQueen first`,
      inputSchema: z.object({
        group: z
          .string()
          .optional()
          .describe(
            'Optional group (customer) id from the groupList tool to filter the integrations'
          ),
      }),
      mcp: {
        annotations: {
          title: 'List Integrations',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      outputSchema: z.object({
        output: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            picture: z.string(),
            platform: z.string(),
            disabled: z
              .boolean()
              .describe('Switched off: it publishes nothing until it is enabled in Channels'),
            refreshNeeded: z
              .boolean()
              .describe('It publishes nothing until it is reconnected in Channels'),
            inBetweenSteps: z
              .boolean()
              .describe(
                'Its connection was never finished (no page or account picked): it publishes nothing until that is done in Channels'
              ),
            // Returned below from the start, but left out here, so the
            // schema took them off every answer before the agent saw it
            display: z
              .string()
              .nullable()
              .describe('The handle or profile name of the account on the network'),
            type: z
              .string()
              .describe('The kind of channel, as stored on it (social)'),
            customer: z
              .object({ id: z.string(), name: z.string() })
              .optional()
              .describe(
                'The group (customer) the channel belongs to, as the groupList tool lists it; missing when it is in none'
              ),
          })
        ),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;

        const channels = await this._integrationService
          .getIntegrationsList(organizationId)
          // Only a refusal written for the user reaches the agent: any other
          // error carries paths, queries and addresses. The output has no
          // field for an error, so a sentence is thrown in its place.
          .catch((err: unknown) => {
            if (err instanceof HttpException) {
              throw err;
            }
            console.error('integrationList failed:', err);
            throw new Error('Failed to list the channels');
          });

        // Every channel, as upstream lists them, with what keeps one from
        // publishing (owner, 2026-12-09)
        return {
          output: channels
            .filter((p) => !inputData.group || p.customer?.id === inputData.group)
            .map((p) => ({
              name: p.customName || p.name,
              id: p.id,
              disabled: p.disabled,
              refreshNeeded: p.refreshNeeded,
              // as the Channels page decides it: a renewal can turn the flag
              // off on a channel that never picked its page
              inBetweenSteps: this._integrationService.needsPageSelection(
                p,
                this._integrationManager.getSocialIntegration(
                  p.providerIdentifier
                )
              ),
              picture: p.picture || '/no-picture.jpg',
              platform: p.providerIdentifier,
              display: p.profile ?? null,
              type: p.type,
              customer: p.customer
                ? {
                    id: p.customer.id,
                    name: p.customer.name,
                  }
                : undefined,
            })),
        };
      },
    });
  }
}
