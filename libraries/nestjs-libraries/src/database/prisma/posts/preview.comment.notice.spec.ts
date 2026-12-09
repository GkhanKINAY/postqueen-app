import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, beforeEach, describe, it } from 'node:test';

// Same loader hook as create.post.spec.ts: tsx follows the tsconfig mapping of
// `file-type` to its declarations, so point it at the package's entry.
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let PostsService: any;
let ioRedis: any;
before(async () => {
  if (canLoadService) {
    ({ PostsService } = await import('./posts.service.ts'));
    ({ ioRedis } = await import('../../../redis/redis.service.ts'));
  }
});

// Redis' SET ... NX: only the first write of a key within its window counts.
let keys: Set<string>;
beforeEach(() => {
  keys = new Set();
  if (ioRedis) {
    ioRedis.set = async (key: string, ...args: unknown[]) => {
      if (args.includes('NX') && keys.has(key)) {
        return null;
      }
      keys.add(key);
      return 'OK';
    };
  }
});

// Only what createPublicComment touches: the preview's posts, the comment
// write and the team's notification.
const service = (notify?: () => Promise<void>) => {
  const notices: unknown[][] = [];
  const instance = Object.create(PostsService.prototype);
  instance.getPostsRecursively = async () => [
    { id: 'post1', organizationId: 'org1', content: '<p>Hello</p>' },
  ];
  instance._postRepository = {
    createComment: async () => ({ id: 'comment1' }),
    getCommentById: async () => ({ id: 'root1', postId: 'post1', parentId: null }),
  };
  instance._notificationService = {
    inAppNotification:
      notify ||
      (async (...args: unknown[]) => {
        notices.push(args);
      }),
  };
  return { instance, notices };
};

describe('a comment on a post preview', { skip: !canLoadService }, () => {
  it('tells the team in the app, with a link to the preview', async () => {
    const { instance, notices } = service();
    const comment = await instance.createPublicComment(
      'post1',
      { content: 'Can we use\nthe blue image?', displayName: ' Ana ' },
      null
    );

    assert.deepEqual(comment, { id: 'comment1' });
    assert.equal(notices.length, 1);
    const [orgId, , message, sendEmail, digest, type, link] = notices[0];
    assert.equal(orgId, 'org1');
    assert.equal(
      message,
      'Ana (guest) commented on a post preview: "Can we use the blue image?"'
    );
    // in-app only: no email preference covers a comment
    assert.equal(sendEmail, false);
    assert.equal(digest, false);
    assert.equal(type, 'info');
    assert.equal(link, '/p/post1?share=true');
  });

  it('rings once an hour per preview, however much a guest writes', async () => {
    const { instance, notices } = service();
    for (let i = 0; i < 5; i++) {
      await instance.createPublicComment(
        'post1',
        { content: `Comment ${i}`, displayName: 'Ana' },
        null
      );
    }
    assert.equal(notices.length, 1);
  });

  it('names a signed-in commenter from another workspace, and says a reply is one', async () => {
    const { instance, notices } = service();
    await instance.createPublicComment(
      'post1',
      { content: 'Agreed', parentId: 'root1' },
      'user2',
      { name: 'Client', lastName: 'Reviewer', orgId: 'org2' }
    );
    assert.equal(
      notices[0][2],
      'Client Reviewer replied on a post preview: "Agreed"'
    );
  });

  it('stays quiet when a member of the team comments', async () => {
    const { instance, notices } = service();
    await instance.createPublicComment(
      'post1',
      { content: 'Fixed it' },
      'user1',
      { name: 'Team', orgId: 'org1' }
    );
    assert.equal(notices.length, 0);
  });

  it('cuts a long comment and never fails it when the notice fails', async () => {
    const { instance, notices } = service();
    await instance.createPublicComment(
      'post1',
      { content: 'a'.repeat(500), displayName: 'Ana' },
      null
    );
    const message = notices[0][2] as string;
    assert.ok(message.endsWith('…"'), message);
    assert.ok(message.length < 200, message);

    keys.clear();
    const failing = service(async () => {
      throw new Error('database is down');
    });
    assert.deepEqual(
      await failing.instance.createPublicComment(
        'post1',
        { content: 'Still saved', displayName: 'Ana' },
        null
      ),
      { id: 'comment1' }
    );
  });
});
