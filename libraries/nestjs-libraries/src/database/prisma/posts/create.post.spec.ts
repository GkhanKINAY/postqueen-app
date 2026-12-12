import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { stripHtmlValidation } from '../../../../../helpers/src/utils/strip.html.validation.ts';

// tsconfig maps `file-type` (and `mime`, which the providers behind the
// channel service import) to their type declarations for tsc, and tsx follows
// that mapping at run time, so the code the service imports would load a
// .d.ts. Point them at the packages' own entries instead. registerHooks
// arrived in Node 22.15; on an older 22 the spec is skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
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

// Static imports are hoisted above the hook, so the service is imported once
// the hook is in place.
let PostsService: any;
before(async () => {
  if (canLoadService) {
    ({ PostsService } = await import('./posts.service.ts'));
  }
});

// The service with every collaborator faked: what it writes and which
// publishing workflows it starts are recorded instead.
let writes: {
  integration: string;
  group?: string;
  value: any[];
  settings?: any;
  date: string;
  batchId?: string;
}[];
let started: { workflowId: string; args: any[] }[];
let published: string[];
let foreignMedia: string[];
let ownedMedia: {
  id: string;
  path: string;
  uploadedPath: string | null;
  thumbnail: string | null;
}[];
let foreignPosts: string[];
let shortenerDown: boolean;

const service = () =>
  new PostsService(
    {
      getPostById: async (id: string) =>
        published.includes(id)
          ? {
              id,
              state: 'PUBLISHED',
              publishDate: new Date('2026-09-01T10:00:00Z'),
              integration: { providerIdentifier: 'bluesky' },
            }
          : null,
      countPostsOfOtherOrganizations: async (org: string, ids: string[]) =>
        ids.filter((id) => foreignPosts.includes(id)).length,
      createOrUpdatePost: async (
        type: string,
        org: string,
        date: string,
        post: any,
        tags: any,
        creationMethod: string,
        inter: number | undefined,
        keepGroup: boolean,
        batchId?: string
      ) => {
        // The repository's own refusal, which comes only once it writes.
        if (post.value.some((value: any) => foreignPosts.includes(value.id))) {
          throw new Error('Post not found');
        }
        writes.push({
          integration: post.integration.id,
          group: post.group,
          value: post.value,
          settings: post.settings,
          date,
          batchId,
        });
        return {
          posts: post.value.map((value: any, index: number) => ({
            id: value.id || `${post.integration.id}-${index}`,
            state: type === 'draft' ? 'DRAFT' : 'QUEUE',
            content: value.content,
          })),
        };
      },
      getAnchoredCommentsForPost: async () => [],
    },
    { getSocialIntegration: () => ({}) },
    {},
    {
      findOwnedMediaIds: async (org: string, ids: string[]) =>
        ids.filter((id) => !foreignMedia.includes(id)).map((id) => ({ id })),
      findOwnedMediaByPaths: async (org: string, paths: string[]) =>
        ownedMedia.filter(
          (row) =>
            paths.includes(row.path) ||
            (row.uploadedPath && paths.includes(row.uploadedPath))
        ),
      getMediaByIds: async (ids: string[]) =>
        ids.filter((id) => foreignMedia.includes(id)).map((id) => ({ id })),
    },
    {
      convertTextToShortLinks: async (org: string, messages: string[]) => {
        if (shortenerDown && messages.some((m) => m.includes('second'))) {
          throw new Error('shortener unreachable');
        }
        return messages;
      },
    },
    {},
    {
      client: {
        getRawClient: () => ({
          workflow: {
            list: async function* () {},
            start: async (name: string, options: any) =>
              started.push({
                workflowId: options.workflowId,
                args: options.args,
              }),
          },
        }),
        getWorkflowHandle: async () => null,
      },
    },
    {},
    {},
    {}
  );

const channel = (id: string, value: any[]) => ({
  integration: { id },
  group: `group-${id}`,
  settings: { __type: 'bluesky' },
  value,
});
const request = (extra: Record<string, unknown> = {}) => ({
  type: 'schedule',
  shortLink: false,
  date: '2026-10-01T10:00:00',
  tags: [],
  posts: [
    channel('first', [{ content: '<p>first</p>', image: [] }]),
    channel('second', [{ content: '<p>second</p>', image: [] }]),
  ],
  ...extra,
});
// startWorkflow is not awaited by createPost: let it run before looking.
const settle = () => new Promise((resolve) => setImmediate(resolve));

// What Temporal lists for "the running runs of this post": each run as its
// workflow id and the postId it carries (a full-text query also finds runs
// of posts whose id only shares a part), or 'down' when it cannot be asked.
const RETRYING =
  'Something went wrong while sending this post, and we are trying again. Please do not post it again yourself.';
const listRuns =
  (runs: [workflowId: string, postId: string][] | 'down') =>
  async function* ({ query }: { query: string }) {
    assert.equal(query, 'postId="post-1" AND ExecutionStatus="Running"');
    if (runs === 'down') {
      throw new Error('Temporal is unavailable');
    }
    for (const [workflowId, postId] of runs) {
      yield { workflowId, searchAttributes: { postId: [postId] } };
    }
  };

// The service builds its storage when constructed: keep it the local one.
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

beforeEach(() => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  writes = [];
  started = [];
  published = [];
  foreignMedia = [];
  ownedMedia = [];
  foreignPosts = [];
  shortenerDown = false;
});

