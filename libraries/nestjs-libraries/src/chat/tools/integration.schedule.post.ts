import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import {
  MAX_POST_CONTENT_LENGTH,
  sanitizePostContent,
} from '@gitroom/helpers/utils/sanitize.post.content';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, Injectable } from '@nestjs/common';
import { IntegrationService } from '@gitroom/nestjs-libraries/database/prisma/integrations/integration.service';
import { PostsService } from '@gitroom/nestjs-libraries/database/prisma/posts/posts.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { AllProvidersSettings } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';
import { Integration } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { McpAllowance } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import {
  ValidUrlExtension,
  ValidUrlPath,
} from '@gitroom/helpers/utils/valid.url.path';

const validUrlExtension = new ValidUrlExtension();
const validUrlPath = new ValidUrlPath();

// Same URL validation as MediaDto (valid.url.path) - each attachment must
// point to an allowed upload domain and a supported file extension.
const attachmentUrl = z
  .string()
  .refine((url) => validUrlPath.validate(url, {} as any), {
    message: validUrlPath.defaultMessage({} as any),
  })
  .refine((url) => validUrlExtension.validate(url, {} as any), {
    message: validUrlExtension.defaultMessage({} as any),
  });

// A video cover: the same upload-domain check, but only the formats every
// platform takes as a thumbnail. A gif, webp or video passed the attachment
// check and then failed at publish time.
const thumbnailUrl = z
  .string()
  .refine((url) => validUrlPath.validate(url, {} as any), {
    message: validUrlPath.defaultMessage({} as any),
  })
  .refine((url) => /\.(jpe?g|png)$/i.test(url.split('?')[0]), {
    message: 'The thumbnail must be a .jpg, .jpeg or .png file',
  });

// Attachments are either a plain URL string or { path, alt?, thumbnail?,
// thumbnailTimestamp? }, the same per-media fields as the public API (alt
// has MediaDto's 1000 character limit). Shared with postAttachmentsTool.
export const attachment = z.union([
  attachmentUrl,
  z.object({
    path: attachmentUrl,
    alt: z.string().max(1000).optional(),
    thumbnail: thumbnailUrl.optional(),
    thumbnailTimestamp: z.number().int().min(0).optional(),
  }),
]);

type Attachment = z.infer<typeof attachment>;

export const toMedia = (a: Attachment) =>
  typeof a === 'string'
    ? { path: a }
    : {
        path: a.path,
        alt: a.alt,
        thumbnail: a.thumbnail,
        thumbnailTimestamp: a.thumbnailTimestamp,
      };

@Injectable()
export class IntegrationSchedulePostTool implements AgentToolInterface {
  constructor(
    private _postsService: PostsService,
    private _integrationService: IntegrationService,
    private _mcpAllowance: McpAllowance
  ) {}
  name = 'integrationSchedulePostTool';

