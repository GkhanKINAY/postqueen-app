import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, before, describe, it } from 'node:test';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { HttpException } from '@nestjs/common';
import { IntegrationSchedulePostTool } from './integration.schedule.post.ts';
import { MediaDto } from '../../dtos/media/media.dto.ts';

// As in integration.pages.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the service
// imports is pointed at the packages' own entries. On a Node without
// registerHooks the specs that need the service are skipped rather than
// failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
};
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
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

const domain = 'uploads.postqueen.test';
let saved: string | undefined;
let IntegrationService: any;
before(async () => {
  saved = process.env.RESTRICT_UPLOAD_DOMAINS;
  process.env.RESTRICT_UPLOAD_DOMAINS = domain;
  if (canLoadService) {
    ({ IntegrationService } = await import(
      '../../database/prisma/integrations/integration.service.ts'
    ));
  }
});
after(() => {
  if (saved === undefined) {
    delete process.env.RESTRICT_UPLOAD_DOMAINS;
  } else {
    process.env.RESTRICT_UPLOAD_DOMAINS = saved;
  }
});

const schema = () =>
  (
    new IntegrationSchedulePostTool(
      null as any,
      null as any,
      null as any
    ).run() as any
  ).inputSchema;

const withAttachment = (attachment: unknown) => ({
  socialPost: [
    {
      integrationId: 'int-1',
      isPremium: false,
      date: '2026-11-01T10:00:00',
      shortLink: false,
      type: 'draft',
      settings: [],
      postsAndComments: [{ content: '<p>Hi</p>', attachments: [attachment] }],
    },
  ],
});

const video = `https://${domain}/v.mp4`;

const contextFor = (organizationId: string, ui?: string) => {
  const values = new Map([
    ['organization', JSON.stringify({ id: organizationId })],
    ...(ui ? [['ui', ui] as [string, string]] : []),
  ]);
  return {
    requestContext: {
      get: (key: string) => values.get(key),
      set: (key: string, value: string) => values.set(key, value),
    },
  };
};
const accepts = (attachment: unknown) =>
  schema().safeParse(withAttachment(attachment)).success;

describe('MCP attachments', () => {
  it('take a URL or an object with a jpeg or png cover on the upload domain', () => {
    assert.ok(accepts(video));
    assert.ok(accepts({ path: video, thumbnail: `https://${domain}/c.jpg` }));
    assert.ok(accepts({ path: video, thumbnail: `https://${domain}/c.JPEG?v=2` }));
    assert.ok(accepts({ path: video, thumbnail: `https://${domain}/c.png` }));
  });

  // the platforms refuse these as a cover, at publish time
  it('refuse a cover that is a gif, a webp or a video', () => {
    for (const ext of ['gif', 'webp', 'mp4']) {
      assert.ok(!accepts({ path: video, thumbnail: `https://${domain}/c.${ext}` }), ext);
    }
  });

  it('refuse a cover on another domain', () => {
    assert.ok(!accepts({ path: video, thumbnail: 'https://elsewhere.test/c.jpg' }));
  });

  it('keep alt text to 1000 characters, like MediaDto', async () => {
    assert.ok(accepts({ path: video, alt: 'a'.repeat(1000) }));
    assert.ok(!accepts({ path: video, alt: 'a'.repeat(1001) }));

    const dto = (alt: string) =>
      validate(plainToInstance(MediaDto, { id: 'm1', path: video, alt }));
    assert.equal((await dto('a'.repeat(1000))).length, 0);
    assert.ok((await dto('a'.repeat(1001))).some((e) => e.property === 'alt'));
  });
});

describe('MCP post content', () => {
  it('is cleaned the way CreatePostDto cleans the dashboard and API posts', async () => {
    const created: any[] = [];
    const validated: any[] = [];
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async (_org: string, posts: any[]) => {
          validated.push(...posts);
          return [{ valid: true, errors: true }];
        },
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: () => new Map(),
        createPost: async (_org: string, request: any) => {
          created.push(request);
          return [{ postId: 'post-1', integration: 'int-1' }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'int-1',
          name: 'Channel',
          providerIdentifier: 'bluesky',
        }),
      } as any,
      { take: async () => undefined } as any
    );
    const input = withAttachment(video);
    input.socialPost[0].postsAndComments[0].content =
      '<p>Hi<script>alert(1)</script> <a href="javascript:alert(1)">there</a></p>';

    await (tool.run() as any).execute(input, contextFor('org-1'));

    const clean = '<p>Hi <a>there</a></p>';
    assert.equal(validated[0].value[0].content, clean);
    assert.equal(created[0].posts[0].value[0].content, clean);
  });
});