afterEach(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

describe(
  'createPost saves every channel or none',
  {
    skip: !canLoadService,
  },
  () => {
    it('writes and schedules both channels of a valid request, in order', async () => {
      const output = await service().createPost('org-1', request(), 'API');
      await settle();

      assert.deepEqual(output, [
        { postId: 'first-0', integration: 'first' },
        { postId: 'second-0', integration: 'second' },
      ]);
      assert.deepEqual(
        writes.map((w) => w.integration),
        ['first', 'second']
      );
      assert.deepEqual(
        started.map((s) => s.workflowId),
        ['post_first-0', 'post_second-0']
      );
      assert.equal(started[0].args[0].taskQueue, 'bluesky');
      assert.equal(started[0].args[0].organizationId, 'org-1');
    });

    it("writes nothing when the second channel uses another organization's media", async () => {
      foreignMedia = ['their-media'];
      const body = request();
      body.posts[1].value[0].image = [{ id: 'their-media' }];

      await assert.rejects(
        service().createPost('org-1', body, 'API'),
        (err: unknown) =>
          err instanceof BadRequestException &&
          err.message === 'Media not found'
      );
      await settle();

      assert.deepEqual(writes, []);
      assert.deepEqual(started, []);
    });

    it('writes nothing when the second channel targets a published post', async () => {
      published = ['already-out'];
      const body = request();
      body.posts[1].value[0] = {
        id: 'already-out',
        content: '<p>second</p>',
        image: [],
      };

      await assert.rejects(
        service().createPost('org-1', body, 'API'),
        (err: unknown) =>
          err instanceof BadRequestException &&
          /already published/.test(err.message)
      );
      await settle();

      assert.deepEqual(writes, []);
      assert.deepEqual(started, []);
    });

    it('writes nothing when a draft save names a published post, even with republish', async () => {
      published = ['already-out'];
      for (const extra of [{ type: 'draft' }, { type: 'draft', republish: true }]) {
        const body = request(extra);
        body.posts[1].value[0] = {
          id: 'already-out',
          content: '<p>second</p>',
          image: [],
        };

        await assert.rejects(
          service().createPost('org-1', body, 'API'),
          (err: unknown) =>
            err instanceof BadRequestException &&
            /already published, so it cannot be saved as a draft/.test(
              err.message
            ) &&
            /use type 'update'/.test(err.message)
        );
        await settle();

        assert.deepEqual(writes, []);
        assert.deepEqual(started, []);
      }
    });

    it('still saves a draft of a post that is not published', async () => {
      const body = request({ type: 'draft' });
      body.posts[1].value[0] = {
        id: 'not-out-yet',
        content: '<p>second</p>',
        image: [],
      };

      await service().createPost('org-1', body, 'API');
      await settle();

      assert.deepEqual(
        writes.map((w) => w.integration),
        ['first', 'second']
      );
      assert.deepEqual(started, []);
    });

    it('still accepts the same request with republish, and writes both', async () => {
      published = ['already-out'];
      const body = request({ republish: true });
      body.posts[1].value[0] = {
        id: 'already-out',
        content: '<p>second</p>',
        image: [],
      };

      await service().createPost('org-1', body, 'API');
      await settle();

      assert.deepEqual(
        writes.map((w) => w.integration),
        ['first', 'second']
      );
      assert.deepEqual(
        started.map((s) => s.workflowId),
        ['post_first-0', 'post_already-out']
      );
    });

    it("writes nothing when the second channel names another organization's post", async () => {
      foreignPosts = ['their-post'];
      const body = request({ type: 'draft' });
      body.posts[1].value[0] = {
        id: 'their-post',
        content: '<p>second</p>',
        image: [],
      };

      await assert.rejects(
        service().createPost('org-1', body, 'API'),
        /Post not found/
      );
      await settle();

      assert.deepEqual(writes, []);
      assert.deepEqual(started, []);
    });

    it("writes nothing when shortening the second channel's links fails", async () => {
      shortenerDown = true;

      await assert.rejects(
        service().createPost('org-1', request({ shortLink: true }), 'API'),
        /shortener unreachable/
      );
      await settle();

      assert.deepEqual(writes, []);
      assert.deepEqual(started, []);
    });

    it('links the channels of one request, each at its own time when it has one', async () => {
      const body = request();
      (body.posts[1] as any).date = '2026-10-02T15:30:00';

      await service().createPost('org-1', body, 'API');

      assert.deepEqual(
        writes.map((w) => w.date),
        ['2026-10-01T10:00:00', '2026-10-02T15:30:00']
      );
      assert.ok(writes[0].batchId);
      assert.equal(writes[0].batchId, writes[1].batchId);

      // Another request is another post.
      const first = writes[0].batchId;
      writes = [];
      await service().createPost('org-1', request(), 'API');
      assert.notEqual(writes[0].batchId, first);
    });

    it('posts every channel now, whatever time a channel has', async () => {
      const body = request({ type: 'now' });
      (body.posts[1] as any).date = '2026-10-02T15:30:00';

      await service().createPost('org-1', body, 'API');

      assert.equal(writes[0].date, writes[1].date);
      assert.notEqual(writes[1].date, '2026-10-02T15:30:00');
    });

    it('leaves a single channel as it was: one write, one workflow', async () => {
      const body = request();
      body.posts = [body.posts[0]];

      const output = await service().createPost('org-1', body, 'API');
      await settle();

      assert.deepEqual(output, [{ postId: 'first-0', integration: 'first' }]);
      assert.deepEqual(
        writes.map((w) => w.integration),
        ['first']
      );
      assert.deepEqual(
        started.map((s) => s.workflowId),
        ['post_first-0']
      );
    });
  }
);

describe(
  'createPost names media by the library row with that path',
  {
    skip: !canLoadService,
  },
  () => {
    const UPLOADED = 'https://app.example/api/uploads/Original01.mp4';
    const CONVERTED = 'https://app.example/api/uploads/Converted1.mp4';
    const POSTER = 'https://app.example/api/uploads/Poster0001.jpg';
    const withImage = (image: any) => {
      const body = request();
      body.posts = [body.posts[0]];
      body.posts[0].value[0].image = [image];
      return body;
    };

    // The row's poster is for display: on the post it would be sent as the
    // video's custom thumbnail (YouTube's thumbnails.set, Instagram's
    // cover_url), which upstream never does
    it("points a path handed out before the conversion at the converted file, without the row's poster", async () => {
      ownedMedia = [
        { id: 'row-1', path: CONVERTED, uploadedPath: UPLOADED, thumbnail: POSTER },
      ];

      await service().createPost(
        'org-1',
        withImage({ id: 'made-up-id', path: UPLOADED }),
        'API'
      );

      assert.deepEqual(writes[0].value[0].image, [
        { id: 'row-1', path: CONVERTED },
      ]);
    });

    it('only takes the id when the path is already the current one', async () => {
      ownedMedia = [
        { id: 'row-1', path: CONVERTED, uploadedPath: UPLOADED, thumbnail: POSTER },
      ];

      await service().createPost(
        'org-1',
        withImage({ id: 'made-up-id', path: CONVERTED }),
        'API'
      );

      assert.deepEqual(writes[0].value[0].image, [
        { id: 'row-1', path: CONVERTED },
      ]);
    });

    // a thumbnail beats the frame on every network that takes both, so the
    // poster must not be added over a frame either
    it("keeps a cover the caller chose, never the row's poster over it", async () => {
      const COVER = 'https://app.example/api/uploads/OwnCover01.jpg';
      ownedMedia = [
        { id: 'row-1', path: CONVERTED, uploadedPath: UPLOADED, thumbnail: POSTER },
      ];

      await service().createPost(
        'org-1',
        withImage({ id: 'made-up-id', path: UPLOADED, thumbnail: COVER }),
        'API'
      );
      await service().createPost(
        'org-1',
        withImage({ id: 'made-up-id', path: UPLOADED, thumbnailTimestamp: 2000 }),
        'MCP'
      );

      assert.deepEqual(
        writes.map((write) => write.value[0].image),
        [
          [{ id: 'row-1', path: CONVERTED, thumbnail: COVER }],
          [{ id: 'row-1', path: CONVERTED, thumbnailTimestamp: 2000 }],
        ]
      );
    });

    it('leaves a path no row has as it was', async () => {
      await service().createPost(
        'org-1',
        withImage({ id: 'made-up-id', path: UPLOADED }),
        'API'
      );

      assert.deepEqual(writes[0].value[0].image, [
        { id: 'made-up-id', path: UPLOADED },
      ]);
    });
  }
);

// The public API may save over a post it names without posts[].group. The
// rows moved to a new group, and the comments the request left out stayed
// chained to them and went out with the post. With the stored group, the
// repository sweeps them, as it does for the composer's edit. Upstream keeps
// the old behaviour.
describe(
  'saving over a post named without its group',
  {
    skip: !canLoadService,
  },
  () => {
    const stored = () => {
      const instance = service();
      instance._postRepository.getPostById = async (id: string, org: string) =>
        org !== 'org-1'
          ? null
          : {
              id,
              state: 'QUEUE',
              group: id === 'gone' ? 'gone-group' : 'stored-group',
              publishDate: new Date('2026-10-01T10:00:00Z'),
              deletedAt: id === 'gone' ? new Date() : null,
              parentPostId: id === 'comment-1' ? 'post-1' : null,
              integration: { providerIdentifier: 'bluesky' },
            };
      return instance;
    };
    const naming = (type: string, id: string, group?: string) =>
      request({
        type,
        posts: [
          {
            integration: { id: 'first' },
            ...(group ? { group } : {}),
            settings: { __type: 'bluesky' },
            value: [{ id, content: '<p>first</p>', image: [] }],
          },
        ],
      });

    it('keeps the group the post has, so the comments it leaves out are swept', async () => {
      for (const type of ['schedule', 'draft', 'update']) {
        await stored().createPost('org-1', naming(type, 'post-1'), 'API');
      }
      assert.deepEqual(
        writes.map((write) => write.group),
        ['stored-group', 'stored-group', 'stored-group']
      );
    });

    it('leaves a group the caller sends, a comment, a deleted post and a new one alone', async () => {
      await stored().createPost('org-1', naming('schedule', 'post-1', 'sent'), 'API');
      await stored().createPost('org-1', naming('schedule', 'comment-1'), 'API');
      await stored().createPost('org-1', naming('schedule', 'gone'), 'API');
      await service().createPost('org-1', naming('schedule', 'new-post'), 'API');
      assert.deepEqual(
        writes.map((write) => write.group),
        ['sent', undefined, undefined, undefined]
      );
    });
  }
);

describe(
  'the dashboard validates the content it saves',
  {
    skip: !canLoadService,
  },
  () => {
    it('saves a thread finisher cleaned like every other part', async () => {
      await service().createPost(
        'org-1',
        request({
          posts: [
            {
              ...channel('first', [{ content: '<p>first</p>', image: [] }]),
              settings: {
                __type: 'bluesky',
                active_thread_finisher: true,
                thread_finisher:
                  '<p>Follow <img src="x" onerror="alert(1)">us</p>',
              },
            },
          ],
        }),
        'API'
      );
      const parts = writes[0].value;
      assert.equal(parts.length, 2);
      assert.equal(parts[1].content, '<p>Follow us</p>');
    });

    it('keeps a plain-text thread finisher as it was written', async () => {
      await service().createPost(
        'org-1',
        request({
          posts: [
            {
              ...channel('first', [{ content: '<p>first</p>', image: [] }]),
              settings: {
                __type: 'bluesky',
                active_thread_finisher: true,
                thread_finisher: 'Tom & Jerry <3',
              },
            },
          ],
        }),
        'API'
      );
      assert.equal(writes[0].value[1].content, '<p>Tom &amp; Jerry &lt;3</p>');
    });

    it('cleans each part of a raw request before it is validated', () => {
      const [post] = service().withCleanContent([
        channel('first', [
          { content: '<p>a<script>alert(1)</script></p>', image: [] },
          { content: 5 },
        ]),
      ]);
      assert.equal(post.integration.id, 'first');
      assert.deepEqual(
        post.value.map((part: any) => part.content),
        ['<p>a</p>', '']
      );
      assert.deepEqual(service().withCleanContent(undefined), []);
      assert.deepEqual(service().withCleanContent('none'), []);
    });

    it('refuses a part longer than any post, as CreatePostDto does', () => {
      assert.throws(
        () =>
          service().withCleanContent([
            channel('first', [{ content: 'a'.repeat(1_000_001) }]),
          ]),
        (err: unknown) =>
          err instanceof BadRequestException &&
          err.message === 'The post content is too long.'
      );
    });

    it('bounds the parse of a megabyte of short tags', () => {
      const started = Date.now();
      const [post] = service().withCleanContent([
        // 999,000 characters, just under the length any post may have
        channel('first', [{ content: '<p>'.repeat(333_000) }]),
      ]);
      stripHtmlValidation('normal', post.value[0].content, true);
      assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started} ms`);
    });
  }
);

// The repository saves any type but a draft or an update in QUEUE and a
// workflow publishes it. A save of any other type, or of none, is held to
// the checks a schedule is held to, not let past them.
describe(
  'a save without a known type',
  {
    skip: !canLoadService,
  },
  () => {
    for (const type of [undefined, 'later']) {
      it(`refuses to publish a published post again (type ${type})`, async () => {
        published = ['already-out'];
        const body = request({ type });
        body.posts[0].value[0] = {
          id: 'already-out',
          content: '<p>first</p>',
          image: [],
        };

        await assert.rejects(
          service().createPost('org-1', body, 'API'),
          (err: unknown) =>
            err instanceof BadRequestException &&
            /already published/.test(err.message)
        );
        await settle();

        assert.deepEqual(writes, []);
        assert.deepEqual(started, []);
      });
    }

    it('still saves and schedules every channel of an ordinary post', async () => {
      await service().createPost('org-1', request({ type: undefined }), 'API');
      await settle();

      assert.deepEqual(
        writes.map((w) => w.integration),
        ['first', 'second']
      );
      assert.deepEqual(
        started.map((s) => s.workflowId),
        ['post_first-0', 'post_second-0']
      );
    });
  }
);

// An update writes the date it is given, and a scheduled post waits in a run
// that read its date when it started: the public API's type 'update' (and
// Create Post's "Just update the post details") moved the card while the post
// still went out at the old time. changeDate re-arms for the same reason.
describe(
  'an update that moves a scheduled post',
  {
    skip: !canLoadService,
  },
  () => {
    const HOUR = 3_600_000;
    // The wall-clock UTC string a caller sends ("2026-12-10T14:00:00").
    const at = (offset: number) =>
      new Date(Date.now() + offset).toISOString().slice(0, 19);
    const saved = at(24 * HOUR);

    // `state` is the post's before the update, `stateAfter` the one the save
    // answers with (another run may have published it meanwhile).
    const updating = (state: string, stateAfter = state) => {
      const instance = service();
      instance._postRepository.getPostById = async (id: string) => ({
        id,
        state,
        publishDate: new Date(`${saved}Z`),
        deletedAt: null,
        parentPostId: null,
        integration: { providerIdentifier: 'bluesky' },
      });
      const save = instance._postRepository.createOrUpdatePost;
      instance._postRepository.createOrUpdatePost = async (...args: any[]) => {
        const result = await save(...args);
        return {
          ...result,
          posts: result.posts.map((post: any) => ({
            ...post,
            state: stateAfter,
          })),
        };
      };
      return instance;
    };
    const update = (date: string) =>
      request({
        type: 'update',
        date,
        posts: [
          channel('first', [
            { id: 'post-1', content: '<p>first</p>', image: [] },
          ]),
        ],
      });

    it('re-arms its run for the new time', async () => {
      const date = at(2 * HOUR);
      await updating('QUEUE').createPost('org-1', update(date), 'API');
      await settle();

      assert.deepEqual(
        writes.map((w) => w.date),
        [date]
      );
      assert.deepEqual(
        started.map((s) => s.workflowId),
        ['post_post-1']
      );
      assert.equal(started[0].args[0].taskQueue, 'bluesky');
    });

    // updatePostSettings and updatePostAttachments save at the post's own
    // time, and an overdue post saved as it is moves nothing either.
    it('leaves the run alone when the post keeps its time', async () => {
      for (const date of [saved, `${saved.slice(0, 17)}59`]) {
        await updating('QUEUE').createPost('org-1', update(date), 'MCP', true);
      }
      await settle();

      assert.equal(writes.length, 2);
      assert.deepEqual(started, []);
    });

    it('refuses to move it into the past, writing nothing', async () => {
      await assert.rejects(
        updating('QUEUE').createPost('org-1', update(at(-HOUR)), 'API'),
        (err: unknown) =>
          err instanceof BadRequestException &&
          /cannot be moved to a date that already passed/.test(err.message)
      );
      await settle();

      assert.deepEqual(writes, []);
      assert.deepEqual(started, []);
    });

    it('never re-arms a published or failed post, whose date is a record', async () => {
      for (const state of ['PUBLISHED', 'ERROR', 'DRAFT']) {
        for (const date of [at(2 * HOUR), at(-HOUR)]) {
          await updating(state).createPost('org-1', update(date), 'API');
        }
      }
      await settle();

      assert.equal(writes.length, 6);
      assert.deepEqual(started, []);
    });

    it('does not restart a post its run published while the update was on its way', async () => {
      await updating('QUEUE', 'PUBLISHED').createPost(
        'org-1',
        update(at(2 * HOUR)),
        'API'
      );
      await settle();

      assert.equal(writes.length, 1);
      assert.deepEqual(started, []);
    });
  }
);

// PUT /posts/:id/status, also on the public API: as upstream, a post to a
// channel that cannot publish is queued for the workflow to fail with its
// notice, and a failed post moves to drafts or is queued again, unless it may
// be out already (owner, 2026-12-09)
describe(
  'changing the status of a post',
  {
    skip: !canLoadService,
  },
  () => {
    const change = async (
      status: 'draft' | 'schedule',
      post: Record<string, unknown> = {},
      channel: Record<string, unknown> = {},
      check: Record<string, unknown> = { valid: true, errors: true },
      runs: Parameters<typeof listRuns>[0] = []
    ) => {
      // changeState keeps the post's link and error, setPostDraft clears them
      const queued: string[] = [];
      const drafted: string[] = [];
      const kept: string[] = [];
      const restarted: string[] = [];
      const svc = new PostsService(
        {
          getPostById: async (id: string) => ({
            id,
            state: 'DRAFT',
            error: null,
            releaseURL: null,
            ...post,
            integration: {
              id: 'int-1',
              name: 'Channel',
              providerIdentifier: 'bluesky',
              disabled: false,
              refreshNeeded: false,
              inBetweenSteps: false,
              internalId: 'login-1',
              rootInternalId: 'login-1',
              ...channel,
            },
          }),
          changeState: async (id: string, state: string) =>
            (state === 'DRAFT' ? kept : queued).push(id),
          setPostDraft: async (id: string) => drafted.push(id),
        },
        {
          getSocialIntegration: () => ({}),
          getSocialIntegrationName: () => 'Bluesky',
        },
        {},
        {},
        {},
        {},
        // the post's runs, as Temporal lists them
        {
          client: {
            getRawClient: () => ({ workflow: { list: listRuns(runs) } }),
          },
        },
        {},
        {},
        {},
        {},
        {}
      );
      // the draft's own checks pass, and no workflow is reachable here
      svc.getPost = async () => ({ integration: 'int-1', posts: [], settings: {} });
      svc.validatePosts = async () => [{ name: 'Channel', ...check }];
      svc.startWorkflow = async (_provider: string, postId: string) => {
        restarted.push(postId);
      };
      try {
        return {
          result: await svc.changePostStatus('org-1', 'post-1', status),
          queued,
          drafted,
          kept,
          restarted,
        };
      } catch (err: any) {
        return { error: err, queued, drafted, kept, restarted };
      }
    };

    it('queues a draft on a channel that is disabled, needs a reconnect or is unfinished', async () => {
      for (const channel of [
        { disabled: true },
        { refreshNeeded: true },
        { inBetweenSteps: true },
        {},
      ]) {
        const { result, queued } = await change('schedule', {}, channel);
        assert.deepEqual(result, { id: 'post-1', state: 'QUEUE' }, JSON.stringify(channel));
        assert.deepEqual(queued, ['post-1']);
      }
    });

    // keeping its link and error, which say whether it may be live
    it('moves a failed post to drafts, whatever its error, keeping its link', async () => {
      for (const post of [
        { state: 'ERROR', error: 'post is too long' },
        { state: 'ERROR', error: 'Could not confirm the post status' },
        { state: 'ERROR', error: 'Thumbnail refused', releaseURL: 'https://x.example/1' },
      ]) {
        const { result, drafted, kept } = await change('draft', post);
        assert.deepEqual(result, { id: 'post-1', state: 'DRAFT' });
        assert.deepEqual(kept, ['post-1']);
        assert.deepEqual(drafted, []);
      }
      // a scheduled post still leaves no link behind
      const { drafted } = await change('draft', { state: 'QUEUE' });
      assert.deepEqual(drafted, ['post-1']);
    });

    it('queues a failed post again once its own checks pass', async () => {
      const { result, queued } = await change('schedule', {
        state: 'ERROR',
        error: 'The network refused the picture',
      });
      assert.deepEqual(result, { id: 'post-1', state: 'QUEUE' });
      assert.deepEqual(queued, ['post-1']);

      const refused = await change(
        'schedule',
        { state: 'ERROR', error: 'post is too long' },
        {},
        { valid: true, errors: true, tooLong: true }
      );
      assert.match(refused.error.message, /^Channel: post is too long/);
      assert.deepEqual(refused.queued, []);
    });

    it('refuses to queue a failed post that may be live already, also from drafts', async () => {
      for (const post of [
        { state: 'DRAFT', error: 'Could not confirm the post status' },
        { state: 'DRAFT', error: 'Thumbnail refused', releaseURL: 'https://x.example/1' },
        { state: 'ERROR', error: 'Could not confirm the post status' },
        {
          state: 'ERROR',
          error:
            'The network had a problem on its side while the post was being sent, and it may be live anyway. PostQueen did not send it again, so it does not appear twice. Check the channel before posting again.',
        },
        { state: 'ERROR', error: 'Thumbnail refused', releaseURL: 'https://x.example/1' },
      ]) {
        const { error, queued } = await change('schedule', post);
        assert.ok(error instanceof BadRequestException, JSON.stringify(post));
        assert.match(
          error.message,
          /^This post may be live on Bluesky already\. Please check your Channel account first/
        );
        assert.deepEqual(queued, []);
      }
    });

    // Workflows v1.0.8 and up write ERROR and publish again: ending that run
    // mid-send and queueing the post could post it twice. A repeat publishes
    // in a run of its own, post_<id>_<rand>.
    it('neither drafts nor queues a failed post while it is still being sent', async () => {
      for (const status of ['draft', 'schedule'] as const) {
        for (const run of ['post_post-1', 'post_post-1_k3J9xQ2mZa']) {
          const running = await change(
            status,
            { state: 'ERROR', error: 'The platform answered 503' },
            {},
            { valid: true, errors: true },
            [[run, 'post-1']]
          );
          assert.match(running.error.message, /^This post is still being sent/);
          assert.deepEqual(
            [...running.queued, ...running.drafted, ...running.kept],
            []
          );
        }

        // Temporal out of reach: the run's own words are all there is
        const retrying = await change(
          status,
          { state: 'ERROR', error: RETRYING },
          {},
          { valid: true, errors: true },
          'down'
        );
        assert.match(retrying.error.message, /^This post is still being sent/);
      }
      // a scheduled post's own waiting run is no reason to refuse
      const queuedPost = await change(
        'draft',
        { state: 'QUEUE' },
        {},
        { valid: true, errors: true },
        [['post_post-1', 'post-1']]
      );
      assert.deepEqual(queuedPost.drafted, ['post-1']);
    });

    // The text outlives a run that was ended from outside, or whose last
    // write failed: with no run left, the post is not stuck behind it
    it('moves a failed post on once Temporal says no run of it is left, whatever its text', async () => {
      for (const runs of [
        [],
        // another post's run, found by the full-text query
        [['post_post-1-b', 'post-1-b']],
      ] as Parameters<typeof listRuns>[0][]) {
        const drafted = await change(
          'draft',
          { state: 'ERROR', error: RETRYING },
          {},
          { valid: true, errors: true },
          runs
        );
        assert.deepEqual(drafted.result, { id: 'post-1', state: 'DRAFT' });
        const queued = await change(
          'schedule',
          { state: 'ERROR', error: RETRYING },
          {},
          { valid: true, errors: true },
          runs
        );
        assert.deepEqual(queued.result, { id: 'post-1', state: 'QUEUE' });
      }
      // and with Temporal down, a failed post with any other text moves too
      const down = await change(
        'draft',
        { state: 'ERROR', error: 'The platform answered 503' },
        {},
        { valid: true, errors: true },
        'down'
      );
      assert.deepEqual(down.result, { id: 'post-1', state: 'DRAFT' });
    });

    it('still refuses any change to a published post', async () => {
      for (const status of ['draft', 'schedule'] as const) {
        const { error, queued, drafted } = await change(status, {
          state: 'PUBLISHED',
        });
        assert.ok(error instanceof BadRequestException);
        assert.deepEqual([...queued, ...drafted], []);
      }
    });

    // A comment goes out with its main post: as a draft it was published
    // anyway, and a run of its own failed with "No Post"
    it('refuses a comment, as an attachments or settings update does', async () => {
      for (const status of ['draft', 'schedule'] as const) {
        for (const state of ['QUEUE', 'DRAFT', 'ERROR']) {
          const { error, queued, drafted, kept, restarted } = await change(
            status,
            { state, parentPostId: 'post-0' }
          );
          assert.ok(error instanceof BadRequestException);
          assert.equal(
            error.message,
            'This id belongs to a comment, pass the id of the main post'
          );
          assert.deepEqual([...queued, ...drafted, ...kept, ...restarted], []);
        }
      }
    });

    // Restarting the run would end it mid-send, and the claim it holds would
    // leave the post "could not confirm"
    it('leaves a queued post alone while its run is publishing it', async () => {
      const claimed = { state: 'QUEUE', publishClaim: 'post_post-1/run-1' };
      const ok = { valid: true, errors: true };
      // its run is going, or Temporal cannot say
      for (const runs of [[['post_post-1', 'post-1']], 'down'] as Parameters<
        typeof listRuns
      >[0][]) {
        const publishing = await change('schedule', claimed, {}, ok, runs);
        assert.deepEqual(publishing.result, { id: 'post-1', state: 'QUEUE' });
        assert.deepEqual([...publishing.queued, ...publishing.restarted], []);
      }

      // a claim no run holds any more: restarted, and the new run reports it
      const orphaned = await change('schedule', claimed, {}, ok, []);
      assert.deepEqual(orphaned.restarted, ['post-1']);

      // waiting for its time, it is still queued again as it was
      const waiting = await change('schedule', { state: 'QUEUE' });
      assert.deepEqual(waiting.queued, ['post-1']);
      assert.deepEqual(waiting.restarted, ['post-1']);
    });
  }
);

// A failed post moved to drafts keeps what says it may be live (its link,
// its error), and the composer shows nothing for a draft: adding it to the
// calendar is refused, and so is dragging a failed post that may be live
describe(
  'a post that may be live already',
  {
    skip: !canLoadService,
  },
  () => {
    const withPost = (post: Record<string, unknown>) => {
      const instance = service();
      instance._integrationManager = {
        getSocialIntegration: () => ({}),
        getSocialIntegrationName: () => 'Bluesky',
      };
      instance._postRepository.getPostById = async (id: string) => ({
        id,
        publishDate: new Date('2026-09-01T10:00:00Z'),
        error: null,
        releaseURL: null,
        deletedAt: null,
        parentPostId: null,
        integration: { providerIdentifier: 'bluesky', name: 'Ada' },
        ...post,
      });
      return instance;
    };
    const schedule = (republish = false) =>
      request({
        type: 'schedule',
        ...(republish ? { republish: true } : {}),
        posts: [
          channel('first', [
            { id: 'post-1', content: '<p>first</p>', image: [] },
          ]),
        ],
      });
    // The composer's Save as draft of the same post
    const saveAsDraft = () =>
      request({
        type: 'draft',
        posts: [
          channel('first', [
            { id: 'post-1', content: '<p>first</p>', image: [] },
          ]),
        ],
      });

    it('is not added to the calendar from drafts unless asked on purpose', async () => {
      for (const post of [
        { state: 'DRAFT', releaseURL: 'https://bsky.example/1' },
        { state: 'DRAFT', error: 'Could not confirm the post status' },
      ]) {
        await assert.rejects(
          withPost(post).createPost('org-1', schedule(), 'API'),
          (err: unknown) =>
            err instanceof BadRequestException &&
            /may be live on Bluesky already\. Please check your Ada account first[\s\S]*pass republish: true/.test(
              err.message
            )
        );
      }
      await settle();
      assert.deepEqual(writes, []);

      await withPost({
        state: 'DRAFT',
        error: 'Could not confirm the post status',
      }).createPost('org-1', schedule(true), 'API');
      await settle();
      assert.equal(writes.length, 1);
    });

    // `republish` exists only on the public API (and the CLI on it)
    it('mentions republish: true to the public API only', async () => {
      const draft = {
        state: 'DRAFT',
        error: 'Could not confirm the post status',
      };
      await assert.rejects(
        withPost(draft).createPost('org-1', schedule(), 'WEB'),
        (err: unknown) =>
          err instanceof BadRequestException &&
          /may be live on Bluesky already/.test(err.message) &&
          !/republish/.test(err.message)
      );
      await assert.rejects(
        withPost(draft).createPost('org-1', schedule(), 'CLI'),
        /pass republish: true/
      );
    });

    // The composer's save of a failed post would end the run still sending
    // it, and so would its Save as draft: saving a draft terminates the run
    it('is not saved into the queue or as a draft while its run is still sending it, whatever it asks', async () => {
      for (const body of [schedule(), schedule(true), saveAsDraft()]) {
        for (const run of ['post_post-1', 'post_post-1_k3J9xQ2mZa']) {
          const instance = withPost({ state: 'ERROR', error: 'The platform answered 503' });
          instance._temporalService.client.getRawClient = () => ({
            workflow: { list: listRuns([[run, 'post-1']]) },
          });
          await assert.rejects(
            instance.createPost('org-1', body, 'WEB'),
            /This post is still being sent/
          );
        }
      }
      for (const body of [schedule(true), saveAsDraft()]) {
        const instance = withPost({ state: 'ERROR', error: RETRYING });
        instance._temporalService.client.getRawClient = () => ({
          workflow: { list: listRuns('down') },
        });
        await assert.rejects(
          instance.createPost('org-1', body, 'WEB'),
          /This post is still being sent/
        );
      }
      await settle();
      assert.deepEqual(writes, []);
    });

    // Moving a failed post to drafts stays allowed once its run has ended,
    // an unconfirmed one included, and a draft is edited as before
    it('still saves a draft of a failed post whose run ended, and of a draft', async () => {
      for (const post of [
        { state: 'ERROR', error: 'Could not confirm the post status' },
        { state: 'ERROR', error: 'The platform answered 503' },
        // the run's text, left behind by a run that is gone
        { state: 'ERROR', error: RETRYING },
        { state: 'DRAFT' },
      ]) {
        await withPost(post).createPost('org-1', saveAsDraft(), 'WEB');
      }
      await settle();
      assert.equal(writes.length, 4);
    });

    it('still schedules a plain draft, and leaves a failed post to the composer', async () => {
      for (const post of [
        { state: 'DRAFT' },
        { state: 'ERROR', error: 'Could not confirm the post status' },
      ]) {
        await withPost(post).createPost('org-1', schedule(), 'API');
      }
      await settle();
      assert.equal(writes.length, 2);
    });

    it('is not queued again by a calendar drag, even with the drag\'s republish', async () => {
      for (const post of [
        { state: 'ERROR', releaseURL: 'https://bsky.example/1' },
        { state: 'ERROR', error: 'Could not publish after several attempts' },
      ]) {
        const instance = withPost(post);
        let moved = 0;
        instance._postRepository.changeDate = async () => {
          moved += 1;
        };
        await assert.rejects(
          instance.changeDate(
            'org-1',
            'post-1',
            '2026-12-20T10:00:00',
            'schedule',
            true
          ),
          (err: unknown) =>
            err instanceof BadRequestException &&
            /may be live on Bluesky already/.test(err.message) &&
            !/republish/.test(err.message)
        );
        assert.equal(moved, 0);
      }
    });
  }
);

// Media our generators made carries the platform's "Made with AI" label on a
// post made outside the app. The provider names the label's settings key; the
// composer ticks it in the app, where the person can untick it.
describe(
  'the "Made with AI" label for media our generators made',
  {
    skip: !canLoadService,
  },
  () => {
    const labelled = (aiMedia: string[]) => {
      const instance = service();
      instance._integrationManager = {
        getSocialIntegration: (type: string) =>
          type === 'threads'
            ? { aiLabelSetting: 'made_with_ai', aiLabelAutoApply: true }
            : type === 'instagram'
            ? { aiLabelSetting: 'made_with_ai' }
            : {},
      };
      instance._mediaService.findAiGeneratedMediaIds = async (
        org: string,
        ids: string[]
      ) => ids.filter((id) => aiMedia.includes(id)).map((id) => ({ id }));
      return instance;
    };
    const withMedia = (settings: Record<string, unknown>, id = 'media-ai') =>
      request({
        posts: [
          {
            ...channel('first', [
              { content: '<p>first</p>', image: [{ id, path: '' }] },
            ]),
            settings: { __type: 'threads', ...settings },
          },
        ],
      });

    it('ticks the label of a post with generated media that leaves it out', async () => {
      for (const method of ['API', 'MCP', 'CLI', 'WEB']) {
        writes = [];
        await labelled(['media-ai']).createPost('org-1', withMedia({}), method);
        assert.equal(writes[0].settings.made_with_ai, true, method);
      }
    });

    // The composer sends the box either way, so one the person unticked
    // arrives as false.
    it('keeps the label a caller set, either way', async () => {
      for (const method of ['API', 'WEB']) {
        writes = [];
        await labelled(['media-ai']).createPost(
          'org-1',
          withMedia({ made_with_ai: false }),
          method
        );
        assert.equal(writes[0].settings.made_with_ai, false, method);
      }
    });

    // A label parameter a platform added recently can fail a publish for
    // some accounts: such a provider keeps the composer's tick only.
    it('sets no label on a provider that does not ask for it', async () => {
      await labelled(['media-ai']).createPost(
        'org-1',
        request({
          posts: [
            {
              ...channel('first', [
                { content: '<p>first</p>', image: [{ id: 'media-ai', path: '' }] },
              ]),
              settings: { __type: 'instagram' },
            },
          ],
        }),
        'API'
      );
      assert.equal(writes[0].settings.made_with_ai, undefined);
    });

    // updatePostAttachments replaces a post's media with an update.
    it('ticks it on an update that leaves it out, and keeps one the update sets', async () => {
      const update = (settings: Record<string, unknown>) => {
        const instance = labelled(['media-ai']);
        instance._postRepository.getPostById = async (id: string) => ({
          id,
          deletedAt: null,
          parentPostId: null,
        });
        const body = withMedia(settings);
        body.posts[0].value[0].id = 'post-1';
        return instance.createPost(
          'org-1',
          { ...body, type: 'update' },
          'MCP',
          true
        );
      };
      await update({});
      assert.equal(writes[0].settings.made_with_ai, true);
      writes = [];
      await update({ made_with_ai: false });
      assert.equal(writes[0].settings.made_with_ai, false);
    });

    it('leaves media that was uploaded and a platform with no label alone', async () => {
      await labelled(['media-ai']).createPost(
        'org-1',
        withMedia({}, 'media-uploaded'),
        'API'
      );
      assert.equal(writes[0].settings.made_with_ai, undefined);
      writes = [];
      await labelled(['media-ai']).createPost(
        'org-1',
        request({
          posts: [
            channel('first', [
              { content: '<p>first</p>', image: [{ id: 'media-ai', path: '' }] },
            ]),
          ],
        }),
        'API'
      );
      assert.equal(writes[0].settings.made_with_ai, undefined);
    });
  }
);

// Which providers get the label set on the server: the ones where sending it
// is safe for every account. Meta documents its labels for every API version
// (Instagram and Threads on the container, Facebook as an edit after
// publishing that never fails a post, and on a video story's finish call).
describe('providers that set the Made with AI label on the server', () => {
  const provider = (name: string) =>
    readFileSync(
      fileURLToPath(
        new URL(
          `../../../integrations/social/${name}.provider.ts`,
          import.meta.url
        )
      ),
      'utf8'
    );

  it('are X, YouTube, TikTok, TikTok Business and the Meta networks', () => {
    for (const name of [
      'x',
      'youtube',
      'tiktok',
      'tiktok.business',
      'facebook',
      'instagram',
      'instagram.standalone',
      'threads',
    ]) {
      assert.match(provider(name), /\n  aiLabelAutoApply = true;\n/, name);
    }
  });
});

// X's developer policy forbids the same text on several accounts; a provider
// says so with uniqueTextPerAccount, which gives the text it would publish.
describe(
  'the same text on two accounts of a network that forbids it',
  {
    skip: !canLoadService,
  },
  () => {
    const forbids = {
      name: 'X',
      editor: 'normal',
      uniqueTextPerAccount: (message: string) => message,
    };
    const withRule = () => {
      const instance = service();
      instance._integrationManager = {
        getSocialIntegration: (type: string) => (type === 'x' ? forbids : {}),
      };
      return instance;
    };
    const on = (type: string, id: string, ...parts: string[]) => ({
      ...channel(
        id,
        parts.map((content) => ({ content, image: [] }))
      ),
      settings: { __type: type },
    });

    it('is refused before anything is saved', async () => {
      await assert.rejects(
        withRule().createPost(
          'org-1',
          request({
            posts: [
              on('x', 'brand', '<p>Launch day</p>'),
              on('x', 'founder', '<p>Launch  day </p>'),
            ],
          }),
          'API'
        ),
        (err: unknown) =>
          err instanceof BadRequestException &&
          err.message ===
            'X does not allow the same text on more than one account. Give each X account its own text.'
      );
      await settle();
      assert.deepEqual(writes, []);
      assert.deepEqual(started, []);
    });

    it('saves a draft, a text of its own on each account, and other networks', async () => {
      await withRule().createPost(
        'org-1',
        request({
          type: 'draft',
          posts: [
            on('x', 'brand', '<p>Launch day</p>'),
            on('x', 'founder', '<p>Launch day</p>'),
          ],
        }),
        'API'
      );
      assert.equal(writes.length, 2);
      writes = [];
      await withRule().createPost(
        'org-1',
        request({
          posts: [
            on('x', 'brand', '<p>Launch day</p>'),
            on('x', 'founder', '<p>We launched today</p>'),
            on('bluesky', 'sky', '<p>Launch day</p>'),
            on('bluesky', 'sky-2', '<p>Launch day</p>'),
          ],
        }),
        'API'
      );
      assert.equal(writes.length, 4);
    });

    it('names each later channel with a text an earlier one has, thread replies included', () => {
      const repeated = withRule().repeatedTextChannels([
        { id: 'brand', identifier: 'x', value: [{ content: 'Hello' }, { content: 'More' }] },
        { id: 'founder', identifier: 'x', value: [{ content: 'Hi' }, { content: 'More' }] },
        { id: 'team', identifier: 'x', value: [{ content: 'Hello' }] },
        // the same channel twice is not two accounts, an empty part is no text
        { id: 'brand', identifier: 'x', value: [{ content: 'Hello' }] },
        { id: 'pictures', identifier: 'x', value: [{ content: '' }] },
        { id: 'pictures-2', identifier: 'x', value: [{ content: '' }] },
        { id: 'sky', identifier: 'bluesky', value: [{ content: 'Hello' }] },
      ]);
      assert.deepEqual([...repeated.keys()], ['founder', 'team']);
    });

    // An X article's comments go out as tweets, so only the first part is
    // compared with the post's settings.
    it('compares the parts after the first as comments, whatever the post type', () => {
      const seen: any[] = [];
      const instance = service();
      instance._integrationManager = {
        getSocialIntegration: () => ({
          ...forbids,
          uniqueTextPerAccount: (message: string, settings: any) => {
            seen.push(settings);
            return message;
          },
        }),
      };
      instance.repeatedTextChannels([
        {
          id: 'brand',
          identifier: 'x',
          settings: { post_type: 'article' },
          value: [{ content: 'Long read' }, { content: 'Reply' }],
        },
      ]);
      assert.deepEqual(seen, [{ post_type: 'article' }, {}]);
    });
  }
);
