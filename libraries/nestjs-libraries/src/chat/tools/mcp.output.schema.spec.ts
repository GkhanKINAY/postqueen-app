import 'reflect-metadata';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { noopLogger } from '@mastra/core/logger';
import { MCPServer } from '@mastra/mcp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { BadRequestException } from '@nestjs/common';
import { runWithContext } from '../async.storage.ts';

// Same loader hook as upload.from.url.tool.spec.ts: the media tools read the
// upload helpers, which import `file-type`, and tsx would otherwise resolve
// that to its .d.ts. On a Node without registerHooks the spec is skipped.
const canLoadTools = typeof nodeModule.registerHooks === 'function';
if (canLoadTools) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../node_modules/file-type/source/index.js',
              import.meta.url,
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

// What an MCP client really gets from a tool, over the wire, from the
// MCPServer start.mcp.ts runs, read with the official SDK client (which
// checks the answer against the tool's output schema), as
// ask.agent.tool.spec.ts does. Mastra closes every object of an output
// schema: a field a tool returns but the schema does not declare is taken
// off before the client sees it, and one declared with the wrong type or
// nullability fails the whole call.

const org = { id: 'org-1', name: 'Spec organization' };
const domain = 'uploads.postqueen.test';

// Channels as getIntegrationsList reads them (the customer is included)
const channel = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  name: `Channel ${id}`,
  customName: null,
  providerIdentifier: 'bluesky',
  picture: null,
  profile: null,
  type: 'social',
  customer: null,
  disabled: false,
  refreshNeeded: false,
  inBetweenSteps: false,
  internalId: 'login-1',
  rootInternalId: 'login-1',
  ...fields,
});

// The channel whose save fails, and how
let failing: Record<string, Error> = {};
const created: any[] = [];
// The row the upload service answers with
let uploaded: Record<string, unknown>;

// A library row as the media repository selects it
const mediaRow = (fields: Record<string, unknown> = {}) => ({
  id: 'media-1',
  name: 'a.png',
  originalName: 'holiday.png',
  path: `https://${domain}/a.png`,
  thumbnail: null,
  alt: null,
  status: 'ready',
  aiGenerated: false,
  ...fields,
});

// A post's media as it is stored, with what the app's media settings keep
const storedMedia = [
  {
    id: 'media-1',
    path: `https://${domain}/v.mp4`,
    alt: 'A harbour at dawn',
    thumbnail: `https://${domain}/cover.jpg`,
    thumbnailTimestamp: 1500,
  },
  { id: 'media-2', path: `https://${domain}/a.png`, alt: '', thumbnail: null },
];