describe('MCP scheduling to a channel that cannot publish', { skip: !canLoadService }, () => {
  const providers: Record<string, Record<string, unknown>> = {
    facebook: { pageRequiredToPost: true },
    youtube: {},
  };
  const schedule = async (row: Record<string, unknown> | null) => {
    const created: any[] = [];
    let validated = 0;
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async () => {
          validated += 1;
          return [{ valid: true, errors: true }];
        },
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: () => new Map(),
        createPost: async (_org: string, request: any) => {
          created.push(request);
          return [{ postId: 'post-1', integration: 'int-1' }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async () =>
          row && {
            id: 'int-1',
            name: 'Channel',
            disabled: false,
            refreshNeeded: false,
            internalId: 'login-1',
            rootInternalId: 'login-1',
            inBetweenSteps: false,
            ...row,
          },
        needsPageSelection: IntegrationService.prototype.needsPageSelection,
        _integrationManager: {
          getSocialIntegration: (name: string) => providers[name],
        },
      } as any,
      { take: async () => undefined } as any
    );
    const input = withAttachment(video);
    input.socialPost[0].type = 'schedule';
    const result = await (tool.run() as any).execute(
      input,
      contextFor('org-1')
    );
    return { result, created, validated };
  };

  // As upstream: the post is made, and at its time the workflow fails it
  // with the notice that says how to fix the channel (owner, 2026-12-09)
  it('makes the post for a channel that is unfinished, disabled or needs a reconnect', async () => {
    for (const row of [
      { providerIdentifier: 'facebook' },
      { providerIdentifier: 'youtube', inBetweenSteps: true },
      { providerIdentifier: 'youtube', disabled: true },
      { providerIdentifier: 'youtube', refreshNeeded: true },
    ]) {
      const { result, created, validated } = await schedule(row);
      assert.equal(result.output.errors, undefined);
      assert.equal(validated, 1);
      assert.equal(created.length, 1);
    }
  });

  // Inside `output` as the output schema has it, not as a failed output
  // validation.
  it('says a channel is missing, inside output', async () => {
    const { result, created } = await schedule(null);
    assert.match(result.output.errors, /^Integration not found$/);
    assert.deepEqual(created, []);
  });

  it('schedules to a channel that picked its page, or posts with its login', async () => {
    for (const row of [
      { providerIdentifier: 'facebook', internalId: 'page-1' },
      { providerIdentifier: 'youtube' },
    ]) {
      const { result, created } = await schedule(row);
      assert.equal(result.output.errors, undefined);
      assert.equal(result.output[0].postId, 'post-1');
      assert.equal(created.length, 1);
    }
  });
});

