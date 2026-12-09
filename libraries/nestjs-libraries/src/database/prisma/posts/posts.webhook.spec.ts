import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PostsRepository } from './posts.repository.ts';

// The post a webhook delivery carries. The workflow hands sendWebhooks the id
// the platform returned (stored as releaseId); a real Post.id resolves too.
// The stand-in answers findMany for the equality filters the query sends, in
// the requested order, and keeps every query it was given.
const matches = (row: any, where: any) =>
  Object.entries(where).every(([field, value]) => row[field] === value);

const repositoryOver = (rows: any[], queries: any[] = []) =>
  new PostsRepository(
    {
      model: {
        post: {
          findMany: async (query: any) => {
            queries.push(query);
            const found = rows.filter((row) => matches(row, query.where));
            if (query.orderBy?.updatedAt === 'desc') {
              found.sort((a, b) => b.updatedAt - a.updatedAt);
            }
            return found.slice(0, query.take ?? found.length);
          },
        },
      },
    } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any
  );

const row = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  organizationId: 'org-1',
  integrationId: 'int-1',
  releaseId: null,
  deletedAt: null,
  parentPostId: null,
  updatedAt: new Date('2026-12-01T10:00:00Z'),
  ...fields,
});

describe('the post a webhook delivery carries', () => {
  it('is the one updated last when the platform id matches several, as upstream sends it', async () => {
    const repository = repositoryOver([
      row('older', {
        releaseId: '42',
        updatedAt: new Date('2026-11-01T10:00:00Z'),
      }),
      row('newest', {
        releaseId: '42',
        updatedAt: new Date('2026-12-09T10:00:00Z'),
      }),
      row('middle', {
        releaseId: '42',
        updatedAt: new Date('2026-12-01T10:00:00Z'),
      }),
    ]);
    const posts = await repository.getPostByForWebhookId(
      '42',
      'org-1',
      'int-1'
    );
    assert.deepEqual(
      posts.map((p: any) => p.id),
      ['newest']
    );
  });

  it('is found by its own id first', async () => {
    const queries: any[] = [];
    const repository = repositoryOver(
      [row('post-1'), row('other', { releaseId: 'post-1' })],
      queries
    );
    const posts = await repository.getPostByForWebhookId(
      'post-1',
      'org-1',
      'int-1'
    );
    assert.deepEqual(
      posts.map((p: any) => p.id),
      ['post-1']
    );
    assert.equal(queries.length, 1);
  });

  // A platform id is a small per-account integer on several networks
  it("never carries another organization's or another channel's post", async () => {
    const queries: any[] = [];
    const repository = repositoryOver(
      [
        row('theirs', { organizationId: 'org-2', releaseId: '7' }),
        row('other-channel', { integrationId: 'int-2', releaseId: '7' }),
        row('a-comment', { releaseId: '7', parentPostId: 'root' }),
        row('deleted', { releaseId: '7', deletedAt: new Date() }),
      ],
      queries
    );
    assert.deepEqual(
      await repository.getPostByForWebhookId('7', 'org-1', 'int-1'),
      []
    );
    for (const { where } of queries) {
      assert.equal(where.organizationId, 'org-1');
      assert.equal(where.integrationId, 'int-1');
      assert.equal(where.deletedAt, null);
      assert.equal(where.parentPostId, null);
    }
  });
});
