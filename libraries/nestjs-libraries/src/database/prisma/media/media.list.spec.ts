import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { hasExtension } from '../../../../../helpers/src/utils/has.extension.ts';
import { GetMediaDto } from '../../../dtos/media/get.media.dto.ts';
import { MediaRepository } from './media.repository.ts';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const tool = read('../../../chat/tools/media.list.tool.ts');
const box = read(
  '../../../../../../apps/frontend/src/components/media/media.box.tsx'
);

// The media library's own rules for a file's kind (media.box.tsx): what the
// server filters by has to give the same files, or a filtered page holds
// files the library hides, or misses ones it shows.
const isVideoMedia = (path: string) =>
  hasExtension(path, 'mp4') || /\.webm$/i.test(path);
const libraryShows = (type: string | undefined, path: string) => {
  if (type === 'video') return isVideoMedia(path);
  if (type === 'image') return !isVideoMedia(path);
  if (type === 'image-static') {
    return ['jpg', 'jpeg', 'png'].some((ext) => hasExtension(path, ext));
  }
  return true;
};

// A stand-in that answers count and findMany the way PostgreSQL does for the
// operators the media list sends (ILIKE for `mode: 'insensitive'`).
const test = (value: any, cond: any): boolean => {
  if (cond === null || typeof cond !== 'object') return value === cond;
  const text = String(value ?? '').toLowerCase();
  return Object.entries(cond).every(([op, v]: [string, any]) =>
    op === 'mode'
      ? true
      : op === 'not'
      ? value !== v
      : op === 'contains'
      ? text.includes(String(v).toLowerCase())
      : op === 'endsWith'
      ? text.endsWith(String(v).toLowerCase())
      : op === 'id'
      ? value?.id === v
      : false
  );
};
const matches = (row: any, where: any): boolean =>
  Object.entries(where).every(([field, cond]: [string, any]) =>
    field === 'OR'
      ? cond.some((c: any) => matches(row, c))
      : field === 'AND'
      ? cond.every((c: any) => matches(row, c))
      : field === 'NOT'
      ? (Array.isArray(cond) ? cond : [cond]).every((c: any) => !matches(row, c))
      : test(row[field], cond)
  );

const paths = [
  'https://cdn.example/a.mp4',
  'https://cdn.example/b.MP4',
  'https://cdn.example/c.webm',
  'https://cdn.example/d.png',
  'https://cdn.example/e.JPG',
  'https://cdn.example/f.jpeg',
  'https://cdn.example/g.webp',
  'https://cdn.example/h.gif',
  'https://cdn.example/i.mov',
];
const rows = paths.map((path, index) => ({
  id: `m-${index}`,
  path,
  originalName: path.split('/').pop()!.replace(/^./, 'Holiday-'),
  organizationId: 'org-1',
  organization: { id: 'org-1' },
  deletedAt: null,
  status: 'ready',
  createdAt: new Date(2026, 11, 8, 0, index),
}));

const repositoryOver = (all: any[]) => {
  const wheres: any[] = [];
  const repository = new MediaRepository({
    model: {
      media: {
        count: async ({ where }: any) => {
          wheres.push(where);
          return all.filter((row) => matches(row, where)).length;
        },
        findMany: async ({ where, skip = 0, take }: any) => {
          wheres.push(where);
          return all
            .filter((row) => matches(row, where))
            .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
            .slice(skip, skip + take);
        },
      },
    },
  } as any);
  return { repository, wheres };
};

