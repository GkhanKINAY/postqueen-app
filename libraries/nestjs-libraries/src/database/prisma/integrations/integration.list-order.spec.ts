import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';

// As in integration.removed-provider.spec.ts: tsx follows tsconfig's mapping
// of `file-type` and `mime` to their declarations, so the code the repository
// imports is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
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

// What PostgreSQL does with a list of `orderBy` entries: the first that
// tells two rows apart decides. false sorts before true.
const compareBy = (orderBy: Array<Record<string, 'asc' | 'desc'>>) =>
  (a: any, b: any) => {
    for (const entry of orderBy) {
      const [field, direction] = Object.entries(entry)[0];
      const left = a[field];
      const right = b[field];
      if (left === right) continue;
      const order = left < right ? -1 : 1;
      return direction === 'asc' ? order : -order;
    }
    return 0;
  };

const rows = [
  { id: 'c3', providerIdentifier: 'x', name: 'Beta', disabled: false },
  { id: 'a1', providerIdentifier: 'linkedin', name: 'Acme', disabled: true },
  { id: 'b2', providerIdentifier: 'x', name: 'Alpha', disabled: false },
  { id: 'd4', providerIdentifier: 'bluesky', name: 'Alpha', disabled: false },
  { id: 'e5', providerIdentifier: 'x', name: 'Alpha', disabled: false },
];

describe('The workspace channel list', { skip: !canLoad }, () => {
  it('comes back in one order, whatever order the rows are stored in', async () => {
    const calls: any[] = [];
    const repository = new IntegrationRepository(
      {
        model: {
          integration: {
            findMany: async (args: any) => {
              calls.push(args);
              return [];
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
    await repository.getIntegrationsList('org-1');
    assert.equal(calls.length, 1);
    const { where, include, orderBy } = calls[0];
    assert.deepEqual(where, { organizationId: 'org-1', deletedAt: null });
    assert.deepEqual(include, { customer: true });
    // Enabled channels first, as the app lists them, then grouped by network
    // and name, and the id last so that no two rows tie.
    assert.deepEqual(orderBy, [
      { disabled: 'asc' },
      { providerIdentifier: 'asc' },
      { name: 'asc' },
      { id: 'asc' },
    ]);

    const sorted = (input: any[]) =>
      [...input].sort(compareBy(orderBy)).map((row) => row.id);
    const expected = ['d4', 'b2', 'e5', 'c3', 'a1'];
    assert.deepEqual(sorted(rows), expected);
    assert.deepEqual(sorted([...rows].reverse()), expected);
  });
});
