import { AgentToolInterface } from '@gitroom/nestjs-libraries/chat/agent.tool.interface';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  BadRequestException,
  HttpException,
  Injectable,
} from '@nestjs/common';
import { MediaService } from '@gitroom/nestjs-libraries/database/prisma/media/media.service';
import { checkAuth } from '@gitroom/nestjs-libraries/chat/auth.context';
import { McpAllowance } from '@gitroom/nestjs-libraries/throttler/throttler.provider';
import { URL_FETCH_FAILED } from '@gitroom/nestjs-libraries/upload/uploaded.file';

/** How long the tool waits for a .mov to become an mp4 before answering. */
const MOV_WAIT_MS = 4 * 60 * 1000;

@Injectable()
export class UploadFromUrlTool implements AgentToolInterface {
  constructor(
    private _mediaService: MediaService,
    private _mcpAllowance: McpAllowance
  ) {}
  name = 'uploadFromUrlTool';

  run() {
    return createTool({
      id: 'uploadFromUrlTool',
      description: `Upload a remote image or video into the media library from a public http(s) URL.
Local or private files cannot be fetched by this tool: use uploadWidgetTool where it is available (MCP), which also says how to upload them in an app that shows no widget.
Use this before scheduling a post when the user provides an external media URL (not already hosted on our domain),
so the attachment passes the upload-domain validation. Returns the hosted media { id, path, status } to use as an attachment (or as the src of an <img> in the content, when the channel rules say pictures go inside the content), or { error } on failure.
A video is converted for the platforms in the background: an mp4 comes back with status "processing" and can be attached by its path right away (the converted file is used when the post publishes); a .mov is waited on until it is an mp4 (status "ready"), because a post takes no .mov. Over MCP, mediaStatusTool with the returned id says when a video is ready.`,
      mcp: {
        annotations: {
          title: 'Upload Media From URL',
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: false,
          openWorldHint: true,
        },
      },
      inputSchema: z.object({
        url: z
          .string()
          .url()
          .describe(
            'The public http(s) URL of the image or video to upload. Local files and private hosts are not supported: use uploadWidgetTool instead where it is available (MCP)'
          ),
      }),
      // Mastra validates a tool's return against this schema, so it must also
      // allow the graceful { error } shape. Fields are optional (rather than
      // wrapping everything in an `output` union) to keep the change minimal:
      // the existing { id, path } success return and the new { error } return
      // both validate without rewriting every return statement.
      outputSchema: z.object({
        id: z.string().optional(),
        path: z.string().optional(),
        status: z.string().optional(),
        error: z.string().optional(),
      }),
      execute: async (inputData, context) => {
        checkAuth(inputData, context);
        try {
          const org = JSON.parse(
            (context?.requestContext as any)?.get('organization') as string
          );
          // The app's Copilot is not MCP and has no mediaStatusTool (uiTools
          // in load.tools.service.ts): a video still being converted is
          // found in the media library there once it is an mp4.
          const ui = (context?.requestContext as any)?.get('ui') === 'true';
          const checkLater = (id: string) =>
            ui
              ? `Its media id is ${id}, and it shows in the media library once it is an mp4, in a few minutes: do not upload it again, it can be added from the media library then.`
              : `Its media id is ${id}: ask mediaStatusTool for its status instead of uploading it again.`;

          // Redis and the database fail with their own text (addresses,
          // queries): the agent gets a sentence, and the error goes to the
          // log. The catch at the end is for why a URL could not be fetched
          // or was refused, which the agent needs as it is.
          const unavailable = (err: unknown, sentence: string) => {
            if (err instanceof HttpException) {
              return { error: err.message };
            }
            console.error('uploadFromUrlTool failed:', err);
            return { error: sentence };
          };

          // The server downloads the file, as for the public API's
          // /upload-from-url, so it counts in that route's hourly allowance
          // (UPLOAD_LIMIT); the app's Copilot is not MCP and is not counted
          if (!ui) {
            let limited: string | undefined;
            try {
              limited = await this._mcpAllowance.take(org.id, 'uploads');
            } catch (err) {
              return unavailable(
                err,
                'Failed to upload media from URL: PostQueen could not start the upload. Nothing was uploaded, try again later.'
              );
            }
            if (limited) {
              return { error: limited };
            }
          }

          // Same path as the public API's /upload-from-url: streamed to a
          // spooled file, sniffed, allow-listed and stored
          const saved = await this._mediaService.uploadFromUrl(
            org.id,
            inputData.url
          );
          // A .mov whose conversion could not even start was removed: say
          // why, as the wait below does. The row went out whole before, and
          // the output schema took the reason off it.
          if (saved.status === 'failed') {
            return {
              error:
                ('processingError' in saved && saved.processingError) ||
                'The video could not be converted.',
            };
          }
          // Only what the output schema declares: the rest of the row was
          // taken off before the agent saw it anyway
          if (saved.status !== 'processing' || /\.mp4$/i.test(saved.name)) {
            return { id: saved.id, path: saved.path, status: saved.status };
          }
          // A .mov is of no use to a post until the normalizer has made an
          // mp4 of it; wait for that here, within the time a tool call has.
          const deadline = Date.now() + MOV_WAIT_MS;
          while (Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 3000));
            let latest: Awaited<ReturnType<MediaService['getMediaStatus']>>;
            try {
              latest = await this._mediaService.getMediaStatus(
                org.id,
                saved.id
              );
            } catch (err) {
              return unavailable(
                err,
                `The video was uploaded, but PostQueen could not check its conversion. ${checkLater(saved.id)}`
              );
            }
            if (latest.status !== 'processing') {
              return latest.status === 'ready'
                ? { id: latest.id, path: latest.path, status: latest.status }
                : { error: latest.processingError || 'The video could not be converted.' };
            }
          }
          // The conversion goes on: the same URL again would upload it twice
          // and start a second conversion.
          return {
            error: `The video is still being converted. ${checkLater(saved.id)} Until then a post takes no .mov. An mp4 uploaded instead can be attached at once.`,
          };
        } catch (err) {
          // undici's fetch rejects with a generic TypeError('fetch failed')
          // and hides the real reason (DNS, TLS, SSRF block, ...) in
          // err.cause, which the service wraps once more, so walk the chain
          // and surface it for the agent. Error.cause isn't in the es2020
          // lib typings this repo compiles against, hence the cast
          const message =
            err instanceof Error ? err.message : 'Unexpected error';
          // The service refuses a file it fetched (too large, not a picture
          // or a video) in a sentence of its own: the hint about which URLs
          // work is only for a URL it could not fetch
          if (
            err instanceof BadRequestException &&
            message !== URL_FETCH_FAILED
          ) {
            return { error: `Failed to upload media from URL: ${message}` };
          }
          const causes: string[] = [];
          let cause = (err as Error & { cause?: unknown })?.cause;
          while (cause instanceof Error) {
            if (cause.message) {
              causes.push(cause.message);
            }
            cause = (cause as Error & { cause?: unknown }).cause;
          }
          const causeText = causes.length ? ` (${causes.join(': ')})` : '';

          return {
            error: `Failed to upload media from URL: ${message}${causeText}. Only public http(s) URLs work: for local or private files use uploadWidgetTool where it is available (MCP), which also says how to upload them in an app that shows no widget`,
          };
        }
      },
    });
  }
}