// Static imports are hoisted above the hook, so the tools load in before()
const buildTools = async () => {
  const { IntegrationListTool } = await import('./integration.list.tool.ts');
  const { IntegrationSchedulePostTool } =
    await import('./integration.schedule.post.ts');
  const { UploadFromUrlTool } = await import('./upload.from.url.tool.ts');
  const { GenerateImageTool } = await import('./generate.image.tool.ts');
  const { PostReadTool } = await import('./post.read.tool.ts');
  return {
    integrationList: new IntegrationListTool(
      {
        getIntegrationsList: async () => [
          channel('int-1', {
            profile: 'postqueen.bsky.social',
            customer: { id: 'cust-1', name: 'Acme', orgId: 'org-1' },
          }),
          channel('int-2'),
        ],
        needsPageSelection: () => false,
      } as any,
      { getSocialIntegration: () => ({}) } as any,
    ).run(),
    integrationSchedulePostTool: new IntegrationSchedulePostTool(
      {
        validatePosts: async () => [{ valid: true, errors: true }],
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: () => new Map(),
        createPost: async (_org: string, request: any) => {
          const id = request.posts[0].integration.id;
          if (failing[id]) {
            throw failing[id];
          }
          created.push(id);
          return [{ postId: `post-${id}`, integration: id }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async (_org: string, id: string) =>
          channel(id),
      } as any,
      { take: async () => undefined } as any,
    ).run(),
    uploadFromUrlTool: new UploadFromUrlTool(
      { uploadFromUrl: async () => uploaded } as any,
      { take: async () => undefined } as any,
    ).run(),
    postReadTool: new PostReadTool({
      getPost: async () => ({
        group: 'group-1',
        settings: {},
        posts: [
          {
            id: 'post-1',
            integrationId: 'int-1',
            integration: { providerIdentifier: 'bluesky', name: 'Channel int-1' },
            state: 'QUEUE',
            publishDate: new Date('2026-12-11T10:00:00Z'),
            content: '<p>Hi</p>',
            delay: 0,
            image: storedMedia,
          },
        ],
      }),
    } as any).run(),
    generateImageTool: new GenerateImageTool({
      generateImageToLibrary: async () =>
        mediaRow({
          name: 'gen.png',
          path: `https://${domain}/gen.png`,
          aiGenerated: true,
        }),
    } as any).run(),
  };
};

describe(
  'MCP tool answers against their output schemas',
  { skip: !canLoadTools },
  () => {
    let http: Server | undefined;
    let base: string;
    let savedDomains: string | undefined;
    let savedFrontend: string | undefined;

    before(async () => {
      savedDomains = process.env.RESTRICT_UPLOAD_DOMAINS;
      savedFrontend = process.env.FRONTEND_URL;
      process.env.RESTRICT_UPLOAD_DOMAINS = domain;
      process.env.FRONTEND_URL = 'https://app.postqueen.test';

      const server = new MCPServer({
        name: 'PostQueen MCP',
        version: '1.0.0',
        protocolVersion: '2026-07-28',
        tools: await buildTools(),
      });
      server.__setLogger(noopLogger);
      const app = express();
      app.use('/mcp', async (req: any, res) => {
        // as start.mcp.ts does: the organization on the request, and the
        // request run inside its async context
        req.auth = org;
        await runWithContext({ requestId: 'key-1', auth: org }, async () => {
          await server.startHTTP({
            url: new URL('/mcp', base),
            httpPath: '/mcp',
            options: { serverless: true },
            req,
            res,
          });
        });
      });
      const listening = app.listen(0, '127.0.0.1');
      await new Promise((resolve) => listening.once('listening', resolve));
      http = listening;
      const { port } = listening.address() as { port: number };
      base = `http://127.0.0.1:${port}`;
    });

    after(async () => {
      for (const [key, value] of [
        ['RESTRICT_UPLOAD_DOMAINS', savedDomains],
        ['FRONTEND_URL', savedFrontend],
      ] as const) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      if (http) {
        http.closeAllConnections();
        await new Promise((resolve) => http!.close(resolve));
      }
    });

    // Rejects when the SDK client finds the answer outside the output schema
    const call = async (name: string, args: Record<string, unknown>) => {
      const client = new Client({ name: 'spec', version: '1.0.0' });
      await client.connect(
        new StreamableHTTPClientTransport(new URL('/mcp', base)),
      );
      try {
        const result: any = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, false, JSON.stringify(result.content));
        return result.structuredContent;
      } finally {
        await client.close();
      }
    };

    describe('integrationList', () => {
      it('reaches the client with the handle, the kind and the group of each channel', async () => {
        const { output } = await call('integrationList', {});
        assert.deepEqual(
          output.map((p: any) => [p.id, p.display, p.type, p.customer]),
          [
            [
              'int-1',
              'postqueen.bsky.social',
              'social',
              { id: 'cust-1', name: 'Acme' },
            ],
            // no handle is null, and a channel in no group has no customer
            ['int-2', null, 'social', undefined],
          ],
        );
        assert.equal('customer' in output[1], false);
      });
    });

    describe('integrationSchedulePostTool', () => {
      const post = (integrationId: string) => ({
        integrationId,
        date: '2026-12-11T10:00:00',
        shortLink: false,
        type: 'schedule',
        settings: [],
        postsAndComments: [
          { content: '<p>Hi</p>', attachments: [`https://${domain}/a.png`] },
        ],
      });

      it('answers a schedule to every channel as a list', async () => {
        failing = {};
        created.length = 0;
        const { output } = await call('integrationSchedulePostTool', {
          socialPost: [post('int-1'), post('int-2')],
        });
        assert.deepEqual(
          output.map((p: any) => p.postId),
          ['post-int-1', 'post-int-2'],
        );
      });

      // Saved before the error, the first channel used to be reported as an
      // error alone, and an agent that retried posted it twice
      it('names the posts created and the channel that failed, when one fails while saving', async () => {
        // createPost refuses with an HttpException before it writes
        failing = { 'int-2': new BadRequestException('Media not found') };
        created.length = 0;
        const { output } = await call('integrationSchedulePostTool', {
          socialPost: [post('int-1'), post('int-2'), post('int-3')],
        });

        assert.deepEqual(created, ['int-1', 'int-3']);
        assert.deepEqual(
          output.created.map((p: any) => [
            p.postId,
            p.integration,
            p.previewUrl,
          ]),
          [
            [
              'post-int-1',
              'int-1',
              'https://app.postqueen.test/p/post-int-1?share=true',
            ],
            [
              'post-int-3',
              'int-3',
              'https://app.postqueen.test/p/post-int-3?share=true',
            ],
          ],
        );
        assert.deepEqual(output.failed, [
          {
            index: 1,
            integration: 'int-2',
            date: '2026-12-11T10:00:00',
            error: 'Media not found',
          },
        ]);
        assert.match(
          output.errors,
          /^Channel int-2 \(2026-12-11T10:00:00\): Media not found\. The other posts were created and are listed in output\.created, do not send them again\./,
        );
      });

      it('says nothing was created when every channel was refused', async () => {
        failing = {
          'int-1': new BadRequestException('Media not found.'),
          'int-2': new BadRequestException(
            'This post was already published, so it cannot be saved as a draft',
          ),
        };
        created.length = 0;
        const { output } = await call('integrationSchedulePostTool', {
          socialPost: [post('int-1'), post('int-2')],
        });
        assert.deepEqual(output.created, []);
        assert.equal(
          output.errors,
          'Channel int-1 (2026-12-11T10:00:00): Media not found. Channel int-2 (2026-12-11T10:00:00): This post was already published, so it cannot be saved as a draft. Nothing was created.',
        );
      });

      // Any other error came while saving, which writes a thread one item
      // at a time: part of that post may exist, so "nothing" would be a lie.
      // Its own message is the database's, which stays out of the answer.
      it('says a post that failed while being saved may exist in part', async () => {
        failing = { 'int-1': new Error('Connection terminated') };
        created.length = 0;
        const { output } = await call('integrationSchedulePostTool', {
          socialPost: [post('int-1')],
        });
        assert.deepEqual(output.created, []);
        assert.equal(
          output.errors,
          'Channel int-1 (2026-12-11T10:00:00): PostQueen could not save this post. A post that failed while it was being saved may exist in part: look for it with postsListTool before sending it again.',
        );
        assert.doesNotMatch(output.errors, /Nothing was created/);
      });
    });

    describe('uploadFromUrlTool', () => {
      it('answers the id, path and status of the file', async () => {
        uploaded = mediaRow();
        assert.deepEqual(
          await call('uploadFromUrlTool', { url: 'https://example.com/a.png' }),
          {
            id: 'media-1',
            path: `https://${domain}/a.png`,
            status: 'ready',
          },
        );
      });

      // The row went out whole, and the schema took the reason off it
      it('says why a .mov was dropped when its conversion could not start', async () => {
        uploaded = mediaRow({
          name: 'a.mov',
          path: `https://${domain}/a.mov`,
          status: 'failed',
          processingError: 'Video processing is not available on this server',
        });
        assert.deepEqual(
          await call('uploadFromUrlTool', { url: 'https://example.com/a.mov' }),
          {
            error: 'Video processing is not available on this server',
          },
        );
      });
    });

    // What postAttachmentsTool takes: passed back as it is, the list keeps
    // each file's alt text and cover. Only { id, path } reached the agent.
    describe('postReadTool', () => {
      it('answers each attachment with its alt text and cover, in the shape postAttachmentsTool takes', async () => {
        const { output } = await call('postReadTool', { id: 'post-1' });
        const [{ attachments }] = output.posts;
        assert.deepEqual(attachments, [
          {
            id: 'media-1',
            path: `https://${domain}/v.mp4`,
            alt: 'A harbour at dawn',
            thumbnail: `https://${domain}/cover.jpg`,
            thumbnailTimestamp: 1500,
          },
          { id: 'media-2', path: `https://${domain}/a.png` },
        ]);
        const { attachment } = await import('./integration.schedule.post.ts');
        for (const item of attachments) {
          assert.ok(attachment.safeParse(item).success, item.path);
        }
      });
    });

    describe('generateImageTool', () => {
      it('answers the fields its schema declares', async () => {
        assert.deepEqual(
          await call('generateImageTool', { prompt: 'A lighthouse at dawn' }),
          {
            id: 'media-1',
            path: `https://${domain}/gen.png`,
            alt: null,
            thumbnail: null,
          },
        );
      });
    });
  },
);
