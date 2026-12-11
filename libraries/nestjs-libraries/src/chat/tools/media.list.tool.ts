import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { HttpException, Injectable } from '@nestjs/common';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import z from 'zod';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';

@Injectable()
export class MediaListTool implements AgentToolInterface {
  constructor(private _mediaService: MediaService) {}
  name = 'mediaListTool';

  run() {
    return createTool({
      id: 'mediaListTool',
      description: `List the media (images and videos) already uploaded to the media library, newest first, 18 per page, optionally searched by original filename.
Use the returned id and path as an attachment in integrationSchedulePostTool instead of uploading the file again.
This is also how to pick up files the user uploaded on the Media page of PostQueen (the mediaPageUrl of uploadWidgetTool): search by each file name. A video still being converted is not listed yet: wait about 10 seconds and search again.`,
      inputSchema: z.object({
        search: z
          .string()
          .max(200)
          .optional()
          .describe(
            'Filter by file name (case-insensitive contains): the original filename, or the stored one for a generated file, which has none'
          ),
        page: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Page number, starting at 1'),
      }),
      mcp: {
        annotations: {
          title: 'List Media',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      outputSchema: z.object({
        pages: z.number(),
        output: z.array(
          z.object({
            id: z.string(),
            name: z.string(),
            originalName: z.string().nullable(),
            path: z.string(),
            createdAt: z.string(),
            aiGenerated: z
              .boolean()
              .describe(
                'Made by a PostQueen generator (AI image or video). Where a channel\'s rules (integrationSchema) say so, a post it is attached to gets that channel\'s "Made with AI" label unless you set it yourself; elsewhere, ask the user and set it.'
              ),
          })
        ),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        const organizationId = JSON.parse(
          (context?.requestContext as any)?.get('organization') as string
        ).id;

        const { pages, results } = await this._mediaService
          .getMedia(organizationId, inputData.page || 1, inputData.search)
          // Only a refusal written for the user reaches the agent: any other
          // error carries paths, queries and addresses. The output has no
          // field for an error, so a sentence is thrown in its place.
          .catch((err: unknown) => {
            if (err instanceof HttpException) {
              throw err;
            }
            console.error('mediaListTool failed:', err);
            throw new Error('Failed to list the media');
          });

        return {
          pages,
          output: results.map((p) => ({
            id: p.id,
            name: p.name,
            originalName: p.originalName,
            path: p.path,
            createdAt: p.createdAt.toISOString(),
            aiGenerated: !!p.aiGenerated,
          })),
        };
      },
    });
  }
}
