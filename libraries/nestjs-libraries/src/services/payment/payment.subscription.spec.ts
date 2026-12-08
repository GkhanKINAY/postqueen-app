import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PaymentService } from './payment.service.ts';

// Two registered providers, one per platform, and a subscription row whose
// provider is whatever the test says.
const read = async (rowProvider: string | null) => {
  const providers = [
    { name: 'stripe', provider: { platform: 'web' } },
    { name: 'revenuecat', provider: { platform: 'mobile' } },
  ];
  const service = new PaymentService(
    {
      getProviders: () => providers,
      getProvider: (name: string) => {
        const found = providers.find((p) => p.name === name);
        if (!found) {
          throw new Error(`Payment provider ${name} not found`);
        }
        return found.provider;
      },
    } as any,
    {
      getSubscriptionByOrganizationId: async () =>
        rowProvider ? { id: 'sub-1', provider: rowProvider } : null,
    } as any
  );
  return service.getSubscription('org-1');
};

describe('reading the subscription for Billing', () => {
  it('says which platform sells it', async () => {
    assert.equal((await read('stripe'))?.platform, 'web');
    assert.equal((await read('revenuecat'))?.platform, 'mobile');
  });

  it('says no platform sells a plan our team set up by hand', async () => {
    assert.deepEqual(await read('manual'), {
      id: 'sub-1',
      provider: 'manual',
      platform: null,
    });
  });

  it('has nothing to say without a subscription', async () => {
    assert.equal(await read(null), null);
  });
});
