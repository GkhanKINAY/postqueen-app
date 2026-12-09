import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PostsRepository } from './posts.repository.ts';

// A post the person queues again leaves its last failure behind: an old
// "could not confirm" must not later hold back a draft they already chose to
// post. Moving a failed post to drafts keeps it, which is what the draft's
// warning reads (PostsService.guardMayBeLive). Records what each write sends.
const repositoryRecording = () => {
  const writes: any[] = [];
  const post = {
    findFirst: async () => null,
    findUnique: async () => ({ organizationId: 'org-1' }),
    upsert: async ({ where, update }: any) => {
      writes.push(update);
      return { id: where.id };
    },
    update: async ({ data }: any) => {
      writes.push(data);
      return {
        id: 'post-1',
        organizationId: 'org-1',
        integration: { providerIdentifier: 'bluesky' },
      };
    },
    updateMany: async () => ({ count: 0 }),
  };
  const repository = new PostsRepository(
    { model: { post } } as any,
    {} as any,
    {} as any,
    {} as any,
    { model: { tagsPosts: { deleteMany: async () => ({ count: 0 }) } } } as any,
    {} as any
  );
  return { repository, writes };
};

const save = (repository: PostsRepository, type: 'draft' | 'schedule' | 'now' | 'update') =>
  repository.createOrUpdatePost(
    type,
    'org-1',
    '2026-12-10T10:00:00Z',
    {
      group: 'group-1',
      integration: { id: 'channel-1' },
      value: [{ id: 'post-1', content: 'Hello', image: [] }],
      settings: {},
    } as any,
    [],
    'WEB' as any,
    undefined,
    true
  );

describe("a post's last failure", () => {
  it('is cleared when the composer or the API queues the post', async () => {
    for (const type of ['schedule', 'now'] as const) {
      const { repository, writes } = repositoryRecording();
      await save(repository, type);
      assert.equal(writes[0].state, 'QUEUE');
      assert.equal(writes[0].error, null);
    }
  });

  it('stays on a draft and on an update', async () => {
    for (const type of ['draft', 'update'] as const) {
      const { repository, writes } = repositoryRecording();
      await save(repository, type);
      assert.equal('error' in writes[0], false, type);
    }
  });

  it('is cleared by PUT /posts/:id/status and a calendar drag that queue it', async () => {
    const { repository, writes } = repositoryRecording();
    await repository.changeState('post-1', 'QUEUE');
    await repository.changeDate(
      'org-1',
      'post-1',
      '2026-12-20T10:00:00',
      'schedule'
    );
    assert.deepEqual(
      writes.map((w) => [w.state, w.error]),
      [
        ['QUEUE', null],
        ['QUEUE', null],
      ]
    );
  });

  // A run that wrote ERROR ("we are trying again") and then published the
  // post on its own next attempt
  it('is cleared when the post is published', async () => {
    const { repository, writes } = repositoryRecording();
    await repository.updatePost('post-1', 'release-1', 'https://bsky.example/1');
    assert.equal(writes[0].state, 'PUBLISHED');
    assert.equal(writes[0].error, null);
  });

  it('stays when a failed post moves to drafts, or its date only changes', async () => {
    const { repository, writes } = repositoryRecording();
    await repository.changeState('post-1', 'DRAFT');
    await repository.changeDate(
      'org-1',
      'post-1',
      '2026-12-20T10:00:00',
      'update'
    );
    assert.deepEqual(
      writes.map((w) => 'error' in w),
      [false, false]
    );
  });
});
