import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PostsRepository } from './posts.repository.ts';

// The calendar's keyword search. The stand-in answers findMany the way
// PostgreSQL does for the filters the search sends: `contains` is an ILIKE
// with `\` as its escape character (what Prisma 7.9.1 sends, measured on a
// scratch database), and rows come back in the requested order, paged by
// skip/take. Every `where` it is given is kept.

const escapeRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// PostgreSQL's ILIKE: % is any run, _ is one character, \ escapes the next.
const ilike = (text: string, pattern: string) => {
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '\\') {
      i++;
      re += escapeRe(pattern[i] ?? '');
    } else {
      re += c === '%' ? '[\\s\\S]*' : c === '_' ? '[\\s\\S]' : escapeRe(c);
    }
  }
  return new RegExp(`^${re}$`, 'i').test(text);
};

const matches = (row: any, where: any): boolean => {
  if (where.organizationId !== undefined && row.organizationId !== where.organizationId) {
    return false;
  }
  if (where.deletedAt === null && row.deletedAt !== null) {
    return false;
  }
  if (where.parentPostId === null && row.parentPostId !== null) {
    return false;
  }
  const { gte, lte } = where.publishDate || {};
  if ((gte && row.publishDate < gte) || (lte && row.publishDate > lte)) {
    return false;
  }
  const i = where.integration;
  if (i) {
    if (i.deletedAt === null && row.integration.deletedAt !== null) return false;
    if (i.organizationId !== undefined && row.integration.organizationId !== i.organizationId) return false;
    if (i.customerId !== undefined && row.integration.customerId !== i.customerId) return false;
    if (i.id?.in && !i.id.in.includes(row.integration.id)) return false;
  }
  if (where.OR) {
    return where.OR.some((or: any) =>
      or.content
        ? ilike(row.content, `%${or.content.contains}%`)
        : row.group === or.group && row.integrationId === or.integrationId
    );
  }
  return true;
};

const ordered = (rows: any[]) =>
  rows.slice().sort(
    (a, b) =>
      b.publishDate.getTime() - a.publishDate.getTime() ||
      a.group.localeCompare(b.group) ||
      a.integrationId.localeCompare(b.integrationId) ||
      a.id.localeCompare(b.id)
  );