// What CreatePostDto refuses (@IsDateString on the date, ArrayMinSize(1) on
// the posts and on the items of each) is refused before anything is
// checked or counted. A date createPost could not read failed as "could not
// save" after the hourly allowance was taken, and an empty list was
// answered as a success with nothing created.
describe('MCP schedule input that the public API refuses', () => {
  const schedule = async (edit: (input: any) => void) => {
    const calls: string[] = [];
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async () => {
          calls.push('validate');
          return [{ valid: true, errors: true }];
        },
        assertPostsQuota: async () => {
          calls.push('quota');
        },
        assertPublishCredits: async () => {
          calls.push('credits');
        },
        repeatedTextChannels: () => new Map(),
        createPost: async () => {
          calls.push('create');
          return [{ postId: 'post-1', integration: 'int-1' }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'int-1',
          name: 'Channel',
          providerIdentifier: 'bluesky',
        }),
      } as any,
      {
        take: async () => {
          calls.push('allowance');
          return undefined;
        },
      } as any
    );
    const input: any = withAttachment(video);
    input.socialPost[0].type = 'schedule';
    edit(input);
    const result = await (tool.run() as any).execute(
      input,
      contextFor('org-1')
    );
    return { result, calls };
  };

  it('refuses a date that is not ISO 8601, and says so', async () => {
    for (const date of ['next Friday 10am', '11/01/2026 10:00', '']) {
      const { result, calls } = await schedule((input) => {
        input.socialPost[0].date = date;
      });
      assert.equal(result.error, true, date);
      assert.match(
        result.message,
        /socialPost\.0\.date: The date must be an ISO 8601 date and time in UTC, such as 2026-11-01T10:00:00/
      );
      assert.deepEqual(calls, []);
    }
  });

  it('takes the dates the API takes, and any date on a post that goes out now', async () => {
    for (const date of [
      '2026-11-01T10:00:00',
      '2026-11-01T10:00:00Z',
      '2026-11-01T10:00:00.000+02:00',
    ]) {
      const { result, calls } = await schedule((input) => {
        input.socialPost[0].date = date;
      });
      assert.equal(result.output[0].postId, 'post-1', date);
      assert.ok(calls.includes('create'));
    }
    // createPost publishes it at the current time, so older calls that
    // passed anything there keep working
    const { result } = await schedule((input) => {
      input.socialPost[0].type = 'now';
      input.socialPost[0].date = 'now';
    });
    assert.equal(result.output[0].postId, 'post-1');
  });

  it('refuses an empty list of posts, and a post without items', async () => {
    const none = await schedule((input) => {
      input.socialPost = [];
    });
    assert.equal(none.result.error, true);
    assert.match(none.result.message, /socialPost: socialPost needs at least one post/);
    assert.deepEqual(none.calls, []);

    const empty = await schedule((input) => {
      input.socialPost[0].postsAndComments = [];
    });
    assert.equal(empty.result.error, true);
    assert.match(
      empty.result.message,
      /socialPost\.0\.postsAndComments: postsAndComments needs at least one item: the post/
    );
    assert.deepEqual(empty.calls, []);
  });
});

// The posts count in the hourly allowance MCP has of its own
// (MCP_POST_LIMIT), one for each post.
describe('MCP scheduling and its hourly allowance', () => {
  const schedule = async (
    allowance: string | undefined,
    ui?: string,
    date = '2026-11-02T10:00:00'
  ) => {
    const created: any[] = [];
    const taken: [string, string, number][] = [];
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async () => [{ valid: true, errors: true }],
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: () => new Map(),
        createPost: async (_org: string, request: any) => {
          created.push(request);
          return [{ postId: `post-${created.length}`, integration: 'int-1' }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async () => ({
          id: 'int-1',
          name: 'Channel',
          providerIdentifier: 'bluesky',
        }),
      } as any,
      {
        take: async (org: string, counter: string, hits: number) => {
          taken.push([org, counter, hits]);
          return allowance;
        },
      } as any
    );
    const input = withAttachment(video);
    input.socialPost.push({ ...input.socialPost[0], date });
    const result = await (tool.run() as any).execute(
      input,
      contextFor('org-1', ui)
    );
    return { result, created, taken };
  };

  it('counts each post it creates, whatever its time', async () => {
    for (const date of ['2026-11-02T10:00:00', '2026-11-01T10:00:00']) {
      const { result, created, taken } = await schedule(undefined, undefined, date);
      assert.deepEqual(taken, [['org-1', 'posts', 2]]);
      assert.equal(created.length, 2);
      assert.equal(result.output.length, 2);
    }
  });

  it('creates nothing once the hour is used up, and tells the agent', async () => {
    const { result, created } = await schedule(
      'This workspace has used its 300 posts through MCP for this hour. Nothing was created. Please try again in 12 minutes.'
    );
    assert.deepEqual(created, []);
    assert.match(result.output.errors, /used its 300 posts through MCP/);
  });

  it("leaves the app's Copilot out of it", async () => {
    const { created, taken } = await schedule('used up', 'true');
    assert.deepEqual(taken, []);
    assert.equal(created.length, 2);
  });
});

