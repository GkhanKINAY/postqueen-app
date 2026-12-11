import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';
import { HttpException } from '@nestjs/common';

// As in integration.schedule.post.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the tools import
// is pointed at the packages' own entries. On a Node without registerHooks
// these are skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

// What an MCP tool answers when the service under it throws. A refusal
// (an HttpException) was written for the user and reaches the agent as it
// is. Anything else is a database, Redis or workflow error, whose message
// carries file paths, code and queries: the agent gets a sentence, and the
// error goes to the log (as clippingTool does).

const context = () => {
  const values = new Map<string, string>([
    ['organization', JSON.stringify({ id: 'org-1' })],
  ]);
  return {
    requestContext: {
      get: (key: string) => values.get(key),
      set: (key: string, value: string) => values.set(key, value),
    },
  };
};

const internal =
  'Invalid `prisma.media.findFirst()` invocation in /app/apps/backend/dist/main.js:981:52';

// Every service method these tools call, each throwing `err`.
const throwing = (err: Error) =>
  new Proxy(
    {},
    {
      get: (_target, name) =>
        name === 'then'
          ? undefined
          : name === 'getPostsRecursively'
            ? async () => [
                { id: 'post-1', group: 'group-1', parentPostId: null },
              ]
            : async () => {
                throw err;
              },
    },
  ) as any;

// [tool name, its file and class, what it is asked]
const tools: [string, string, string, Record<string, unknown>][] = [
  [
    'mediaStatusTool',
    './media.status.tool.ts',
    'MediaStatusTool',
    { id: 'm1' },
  ],
  [
    'videoStatusTool',
    './video.status.tool.ts',
    'VideoStatusTool',
    { jobId: 'video_org-1_1' },
  ],
  ['uploadWidgetTool', './upload.widget.tool.ts', 'UploadWidgetTool', {}],
  [
    'uploadWidgetStatusTool',
    './upload.widget.status.tool.ts',
    'UploadWidgetStatusTool',
    { sessionId: 's1' },
  ],
  ['uploadLinkTool', './upload.link.tool.ts', 'UploadLinkTool', {}],
  [
    'uploadWidgetTicketTool',
    './upload.widget.ticket.tool.ts',
    'UploadWidgetTicketTool',
    { sessionId: 's1' },
  ],
  ['postReadTool', './post.read.tool.ts', 'PostReadTool', { id: 'post-1' }],
  [
    'postAttachmentsTool',
    './post.attachments.tool.ts',
    'PostAttachmentsTool',
    { id: 'post-1', attachments: [] },
  ],
  [
    'postSettingsTool',
    './post.settings.tool.ts',
    'PostSettingsTool',
    { id: 'post-1', settings: [] },
  ],
  [
    'deletePostTool',
    './delete.post.tool.ts',
    'DeletePostTool',
    { id: 'post-1' },
  ],
  [
    'integrationAnalyticsTool',
    './integration.analytics.tool.ts',
    'IntegrationAnalyticsTool',
    { id: 'int-1' },
  ],
];

// The tool's answer, as text: `error` or `output.errors`.
const answer = async (
  file: string,
  name: string,
  input: Record<string, unknown>,
  err: Error,
) => {
  const Tool = (await import(file))[name];
  const result = await new Tool(throwing(err)).run().execute(input, context());
  return String(result.error ?? result.output?.errors);
};

let logged: unknown[][] = [];
const consoleError = console.error;
before(() => {
  console.error = (...args: unknown[]) => {
    logged.push(args);
  };
});
after(() => {
  console.error = consoleError;
});

describe('an MCP tool whose service throws', { skip: !canLoad }, () => {
  for (const [name, file, className, input] of tools) {
    it(`${name} passes a refusal on as it was written`, async () => {
      logged = [];
      const text = await answer(
        file,
        className,
        input,
        new HttpException('Upload session not found or expired', 404),
      );
      assert.match(text, /Upload session not found or expired/);
      assert.deepEqual(logged, []);
    });

    it(`${name} answers a sentence for any other error, and logs the error`, async () => {
      logged = [];
      const err = new Error(internal);
      const text = await answer(file, className, input, err);
      assert.doesNotMatch(text, /prisma|\/app\/|main\.js/);
      assert.match(text, /^([A-Z][^:]+: )?(Something went wrong|Failed to )/);
      assert.equal(logged.length, 1);
      assert.equal(logged[0][0], `${name} failed:`);
      assert.equal(logged[0][1], err);
    });
  }
});
