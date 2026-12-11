import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import { HttpException, Injectable } from '@nestjs/common';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';

@Injectable()
export class MediaStatusTool implements AgentToolInterface {
  constructor(private _mediaService: MediaService) {}
  name = 'mediaStatusTool';

  run() {
    return createTool({
      id: 'mediaStatusTool',
      description: `Check whether an uploaded video is ready, using the media id returned by uploadFromUrlTool or the public API (POST /public/v1/upload or /public/v1/upload-from-url).
Videos are converted for the platforms after the upload, which takes a few seconds to a few minutes; images are ready at once.
Files the user uploaded through the upload widget (uploadWidgetTool) are checked with uploadWidgetStatusTool and its sessionId instead.
"processing": wait about 10 seconds and call again. An mp4 can already be attached by its path while it is processing (the converted file is used when the post publishes); any other video has to be "ready" first.
"ready": attach it with its { id, path }. "ready" with a warning: converting it failed, and the original file was kept and will be used for publishing. "failed": the file cannot be used, and error says why.`,
      mcp: {
        annotations: {
          title: 'Media Status',
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      inputSchema: z.object({
        id: z.string().describe('The media id returned by the upload'),
      }),
      outputSchema: z.object({
        id: z.string().optional(),
        path: z.string().optional(),
        status: z.string().optional(),
        warning: z.string().optional(),
        error: z.string().optional(),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        try {
          const org = JSON.parse(
            (context?.requestContext as any)?.get('organization') as string
          );
          return await this._mediaService.getMediaUploadStatus(
            org.id,
            inputData.id
          );
        } catch (err) {
          // Only a refusal written for the user goes to the agent: any
          // other error carries paths, queries and addresses
          const message =
            err instanceof HttpException ? err.message : 'Something went wrong';
          if (!(err instanceof HttpException)) {
            console.error('mediaStatusTool failed:', err);
          }
          return { error: `Media status lookup failed: ${message}` };
        }
      },
    });
  }
}