  run() {
    return createTool({
      id: 'schedulePostTool',
      mcp: {
        annotations: {
          title: 'Schedule Social Media Post',
          readOnlyHint: false,
          destructiveHint: true,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      description: `
Use this when the user wants to create a draft, scheduled, or immediate social media post on their connected channels, based on the integrationSchema tool.
Examples of the input shape:

A single LinkedIn post with one comment
- socialPost array length will be one
- postsAndComments array length will be two (one for the post, one for the comment)

20 Facebook posts each on individual days without comments
- socialPost array length will be 20
- postsAndComments array length will be one

Do not use this to update or delete existing posts.
On success, each item in output contains a previewUrl the user can open to see the post.
If validation fails, the result contains output.errors describing what to fix; the call can be retried with corrected parameters.
`,
      inputSchema: z.object({
        socialPost: z
          .array(
            z.object({
              integrationId: z
                .string()
                .describe('The id of the integration (not internal id)'),
              isPremium: z
                .boolean()
                .describe(
                  "If the integration is X, return if it's premium or not"
                ),
              date: z.string().describe('The date of the post in UTC time'),
              shortLink: z
                .boolean()
                .describe(
                  'If the post has a link inside, we can ask the user if they want to add a short link'
                ),
              type: z
                .enum(['draft', 'schedule', 'now'])
                .describe(
                  'The type of the post, if we pass now, we should pass the current date also'
                ),
              postsAndComments: z
                .array(
                  z.object({
                    content: z
                      .string()
                      .max(MAX_POST_CONTENT_LENGTH)
                      .describe(
                        "The content of the post, HTML, Each line must be wrapped in <p> here is the possible tags: h1, h2, h3, u, strong, li, ul, p, br (you can't have u and strong together; br is a line break inside a paragraph), img (<img src=\"...\">) only when the integration rules say pictures go inside the content, and span only for a mention in the exact format given by a mention tool from the integrationSchema tools"
                      ),
                    attachments: z
                      .array(attachment)
                      .describe(
                        'The media of the post: either an uploaded media URL string, or { path, alt?, thumbnail?, thumbnailTimestamp? } where path is the uploaded media URL, alt is its alt text (up to 1000 characters), thumbnail is the path of an uploaded jpeg or png (returned by uploadFromUrlTool) used as the video thumbnail or cover, and thumbnailTimestamp is the video frame to use as the cover, in milliseconds'
                      ),
                    delay: z
                      .number()
                      .int()
                      .min(0)
                      .optional()
                      .describe(
                        'Minutes to wait after the previous item before this comment or thread item is published; 0 or omitted for right after'
                      ),
                  })
                )
                .describe(
                  'first item is the post, every other item is the comments'
                ),
              settings: z
                .array(
                  z.object({
                    key: z
                      .string()
                      .describe('Name of the settings key to pass'),
                    value: z
                      .any()
                      .describe(
                        'Value of the key, always prefer the id then label if possible. When the settings schema says a field is an id, pass the id returned by the channel tools, never the display label'
                      ),
                  })
                )
                .describe(
                  'This relies on the integrationSchema tool to get the settings [input:settings]'
                ),
            })
          )
          .describe('Individual post'),
      }),
      outputSchema: z.object({
        output: z
          .array(
            z.object({
              postId: z.string(),
              integration: z.string(),
              previewUrl: z
                .string()
                .describe(
                  'Public preview page of the created post, share it with the user'
                ),
            })
          )
          .or(z.object({ errors: z.string() })),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;
        const finalOutput = [];

        const integrations = {} as Record<string, Integration>;
        for (const platform of inputData.socialPost) {
          const integration =
            await this._integrationService.getIntegrationByIdNotDeleted(
              organizationId,
              platform.integrationId
            );
          integrations[platform.integrationId] = integration;

          // Wrapped in `output` as every other refusal here: the output
          // schema has no top-level `errors`, so a bare one reached the agent
          // as a failed output validation instead of the message.
          if (!integration) {
            return {
              output: {
                errors: 'Integration not found',
              },
            };
          }

          // Switched off, waiting for a reconnect, or connected without its
          // page: the check the public API makes for a post going out, here
          // for drafts as well
          const refusal = this._integrationService.publishRefusal(integration);
          if (refusal) {
            return {
              output: {
                errors: `${integration.name}: ${refusal}`,
              },
            };
          }

          // Same server-side validation as the dashboard / public API
          // (settings DTO + media checkValidity + empty / too-long content).
          const settings = platform.settings.reduce(
            (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
              ...acc,
              [s.key]: s.value,
            }),
            {} as AllProvidersSettings
          );

          const [validation] = await this._postsService.validatePosts(
            organizationId,
            [
              {
                integration: { id: platform.integrationId },
                settings,
                value: platform.postsAndComments.map((p: any) => ({
                  // CreatePostDto cleans what the dashboard and the public
                  // API send; an agent's content is stored and shown the
                  // same way, so it gets the same cleaning.
                  content: sanitizePostContent(p.content),
                  image: (p.attachments || []).map(toMedia),
                })),
              },
            ]
          );

          if (validation.emptyContent) {
            return {
              output: {
                errors: `${validation.name}: Your post should have at least one character or one image.`,
              },
            };
          }

          if (platform.type !== 'draft') {
            if (!validation.valid) {
              return {
                output: {
                  errors: `${validation.name}: ${
                    validation.settingsError || 'Please fix your settings'
                  }, please fix it, and try integrationSchedulePostTool again.`,
                },
              };
            }

            if (validation.errors !== true) {
              return {
                output: {
                  errors: `${validation.name}: ${validation.errors}, please fix it, and try integrationSchedulePostTool again.`,
                },
              };
            }

            if (validation.tooLong) {
              return {
                output: {
                  errors: `${validation.name}: The maximum characters is ${validation.maximumCharacters}, please fix it, and try integrationSchedulePostTool again.`,
                },
              };
            }
          }
        }

        // Each channel is created by a request of its own below, so the
        // same text going out on two accounts of a network that forbids it
        // is looked for across all of them here, before any is created.
        const repeated = this._postsService.repeatedTextChannels(
          inputData.socialPost
            .filter((platform) => platform.type !== 'draft')
            .map((platform) => ({
              id: platform.integrationId,
              identifier:
                integrations[platform.integrationId].providerIdentifier,
              settings: platform.settings.reduce(
                (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
                  ...acc,
                  [s.key]: s.value,
                }),
                {} as AllProvidersSettings
              ),
              value: platform.postsAndComments.map((p: any) => ({
                content: sanitizePostContent(p.content),
              })),
            }))
        );
        const [repeat] = repeated;
        if (repeat) {
          const [integrationId, refusal] = repeat;
          return {
            output: {
              errors: `${integrations[integrationId].name}: ${refusal} Nothing was created; pass a different text for each of these channels and try integrationSchedulePostTool again.`,
            },
          };
        }

        // The dashboard's POST /posts is behind the posts policy; this path
        // creates rows directly, so it asks the same question first, once,
        // before any row exists. SubscriptionException (402) says only
        // "Subscription Exception", so it is put into words here. It is the
        // same exception for a used-up month and for no plan at all.
        try {
          await this._postsService.assertPostsQuota(organizationId);
        } catch (err) {
          if (err instanceof HttpException && err.getStatus() === 402) {
            return {
              output: {
                errors:
                  'This workspace has no active plan, or no posts left on its plan this month. The user can choose or upgrade a plan in PostQueen billing; nothing was created.',
              },
            };
          }
          throw err;
        }

        const requests = inputData.socialPost.map((post) => {
          const integration = integrations[post.integrationId];

          if (!integration) {
            throw new Error('Integration not found');
          }

          return {
            date: post.date,
            type: post.type as 'draft' | 'schedule' | 'now',
            shortLink: post.shortLink,
            tags: [],
            posts: [
              {
                integration,
                group: makeId(10),
                settings: post.settings.reduce(
                  (acc: AllProvidersSettings, s: { key: string; value: any }) => ({
                    ...acc,
                    [s.key]: s.value,
                  }),
                  {
                    __type: integration.providerIdentifier,
                  } as AllProvidersSettings
                ),
                value: post.postsAndComments.map((p: any, index: number) => ({
                  content: sanitizePostContent(p.content),
                  id: makeId(10),
                  // The first item is the post itself; a delay only means
                  // something for the comments after it.
                  delay: index > 0 ? Number(p.delay) || 0 : 0,
                  image: (p.attachments || []).map((a: Attachment) => ({
                    id: makeId(10),
                    ...toMedia(a),
                  })),
                })),
              },
            ],
          };
        });

        // A network that bills per post (X) has its cost set aside when the
        // post is scheduled. Every channel is asked about at once, before
        // any is created, and a short balance is put into words with where
        // to add credits.
        try {
          await this._postsService.assertPublishCredits(
            organizationId,
            requests
          );
        } catch (err) {
          if (err instanceof HttpException && err.getStatus() === 402) {
            return {
              output: {
                errors: `${err.message} Nothing was created. The user can add credits at ${process.env.FRONTEND_URL}/billing and try again, or save the posts as drafts.`,
              },
            };
          }
          throw err;
        }

        // Every post counts in the hourly allowance MCP has of its own
        // (MCP_POST_LIMIT), apart from the REST API's. The app's Copilot is
        // not MCP and is not counted.
        if ((context?.requestContext as any)?.get('ui') !== 'true') {
          const limited = await this._mcpAllowance.take(
            organizationId,
            'posts',
            requests.length
          );
          if (limited) {
            return {
              output: {
                errors: limited,
              },
            };
          }
        }

        for (const request of requests) {
          const output = await this._postsService.createPost(
            organizationId,
            request,
            'MCP'
          );
          // Same public preview page the calendar "Preview Post" button opens.
          finalOutput.push(
            ...output.map((p) => ({
              ...p,
              previewUrl: `${process.env.FRONTEND_URL}/p/${p.postId}?share=true`,
            }))
          );
        }

        return {
          output: finalOutput,
        };
      },
    });
  }
}
