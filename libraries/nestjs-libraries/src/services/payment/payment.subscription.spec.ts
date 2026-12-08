import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PaymentService } from './payment.service.ts';

// Two registered providers, one per platform, and a subscription row whose
// provider is whatever the test says.
const serviceFor = (rowProvider: string | null) => {
  const providers = [
    { name: 'stripe', provider: { platform: 'web' } },
    { name: 'revenuecat', provider: { platform: 'mobile' } },
  ];
  return new PaymentService(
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
};
const read = (rowProvider: string | null) =>
  serviceFor(rowProvider).getSubscription('org-1');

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

  it('still opens the payment portal for a plan our team set up', async () => {
    await assert.doesNotReject(serviceFor('manual').assertWebPortal('org-1'));
  });

  it('keeps a plan sold in the app out of the payment portal', async () => {
    await assert.rejects(serviceFor('revenuecat').assertWebPortal('org-1'));
  });

  it('has nothing to say without a subscription', async () => {
    assert.equal(await read(null), null);
  });
});
