import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';

// As in integration.removed-provider.spec.ts: tsx follows tsconfig's mapping
// of `file-type` and `mime` to their declarations, so the code the service
// imports is pointed at the packages' own entries. On a Node without
// registerHooks the spec is skipped rather than failed.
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

let IntegrationService: any;
let IntegrationRepository: any;
// The repository builds its storage when constructed: keep it the local one.
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (canLoadService) {
    ({ IntegrationService } = await import('./integration.service.ts'));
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

// The sweep that starts a channel's token renewal workflow again where it has
// ended reads the channels through here.
describe(
  'The channels the token renewal sweep starts a workflow for',
  { skip: !canLoadService },
  () => {
    it('are the live ones of the provider, with an expiry, in a workspace that is not deleted', async () => {
      const calls: any[] = [];
      const rows = [{ id: 'ch1', organizationId: 'org-a' }];
      const repository = new IntegrationRepository(
        {
          model: {
            integration: {
              findMany: async (args: unknown) => {
                calls.push(args);
                return rows;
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
      const service = new IntegrationService(repository, {}, {}, {}, {}, {}, {});

      assert.equal(await service.listRefreshWorkflowChannels('renewing'), rows);
      assert.deepEqual(calls, [
        {
          where: {
            providerIdentifier: 'renewing',
            // removed, flagged and between steps have nothing to renew; a
            // disabled channel's token still works, so it is renewed
            deletedAt: null,
            refreshNeeded: false,
            inBetweenSteps: false,
            tokenExpiration: { not: null },
            // the account purge ends a deleted workspace's workflows
            organization: { deletedAt: null },
          },
          // no credentials: starting the workflow takes only these
          select: { id: true, organizationId: true },
        },
      ]);
    });
  }
);
