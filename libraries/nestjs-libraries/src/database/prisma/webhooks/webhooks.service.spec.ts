import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { WebhooksService } from './webhooks.service.ts';

// A webhook URL often carries its secret in the path or the query. A member
// sees where it goes; an admin, who can change it, sees all of it. Delivery
// (post.activity) reads it unmasked.

const rows = [
  { id: 'a', url: 'https://hooks.example.com/services/T0/B0/secret' },
  { id: 'b', url: 'https://hooks.example.com/in?token=secret' },
  { id: 'c', url: 'https://user:pass@hooks.example.com:8443/' },
  { id: 'd', url: 'https://hooks.example.com' },
  { id: 'e', url: 'not a url' },
];

const service = () =>
  new WebhooksService({ getWebhooks: async () => rows } as any);

describe('the webhook list', () => {
  it('shows a member the scheme and host only', async () => {
    const urls = (await service().getWebhooks('org-1', true)).map(
      (row: any) => row.url
    );
    assert.deepEqual(urls, [
      'https://hooks.example.com/•••',
      'https://hooks.example.com/•••',
      'https://hooks.example.com:8443',
      'https://hooks.example.com',
      '•••',
    ]);
    assert.ok(!JSON.stringify(urls).includes('secret'));
    assert.ok(!JSON.stringify(urls).includes('pass'));
  });

  it('shows an admin, and delivery, the whole URL', async () => {
    assert.deepEqual(await service().getWebhooks('org-1'), rows);
    assert.deepEqual(await service().getWebhooks('org-1', false), rows);
  });
});