describe('media library list', () => {
  it('filters by kind on the server with the library’s own rules', async () => {
    for (const type of ['video', 'image', 'image-static'] as const) {
      const { repository } = repositoryOver(rows);
      const { results } = await repository.getMedia('org-1', 1, undefined, type);
      assert.deepEqual(
        results.map((row: any) => row.path).sort(),
        paths.filter((path) => libraryShows(type, path)).sort(),
        type
      );
    }
  });

  it('pages and counts within the kind, not over every file', async () => {
    const many = Array.from({ length: 40 }, (_, index) => ({
      ...rows[index % rows.length],
      id: `n-${index}`,
      // Mostly images, so 18 files of any kind held only a few videos.
      path: `https://cdn.example/${index}.${index % 4 ? 'png' : 'mp4'}`,
      createdAt: new Date(2026, 11, 8, 0, index),
    }));
    const { repository } = repositoryOver(many);
    const first = await repository.getMedia('org-1', 1, undefined, 'video');
    assert.equal(first.pages, 1);
    assert.equal(first.results.length, 10);
    assert.ok(first.results.every((row: any) => isVideoMedia(row.path)));
  });

  it('searches the file name together with the kind', async () => {
    const { repository, wheres } = repositoryOver(rows);
    const { results } = await repository.getMedia(
      'org-1',
      1,
      '  holiday-.j ',
      'image-static'
    );
    assert.deepEqual(
      results.map((row: any) => row.path).sort(),
      ['https://cdn.example/e.JPG', 'https://cdn.example/f.jpeg']
    );
    // The same filter for the page count as for the page.
    assert.equal(wheres.length, 2);
    assert.deepEqual(wheres[0].OR, wheres[1].OR);
    assert.deepEqual(wheres[0].AND, wheres[1].AND);
  });

  // A generated file has no name of its own: the library shows the stored
  // one, and a search for it found nothing.
  it('finds a file by the name the library shows, generated ones included', async () => {
    const generated = {
      ...rows[3],
      id: 'ai-1',
      path: 'https://cdn.example/x7Kq2.png',
      name: 'x7Kq2.png',
      originalName: null,
    };
    // an upload whose stored name happens to match is found by its own name
    const uploaded = { ...rows[4], id: 'up-1', name: 'x7Kq2-copy.jpg' };
    const { repository } = repositoryOver([...rows, generated, uploaded]);
    const { results } = await repository.getMedia('org-1', 1, 'X7KQ2');
    assert.deepEqual(
      results.map((row: any) => row.id),
      ['ai-1']
    );
    // and the box shows that name
    assert.match(box, /const name = media\.originalName \|\| media\.name \|\| media\.path;/);
  });

  it('lists every file when no kind is asked for, as before', async () => {
    const { repository, wheres } = repositoryOver(rows);
    const { results } = await repository.getMedia('org-1', 1);
    assert.equal(results.length, rows.length);
    assert.ok(wheres.every((where) => !('OR' in where) && !('NOT' in where)));
  });
});

describe('GET /media query', () => {
  it('takes a kind the library knows and refuses any other', async () => {
    const ok = plainToInstance(GetMediaDto, {
      page: '2',
      search: 'logo',
      type: 'video',
    });
    assert.deepEqual(await validate(ok), []);
    assert.equal(ok.page, 2);

    for (const type of ['image', 'image-static']) {
      assert.deepEqual(
        await validate(plainToInstance(GetMediaDto, { page: '1', type })),
        []
      );
    }

    const bad = await validate(
      plainToInstance(GetMediaDto, { page: '1', type: 'audio' })
    );
    assert.equal(bad.length, 1);
    assert.equal(bad[0].property, 'type');
  });

  it('takes a search as long as the library field and the MCP tool allow', async () => {
    assert.deepEqual(
      await validate(plainToInstance(GetMediaDto, { search: 'a'.repeat(200) })),
      []
    );
    const tooLong = await validate(
      plainToInstance(GetMediaDto, { search: 'a'.repeat(201) })
    );
    assert.equal(tooLong.length, 1);
    assert.equal(tooLong[0].property, 'search');
    assert.match(tool, /search: z\s*\.string\(\)\s*\.max\(200\)/);
    assert.match(box, /data-pq="media-search"\s+value=\{search\}\s+maxLength=\{200\}/);
  });

  it('keeps the kind optional, so existing callers are unchanged', async () => {
    assert.deepEqual(
      await validate(plainToInstance(GetMediaDto, { page: '3' })),
      []
    );
    assert.deepEqual(await validate(plainToInstance(GetMediaDto, {})), []);
  });
});
