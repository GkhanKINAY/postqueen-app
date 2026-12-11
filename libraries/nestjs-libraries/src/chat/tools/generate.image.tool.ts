import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, Injectable } from '@nestjs/common';
import {
  LibrarySaveError,
  MediaService,
} from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { IMAGE_QUALITIES } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

@Injectable()
export class GenerateImageTool implements AgentToolInterface {
  constructor(private _mediaService: MediaService) {}
  name = 'generateImageTool';

  run() {
    return createTool({
      id: 'generateImageTool',
      description: `Generate an image for a post and put it in the media library; the result { id, path } is the attachment to use.
                    If a platform needs an attachment and none was given, ask once whether the user wants a picture or a video.
                    Write the prompt as a visual brief (subject, setting, composition, light, mood), not as a caption; it is expanded into a full render prompt before generating.
                    Pick the orientation from where the image will be posted: portrait for stories, reels, TikTok and Pinterest; square for feeds; landscape for X and LinkedIn link-style posts.
      `,
      mcp: {
        annotations: {
          title: 'Generate Image',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      inputSchema: z.object({
        prompt: z.string().describe('What to draw, as a visual brief'),
        style: z
          .string()
          .optional()
          .describe(
            'Optional look: Realistic, Cartoon, Anime, Minimalist, Sketch, Watercolor. Realistic when omitted.'
          ),
        orientation: z
          .enum(['square', 'portrait', 'landscape'])
          .optional()
          .describe('Square (1:1) when omitted'),
        quality: z
          .enum(IMAGE_QUALITIES)
          .optional()
          .describe(
            'low, medium or high. Medium when omitted. It sets what the image costs in credits: low costs the least, high the most.'
          ),
      }),
      // Mastra validates the return against this schema, so it must also
      // allow the graceful { error } shape (same as uploadFromUrlTool)
      outputSchema: z.object({
        id: z.string().optional(),
        path: z.string().optional(),
        alt: z.string().nullable().optional(),
        thumbnail: z.string().nullable().optional(),
        error: z.string().optional(),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const org = JSON.parse((context?.requestContext as any)?.get('organization') as string);
        try {
          // The same envelope and prompt expansion as the dashboard's AI
          // Image (media.controller.ts /generate-image-with-prompt): a short
          // brief becomes a full render prompt before the image is drawn.
          const media = await this._mediaService.generateImageToLibrary(
            org,
            `
<!-- description -->
${inputData.prompt}
<!-- /description -->

<!-- style -->
${inputData.style || 'Realistic'}
<!-- /style -->
`,
            inputData.orientation,
            inputData.quality
          );
          // Only what the output schema declares: the rest of the library
          // row was taken off before the agent saw it anyway
          return {
            id: media.id,
            path: media.path,
            alt: media.alt,
            thumbnail: media.thumbnail,
          };
        } catch (err) {
          // Made, but storage or the database failed to save it to the
          // library (the charge went back): their text carries paths and
          // queries, so the agent gets a sentence and the log the error.
          if (err instanceof LibrarySaveError) {
            console.error('generateImageTool failed:', err);
            return {
              error:
                'The image was made but PostQueen could not save it to the media library. No credits were used, try again later.',
            };
          }
          // A short balance is refused before anything is generated, and its
          // message says what the image costs and what is left.
          if (err instanceof HttpException && err.getStatus() === 402) {
            return { error: err.message };
          }
          return {
            error: `Image generation failed: ${
              err instanceof Error ? err.message : String(err)
            }. No credits were used.`,
          };
        }
      },
    });
  }
}
