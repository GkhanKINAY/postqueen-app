import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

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
before(async () => {
  if (canLoadService) {
    ({ PostsService } = await import('./posts.service.ts'));
  }
});

const HOUR = 3_600_000;
// The wall-clock UTC string the calendar sends ("2026-12-08T14:00:00").
const at = (offset: number) =>
  new Date(Date.now() + offset).toISOString().slice(0, 19);

type Row = {
  state: 'QUEUE' | 'DRAFT' | 'PUBLISHED' | 'ERROR';
  deletedAt?: Date | null;
  parentPostId?: string | null;
};

// Only what changeDate touches. `stateAfter` is the state the repository's
// update answers with: by default what the action leaves (schedule → QUEUE).
const service = (
  row: Row | null,
  stateAfter?: Row['state'],
  // What else the update answers with, as the row is after it.
  after: Partial<Row> = {}
) => {
  const calls: string[] = [];
  const instance = Object.create(PostsService.prototype);
  const post = row && {
    id: 'post-1',
    publishDate: new Date(Date.now() - 24 * HOUR),
    deletedAt: null,
    parentPostId: null,
    integration: { providerIdentifier: 'linkedin-page' },
    ...row,
  };
  instance._postRepository = {
    getPostById: async () => post,
    changeDate: async (
      _org: string,
      _id: string,
      date: string,
      action: string
    ) => {
      calls.push(`changeDate ${action}`);
      return {
        ...post,
        publishDate: new Date(`${date}Z`),
        state: stateAfter || (action === 'schedule' ? 'QUEUE' : post?.state),
        ...after,
      };
    },
  };
  instance.assertSavedPublishCredits = async () => {
    calls.push('credits');
  };
  instance.syncAfterSave = async () => {
    calls.push('sync');
  };
  instance.startWorkflow = async (
    queue: string,
    id: string,
    _org: string,
    state: string
  ) => {
    calls.push(`start ${queue} ${id} ${state}`);
  };
  return { instance, calls };
};

describe('PostsService.changeDate', { skip: !canLoadService }, () => {
  it('re-arms a queued post moved with update, so it waits for the new date', async () => {
    // The route's default action, and the calendar's "Just update the post
    // details" for an overdue post, which the calendar offers only for a
    // time still ahead (canJustUpdateDate in calendar.drop.ts).
    const { instance, calls } = service({ state: 'QUEUE' });
    await instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'update');
    assert.deepEqual(calls, ['changeDate update', 'start linkedin post-1 QUEUE']);
  });

  it('refuses to move a queued post into the past with update, writing nothing', async () => {
    const { instance, calls } = service({ state: 'QUEUE' });
    await assert.rejects(
      instance.changeDate('org-1', 'post-1', at(-HOUR), 'update'),
      /cannot be moved to a date that already passed/
    );
    assert.deepEqual(calls, []);
  });

  it('still lets schedule move a queued post into the past, as before', async () => {
    const { instance, calls } = service({ state: 'QUEUE' });
    await instance.changeDate('org-1', 'post-1', at(-HOUR), 'schedule');
    assert.deepEqual(calls, [
      'credits',
      'changeDate schedule',
      'sync',
      'start linkedin post-1 QUEUE',
    ]);
  });

  it('never re-arms a published or failed post on update', async () => {
    for (const state of ['PUBLISHED', 'ERROR'] as const) {
      const future = service({ state });
      await future.instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'update');
      assert.deepEqual(future.calls, ['changeDate update'], state);
      // No refusal either: their date moves as it always did.
      const past = service({ state });
      await past.instance.changeDate('org-1', 'post-1', at(-HOUR), 'update');
      assert.deepEqual(past.calls, ['changeDate update'], state);
    }
  });

  it('keeps the republish guard for a published post on schedule', async () => {
    const { instance, calls } = service({ state: 'PUBLISHED' });
    await assert.rejects(
      instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'schedule'),
      /already published/
    );
    assert.deepEqual(calls, []);
  });

  it('keeps a draft a draft, with no workflow', async () => {
    const { instance, calls } = service({ state: 'DRAFT' });
    await instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'schedule');
    await instance.changeDate('org-1', 'post-1', at(-HOUR), 'update');
    assert.deepEqual(calls, ['changeDate update', 'changeDate update']);
  });

  it('leaves a deleted post and a thread item without a run of their own', async () => {
    for (const row of [
      { state: 'QUEUE' as const, deletedAt: new Date() },
      { state: 'QUEUE' as const, parentPostId: 'root-1' },
    ]) {
      const { instance, calls } = service(row);
      await instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'update');
      assert.deepEqual(calls, ['changeDate update']);
    }
  });

  it('does not restart a post its run published while the request was on its way', async () => {
    const { instance, calls } = service({ state: 'QUEUE' }, 'PUBLISHED');
    await instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'update');
    assert.deepEqual(calls, ['changeDate update']);
  });

  it('does not restart a post deleted while the request was on its way', async () => {
    const { instance, calls } = service({ state: 'QUEUE' }, undefined, {
      deletedAt: new Date(),
    });
    await instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'update');
    assert.deepEqual(calls, ['changeDate update']);
  });

  it('checks credits only when it queues, not on a re-arm', async () => {
    const { instance, calls } = service({ state: 'QUEUE' });
    await instance.changeDate('org-1', 'post-1', at(2 * HOUR), 'update');
    assert.ok(!calls.includes('credits'));
    assert.ok(!calls.includes('sync'));
  });
});
