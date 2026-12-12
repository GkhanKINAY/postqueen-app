import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, Injectable } from '@nestjs/common';
import {
  IntegrationManager,
  socialIntegrationList,
} from '@gitroom/nestjs-libraries/integrations/integration.manager';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { getValidationSchemas } from '@gitroom/nestjs-libraries/chat/validation.schemas.helper';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';

@Injectable()
export class IntegrationValidationTool implements AgentToolInterface {
  constructor(
    private _integrationManager: IntegrationManager,
    private _integrationService: IntegrationService
  ) {}
  name = 'integrationSchema';

  run() {
    return createTool({
      id: 'integrationSchema',
      description: `Everytime we want to schedule a social media post, we need to understand the schema of the integration.
         This tool helps us get the schema of the integration.
         Sometimes we might get a schema back the requires some id, for that, you can get information from 'tools'
         And use the triggerTool function.
         'tools' can also include a mention lookup, use it to tag people or pages in the post content.
         Pass the channel's integrationId (from integrationList) to get that channel's own maxLength, the limit integrationSchedulePostTool holds its posts to: on X it is longer when the account has Premium, which PostQueen knows from the channel (an X article has a longer limit of its own).
        `,
      mcp: {
        annotations: {
          title: 'Get Integration Schema',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      inputSchema: z.object({
        isPremium: z
          .boolean()
          .optional()
          .describe(
            'Only used without integrationId: whether the X account has Premium. With integrationId it is ignored, and the X Verified flag stored when the channel was connected decides it'
          ),
        platform: z
          .string()
          .describe(
            `platform identifier (${socialIntegrationList
              .map((p) => p.identifier)
              .join(', ')}). With integrationId, the channel's own network is used`
          ),
        integrationId: z
          .string()
          .optional()
          .describe(
            "The channel's id from integrationList. When given, the rules, settings and maxLength are those of that channel's network, and maxLength comes from its stored settings"
          ),
      }),
      outputSchema: z.object({
        output: z.object({
          rules: z.string(),
          maxLength: z
            .number()
            .describe('The maximum length of a post / comment'),
          settings: z
            .any()
            .describe('List of settings need to be passed to schedule a post'),
          tools: z
            .array(
              z.object({
                description: z.string().describe('Description of the tool'),
                methodName: z
                  .string()
                  .describe('Method to call to get the information'),
                dataSchema: z
                  .array(
                    z.object({
                      key: z
                        .string()
                        .describe('Name of the settings key to pass'),
                      description: z
                        .string()
                        .describe('Description of the setting key'),
                      type: z.string(),
                    })
                  )
                  .describe(
                    'This will be passed to integrationSchedulePostTool [output:settings]'
                  ),
              })
            )
            .describe(
              "Sometimes settings require some id, tags and stuff, if you don't have, trigger the `triggerTool` function from the tools list [output:callable-tools]"
            ),
        }),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);

        // A named channel decides the network and the limit, from the same
        // stored settings validatePosts hands the provider when the post is
        // scheduled (an X account's Premium is its X Verified flag), as the
        // public API's integration settings route does. Without one, the
        // agent's isPremium is all there is.
        let identifier = inputData.platform;
        let additionalSettings: unknown = inputData.isPremium;
        if (inputData.integrationId) {
          const organizationId = JSON.parse(
            (context?.requestContext as any)?.get('organization') as string
          ).id;
          const channel = await this._integrationService
            .getIntegrationByIdNotDeleted(organizationId, inputData.integrationId)
            // Only a refusal written for the user reaches the agent: any
            // other error carries paths, queries and addresses.
            .catch((err: unknown) => {
              if (err instanceof HttpException) {
                throw err;
              }
              console.error('integrationSchema failed:', err);
              throw new Error('Failed to load the channel, try again later');
            });
          if (!channel) {
            throw new Error(
              'Channel not found, use integrationList to get a valid integrationId'
            );
          }
          identifier = channel.providerIdentifier;
          additionalSettings = JSON.parse(channel.additionalSettings || '[]');
        }

        const integration = socialIntegrationList.find(
          (p) => p.identifier === identifier
        )!;

        if (!integration) {
          return {
            output: {
              rules: '',
              maxLength: 0,
              settings: {},
              tools: [] as ReturnType<IntegrationManager['getAllTools']>[string],
            },
          };
        }

        const maxLength = integration.maxLength(additionalSettings);
        const schemas = !integration.dto
          ? false
          : getValidationSchemas()[integration.dto.name];
        const tools = this._integrationManager.getAllTools();
        const rules = this._integrationManager.getAllRulesDescription();

        return {
          output: {
            rules: rules[integration.identifier],
            maxLength,
            settings: !schemas ? 'No additional settings required' : schemas,
            tools: tools[integration.identifier],
          },
        };
      },
    });
  }
}
