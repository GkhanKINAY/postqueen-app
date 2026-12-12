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
import * as Sentry from '@sentry/nestjs';
import { isDateString } from 'class-validator';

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

const createdPost = z.object({
  postId: z.string(),
  integration: z.string(),
  previewUrl: z
    .string()
    .describe('Public preview page of the created post, share it with the user'),
});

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
If validation fails, the result contains output.errors describing what to fix and nothing is created; the call can be retried with corrected parameters.
If a channel fails while the posts are being saved, the other channels are still saved: output.errors says so, output.created lists the posts that were created (do not send them again) and output.failed names each channel that failed and why. Retry only the failed ones.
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
                .optional()
                .describe(
                  'Ignored, kept so older calls stay valid: whether an X account has Premium comes from the X Verified flag stored when the channel was connected'
                ),
              date: z
                .string()
                .describe(
                  'The date of the post in UTC time, ISO 8601, such as 2026-11-01T10:00:00'
                ),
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
                // ArrayMinSize(1), as Post.value in CreatePostDto: an empty
                // list was answered as a success with nothing created.
                .min(1, 'postsAndComments needs at least one item: the post')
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
              // CreatePostDto's @IsDateString, checked before the posts
              // allowance is taken: a date createPost cannot read failed as
              // "could not save" once the call had been counted. Not for
              // `now`, which createPost publishes at the current time
              // whatever the date says, so such calls keep working.
              .refine((post) => post.type === 'now' || isDateString(post.date), {
                message:
                  'The date must be an ISO 8601 date and time in UTC, such as 2026-11-01T10:00:00',
                path: ['date'],
              })
          )
          // ArrayMinSize(1), as CreatePostDto.posts
          .min(1, 'socialPost needs at least one post')
          .describe('Individual post'),
      }),
      outputSchema: z.object({
        output: z.array(createdPost).or(
          z.object({
            errors: z.string(),
            created: z
              .array(createdPost)
              .optional()
              .describe(
                'Posts that were created before or after a channel failed: they exist, do not send them again'
              ),
            failed: z
              .array(
                z.object({
                  index: z
                    .number()
                    .describe('Position of the item in socialPost, from 0'),
                  integration: z.string().describe('The integration id'),
                  date: z.string(),
                  error: z.string(),
                })
              )
              .optional()
              .describe('The channels that could not be saved, and why'),
          })
        ),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;
        const finalOutput = [];

        // For the checks before anything is saved. A refusal is thrown as it
        // was written. Any other error is a database or service error, whose
        // message carries file paths, code and queries: Sentry gets it, and
        // the agent a sentence (thrown, it reached the agent as it was).
        const unexpected = (err: unknown): never => {
          if (err instanceof HttpException) {
            throw err;
          }
          Sentry.captureException(err, {
            tags: { area: 'mcp_schedule_post' },
            extra: { organizationId },
          });
          throw new Error(
            'PostQueen could not check these posts, and nothing was created. Try again later.'
          );
        };

        const integrations = {} as Record<string, Integration>;
        for (const platform of inputData.socialPost) {
          const integration = await this._integrationService
            .getIntegrationByIdNotDeleted(organizationId, platform.integrationId)
            .catch(unexpected);
          integrations[platform.integrationId] = integration;

          // Wrapped in `output` as every other refusal here: the output
          // schema has no top-level `errors`, so a bare one reached the agent
          // as a failed output validation instead of the message. A channel
          // that is switched off, waiting for a reconnect or connected without
          // its page takes the post, as upstream: at its time the workflow
          // fails it with the notice that says how to fix the channel
          // (integrationList flags such channels).
          if (!integration) {
            return {
              output: {
                errors: 'Integration not found',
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

          const [validation] = await this._postsService
            .validatePosts(organizationId, [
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
            ])
            .catch(unexpected);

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
          unexpected(err);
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

        // Each channel is created by a request of its own below, so the
        // same text going out on two accounts of a network that forbids it
        // is looked for across all of them first, as createPost does within
        // one request.
        const [repeat] = this._postsService.repeatedTextChannels(
          requests
            .filter((request) => request.type !== 'draft')
            .map(({ posts: [post] }) => ({
              id: post.integration.id,
              identifier: post.settings.__type,
              settings: post.settings,
              value: post.value,
            }))
        );
        if (repeat) {
          const [integrationId, refusal] = repeat;
          return {
            output: {
              errors: `${integrations[integrationId].name}: ${refusal} Nothing was created. Write a different text for each of these channels and try integrationSchedulePostTool again.`,
            },
          };
        }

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
          unexpected(err);
        }

        // Every post counts in the hourly allowance MCP has of its own
        // (MCP_POST_LIMIT), apart from the REST API's. The app's Copilot is
        // not MCP and is not counted.
        if ((context?.requestContext as any)?.get('ui') !== 'true') {
          const limited = await this._mcpAllowance
            .take(organizationId, 'posts', requests.length)
            .catch(unexpected);
          if (limited) {
            return {
              output: {
                errors: limited,
              },
            };
          }
        }

        // Each channel is its own createPost, and saving one can still fail
        // after the checks above passed for all of them (a media row removed
        // in between, the link shortener, the database). An error thrown from
        // here read as "nothing was created" while the channels before it
        // were saved and scheduled, so an agent that retried posted them
        // twice. The other channels are saved, and the answer names what
        // exists and what failed.
        const failed: {
          index: number;
          integration: string;
          date: string;
          error: string;
        }[] = [];
        // createPost refuses with an HttpException before it writes. Any
        // other error came while saving, which writes a thread one item at
        // a time, so part of that post may exist.
        let maybePartly = false;
        for (const [index, request] of requests.entries()) {
          try {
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
          } catch (err: any) {
            if (!(err instanceof HttpException)) {
              maybePartly = true;
              // Thrown, Mastra logged it; answered, it is recorded here
              Sentry.captureException(err, {
                tags: { area: 'mcp_schedule_post' },
                extra: {
                  organizationId,
                  integrationId: request.posts[0].integration.id,
                },
              });
            }
            failed.push({
              index,
              integration: request.posts[0].integration.id,
              date: request.date,
              // A refusal is written for the user. Anything else is a
              // database or service error, whose message carries file paths,
              // code and queries: it went to Sentry above, the agent gets a
              // sentence. No "try again": the answer goes on to say the post
              // may exist in part, to be looked for before it is sent again.
              error:
                err instanceof HttpException
                  ? err.message
                  : 'PostQueen could not save this post.',
            });
          }
        }

        if (failed.length) {
          const reasons = failed
            .map(
              (f) =>
                `${integrations[f.integration].name} (${f.date}): ${f.error.replace(/\.?$/, '.')}`
            )
            .join(' ');
          const retry = maybePartly
            ? ' A post that failed while it was being saved may exist in part: look for it with postsListTool before sending it again.'
            : '';
          return {
            output: {
              errors: finalOutput.length
                ? `${reasons} The other posts were created and are listed in output.created, do not send them again. Fix the channels in output.failed and try integrationSchedulePostTool again for those only.${retry}`
                : maybePartly
                  ? `${reasons}${retry}`
                  : `${reasons} Nothing was created.`,
              created: finalOutput,
              failed,
            },
          };
        }

        return {
          output: finalOutput,
        };
      },
    });
  }
}