// Each channel is its own createPost, so the same text on two accounts of a
// network that forbids it is looked for across the whole call first.
describe('MCP scheduling the same text on two accounts', () => {
  it('creates nothing and says which channel and why, looking at the posts that go out', async () => {
    const created: any[] = [];
    const compared: any[] = [];
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async () => [{ valid: true, errors: true }],
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: (posts: any[]) => {
          compared.push(...posts);
          return new Map([
            ['int-2', 'X does not allow the same text on more than one account.'],
          ]);
        },
        createPost: async (_org: string, request: any) => {
          created.push(request);
          return [{ postId: 'post-1', integration: 'int-1' }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async (_org: string, id: string) => ({
          id,
          name: id === 'int-2' ? 'Founder on X' : 'Brand on X',
          providerIdentifier: 'x',
        }),
      } as any,
      { take: async () => undefined } as any
    );
    const input = withAttachment(video);
    input.socialPost[0].type = 'schedule';
    input.socialPost.push(
      { ...input.socialPost[0], integrationId: 'int-2' },
      { ...input.socialPost[0], integrationId: 'int-3', type: 'draft' }
    );
    const result = await (tool.run() as any).execute(input, contextFor('org-1'));

    assert.match(
      result.output.errors,
      /^Founder on X: X does not allow the same text on more than one account\. Nothing was created/
    );
    assert.deepEqual(created, []);
    // a draft goes out nowhere, so it is not compared
    assert.deepEqual(
      compared.map((p) => [p.id, p.identifier]),
      [
        ['int-1', 'x'],
        ['int-2', 'x'],
      ]
    );
    assert.equal(compared[0].value[0].content, '<p>Hi</p>');
  });
});

// One channel saved, one refused, one that failed while saving. The agent
// reads a refusal as it was written for the user; what a failed save threw
// (a database error carries the container's file paths, a code excerpt and
// the query) goes to Sentry with the channel, and the agent gets a sentence.
describe('MCP scheduling where one channel fails while saving', () => {
  const prismaMessage =
    'Invalid `prisma.post.upsert()` invocation in\n/app/apps/backend/dist/main.js:981:52\n\n  978 const post = await this._post.model.post.upsert(\nCan\'t reach database server at `postgres:5432`';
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

  const schedule = async () => {
    const tool = new IntegrationSchedulePostTool(
      {
        validatePosts: async () => [{ valid: true, errors: true }],
        assertPostsQuota: async () => undefined,
        assertPublishCredits: async () => undefined,
        repeatedTextChannels: () => new Map(),
        createPost: async (_org: string, request: any) => {
          const id = request.posts[0].integration.id;
          if (id === 'int-2') {
            throw new HttpException('This channel is not allowed here', 400);
          }
          if (id === 'int-3') {
            throw new Error(prismaMessage);
          }
          return [{ postId: 'post-1', integration: id }];
        },
      } as any,
      {
        getIntegrationByIdNotDeleted: async (_org: string, id: string) => ({
          id,
          name: { 'int-1': 'Brand', 'int-2': 'Shop', 'int-3': 'Founder' }[id],
          providerIdentifier: 'bluesky',
        }),
      } as any,
      { take: async () => undefined } as any
    );
    const input = withAttachment(video);
    input.socialPost.push(
      { ...input.socialPost[0], integrationId: 'int-2' },
      { ...input.socialPost[0], integrationId: 'int-3' }
    );
    return (tool.run() as any).execute(input, contextFor('org-1'));
  };

  it('keeps the refusal, and puts a sentence in place of the database error', async () => {
    captured = [];
    const { output } = await schedule();

    assert.deepEqual(
      output.created.map((p: any) => p.postId),
      ['post-1']
    );
    assert.deepEqual(
      output.failed.map((f: any) => [f.integration, f.error]),
      [
        ['int-2', 'This channel is not allowed here'],
        ['int-3', 'PostQueen could not save this post.'],
      ]
    );
    assert.match(output.errors, /^Shop \(2026-11-01T10:00:00\): This channel is not allowed here\. /);
    assert.match(output.errors, /Founder \(2026-11-01T10:00:00\): PostQueen could not save this post\. The other posts were created/);
    assert.match(output.errors, /may exist in part/);
    for (const text of [output.errors, JSON.stringify(output.failed)]) {
      assert.doesNotMatch(text, /prisma|\/app\/|main\.js|postgres/i);
    }
  });

  it('sends what the save threw to Sentry, with the channel', async () => {
    captured = [];
    await schedule();
    await Sentry.flush(2000);

    assert.equal(captured.length, 1);
    const [event] = captured;
    assert.equal(event.exception.values[0].value, prismaMessage);
    assert.equal(event.tags.area, 'mcp_schedule_post');
    assert.deepEqual(event.extra, {
      organizationId: 'org-1',
      integrationId: 'int-3',
    });
  });
});
