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

// The same, for an error thrown before a tool's own try, or by a tool that
// had none: Mastra's MCP server hands a thrown error's message to the client
// as it is. Where the output has a field for an error the sentence is
// answered there; where it has none, the sentence is thrown in place of the
// error. A refusal is passed on as before.

// Every service method throwing `err`, the reads before the tools' checks
// included.
const failing = (err: Error) =>
  new Proxy(
    {},
    {
      get: (_target, name) =>
        name === 'then'
          ? undefined
          : async () => {
              throw err;
            },
    },
  ) as any;

// What integrationConnectTool lists in its description when it is built.
const manager = {
  getLinkableSocialsIntegrations: () => ['bluesky'],
  getSocialIntegration: () => ({}),
};

const schedulePost = {
  socialPost: [
    {
      integrationId: 'int-1',
      date: '2026-11-01T10:00:00',
      type: 'schedule',
      shortLink: false,
      settings: [],
      postsAndComments: [{ content: '<p>Hello</p>', attachments: [] }],
    },
  ],
};

// [tool name, its file and class, what it is asked, its constructor's
// arguments, where the sentence goes]
const firstReads: [
  string,
  string,
  string,
  Record<string, unknown>,
  (err: Error) => unknown[],
  'answered' | 'thrown',
][] = [
  [
    'deletePostTool',
    './delete.post.tool.ts',
    'DeletePostTool',
    { id: 'post-1' },
    (err) => [failing(err)],
    'answered',
  ],
  [
    'postAnalyticsTool',
    './post.analytics.tool.ts',
    'PostAnalyticsTool',
    { id: 'post-1' },
    (err) => [failing(err)],
    'answered',
  ],
  [
    'integrationConnectTool',
    './integration.connect.tool.ts',
    'IntegrationConnectTool',
    { platform: 'bluesky' },
    (err) => [failing(err), manager],
    'answered',
  ],
  [
    'analyticsPostTool',
    './analytics.post.tool.ts',
    'AnalyticsPostTool',
    { postId: 'post-1' },
    (err) => [failing(err)],
    'thrown',
  ],
  [
    'analyticsPostsTool',
    './analytics.posts.tool.ts',
    'AnalyticsPostsTool',
    {},
    (err) => [failing(err)],
    'thrown',
  ],
  [
    'analyticsSummaryTool',
    './analytics.summary.tool.ts',
    'AnalyticsSummaryTool',
    {},
    (err) => [failing(err)],
    'thrown',
  ],
  [
    'groupList',
    './group.list.tool.ts',
    'GroupListTool',
    {},
    (err) => [failing(err)],
    'thrown',
  ],
  [
    'integrationList',
    './integration.list.tool.ts',
    'IntegrationListTool',
    {},
    (err) => [failing(err), failing(err)],
    'thrown',
  ],
  [
    'mediaListTool',
    './media.list.tool.ts',
    'MediaListTool',
    {},
    (err) => [failing(err)],
    'thrown',
  ],
  [
    'postsListTool',
    './posts.list.tool.ts',
    'PostsListTool',
    { startDate: '2026-11-01T00:00:00', endDate: '2026-11-08T00:00:00' },
    (err) => [failing(err)],
    'thrown',
  ],
  [
    'triggerTool',
    './integration.trigger.tool.ts',
    'IntegrationTriggerTool',
    { integrationId: 'int-1', methodName: 'channels', dataSchema: [] },
    (err) => [failing(err), failing(err), failing(err)],
    'thrown',
  ],
];

// The tool's answer as text, or what it threw
const outcome = async (
  file: string,
  name: string,
  args: unknown[],
  input: Record<string, unknown>,
) => {
  const Tool = (await import(file))[name];
  try {
    const result = await new Tool(...args).run().execute(input, context());
    return { answered: String(result.error ?? result.output?.errors) };
  } catch (err) {
    return { thrown: err as Error };
  }
};

describe('an MCP tool whose first read throws', { skip: !canLoad }, () => {
  for (const [name, file, className, input, args, goes] of firstReads) {
    it(`${name} ${goes === 'answered' ? 'answers' : 'throws'} a sentence for a database error, and logs it`, async () => {
      logged = [];
      const err = new Error(internal);
      const result = await outcome(file, className, args(err), input);
      const text =
        goes === 'answered' ? result.answered : result.thrown?.message;
      assert.ok(text, `${name} did not ${goes === 'answered' ? 'answer' : 'throw'}`);
      assert.doesNotMatch(text!, /prisma|\/app\/|main\.js/);
      assert.match(text!, /^Failed to /);
      assert.equal(logged.length, 1);
      assert.equal(logged[0][0], `${name} failed:`);
      assert.equal(logged[0][1], err);
    });

    it(`${name} passes a refusal on as it was written`, async () => {
      logged = [];
      const refusal = new HttpException('Upload session not found or expired', 404);
      const result = await outcome(file, className, args(refusal), input);
      if (goes === 'answered') {
        assert.equal(result.answered, 'Upload session not found or expired');
      } else {
        assert.equal(result.thrown, refusal);
      }
      assert.deepEqual(logged, []);
    });
  }
});

