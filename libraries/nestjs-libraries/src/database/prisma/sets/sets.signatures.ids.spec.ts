import 'reflect-metadata';
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { SetsRepository } from './sets.repository.ts';
import { SignatureRepository } from '../signatures/signature.repository.ts';

// A set or signature id the organization does not have is a 404, scoped to
// the organization: never a 500, and never a new row made under that id.
// The tables are in memory and answer the way Prisma does, P2025 included.

type Row = Record<string, any> & { id: string; organizationId: string };

const matches = (row: Row, where: Record<string, any>) =>
  Object.entries(where).every(([key, value]) =>
    value && typeof value === 'object' && 'not' in value
      ? row[key] !== value.not
      : row[key] === value
  );

const notFound = () =>
  Object.assign(new Error('No record was found for an update.'), {
    code: 'P2025',
  });

let nextId = 0;
const table = (rows: Row[]) => ({
  rows,
  create: async ({ data }: any) => {
    const row = { id: data.id || `new-${++nextId}`, ...data };
    rows.push(row);
    return row;
  },
  delete: async ({ where }: any) => {
    const index = rows.findIndex((row) => matches(row, where));
    if (index < 0) {
      throw notFound();
    }
    return rows.splice(index, 1)[0];
  },
  deleteMany: async ({ where }: any) => {
    const keep = rows.filter((row) => !matches(row, where));
    const count = rows.length - keep.length;
    rows.splice(0, rows.length, ...keep);
    return { count };
  },
  update: async ({ where, data }: any) => {
    const row = rows.find((r) => matches(r, where));
    if (!row) {
      throw notFound();
    }
    return Object.assign(row, data);
  },
  updateMany: async ({ where, data }: any) => {
    const found = rows.filter((row) => matches(row, where));
    found.forEach((row) => Object.assign(row, data));
    return { count: found.length };
  },
  upsert: async ({ where, create, update }: any) => {
    const row = rows.find((r) => matches(r, where));
    if (row) {
      return Object.assign(row, update);
    }
    const made = { id: create.id || where.id, ...create };
    rows.push(made);
    return made;
  },
});

const isNotFound = (err: unknown) => err instanceof NotFoundException;

describe('sets', () => {
  let sets: ReturnType<typeof table>;
  const repository = () => new SetsRepository({ model: { sets } } as any);

  beforeEach(() => {
    sets = table([
      { id: 'set-own', organizationId: 'org-1', name: 'Own', content: '{}' },
      { id: 'set-other', organizationId: 'org-2', name: 'Theirs', content: '{}' },
    ]);
  });

  it('answers 404 when deleting an id the organization does not have', async () => {
    for (const id of ['set-missing', 'set-other']) {
      await assert.rejects(repository().deleteSet('org-1', id), isNotFound, id);
    }
    assert.equal(sets.rows.length, 2);
  });

  it('deletes its own set', async () => {
    assert.deepEqual(await repository().deleteSet('org-1', 'set-own'), {
      id: 'set-own',
    });
    assert.deepEqual(
      sets.rows.map((row) => row.id),
      ['set-other']
    );
  });

  it('answers 404 when saving under an id it does not have, and makes nothing', async () => {
    for (const id of ['set-missing', 'set-other']) {
      await assert.rejects(
        repository().createSet('org-1', { id, name: 'X', content: '{}' }),
        isNotFound,
        id
      );
    }
    assert.equal(sets.rows.length, 2);
    assert.equal(sets.rows[1].name, 'Theirs');
  });

  it('updates its own set, and makes a new one without an id', async () => {
    assert.deepEqual(
      await repository().createSet('org-1', {
        id: 'set-own',
        name: 'Renamed',
        content: '{"a":1}',
      }),
      { id: 'set-own' }
    );
    assert.equal(sets.rows[0].name, 'Renamed');
    const { id } = await repository().createSet('org-1', {
      name: 'New',
      content: '{}',
    });
    assert.equal(sets.rows.find((row) => row.id === id)?.organizationId, 'org-1');
  });
});

describe('signatures', () => {
  let signatures: ReturnType<typeof table>;
  const repository = () =>
    new SignatureRepository({ model: { signatures } } as any);

  beforeEach(() => {
    signatures = table([
      { id: 'sig-own', organizationId: 'org-1', content: 'A', autoAdd: true, deletedAt: null },
      { id: 'sig-gone', organizationId: 'org-1', content: 'B', autoAdd: false, deletedAt: new Date() },
      { id: 'sig-other', organizationId: 'org-2', content: 'C', autoAdd: false, deletedAt: null },
    ]);
  });

  it('answers 404 when deleting an id it does not have, or one already deleted', async () => {
    for (const id of ['sig-missing', 'sig-other', 'sig-gone']) {
      await assert.rejects(
        repository().deleteSignature('org-1', id),
        isNotFound,
        id
      );
    }
    assert.equal(signatures.rows[2].deletedAt, null);
  });

  it('answers 404 when updating an id it does not have, and makes nothing', async () => {
    for (const id of ['sig-missing', 'sig-other', 'sig-gone']) {
      await assert.rejects(
        repository().createOrUpdateSignature(
          'org-1',
          { content: 'X', autoAdd: false },
          id
        ),
        isNotFound,
        id
      );
    }
    assert.equal(signatures.rows.length, 3);
    assert.equal(signatures.rows[2].content, 'C');
  });

  it('updates its own, and the default moves to it', async () => {
    const { id } = await repository().createOrUpdateSignature('org-1', {
      content: 'New',
      autoAdd: true,
    });
    assert.equal(signatures.rows.find((row) => row.id === id)?.autoAdd, true);
    assert.equal(signatures.rows[0].autoAdd, false);

    assert.deepEqual(
      await repository().createOrUpdateSignature(
        'org-1',
        { content: 'Edited', autoAdd: true },
        'sig-own'
      ),
      { id: 'sig-own' }
    );
    assert.equal(signatures.rows[0].content, 'Edited');
    assert.equal(signatures.rows.find((row) => row.id === id)?.autoAdd, false);
  });

  it('soft-deletes its own', async () => {
    assert.deepEqual(await repository().deleteSignature('org-1', 'sig-own'), {
      id: 'sig-own',
    });
    assert.ok(signatures.rows[0].deletedAt instanceof Date);
  });
});
