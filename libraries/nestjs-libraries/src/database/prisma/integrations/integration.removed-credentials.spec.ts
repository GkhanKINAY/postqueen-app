import 'reflect-metadata';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import * as nodeModule from 'node:module';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { after, before, beforeEach, describe, it } from 'node:test';

// The credentials a channel removed before deleteChannel hashed them still
// holds, hashed as deleteChannel hashes them, and only while it is still
// removed (scripts/hash-removed-channel-tokens.cjs).

// As in integration.removed-provider.spec.ts: `file-type` and `mime` pointed
// at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../../node_modules/mime/dist/src/index.js',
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

let IntegrationRepository: any;
// The repository builds its storage when constructed: keep it the local one.
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (canLoad) {
    ({ IntegrationRepository } = await import('./integration.repository.ts'));
  }
});
after(() => {
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

const md5 = (value: string) => createHash('md5').update(value).digest('hex');

type Row = {
  id: string;
  organizationId: string;
  deletedAt: Date | null;
  token: string;
  refreshToken: string | null;
  customInstanceDetails: string | null;
};
let rows: Row[];
// Runs once the repository has read the row, before it writes.
let afterRead: (() => void) | undefined;

// The integration model over `rows`, answering the filters this path sends.
const matches = (row: Row, where: any) =>
  row.id === where.id &&
  row.organizationId === where.organizationId &&
  (where.deletedAt?.not === null ? row.deletedAt !== null : true);

const repository = () =>
  new IntegrationRepository(
    {
      model: {
        integration: {
          findFirst: async ({ where }: any) => {
            const row = rows.find((r) => matches(r, where));
            const read = row ? { ...row } : null;
            afterRead?.();
            return read;
          },
          updateMany: async ({ where, data }: any) => {
            const hit = rows.filter((r) => matches(r, where));
            hit.forEach((r) => Object.assign(r, data));
            return { count: hit.length };
          },
        },
      },
    },
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {},
    {}
  );

// What a reconnect writes: the row back, with fresh credentials.
const reconnect = () =>
  Object.assign(rows[0], {
    deletedAt: null,
    token: 'fresh-token',
    refreshToken: 'fresh-refresh',
  });

beforeEach(() => {
  afterRead = undefined;
  rows = [
    {
      id: 'ch-1',
      organizationId: 'org-1',
      deletedAt: new Date('2026-09-17'),
      token: 'live-token',
      refreshToken: 'live-refresh',
      customInstanceDetails: '{"key":"secret"}',
    },
  ];
});

describe('a removed channel that still holds credentials', { skip: !canLoad }, () => {
  it('has them hashed as deleteChannel hashes them', async () => {
    assert.equal(
      await repository().hashRemovedChannelCredentials('org-1', 'ch-1'),
      true
    );
    assert.equal(rows[0].token, md5('live-token'));
    assert.equal(rows[0].refreshToken, md5('live-refresh'));
    assert.equal(rows[0].customInstanceDetails, md5('{"key":"secret"}'));
    assert.deepEqual(rows[0].deletedAt, new Date('2026-09-17'));
  });

  it('is left alone when it was reconnected after the list was read', async () => {
    reconnect();
    assert.equal(
      await repository().hashRemovedChannelCredentials('org-1', 'ch-1'),
      false
    );
    assert.equal(rows[0].token, 'fresh-token');
    assert.equal(rows[0].refreshToken, 'fresh-refresh');
  });

  it('is left alone when it was reconnected while it was being hashed', async () => {
    afterRead = reconnect;
    assert.equal(
      await repository().hashRemovedChannelCredentials('org-1', 'ch-1'),
      false
    );
    assert.equal(rows[0].token, 'fresh-token');
    assert.equal(rows[0].deletedAt, null);
  });

  it('is not touched under another workspace', async () => {
    assert.equal(
      await repository().hashRemovedChannelCredentials('org-2', 'ch-1'),
      false
    );
    assert.equal(rows[0].token, 'live-token');
  });

  it('goes through this path from the maintenance script, never deleteChannel', () => {
    const script = readFileSync(
      fileURLToPath(
        new URL(
          '../../../../../../scripts/hash-removed-channel-tokens.cjs',
          import.meta.url
        )
      ),
      'utf8'
    );
    assert.match(script, /repository\.hashRemovedChannelCredentials\(/);
    assert.doesNotMatch(script, /repository\.deleteChannel\(/);
  });
});