// triggerTool renews a channel's sign-in when the provider refuses it. The
// renewal and the read after it can throw a database error too; the
// sentences the tool throws for the agent stay as they are.
describe('triggerTool, when the renewal of the sign-in throws', { skip: !canLoad }, () => {
  let provider: any;
  let original: unknown;
  let RefreshToken: any;
  before(async () => {
    ({ RefreshToken } = await import('../../integrations/social.abstract.ts'));
    const { socialIntegrationList } = await import(
      '../../integrations/integration.manager.ts'
    );
    provider = socialIntegrationList.find((p: any) => p.identifier === 'discord');
    original = provider.channels;
    provider.channels = async () => {
      throw new RefreshToken('discord', '{}', '', 'expired');
    };
  });
  after(() => {
    provider.channels = original;
  });

  const trigger = async (refresh: () => Promise<unknown>, waits: () => Promise<boolean>) => {
    const { IntegrationTriggerTool } = await import('./integration.trigger.tool.ts');
    const tool = new IntegrationTriggerTool(
      { getAllTools: () => ({ discord: [{ methodName: 'channels' }] }) } as any,
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'int-1',
          providerIdentifier: 'discord',
          token: 'token',
          internalId: 'guild-1',
        }),
        waitsForReconnect: waits,
      } as any,
      { refresh } as any,
    );
    try {
      await tool
        .run()
        .execute(
          { integrationId: 'int-1', methodName: 'channels', dataSchema: [] },
          context(),
        );
      return undefined;
    } catch (err) {
      return err as Error;
    }
  };

  it('throws a sentence in place of a database error from the renewal', async () => {
    logged = [];
    const err = new Error(internal);
    const thrown = await trigger(
      async () => {
        throw err;
      },
      async () => true,
    );
    assert.equal(thrown?.message, 'Failed to run this helper function, try again later');
    assert.equal(logged.length, 1);
    assert.equal(logged[0][1], err);
  });

  it('throws a sentence in place of a database error from the read after it', async () => {
    logged = [];
    const err = new Error(internal);
    const thrown = await trigger(
      async () => false,
      async () => {
        throw err;
      },
    );
    assert.equal(thrown?.message, 'Failed to run this helper function, try again later');
    assert.equal(logged.length, 1);
  });

  it("passes on the provider's refusal of the renewal, as before", async () => {
    logged = [];
    const { Disconnect } = await import('../../integrations/social.abstract.ts');
    const gone = new Disconnect('discord', '{}', '', 'Channel not found');
    const thrown = await trigger(
      async () => {
        throw gone;
      },
      async () => true,
    );
    assert.equal(thrown, gone);
    assert.deepEqual(logged, []);
  });

  it('keeps the sentence it writes for the agent', async () => {
    logged = [];
    const thrown = await trigger(
      async () => false,
      async () => true,
    );
    assert.match(thrown?.message || '', /^The channel was disconnected because its token expired/);
    assert.deepEqual(logged, []);
  });
});

// integrationSchedulePostTool checks every channel, the plan, the credits
// and the hourly allowance before it saves anything. An error in those
// checks is thrown, as before, but as a sentence, and it goes to Sentry.
describe('integrationSchedulePostTool, when a check before saving throws', { skip: !canLoad }, () => {
  let captured: any[] = [];
  let Sentry: typeof import('@sentry/nestjs');
  before(async () => {
    Sentry = await import('@sentry/nestjs');
    Sentry.init({
      dsn: 'https://public@sentry.invalid/1',
      defaultIntegrations: false,
      beforeSend: (event) => {
        captured.push(event);
        return null;
      },
    });
  });
  after(async () => {
    await Sentry.close();
  });

  // Every service answering as for a post that saves, apart from `broken`.
  const schedule = async (broken: Record<string, () => Promise<unknown>>) => {
    const { IntegrationSchedulePostTool } = await import(
      './integration.schedule.post.ts'
    );
    const created: string[] = [];
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async () => [{ valid: true, errors: true }],
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: () => [],
        createPost: async () => {
          created.push('post');
          return [{ postId: 'post-1', integration: 'int-1' }];
        },
        ...broken,
      } as any,
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'int-1',
          name: 'Brand',
          providerIdentifier: 'bluesky',
        }),
        ...broken,
      } as any,
      { take: async () => undefined, ...broken } as any,
    );
    try {
      await tool.run().execute(schedulePost as any, context());
      return { created };
    } catch (err) {
      return { created, thrown: err as Error };
    }
  };

  for (const check of [
    'getIntegrationByIdNotDeleted',
    'validatePosts',
    'assertPostsQuota',
    'assertPublishCredits',
    'take',
  ]) {
    it(`throws a sentence when ${check} fails, and sends the error to Sentry`, async () => {
      captured = [];
      const err = new Error(internal);
      const { created, thrown } = await schedule({
        [check]: async () => {
          throw err;
        },
      });
      assert.equal(
        thrown?.message,
        'PostQueen could not check these posts, and nothing was created. Try again later.',
      );
      assert.deepEqual(created, []);
      await Sentry.flush(2000);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].exception.values[0].value, internal);
      assert.equal(captured[0].tags.area, 'mcp_schedule_post');
      assert.deepEqual(captured[0].extra, { organizationId: 'org-1' });
    });
  }

  it('passes a refusal from a check on as before', async () => {
    captured = [];
    const refusal = new HttpException('Too many requests', 429);
    const { thrown } = await schedule({
      assertPostsQuota: async () => {
        throw refusal;
      },
    });
    assert.equal(thrown, refusal);
    await Sentry.flush(2000);
    assert.deepEqual(captured, []);
  });
});

