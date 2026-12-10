import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { after, before, describe, it } from 'node:test';

// As in integration.posting-cap.spec.ts: tsx follows tsconfig's mapping of
// `file-type` and `mime` to their declarations, so the code the service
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
const KEYS = ['STORAGE_PROVIDER', 'UPLOAD_DIRECTORY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
before(async () => {
  process.env.STORAGE_PROVIDER = 'local';
  process.env.UPLOAD_DIRECTORY = tmpdir();
  if (canLoadService) {
    ({ IntegrationService } = await import('./integration.service.ts'));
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

// The alert a channel sends the moment its access breaks is a channel status
// email: the 'channel' footer is what makes the members who turned those off
// (sendInfoEmails) skip it.
describe('the alert when a channel loses access', { skip: !canLoadService }, () => {
  it('goes out at once as a channel status email', async () => {
    const calls: any[][] = [];
    await IntegrationService.prototype.informAboutRefreshError.call(
      {
        _integrationManager: { getSocialIntegrationName: () => 'LinkedIn' },
        // the Slack alert of a channel that waits for its person (#514)
        alertChannelWaits: () => undefined,
        _notificationService: {
          inAppNotification: async (...args: any[]) => {
            calls.push(args);
          },
        },
      },
      'org1',
      { id: 'i1', providerIdentifier: 'linkedin', name: 'Acme' },
      ''
    );
    assert.equal(calls.length, 1);
    const [, subject, , sendEmail, digest, type, link, email] = calls[0];
    assert.equal(subject, 'Reconnect your LinkedIn channel');
    assert.equal(sendEmail, true);
    assert.equal(digest, false);
    assert.equal(type, 'info');
    assert.equal(link, '/channels?channel=linkedin&focus=i1');
    assert.equal(email.footer, 'channel');
  });
});