const repositoryOver = (rows: any[]) => {
  const wheres: any[] = [];
  const selects: any[] = [];
  let rowQueries = 0;
  const repository = new PostsRepository(
    {
      model: {
        post: {
          findMany: async ({ where, select, skip = 0, take }: any) => {
            wheres.push(where);
            selects.push(select);
            const found = ordered(rows.filter((row) => matches(row, where)));
            if (take === undefined) {
              return found;
            }
            rowQueries++;
            return found.slice(skip, skip + take);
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
  return { repository, wheres, selects, rowQueries: () => rowQueries };
};

const channel = (id: string, organizationId = 'org-1', extra: any = {}) => ({
  id,
  organizationId,
  deletedAt: null,
  customerId: null,
  name: `platform-${id}`,
  customName: null,
  providerIdentifier: 'x',
  picture: null,
  ...extra,
});

let n = 0;
const post = (content: string, extra: any = {}) => {
  n++;
  const integration = extra.integration || channel('ch-1');
  return {
    id: `post-${String(n).padStart(5, '0')}`,
    organizationId: integration.organizationId,
    integrationId: integration.id,
    integration,
    group: `group-${String(n).padStart(5, '0')}`,
    parentPostId: null,
    content,
    publishDate: new Date(Date.UTC(2026, 10, 1) - n * 60_000),
    deletedAt: null,
    ...extra,
  };
};

const search = (rows: any[], query: any) => {
  const over = repositoryOver(rows);
  return over.repository
    .searchPosts('org-1', { cursor: 0, ...query })
    .then((result) => ({ ...result, ...over }));
};

const contents = (posts: any[]) => posts.map((p) => p.content);

describe('post search: workspace scoping', () => {
  it("never returns another workspace's post, whatever channel id is asked for", async () => {
    const ours = post('<p>launch day</p>');
    const theirs = post('<p>launch day</p>', {
      integration: channel('ch-other', 'org-2'),
    });

    const all = await search([ours, theirs], { keywords: 'launch' });
    assert.deepEqual(all.posts.map((p: any) => p.id), [ours.id]);

    const asked = await search([ours, theirs], {
      keywords: 'launch',
      integrations: ['ch-other'],
    });
    assert.deepEqual(asked.posts, []);
  });

  it('scopes every query, the roots included, to the workspace', async () => {
    const root = post('<p>launch</p>', {
      integration: channel('ch-1', 'org-1', { customerId: 'cust-1' }),
    });
    const { wheres } = await search([root], {
      keywords: 'launch',
      customer: 'cust-1',
    });
    assert.ok(wheres.length >= 2);
    for (const where of wheres) {
      assert.equal(where.organizationId, 'org-1');
    }
    const rowWhere = wheres[0];
    assert.equal(rowWhere.integration.organizationId, 'org-1');
    assert.equal(rowWhere.integration.customerId, 'cust-1');
    assert.equal(rowWhere.integration.deletedAt, null);
  });

  it('leaves out deleted posts and posts of removed channels', async () => {
    const live = post('<p>launch</p>');
    const deleted = post('<p>launch</p>', { deletedAt: new Date() });
    const removed = post('<p>launch</p>', {
      integration: channel('ch-gone', 'org-1', { deletedAt: new Date() }),
    });
    const { posts } = await search([live, deleted, removed], {
      keywords: 'launch',
    });
    assert.deepEqual(posts.map((p: any) => p.id), [live.id]);
  });
});

describe('post search: results', () => {
  it('returns a thread once, as its first post, when a reply matches', async () => {
    const root = post('<p>the intro</p>', {
      integration: channel('ch-1', 'org-1', { customName: 'Renamed' }),
    });
    const reply = {
      ...post('<p>launch details</p>'),
      group: root.group,
      integrationId: root.integrationId,
      integration: root.integration,
      parentPostId: root.id,
      publishDate: root.publishDate,
    };
    const again = { ...reply, id: `${reply.id}-b`, content: '<p>launch again</p>' };

    const { posts } = await search([root, reply, again], { keywords: 'launch' });
    assert.deepEqual(posts.map((p: any) => p.id), [root.id]);
    // the name a person gave the channel, as the calendar shows it
    assert.equal(posts[0].integration.name, 'Renamed');
  });

  it('asks for the fields a calendar card draws, as getPosts does', async () => {
    const { selects } = await search([post('<p>launch</p>')], {
      keywords: 'launch',
    });
    const roots = selects[selects.length - 1];
    for (const field of ['error', 'settings', 'image', 'state', 'releaseURL', 'tags']) {
      assert.ok(roots[field], field);
    }
    assert.equal(roots.integration.select.customName, true);
  });

  it('pages 20 posts at a time, without repeating one on the next page', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => post(`<p>launch ${i}</p>`));
    const first = await search(rows, { keywords: 'launch' });
    assert.equal(first.posts.length, 20);
    assert.equal(first.hasMore, true);

    const second = await search(rows, { keywords: 'launch', cursor: first.cursor });
    assert.equal(second.posts.length, 5);
    assert.equal(second.hasMore, false);

    const ids = [...first.posts, ...second.posts].map((p: any) => p.id);
    assert.equal(new Set(ids).size, 25);
  });
});

describe('post search: the cost of one request', () => {
  // "p>" is part of the paragraph tag of almost every post, so the database
  // matches them all and the text check drops them all.
  const markupOnly = () =>
    Array.from({ length: 1500 }, (_, i) => post(`<p>post ${i}</p>`));

  it('reads at most 10 batches (1,000 rows), then hands back a cursor', async () => {
    const rows = markupOnly();
    const first = await search(rows, { keywords: 'p>' });
    assert.equal(first.rowQueries(), 10);
    assert.deepEqual(first.posts, []);
    assert.equal(first.hasMore, true);
    assert.equal(first.cursor, 1000);

    // five full batches, and the empty one that says there is no more
    const rest = await search(rows, { keywords: 'p>', cursor: first.cursor });
    assert.equal(rest.rowQueries(), 6);
    assert.equal(rest.hasMore, false);
  });
});

describe('post search: matching the text a post shows', () => {
  it('does not run the words of two paragraphs together', async () => {
    // The link's address carries "endstart", so the database matches the
    // row; the post itself shows "end" and "start" on two lines.
    const row = post(
      '<p>the end</p><p>start <a href="https://example.com/endstart">here</a></p>'
    );
    assert.deepEqual((await search([row], { keywords: 'endstart' })).posts, []);
    assert.equal((await search([row], { keywords: 'start' })).posts.length, 1);
  });

  it('does not run the words on either side of a line break together', async () => {
    const row = post(
      '<p>the end<br>start <a href="https://example.com/endstart">here</a></p>'
    );
    assert.deepEqual((await search([row], { keywords: 'endstart' })).posts, []);
    assert.equal((await search([row], { keywords: 'end' })).posts.length, 1);
  });

  it('drops a match that only hits the markup', async () => {
    const row = post('<p><a href="https://example.com/launch">our page</a></p>');
    assert.deepEqual((await search([row], { keywords: 'launch' })).posts, []);
  });

  it('finds & < > as the editor stores them, and decodes an entity once', async () => {
    const rows = [
      post('<p>Fish &amp; chips</p>'),
      post('<p>if a &lt; b</p>'),
      post('<p>write &amp;nbsp; for a space</p>'),
    ];
    assert.deepEqual(
      contents((await search(rows, { keywords: 'fish & chips' })).posts),
      ['<p>Fish &amp; chips</p>']
    );
    assert.deepEqual(
      contents((await search(rows, { keywords: 'a < b' })).posts),
      ['<p>if a &lt; b</p>']
    );
    // `&amp;nbsp;` shows as the text "&nbsp;", not as a space
    assert.deepEqual(
      contents((await search(rows, { keywords: '&nbsp; for' })).posts),
      ['<p>write &amp;nbsp; for a space</p>']
    );
  });

  it('keeps a long post linear', async () => {
    const row = post(`<p>${'<'.repeat(200_000)}${'<br '.repeat(50_000)} launch</p>`);
    const started = Date.now();
    await search([row], { keywords: 'launch' });
    assert.ok(Date.now() - started < 2000);
  });
});

describe('post search: pattern characters in the keyword', () => {
  // Measured on a scratch database (Prisma 7.9.1, PostgreSQL 17): `contains`
  // is sent as ILIKE '%' || value || '%' with nothing escaped, so a raw "50%"
  // also matched "500", "a_b" matched "axb", and "c\d" found "cd" but not
  // "c\d". The search escapes them itself.
  const rows = () => [
    post('<p>50% off</p>'),
    post('<p>500 off</p>'),
    post('<p>a_b</p>'),
    post('<p>axb</p>'),
    post('<p>c\\d</p>'),
    post('<p>cd</p>'),
  ];

  for (const [keywords, sent, found] of [
    ['50%', '50\\%', '<p>50% off</p>'],
    ['a_b', 'a\\_b', '<p>a_b</p>'],
    ['c\\d', 'c\\\\d', '<p>c\\d</p>'],
  ]) {
    it(`finds only "${keywords}" itself`, async () => {
      const { posts, wheres } = await search(rows(), { keywords });
      assert.equal(wheres[0].OR[0].content.contains, sent);
      assert.deepEqual(contents(posts), [found]);
    });
  }
});