// uploadFromUrlTool and generateImageTool pass on why a URL could not be
// fetched and why the AI vendor refused, which the agent needs. Redis, the
// database and storage under them answer a sentence like the other tools.
describe('the media tools, when Redis, the database or storage fails', { skip: !canLoad }, () => {
  const upload = async (
    services: Record<string, unknown>,
    allowance: () => Promise<string | undefined>,
  ) => {
    const { UploadFromUrlTool } = await import('./upload.from.url.tool.ts');
    return (new UploadFromUrlTool(services as any, { take: allowance } as any)
      .run() as any)
      .execute({ url: 'https://example.com/a.mov' }, context());
  };

  it('uploadFromUrlTool answers a sentence when the hourly allowance cannot be read, and logs it', async () => {
    logged = [];
    const err = new Error(internal);
    const result = await upload({}, async () => {
      throw err;
    });
    assert.doesNotMatch(result.error, /prisma|\/app\/|main\.js/);
    assert.match(result.error, /^Failed to upload media from URL: PostQueen could not start the upload\./);
    // not the hint about which URLs work: the URL had nothing to do with it
    assert.doesNotMatch(result.error, /Only public http/);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], 'uploadFromUrlTool failed:');
    assert.equal(logged[0][1], err);
  });

  it('uploadFromUrlTool answers a sentence with the media id when a conversion cannot be checked', async () => {
    logged = [];
    const err = new Error(internal);
    const result = await upload(
      {
        uploadFromUrl: async () => ({
          id: 'media-1',
          name: 'a.mov',
          path: 'https://cdn.example/a.mov',
          status: 'processing',
        }),
        getMediaStatus: async () => {
          throw err;
        },
      },
      async () => undefined,
    );
    assert.doesNotMatch(result.error, /prisma|\/app\/|main\.js/);
    assert.match(result.error, /could not check its conversion\. Its media id is media-1/);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][1], err);
  });

  it('uploadFromUrlTool still says why a URL could not be fetched', async () => {
    logged = [];
    const { BadRequestException } = await import('@nestjs/common');
    const { URL_FETCH_FAILED } = await import('../../upload/uploaded.file.ts');
    const result = await upload(
      {
        uploadFromUrl: async () => {
          throw new BadRequestException(URL_FETCH_FAILED, {
            cause: new Error('getaddrinfo ENOTFOUND example.invalid'),
          });
        },
      },
      async () => undefined,
    );
    assert.match(result.error, /getaddrinfo ENOTFOUND example\.invalid/);
    assert.deepEqual(logged, []);
  });

  const image = async (generate: () => Promise<unknown>) => {
    const { GenerateImageTool } = await import('./generate.image.tool.ts');
    return (new GenerateImageTool({ generateImageToLibrary: generate } as any)
      .run() as any)
      .execute({ prompt: 'a harbour' }, context());
  };

  it('generateImageTool answers a sentence when the image cannot be saved to the library, and logs it', async () => {
    logged = [];
    const { LibrarySaveError } = await import(
      '../../database/prisma/media/media.service.ts'
    );
    const err = new LibrarySaveError(new Error(internal));
    const result = await image(async () => {
      throw err;
    });
    assert.doesNotMatch(result.error, /prisma|\/app\/|main\.js/);
    assert.match(result.error, /could not save it to the media library\. No credits were used/);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], 'generateImageTool failed:');
    assert.equal(logged[0][1], err);
  });

  it("generateImageTool still passes the AI vendor's refusal on", async () => {
    logged = [];
    const result = await image(async () => {
      throw new Error('Your request was rejected by the safety system');
    });
    assert.equal(
      result.error,
      'Image generation failed: Your request was rejected by the safety system. No credits were used.',
    );
    assert.deepEqual(logged, []);
  });
});
