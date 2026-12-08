import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
// Imported the way the service imports it, so both share one copy of the SDK
import Stripe from 'stripe';

// Receipts and payment reminders go to the Stripe customer's email. It follows
// the workspace owner: after a login swap (as before), after the owner changes
// their own email, and after ownership is transferred. Stripe is faked on the
// SDK's shared prototypes, so no request leaves the machine.

// As in track.routes.spec.ts: tsx follows tsconfig's mapping of `file-type`
// and `mime` to their declarations, so the code the controllers import is
// pointed at the packages' own entries.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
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

const KEYS = [
  'DATABASE_URL',
  'STRIPE_SECRET_KEY',
  'STRIPE_PUBLISHABLE_KEY',
  'FRONTEND_URL',
];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
// The service builds its client from the environment when it is loaded: no
// real key, live or test, is ever in it.
process.env.STRIPE_SECRET_KEY = 'sk_test_unit_never_valid';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_unit_never_valid';

let StripeService: any;
let PaymentService: any;
let SettingsController: any;
let UsersController: any;
let customers: any;
let savedUpdate: unknown;
before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  process.env.FRONTEND_URL = 'https://app.example.com';
  if (!canLoad) {
    return;
  }
  ({ StripeService } = await import(
    '@gitroom/nestjs-libraries/services/stripe.service'
  ));
  ({ PaymentService } = await import(
    '@gitroom/nestjs-libraries/services/payment/payment.service'
  ));
  ({ SettingsController } = await import('./settings.controller.ts'));
  ({ UsersController } = await import('./users.controller.ts'));
  // The SDK keeps its methods on each resource's prototype, shared by every
  // client, so faking them here fakes them for the service's own client too.
  customers = Object.getPrototypeOf(
    new Stripe('sk_test_unit_never_valid').customers
  );
  savedUpdate = customers.update;
});
after(() => {
  if (customers) {
    customers.update = savedUpdate;
  }
  for (const key of KEYS) {
    if (previous[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = previous[key];
    }
  }
});

let updates: [string, unknown][];
let stripeFails: boolean;
beforeEach(() => {
  updates = [];
  stripeFails = false;
  process.env.STRIPE_SECRET_KEY = 'sk_test_unit_never_valid';
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_unit_never_valid';
  if (customers) {
    customers.update = async (id: string, params: unknown) => {
      if (stripeFails) {
        throw new Error('Stripe is down');
      }
      updates.push([id, params]);
      return { id };
    };
  }
});
afterEach(() => {
  if (customers) {
    customers.update = savedUpdate;
  }
});

// What each user is in each workspace, as getOrgsByUserId answers it.
const orgsOf: Record<string, any[]> = {
  owner: [
    { id: 'org-a', paymentId: 'cus_a', users: [{ role: 'SUPERADMIN' }] },
    { id: 'org-b', paymentId: 'cus_b', users: [{ role: 'SUPERADMIN' }] },
    { id: 'org-c', paymentId: 'cus_c', users: [{ role: 'ADMIN' }] },
    // granted by an admin: the paymentId is a user id, not a customer
    { id: 'org-d', paymentId: 'user-1', users: [{ role: 'SUPERADMIN' }] },
  ],
};

const stripeService = () =>
  new StripeService(
    {},
    { getOrgsByUserId: async (id: string) => orgsOf[id] || [] },
    {},
    {},
    {},
    {}
  );

describe('the Stripe customer email', { skip: !canLoad }, () => {
  it('moves to the owner on every workspace they own', async () => {
    await stripeService().syncCustomerEmailsAfterSwitch([
      { id: 'owner', email: 'new@example.com' },
    ]);
    assert.deepEqual(updates, [
      ['cus_a', { email: 'new@example.com' }],
      ['cus_b', { email: 'new@example.com' }],
    ]);
  });

  it('moves on one workspace only when one is named', async () => {
    await stripeService().syncCustomerEmailsAfterSwitch(
      [{ id: 'owner', email: 'new@example.com' }],
      'org-b'
    );
    assert.deepEqual(updates, [['cus_b', { email: 'new@example.com' }]]);
  });

  it('stays where it is with billing off', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    await stripeService().syncCustomerEmailsAfterSwitch([
      { id: 'owner', email: 'new@example.com' },
    ]);
    assert.deepEqual(updates, []);
  });
});

describe('after the owner changes their email', { skip: !canLoad }, () => {
  const confirm = async () => {
    const syncs: unknown[][] = [];
    const controller = new UsersController(
      {},
      {
        syncCustomerEmailsAfterSwitch: async (...args: unknown[]) => {
          syncs.push(args);
        },
      },
      {},
      {},
      {},
      {
        confirmEmailChange: async () => ({ changed: true }),
        getUserById: async (id: string) => ({ id, email: 'new@example.com' }),
      },
      {},
      {}
    );
    const result = await controller.confirmEmailChange(
      { id: 'owner' },
      { token: 't' },
      { cookies: {}, headers: {} }
    );
    return { result, syncs };
  };

  it('moves the billing email of every workspace they own', async () => {
    const { result, syncs } = await confirm();
    assert.deepEqual(result, { changed: true });
    assert.deepEqual(syncs, [[[{ id: 'owner', email: 'new@example.com' }]]]);
  });
});

describe('after ownership is transferred', { skip: !canLoad }, () => {
  const transfer = () =>
    new SettingsController(
      {
        transferOwnership: async () => ({
          transferred: true,
          owner: { id: 'owner', email: 'next.owner@example.com' },
        }),
      },
      {},
      // through the payment providers, as /user/switch and /user/email/confirm
      new PaymentService(
        { getProviders: () => [{ provider: stripeService() }] },
        {}
      )
    ).transferOwnership(
      { id: 'org-b' },
      { id: 'previous-owner' },
      { userId: 'owner', confirm: true }
    );

  it('moves that workspace’s billing email to the new owner', async () => {
    assert.deepEqual(await transfer(), { transferred: true });
    assert.deepEqual(updates, [['cus_b', { email: 'next.owner@example.com' }]]);
  });

  it('is still a transfer when Stripe cannot be reached', async () => {
    stripeFails = true;
    assert.deepEqual(await transfer(), { transferred: true });
  });
});
