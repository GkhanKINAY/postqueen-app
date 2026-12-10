import 'reflect-metadata';
import assert from 'node:assert/strict';
import {
  after,
  afterEach,
  before,
  beforeEach,
  describe,
  it,
  mock,
  type TestContext,
} from 'node:test';
import Stripe from 'stripe';
import { Logger } from '@nestjs/common';
import type { StripeService as StripeServiceType } from './stripe.service.ts';
import type { SubscriptionService as SubscriptionServiceType } from '../database/prisma/subscriptions/subscription.service.ts';
import {
  planCredits as planCreditsOn,
  pricing,
} from '../database/prisma/subscriptions/pricing.ts';
import { TrackEnum } from '../user/track.enum.ts';

// A subscription without a `credit_pricing` stamp was sold before v2: every
// ledger test below is on that list unless it stamps another.
const planCredits = (tier: string, period: 'MONTHLY' | 'YEARLY') =>
  planCreditsOn('legacy', tier, period);

// Every Stripe call below is faked, and the resources no test uses throw. The
// service builds its client from the environment when it is loaded, so the
// key is replaced first, whatever the environment holds: no real key, live or
// test, is ever in the client. That is also what turns billing on for the
// checks that ask (`isBillingEnabled`).
process.env.STRIPE_SECRET_KEY = 'sk_test_unit_never_valid';
process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_unit_never_valid';
// The backend and the orchestrator pin it (see their main.ts); months are
// counted in it.
process.env.TZ = 'UTC';
// What a subscription sold before v2 gets is tested as it stands before the
// day everyone moves to today's list (`oneTariffFrom`), whatever today's date
// is when this runs. The switch itself is tested where it is moved on purpose.
process.env.ONE_TARIFF_FROM = '2999-01-01T00:00:00Z';
let StripeService: typeof StripeServiceType;
let SubscriptionService: typeof SubscriptionServiceType;
before(async () => {
  ({ StripeService } = await import('./stripe.service.ts'));
  ({ SubscriptionService } = await import(
    '../database/prisma/subscriptions/subscription.service.ts'
  ));
});

// The SDK keeps its methods on each resource's prototype, shared by every
// client, so faking them here fakes them for the service's own client too.
const probe = new Stripe('sk_test_unit_never_valid');
const fake = (resource: object, methods: Record<string, unknown>) =>
  Object.assign(Object.getPrototypeOf(resource), methods);

type Sub = Partial<Stripe.Subscription> & { id: string; created: number };

let subs: Sub[];
let calls: { method: string; args: unknown[] }[];
let invoices: Partial<Stripe.Invoice>[];
// The paid invoices a subscription lists, for the Meta pixel's first-charge check.
let subscriptionInvoices: Partial<Stripe.Invoice>[];
let prices: Partial<Stripe.Price>[];

const record =
  (method: string, answer: (...args: any[]) => unknown) =>
  async (...args: any[]) => {
    calls.push({ method, args });
    return answer(...args);
  };
const called = (method: string) =>
  calls.filter((c) => c.method === method).map((c) => c.args);

const proPrice = {
  id: 'price_pro_month',
  product: { name: 'PRO' },
  recurring: { interval: 'month' },
} as unknown as Stripe.Price;
const growthYear = {
  id: 'price_growth_year',
  product: { name: 'GROWTH' },
  recurring: { interval: 'year' },
} as unknown as Stripe.Price;

const sub = (id: string, created: number, extra: Partial<Sub> = {}): Sub => ({
  id,
  created,
  status: 'active',
  customer: 'cus_1',
  metadata: { uniqueId: `u-${id}` },
  items: { data: [{ price: proPrice }] } as any,
  cancel_at: null,
  cancel_at_period_end: false,
  schedule: null,
  latest_invoice: { status: 'paid' } as any,
  ...extra,
});

fake(probe.subscriptions, {
  list: record('subscriptions.list', ({ customer, status }) => ({
    data: subs
      .filter(
        (s) =>
          s.customer === customer &&
          (!status || status === 'all' || s.status === status),
      )
      .sort((a, b) => b.created - a.created),
  })),
  retrieve: record('subscriptions.retrieve', (id) =>
    subs.find((s) => s.id === id),
  ),
  cancel: record('subscriptions.cancel', (id) => {
    const found = subs.find((s) => s.id === id)!;
    found.status = 'canceled';
    return found;
  }),
  update: record('subscriptions.update', (id, body) => {
    const found = subs.find((s) => s.id === id)!;
    found.cancel_at_period_end = body.cancel_at_period_end;
    found.cancel_at = body.cancel_at_period_end
      ? 1_000_000 + found.created
      : null;
    return found;
  }),
});
fake(probe.subscriptionSchedules, {
  release: record('subscriptionSchedules.release', () => ({})),
});
fake(probe.invoices, {
  // An invoice a test gives no status matches any status asked for.
  list: record('invoices.list', ({ customer, subscription, status }) => ({
    data: subscription
      ? subscriptionInvoices
      : invoices.filter(
          (i) =>
            i.customer === customer &&
            (!status || !i.status || i.status === status),
        ),
  })),
  voidInvoice: record('invoices.voidInvoice', (id) => {
    const found = invoices.find((i) => i.id === id)!;
    found.status = 'void';
    return found;
  }),
});
fake(probe.subscriptions, {
  search: record('subscriptions.search', ({ query }) => ({
    data: subs.filter((s) => query.includes(`'${s.metadata?.uniqueId}'`)),
  })),
});
fake(probe.prices, {
  retrieve: record('prices.retrieve', (id) =>
    prices.find((price) => price.id === id),
  ),
});
const refuse = () => {
  throw new Error('This test reached a Stripe call it did not fake');
};
for (const resource of [
  probe.customers,
  probe.products,
  probe.checkout.sessions,
  probe.paymentMethods,
  probe.charges,
]) {
  fake(resource, {
    create: refuse,
    list: refuse,
    retrieve: refuse,
    update: refuse,
  });
}

let localSub: Record<string, unknown> | null;
// The organization's own Subscription row, which `subscribe` reads to tell a
// plan change from a first checkout.
let localPlan: Record<string, unknown> | null;
let failCancelAt: boolean;
// The organization's Stripe customer, moved by `updateCustomerId`.
let orgCustomer: string;
const orgOn = (customer: string) =>
  customer === orgCustomer ? { id: 'org1' } : null;
const subscriptionService = {
  createOrUpdateSubscription: record('createOrUpdateSubscription', () => ({})),
  deleteSubscription: record('deleteSubscription', () => ({ count: 1 })),
  revokeLocalSubscription: record('revokeLocalSubscription', () => ({})),
  updateCancelAt: record('updateCancelAt', () => {
    if (failCancelAt) {
      throw new Error('database is down');
    }
    return { count: 1 };
  }),
  getSubscriptionByOrganizationId: async () => localSub,
  getSubscription: async () => localPlan,
  checkSubscription: async () => null,
  getOrganizationByCustomerId: async (customer: string) => orgOn(customer),
  updateCustomerId: record('updateCustomerId', (_org, customer) => {
    orgCustomer = customer;
  }),
};
const organizationService = {
  getOrgById: async () => ({
    id: 'org1',
    paymentId: orgCustomer,
    isTrailing: false,
  }),
  getOrgByCustomerId: async (customer: string) => orgOn(customer),
  withdrawTrial: record('withdrawTrial', () => ({})),
};

// `track` is the TrackService, asked only by what the ads pixels need
const service = (track: object = {}) =>
  new StripeService(
    subscriptionService as any,
    organizationService as any,
    { getUserById: async () => ({ email: 'a@b.co' }) } as any,
    track as any,
    { inAppNotification: record('inAppNotification', () => ({})) } as any,
    { announce: async () => false } as any,
  );

const created = (id: string) =>
  ({
    id: `evt_${id}`,
    type: 'customer.subscription.created',
    data: { object: { id, customer: 'cus_1' } },
  }) as unknown as Stripe.CustomerSubscriptionCreatedEvent;

const deleted = (id: string) =>
  ({
    id: `evt_del_${id}`,
    type: 'customer.subscription.deleted',
    data: { object: { id, customer: 'cus_1', cancellation_details: {} } },
  }) as unknown as Stripe.CustomerSubscriptionDeletedEvent;

// `customer.subscription.updated` as Stripe sends it when a status changes:
// the status before is in `previous_attributes`.
const updated = (id: string, previous: Partial<Stripe.Subscription>) =>
  ({
    id: `evt_upd_${id}`,
    type: 'customer.subscription.updated',
    data: { object: { id, customer: 'cus_1' }, previous_attributes: previous },
  }) as unknown as Stripe.CustomerSubscriptionUpdatedEvent;

beforeEach(() => {
  subs = [];
  calls = [];
  invoices = [];
  subscriptionInvoices = [];
  prices = [];
  localSub = { isLifetime: false };
  localPlan = null;
  failCancelAt = false;
  orgCustomer = 'cus_1';
});

describe('a second subscription on one customer', () => {
  it('is cancelled when it is created, and nothing is granted', async () => {
    subs = [sub('sub_old', 100), sub('sub_new', 200)];
    const result = await service().createSubscription(created('sub_new'));

    assert.deepEqual(result, {
      ok: true,
      granted: false,
      reason: 'duplicate subscription',
    });
    assert.deepEqual(called('subscriptions.cancel'), [
      [
        'sub_new',
        { cancellation_details: { comment: 'duplicate-subscription' } },
      ],
    ]);
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('is cancelled when a second first checkout made a second customer', async () => {
    subs = [
      sub('sub_old', 100),
      sub('sub_new', 200, {
        customer: 'cus_2',
        metadata: { uniqueId: 'u-sub_new', organizationId: 'org1' },
      }),
    ];
    const result = await service().createSubscription({
      ...created('sub_new'),
      data: { object: { id: 'sub_new', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    assert.equal(
      (result as { reason: string }).reason,
      'duplicate subscription',
    );
    assert.equal(called('subscriptions.cancel')[0][0], 'sub_new');
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('cancels the newer one there when this one, on a second customer, is older', async () => {
    subs = [
      sub('sub_first_seen', 200),
      sub('sub_older', 100, {
        customer: 'cus_2',
        metadata: { uniqueId: 'u-sub_older', organizationId: 'org1' },
      }),
    ];
    const result = await service().createSubscription({
      ...created('sub_older'),
      data: { object: { id: 'sub_older', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    assert.equal(called('subscriptions.cancel')[0][0], 'sub_first_seen');
    assert.notEqual(
      (result as { reason?: string }).reason,
      'duplicate subscription',
    );
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });

  it('moves the organization before cancelling, so the deleted event cannot drop the plan', async () => {
    subs = [
      sub('sub_first_seen', 200),
      sub('sub_older', 100, {
        customer: 'cus_2',
        metadata: { uniqueId: 'u-sub_older', organizationId: 'org1' },
      }),
    ];
    await service().createSubscription({
      ...created('sub_older'),
      data: { object: { id: 'sub_older', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    const order = calls.map((c) => c.method);
    assert.ok(
      order.indexOf('updateCustomerId') < order.indexOf('subscriptions.cancel'),
    );
    assert.equal(orgCustomer, 'cus_2');

    // The cancelled one's `deleted`, keyed by its customer, which no
    // organization holds any more.
    calls = [];
    await service().deleteSubscription(deleted('sub_first_seen'));
    assert.deepEqual(called('deleteSubscription'), [['cus_1', 'stripe']]);
    assert.equal(orgOn('cus_1'), null);
  });

  it('leaves the newer trial alone when the older trial is refused for its card', async () => {
    localSub = null;
    subs = [
      sub('sub_trial_granted', 200, { status: 'trialing' }),
      sub('sub_trial', 100, {
        customer: 'cus_2',
        status: 'trialing',
        default_payment_method: 'pm_prepaid',
        metadata: { uniqueId: 'u-sub_trial', organizationId: 'org1' },
      }),
    ];
    const methods = Object.getPrototypeOf(probe.paymentMethods);
    const original = methods.retrieve;
    methods.retrieve = async () => ({ card: { funding: 'prepaid' } });
    try {
      const result = await service().createSubscription({
        ...created('sub_trial'),
        data: { object: { id: 'sub_trial', customer: 'cus_2' } },
      } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

      assert.equal((result as { reason: string }).reason, 'trial card refused');
    } finally {
      methods.retrieve = original;
    }
    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_trial'],
    );
    assert.equal(called('updateCustomerId').length, 0);
    assert.equal(orgCustomer, 'cus_1');
  });

  it('leaves the paying one alone when the older one is still incomplete', async () => {
    subs = [
      sub('sub_paying', 200),
      sub('sub_waiting', 100, {
        customer: 'cus_2',
        status: 'incomplete',
        metadata: { uniqueId: 'u-sub_waiting', organizationId: 'org1' },
      }),
    ];
    const result = await service().createSubscription({
      ...created('sub_waiting'),
      data: { object: { id: 'sub_waiting', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    // The checkout that never paid is the one that goes.
    assert.equal(
      (result as { reason: string }).reason,
      'duplicate subscription',
    );
    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_waiting'],
    );
    assert.equal(called('updateCustomerId').length, 0);
  });

  it('leaves the paying one alone when a late retry finds the older one cancelled', async () => {
    subs = [
      sub('sub_paying', 200),
      sub('sub_gone', 100, {
        customer: 'cus_2',
        status: 'canceled',
        metadata: { uniqueId: 'u-sub_gone', organizationId: 'org1' },
      }),
    ];
    await service().createSubscription({
      ...created('sub_gone'),
      data: { object: { id: 'sub_gone', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('reports a cancelled duplicate on a second customer as done', async () => {
    subs = [
      sub('sub_old', 100),
      sub('sub_new', 200, {
        customer: 'cus_2',
        status: 'canceled',
        canceled_at: 300,
        cancellation_details: { comment: 'duplicate-subscription' } as any,
        metadata: { uniqueId: 'u-sub_new', organizationId: 'org1' },
      }),
    ];
    assert.equal(await service().checkSubscription('org1', 'u-sub_new'), 2);
  });

  it('is not cancelled twice when the event is retried', async () => {
    subs = [sub('sub_old', 100), sub('sub_new', 200, { status: 'canceled' })];
    const result = await service().createSubscription(created('sub_new'));

    assert.equal(
      (result as { reason: string }).reason,
      'duplicate subscription',
    );
    assert.equal(called('subscriptions.cancel').length, 0);
  });

  it('keeps the older one, even when its event comes last', async () => {
    subs = [sub('sub_old', 100), sub('sub_new', 200)];
    await service().createSubscription(created('sub_old'));

    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_new'],
    );
    assert.equal(called('createOrUpdateSubscription')[0][5], 'PRO');
  });

  it('does not count an incomplete checkout as the older one', async () => {
    subs = [
      sub('sub_abandoned', 100, { status: 'incomplete' }),
      sub('sub_new', 200),
    ];
    await service().createSubscription(created('sub_new'));

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });

  it('still answers 2xx when the cancel itself fails', async () => {
    subs = [sub('sub_old', 100), sub('sub_new', 200)];
    const original = Object.getPrototypeOf(probe.subscriptions).cancel;
    Object.getPrototypeOf(probe.subscriptions).cancel = async () => {
      throw new Error('Stripe is down');
    };
    try {
      const result = await service().createSubscription(created('sub_new'));
      assert.equal(
        (result as { reason: string }).reason,
        'duplicate subscription',
      );
      assert.equal(called('createOrUpdateSubscription').length, 0);
    } finally {
      Object.getPrototypeOf(probe.subscriptions).cancel = original;
    }
  });

  it('reports the checkout of a cancelled duplicate as done', async () => {
    subs = [
      sub('sub_old', 100),
      sub('sub_new', 200, {
        status: 'canceled',
        canceled_at: 300,
        cancellation_details: { comment: 'duplicate-subscription' } as any,
      }),
    ];
    assert.equal(await service().checkSubscription('org1', 'u-sub_new'), 2);
  });
});

describe('the $1 card check before a trial', () => {
  const methods = Object.getPrototypeOf(probe.paymentMethods);
  const intents = Object.getPrototypeOf(probe.paymentIntents);
  const saved = {
    retrieve: methods.retrieve,
    create: intents.create,
    cancel: intents.cancel,
  };
  let hold: () => unknown;
  let notified: string[];
  before(() => {
    methods.retrieve = async () => ({
      card: { fingerprint: 'fp_1', funding: 'debit' },
    });
    intents.create = record('paymentIntents.create', () => hold());
    intents.cancel = record('paymentIntents.cancel', (id) => ({ id }));
  });
  after(() => {
    Object.assign(methods, { retrieve: saved.retrieve });
    Object.assign(intents, { create: saved.create, cancel: saved.cancel });
  });
  beforeEach(() => {
    localSub = null;
    notified = [];
    subs = [
      sub('sub_trial', 100, {
        status: 'trialing',
        currency: 'eur',
        default_payment_method: 'pm_1',
      }),
    ];
  });
  const trialService = () =>
    new StripeService(
      {
        ...subscriptionService,
        getCode: async () => null,
        createUsedCode: async () => ({}),
      } as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (_org: string, _subject: string, message: string) => {
          notified.push(message);
        },
      } as any,
      { announce: async () => false } as any,
    );
  const start = () => trialService().createSubscription(created('sub_trial'));
  const cardError = (code: string, declineCode?: string) =>
    new Stripe.errors.StripeCardError({
      type: 'card_error',
      message: 'test',
      code,
      decline_code: declineCode,
    });

  it('holds $1 in the subscription currency, releases it, and starts the trial', async () => {
    hold = () => ({ id: 'pi_hold', status: 'requires_capture' });
    const result = await start();

    const [[body, options]] = called('paymentIntents.create');
    assert.deepEqual(
      {
        amount: body.amount,
        currency: body.currency,
        payment_method: body.payment_method,
        off_session: body.off_session,
        confirm: body.confirm,
        capture_method: body.capture_method,
      },
      {
        amount: 100,
        currency: 'eur',
        payment_method: 'pm_1',
        off_session: true,
        confirm: true,
        capture_method: 'manual',
      },
    );
    assert.deepEqual(options, { idempotencyKey: 'trial-card-check:sub_trial' });
    assert.deepEqual(called('paymentIntents.cancel'), [['pi_hold']]);
    assert.notEqual((result as { reason?: string }).reason, 'trial card refused');
    assert.equal(called('createOrUpdateSubscription').length, 1);
    assert.equal(called('subscriptions.cancel').length, 0);
  });

  it('tells the ads pixels the trial started once its card check passed, and not before', async () => {
    const told: unknown[][] = [];
    const watched = () => {
      const svc = trialService() as any;
      svc.trackCheckout = async (...args: unknown[]) => {
        told.push(args);
      };
      return svc;
    };
    hold = () => ({ id: 'pi_hold', status: 'requires_capture' });
    await watched().createSubscription(created('sub_trial'));
    assert.equal(told.length, 1);
    assert.equal(told[0][0], TrackEnum.StartTrial);
    assert.equal((told[0][1] as any).trial.id, 'sub_trial');

    hold = () => {
      throw cardError('card_declined', 'insufficient_funds');
    };
    subs[0].status = 'trialing';
    await watched().createSubscription(created('sub_trial'));
    assert.equal(told.length, 1);
  });

  it('cancels a trial whose bank declines the hold, and keeps the trial for another card', async () => {
    hold = () => {
      throw cardError('card_declined', 'insufficient_funds');
    };
    const result = await start();

    assert.equal((result as { reason: string }).reason, 'trial card refused');
    assert.deepEqual(called('subscriptions.cancel'), [
      ['sub_trial', { cancellation_details: { comment: 'trial-card-declined' } }],
    ]);
    assert.equal(called('withdrawTrial').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 0);
    assert.equal(notified.length, 1);
    assert.ok(notified[0].includes('another card'));
  });

  it('lets the trial start when the bank asks the customer to confirm', async () => {
    hold = () => {
      throw cardError('authentication_required', 'authentication_required');
    };
    await start();

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });

  it('lets the trial start when Stripe cannot answer', async () => {
    hold = () => {
      throw new Stripe.errors.StripeAPIError({ message: 'Stripe is down' });
    };
    await start();

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });

  it('lets the trial start on a soft decline asking for the customer or for a retry', async () => {
    for (const [code, declineCode] of [
      ['card_declined', 'authentication_required'],
      ['card_declined', 'try_again_later'],
      ['processing_error', undefined],
    ] as const) {
      calls = [];
      hold = () => {
        throw cardError(code, declineCode);
      };
      await start();

      assert.equal(called('subscriptions.cancel').length, 0, code);
      assert.equal(called('createOrUpdateSubscription').length, 1, code);
    }
  });

  it('fails the webhook while the other event of the pair still waits on the bank', async () => {
    hold = () => {
      throw new Stripe.errors.StripeIdempotencyError({
        message: 'in use',
        code: 'idempotency_key_in_use',
      });
    };
    await assert.rejects(start());

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('does not check the card of a plan already granted', async () => {
    localSub = { isLifetime: false };
    hold = () => ({ id: 'pi_hold', status: 'requires_capture' });
    await start();

    assert.equal(called('paymentIntents.create').length, 0);
  });

  it('tells the checkout to try again, and the deleted event leaves the account alone', async () => {
    subs = [
      sub('sub_trial', 100, {
        status: 'canceled',
        canceled_at: 300,
        cancellation_details: { comment: 'trial-card-declined' } as any,
      }),
    ];
    assert.equal(await trialService().checkSubscription('org1', 'u-sub_trial'), 1);

    const result = await trialService().deleteSubscription({
      ...deleted('sub_trial'),
      data: {
        object: {
          id: 'sub_trial',
          customer: 'cus_1',
          cancellation_details: { comment: 'trial-card-declined' },
        },
      },
    } as unknown as Stripe.CustomerSubscriptionDeletedEvent);
    assert.equal((result as { reason?: string }).reason, 'trial card refused');
    assert.equal(called('deleteSubscription').length, 0);
  });
});

describe('a $1 card check left held', () => {
  const intents = Object.getPrototypeOf(probe.paymentIntents);
  const saved = { list: intents.list, cancel: intents.cancel };
  let listed: Partial<Stripe.PaymentIntent>[];
  before(() => {
    // Not `record`: Stripe's list is read with `for await`, so it answers
    // with an iterable at once rather than a promise.
    intents.list = (...args: unknown[]) => {
      calls.push({ method: 'paymentIntents.list', args });
      return {
        async *[Symbol.asyncIterator]() {
          yield* listed;
        },
      };
    };
    intents.cancel = record('paymentIntents.cancel', (id) => ({ id }));
  });
  after(() => {
    Object.assign(intents, saved);
  });

  it('is released by the nightly pass, and nothing else is touched', async () => {
    const check = { capture_method: 'manual', amount: 100 } as const;
    listed = [
      { id: 'pi_held', status: 'requires_capture', ...check, metadata: { trial_card_check: 'sub_1' } },
      { id: 'pi_released', status: 'canceled', ...check, metadata: { trial_card_check: 'sub_2' } },
      { id: 'pi_other_hold', status: 'requires_capture', ...check, metadata: {} },
      // Not a $1 check, whatever its metadata says.
      { id: 'pi_big_hold', status: 'requires_capture', capture_method: 'manual', amount: 9900, metadata: { trial_card_check: 'sub_3' } },
      { id: 'pi_paid', status: 'succeeded', metadata: {} },
    ];
    assert.equal(await service().releaseTrialCardHolds(), 1);
    assert.deepEqual(called('paymentIntents.cancel'), [['pi_held']]);
    // Old enough to have missed its own release, young enough to still hold.
    const [[{ created }]] = called('paymentIntents.list') as any;
    assert.equal(created.lte - created.gte, 8 * 24 * 60 * 60);
    assert.ok(created.lte <= Date.now() / 1000 - 10 * 60);
  });

  it('goes on past a check it cannot release, and never throws', async (t) => {
    const warn = t.mock.method(Logger, 'warn', () => undefined);
    intents.cancel = record('paymentIntents.cancel', (id) => {
      if (id === 'pi_gone') {
        throw Object.assign(new Error('already released'), {
          code: 'payment_intent_unexpected_state',
        });
      }
      if (id === 'pi_down') {
        throw new Error('stripe down');
      }
      return { id };
    });
    const check = { status: 'requires_capture', capture_method: 'manual', amount: 100 } as const;
    listed = [
      { id: 'pi_gone', ...check, metadata: { trial_card_check: 'sub_1' } },
      { id: 'pi_down', ...check, metadata: { trial_card_check: 'sub_2' } },
      { id: 'pi_held', ...check, metadata: { trial_card_check: 'sub_3' } },
    ];
    assert.equal(await service().releaseTrialCardHolds(), 1);
    assert.deepEqual(called('paymentIntents.cancel'), [['pi_gone'], ['pi_down'], ['pi_held']]);
    // Only the real failure is logged.
    const lines = warn.mock.calls.map((c) => String(c.arguments[0]));
    assert.equal(lines.filter((line) => line.includes('not released')).length, 1);
    assert.ok(lines.some((line) => line.includes('pi_down')));
    intents.cancel = record('paymentIntents.cancel', (id) => ({ id }));
  });
});

describe('a paid subscription next to a trial', () => {
  it('replaces an older trial on the same customer', async () => {
    subs = [
      sub('sub_trial', 100, { status: 'trialing' }),
      sub('sub_paid', 200),
    ];
    const result = await service().createSubscription(created('sub_paid'));

    assert.notEqual(
      (result as { reason?: string }).reason,
      'duplicate subscription',
    );
    assert.deepEqual(called('subscriptions.cancel'), [
      [
        'sub_trial',
        { cancellation_details: { comment: 'duplicate-subscription' } },
      ],
    ]);
    assert.equal(called('createOrUpdateSubscription')[0][5], 'PRO');
  });

  it('replaces an older trial on another customer, moving the organization first', async () => {
    subs = [
      sub('sub_trial', 100, { status: 'trialing' }),
      sub('sub_paid', 200, {
        customer: 'cus_2',
        metadata: { uniqueId: 'u-sub_paid', organizationId: 'org1' },
      }),
    ];
    await service().createSubscription({
      ...created('sub_paid'),
      data: { object: { id: 'sub_paid', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    const order = calls.map((c) => c.method);
    assert.ok(
      order.indexOf('updateCustomerId') < order.indexOf('subscriptions.cancel'),
    );
    assert.equal(called('subscriptions.cancel')[0][0], 'sub_trial');
    assert.equal(orgCustomer, 'cus_2');
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });

  it('is kept when a newer trial arrives, and the trial is cancelled', async () => {
    subs = [
      sub('sub_paid', 100),
      sub('sub_trial', 200, { status: 'trialing' }),
    ];
    const result = await service().createSubscription(created('sub_trial'));

    assert.equal(
      (result as { reason: string }).reason,
      'duplicate subscription',
    );
    assert.equal(called('subscriptions.cancel')[0][0], 'sub_trial');
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('is kept when a trial was granted first, even on another customer', async () => {
    subs = [
      sub('sub_paid', 100),
      sub('sub_trial', 50, {
        customer: 'cus_2',
        status: 'trialing',
        metadata: { uniqueId: 'u-sub_trial', organizationId: 'org1' },
      }),
    ];
    const result = await service().createSubscription({
      ...created('sub_trial'),
      data: { object: { id: 'sub_trial', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);

    assert.equal(
      (result as { reason: string }).reason,
      'duplicate subscription',
    );
    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_trial'],
    );
    assert.equal(orgCustomer, 'cus_1');
  });
});

describe('a subscription that becomes entitling next to another', () => {
  // A checkout paid by a bank method, started before the customer paid a
  // cancelled subscription's renewal late, and settled after that payment
  // had resubscribed them.
  const checkoutAndLatePayment = () => [
    sub('sub_checkout', 100),
    sub('sub_late', 200, {
      metadata: { uniqueId: 'u-sub_late', late_payment_invoice: 'in_late' },
    }),
  ];

  it('keeps the older checkout when it settles, and cancels the newer re-subscription', async (t) => {
    const errors = t.mock.method(Logger, 'error', () => undefined);
    subs = checkoutAndLatePayment();
    await service().updateSubscription(
      updated('sub_checkout', { status: 'incomplete' }),
    );

    assert.deepEqual(called('subscriptions.cancel'), [
      [
        'sub_late',
        { cancellation_details: { comment: 'duplicate-subscription' } },
      ],
    ]);
    // The organization is on the one kept.
    assert.deepEqual(
      called('createOrUpdateSubscription').map((args) => args[2]),
      ['u-sub_checkout'],
    );
    // The payment to refund is the late invoice, and its credits stay.
    const said = String(errors.mock.calls.at(-1)?.arguments[0]);
    assert.match(said, /made for invoice in_late paid late/);
    assert.match(said, /in_late was not refunded, and its credits stay granted/);
  });

  it('is cancelled, and nothing is granted, when it settles after an older one was granted', async (t) => {
    t.mock.method(Logger, 'error', () => undefined);
    subs = [sub('sub_old', 100), sub('sub_new', 200)];
    const result = await service().updateSubscription(
      updated('sub_new', { status: 'incomplete' }),
    );

    assert.deepEqual(result, {
      ok: true,
      granted: false,
      reason: 'duplicate subscription',
    });
    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_new'],
    );
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('says of a newer one that was entitling that its payments were not refunded', async (t) => {
    const errors = t.mock.method(Logger, 'error', () => undefined);
    subs = [sub('sub_checkout', 100), sub('sub_card', 200)];
    await service().updateSubscription(
      updated('sub_checkout', { status: 'incomplete' }),
    );

    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_card'],
    );
    const said = String(errors.mock.calls.at(-1)?.arguments[0]);
    assert.match(
      said,
      /sub_card on customer cus_1 was entitling until sub_checkout, which is kept over it, became so/,
    );
    assert.match(said, /any credits they brought stay granted/);
  });

  it('cancels once, logs once, and grants nothing more, when the events come again', async (t) => {
    const errors = t.mock.method(Logger, 'error', () => undefined);
    subs = checkoutAndLatePayment();
    const event = updated('sub_checkout', { status: 'incomplete' });
    await service().updateSubscription(event);
    await service().updateSubscription(event);
    // The cancelled one's own `created`, delivered late.
    await service().createSubscription(created('sub_late'));
    assert.equal(errors.mock.callCount(), 1);

    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_late'],
    );
    // The same plan written again, nothing on top: the update path grants
    // credits only to a trial, and these are paid.
    const writes = called('createOrUpdateSubscription');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], writes[0]);

    calls = [];
    subs = [sub('sub_old', 100), sub('sub_new', 200)];
    const losing = updated('sub_new', { status: 'incomplete' });
    await service().updateSubscription(losing);
    await service().updateSubscription(losing);
    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_new'],
    );
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('leaves another subscription alone on a plan change, a trial that converts, or a recovery from dunning', async () => {
    // One that had paid before its renewal failed was entitled all along.
    subscriptionInvoices = [
      { id: 'in_first', total: 4900 },
      { id: 'in_renewal', total: 4900 },
    ];
    for (const previous of [
      { items: { data: [{ price: growthYear }] } as any },
      { status: 'trialing' as const },
      { status: 'past_due' as const },
    ]) {
      subs = [
        sub('sub_old', 100),
        sub('sub_new', 200, { latest_invoice: 'in_renewal' as any }),
      ];
      await service().updateSubscription(updated('sub_new', previous));
      assert.equal(called('subscriptions.cancel').length, 0);
    }
    assert.equal(called('createOrUpdateSubscription').length, 3);
  });

  it('applies the rule to a past-due one paid for the first time', async (t) => {
    t.mock.method(Logger, 'error', () => undefined);
    // A trial whose first charge failed, and a later checkout, live since.
    subscriptionInvoices = [{ id: 'in_retry', total: 4900 }];
    subs = [
      sub('sub_trial', 100, { latest_invoice: 'in_retry' as any }),
      sub('sub_checkout', 200),
    ];
    await service().updateSubscription(
      updated('sub_trial', { status: 'past_due' }),
    );

    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_checkout'],
    );
  });

  it('leaves a plain plan change with no other subscription as it was', async () => {
    subs = [
      sub('sub_only', 100, { items: { data: [{ price: growthYear }] } as any }),
    ];
    await service().updateSubscription(
      updated('sub_only', { items: { data: [{ price: proPrice }] } as any }),
    );

    assert.equal(called('subscriptions.cancel').length, 0);
    const writes = called('createOrUpdateSubscription');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].slice(2, 7), [
      'u-sub_only',
      'cus_1',
      pricing.GROWTH.channel,
      'GROWTH',
      'YEARLY',
    ]);
  });
});

describe("another service's subscription on the same customer", () => {
  // Another integration sharing the Stripe account stamps its own service.
  const theirs = (id: string, created: number, extra: Partial<Sub> = {}) =>
    sub(id, created, { metadata: { service: 'redsim' }, ...extra });
  const ours = (id: string, created: number, extra: Partial<Sub> = {}) =>
    sub(id, created, {
      metadata: { service: 'postqueen', uniqueId: `u-${id}` },
      ...extra,
    });

  it('never gets ours cancelled as a duplicate when it is older', async () => {
    subs = [theirs('sub_theirs', 100), ours('sub_ours', 200)];
    await service().createSubscription(created('sub_ours'));
    await service().updateSubscription(
      updated('sub_ours', { status: 'incomplete' }),
    );

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 2);
  });

  it('is never cancelled by ours when it is newer, here or on the organization customer', async () => {
    subs = [ours('sub_ours', 100), theirs('sub_theirs', 200)];
    await service().createSubscription(created('sub_ours'));
    await service().updateSubscription(
      updated('sub_ours', { status: 'incomplete' }),
    );
    assert.equal(called('subscriptions.cancel').length, 0);

    // Ours on a second customer, theirs on the organization's: nothing is
    // cancelled, and the organization stays where it is.
    calls = [];
    subs = [
      theirs('sub_theirs', 200),
      ours('sub_ours', 100, {
        customer: 'cus_2',
        metadata: {
          service: 'postqueen',
          uniqueId: 'u-sub_ours',
          organizationId: 'org1',
        },
      }),
    ];
    await service().createSubscription({
      ...created('sub_ours'),
      data: { object: { id: 'sub_ours', customer: 'cus_2' } },
    } as unknown as Stripe.CustomerSubscriptionCreatedEvent);
    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('updateCustomerId').length, 0);
    assert.equal(orgCustomer, 'cus_1');
  });

  it('never keeps our plan alive when ours ends', async () => {
    subs = [theirs('sub_theirs', 100), ours('sub_ours', 200, { status: 'canceled' })];
    await service().deleteSubscription(deleted('sub_ours'));

    assert.deepEqual(called('deleteSubscription'), [['cus_1', 'stripe']]);
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  // A subscription from before the stamp is ours, as it always was.
  it('counts one without a stamp as ours', async (t) => {
    t.mock.method(Logger, 'error', () => undefined);
    subs = [sub('sub_unstamped', 100), ours('sub_ours', 200)];
    await service().createSubscription(created('sub_ours'));
    assert.deepEqual(
      called('subscriptions.cancel').map(([id]) => id),
      ['sub_ours'],
    );

    calls = [];
    subs = [sub('sub_unstamped', 100), ours('sub_ours', 200, { status: 'canceled' })];
    await service().deleteSubscription(deleted('sub_ours'));
    assert.equal(called('deleteSubscription').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });
});

describe('a subscription ending next to another', () => {
  it('keeps the organization on the one left, at its own tier', async () => {
    subs = [
      sub('sub_old', 100, { items: { data: [{ price: growthYear }] } as any }),
      sub('sub_new', 200, { status: 'canceled' }),
    ];
    await service().deleteSubscription(deleted('sub_new'));

    assert.equal(called('deleteSubscription').length, 0);
    const [args] = called('createOrUpdateSubscription');
    assert.deepEqual(args, [
      'stripe',
      false,
      'u-sub_old',
      'cus_1',
      pricing.GROWTH.channel,
      'GROWTH',
      'YEARLY',
      null,
      undefined,
      undefined,
      // unstamped, so sold before v2
      'legacy',
    ]);
  });

  it('revokes as before when nothing is left', async () => {
    subs = [sub('sub_only', 100, { status: 'canceled' })];
    await service().deleteSubscription(deleted('sub_only'));

    assert.deepEqual(called('deleteSubscription'), [['cus_1', 'stripe']]);
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });

  it('leaves a founding member alone', async () => {
    localSub = { isLifetime: true };
    subs = [sub('sub_old', 100), sub('sub_new', 200, { status: 'canceled' })];
    await service().deleteSubscription(deleted('sub_new'));

    assert.equal(called('deleteSubscription').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 0);
  });
});

describe('cancelling from Billing', () => {
  it('sets every live subscription to cancel and saves the later date', async () => {
    subs = [
      sub('sub_a', 100),
      sub('sub_b', 200),
      sub('sub_gone', 50, { status: 'incomplete_expired' }),
    ];
    const result = await service().setToCancel('org1');

    assert.deepEqual(
      called('subscriptions.update').map(([id]) => id),
      ['sub_b', 'sub_a'],
    );
    assert.deepEqual(called('updateCancelAt'), [['org1', 1_000_200]]);
    assert.deepEqual(result.cancel_at, new Date(1_000_200 * 1000));
  });

  it('lifts the cancel on every one, and saves that too', async () => {
    subs = [
      sub('sub_a', 100, { cancel_at_period_end: true }),
      sub('sub_b', 200, { cancel_at_period_end: true }),
    ];
    const result = await service().setToCancel('org1');

    assert.equal(called('subscriptions.update').length, 2);
    assert.deepEqual(called('updateCancelAt'), [['org1', null]]);
    assert.equal(result.cancel_at, undefined);
  });

  it('does not end a paid subscription because a duplicate failed to pay', async () => {
    subs = [
      sub('sub_paid', 100),
      sub('sub_failed', 200, {
        status: 'past_due',
        latest_invoice: { status: 'open' } as any,
      }),
    ];
    const result = await service().setToCancel('org1');

    assert.deepEqual(called('subscriptions.cancel'), [['sub_failed']]);
    assert.deepEqual(
      called('subscriptions.update').map(([id, body]) => [
        id,
        (body as any).cancel_at_period_end,
      ]),
      [['sub_paid', true]],
    );
    assert.equal(called('deleteSubscription').length, 0);
    assert.deepEqual(result.cancel_at, new Date(1_000_100 * 1000));
  });

  it('ends at once when nothing paid is left', async () => {
    subs = [
      sub('sub_failed', 200, {
        status: 'past_due',
        latest_invoice: { status: 'open' } as any,
      }),
    ];
    await service().setToCancel('org1');

    assert.deepEqual(called('subscriptions.cancel'), [['sub_failed']]);
    assert.deepEqual(called('deleteSubscription'), [['cus_1', 'stripe']]);
  });

  it('reports the cancel when only saving its date failed', async () => {
    failCancelAt = true;
    subs = [sub('sub_a', 100)];
    const result = await service().setToCancel('org1');

    assert.deepEqual(result.cancel_at, new Date(1_000_100 * 1000));
  });
});

describe('the intent Billing sends with a cancel', () => {
  it('cancels once: a second cancel keeps it cancelled', async () => {
    subs = [sub('sub_a', 100), sub('sub_b', 200)];
    await service().setToCancel('org1', true);
    const again = await service().setToCancel('org1', true);

    assert.equal(called('subscriptions.update').length, 2);
    assert.ok(subs.every((s) => s.cancel_at_period_end));
    // The date Stripe has is written again, in case the row missed it.
    assert.deepEqual(called('updateCancelAt').at(-1), ['org1', 1_000_200]);
    assert.deepEqual(again, {
      id: again.id,
      cancel_at: new Date(1_000_200 * 1000),
      unchanged: true,
    });
  });

  it('reactivates once: a second reactivate keeps it active', async () => {
    subs = [sub('sub_a', 100, { cancel_at_period_end: true })];
    await service().setToCancel('org1', false);
    const again = await service().setToCancel('org1', false);

    assert.equal(called('subscriptions.update').length, 1);
    assert.equal(subs[0].cancel_at_period_end, false);
    assert.equal(again.unchanged, true);
    assert.equal(again.cancel_at, undefined);
  });

  it('leaves a scheduled downgrade alone when a stale reactivate arrives', async () => {
    subs = [sub('sub_a', 100, { schedule: 'sub_sched_1' as any })];
    const result = await service().setToCancel('org1', false);

    assert.equal(called('subscriptionSchedules.release').length, 0);
    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(result.unchanged, true);
  });

  it('does not end a founding-member trial on a reactivate', async () => {
    localSub = { isLifetime: true };
    const trialing = new StripeService(
      subscriptionService as any,
      {
        ...organizationService,
        getOrgById: async () => ({
          id: 'org1',
          paymentId: orgCustomer,
          isTrailing: true,
        }),
        endTrial: record('endTrial', () => ({})),
      } as any,
      {} as any,
      {} as any,
      {} as any,
      { announce: async () => false } as any,
    );
    const result = await trialing.setToCancel('org1', false);

    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(called('endTrial').length, 0);
    assert.equal(result.unchanged, true);
  });

  it('reads every subscription, not only the newest, with a duplicate', async () => {
    // The newest is already set to cancel, the older one is not.
    subs = [
      sub('sub_old', 100),
      sub('sub_new', 200, { cancel_at_period_end: true }),
    ];
    const cancelled = await service().setToCancel('org1', true);
    assert.ok(subs.every((s) => s.cancel_at_period_end));
    assert.equal(cancelled.unchanged, undefined);

    // The newest is active again, the older one still set to cancel.
    subs[1].cancel_at_period_end = false;
    const reactivated = await service().setToCancel('org1', false);
    assert.ok(subs.every((s) => !s.cancel_at_period_end));
    assert.equal(reactivated.unchanged, undefined);
  });

  it('has nothing to lift for a reactivate when nothing bills', async () => {
    subs = [sub('sub_gone', 100, { status: 'canceled' })];
    const result = await service().setToCancel('org1', false);

    assert.deepEqual(result, {
      id: result.id,
      cancel_at: undefined,
      unchanged: true,
    });
  });

  it('still toggles for a page that sends no intent', async () => {
    subs = [sub('sub_a', 100, { cancel_at_period_end: true })];
    const result = await service().setToCancel('org1');

    assert.equal(subs[0].cancel_at_period_end, false);
    assert.equal(result.unchanged, undefined);
  });
});

describe('an admin cancelling', () => {
  it('still cancels a checkout waiting on its first payment', async () => {
    subs = [
      sub('sub_waiting', 100, { status: 'incomplete' }),
      sub('sub_gone', 50, { status: 'incomplete_expired' }),
    ];
    await service().cancelSubscription('org1');

    assert.deepEqual(called('subscriptions.cancel'), [['sub_waiting']]);
  });
});

describe('the unpaid invoices of a cancelled subscription', () => {
  const OURS = { service: 'postqueen' };
  const unpaid = (
    id: string,
    subscription: string,
    status: Stripe.Invoice.Status = 'open',
  ): Partial<Stripe.Invoice> => ({
    id,
    customer: 'cus_1',
    status,
    parent: { subscription_details: { subscription } } as any,
  });
  beforeEach(() => {
    invoices = [
      unpaid('in_open', 'sub_failed'),
      unpaid('in_uncollectible', 'sub_failed', 'uncollectible'),
      unpaid('in_paid', 'sub_failed', 'paid'),
      // Another integration on the same Stripe account.
      unpaid('in_theirs', 'sub_theirs'),
    ];
  });
  const voided = () => called('invoices.voidInvoice').map(([id]) => id);

  it('are voided when the customer cancels a subscription whose payment failed', async () => {
    subs = [
      sub('sub_failed', 200, {
        status: 'past_due',
        metadata: OURS,
        latest_invoice: { status: 'open' } as any,
      }),
      sub('sub_theirs', 50, { status: 'canceled', metadata: { service: 'redsim' } }),
    ];
    await service().setToCancel('org1');

    assert.deepEqual(called('subscriptions.cancel'), [['sub_failed']]);
    assert.deepEqual(voided(), ['in_open', 'in_uncollectible']);
  });

  it('are voided when support cancels, and on account deletion', async () => {
    subs = [sub('sub_failed', 200, { status: 'past_due', metadata: OURS })];
    await service().cancelSubscription('org1');
    assert.deepEqual(voided(), ['in_open', 'in_uncollectible']);

    calls = [];
    invoices = [unpaid('in_open_2', 'sub_failed')];
    subs = [sub('sub_failed', 200, { status: 'past_due', metadata: OURS })];
    await service().cancelAllSubscriptions('org1');
    assert.deepEqual(voided(), ['in_open_2']);
  });

  it('are left alone by a cancel at the end of a paid period', async () => {
    subs = [sub('sub_paid', 200, { metadata: OURS })];
    invoices = [unpaid('in_open', 'sub_paid')];
    await service().setToCancel('org1');

    assert.equal(called('subscriptions.cancel').length, 0);
    assert.deepEqual(voided(), []);
  });

  it('stay payable when Stripe ends the subscription after its retries', async (t) => {
    subs = [sub('sub_failed', 200, { status: 'canceled', metadata: OURS })];
    const ending = service();
    const kept = t.mock.method(
      ending as any,
      'keepCardOfUnpaidInvoices',
      async () => undefined,
    );
    await ending.deleteSubscription({
      ...deleted('sub_failed'),
      data: {
        object: {
          id: 'sub_failed',
          customer: 'cus_1',
          cancellation_details: { reason: 'payment_failed' },
        },
      },
    } as unknown as Stripe.CustomerSubscriptionDeletedEvent);

    // Not voided with the others: handed on with the reason it ended.
    assert.deepEqual(voided(), []);
    assert.deepEqual(kept.mock.calls[0].arguments, [
      'sub_failed',
      'payment_failed',
    ]);
  });

  it('keep the card that pays them, when Stripe ends the subscription', async (t) => {
    t.mock.method(Logger, 'warn', () => undefined);
    const retrieve = Object.getPrototypeOf(probe.invoices).retrieve;
    const update = Object.getPrototypeOf(probe.paymentIntents).update;
    // Each invoice's payments, by the PaymentIntent behind them.
    const intents: Record<string, Record<string, unknown>[]> = {
      in_open: [
        { id: 'pi_card', status: 'requires_payment_method' },
        { id: 'pi_3ds', status: 'requires_action' },
        {
          id: 'pi_flagged',
          status: 'requires_payment_method',
          setup_future_usage: 'off_session',
        },
      ],
      in_uncollectible: [
        { id: 'pi_refused', status: 'requires_confirmation' },
        { id: 'pi_after', status: 'requires_payment_method' },
      ],
      in_paid: [{ id: 'pi_paid', status: 'succeeded' }],
    };
    // Renewals: the only unpaid invoices an ended subscription keeps.
    subscriptionInvoices = invoices
      .filter((i) => i.id !== 'in_theirs')
      .map((i) => ({ ...i, billing_reason: 'subscription_cycle' }));
    fake(probe.invoices, {
      retrieve: async (id: string) => ({
        payments: {
          data: (intents[id] || []).map((payment_intent) => ({
            payment: { payment_intent },
          })),
        },
      }),
    });
    fake(probe.paymentIntents, {
      update: record('paymentIntents.update', (id) => {
        if (id === 'pi_refused') {
          throw new Error('Stripe is down');
        }
        return { id };
      }),
    });
    try {
      await (service() as any).keepCardOfUnpaidInvoices(
        'sub_failed',
        'payment_failed',
      );
    } finally {
      fake(probe.invoices, { retrieve });
      fake(probe.paymentIntents, { update });
    }

    // Every status the flag can go on, not one that already has it, not a
    // paid invoice, and one refusal does not stop the next.
    assert.deepEqual(
      called('paymentIntents.update').map(([id]) => id),
      ['pi_card', 'pi_3ds', 'pi_refused', 'pi_after'],
    );
    assert.deepEqual(called('paymentIntents.update')[0][1], {
      setup_future_usage: 'off_session',
    });
  });

  it('are voided when Stripe ends the subscription, unless they are renewals', async (t) => {
    const warned = t.mock.method(Logger, 'warn', () => undefined);
    const renewal = (id: string, billing_reason: string, status?: Stripe.Invoice.Status) => ({
      ...unpaid(id, 'sub_failed', status),
      billing_reason,
    }) as Partial<Stripe.Invoice>;
    invoices = [
      renewal('in_renewal', 'subscription_cycle'),
      renewal('in_upgrade', 'subscription_update'),
      renewal('in_first', 'subscription_create', 'uncollectible'),
      renewal('in_refused', 'subscription_update'),
      renewal('in_upgrade_paid', 'subscription_update', 'paid'),
    ];
    subscriptionInvoices = invoices;
    const { retrieve, voidInvoice } = Object.getPrototypeOf(probe.invoices);
    const { update } = Object.getPrototypeOf(probe.paymentIntents);
    fake(probe.invoices, {
      retrieve: async (id: string) => ({
        payments: {
          data:
            id === 'in_renewal'
              ? [
                  {
                    payment: {
                      payment_intent: {
                        id: 'pi_renewal',
                        status: 'requires_payment_method',
                      },
                    },
                  },
                ]
              : [],
        },
      }),
      voidInvoice: record('invoices.voidInvoice', (id) => {
        if (id === 'in_refused') {
          throw new Error('Stripe is down');
        }
        const found = invoices.find((i) => i.id === id)!;
        found.status = 'void';
        return found;
      }),
    });
    fake(probe.paymentIntents, {
      update: record('paymentIntents.update', (id) => ({ id })),
    });
    try {
      await (service() as any).keepCardOfUnpaidInvoices(
        'sub_failed',
        'payment_failed',
      );
      // One refusal does not stop the next, and is reported.
      assert.deepEqual(voided(), ['in_upgrade', 'in_first', 'in_refused']);
      assert.match(
        String(warned.mock.calls.at(-1)?.arguments[0]),
        /in_refused of ended subscription sub_failed, which paying would not restore, not voided/,
      );
      // The renewal stays payable, on the card that pays it.
      assert.deepEqual(
        called('paymentIntents.update').map(([id]) => id),
        ['pi_renewal'],
      );
      assert.equal(invoices[0].status, 'open');

      // The event again: only what is still unpaid is tried.
      calls = [];
      await (service() as any).keepCardOfUnpaidInvoices(
        'sub_failed',
        'payment_failed',
      );
      assert.deepEqual(voided(), ['in_refused']);

      // Ended for another reason (a duplicate, a dispute): paying a renewal
      // would not restore it either, so nothing stays payable.
      calls = [];
      invoices = [renewal('in_renewal_2', 'subscription_cycle')];
      subscriptionInvoices = invoices;
      await (service() as any).keepCardOfUnpaidInvoices(
        'sub_failed',
        'cancellation_requested',
      );
      assert.deepEqual(voided(), ['in_renewal_2']);
      assert.equal(called('paymentIntents.update').length, 0);
    } finally {
      fake(probe.invoices, { retrieve, voidInvoice });
      fake(probe.paymentIntents, { update });
    }
  });

  it('are voided by the first payment of a new subscription', async () => {
    subs = [
      sub('sub_failed', 100, { status: 'canceled', metadata: OURS }),
      sub('sub_new', 200, { metadata: OURS }),
    ];
    const paying = new StripeService(
      { ...subscriptionService, isManagedBy: async () => false } as any,
      organizationService as any,
      {} as any,
      {} as any,
      {} as any,
      { announce: async () => false } as any,
    );
    const firstPayment = (billing_reason: string) =>
      paying.paymentSucceeded({
        data: {
          object: {
            id: `in_${billing_reason}`,
            customer: 'cus_1',
            amount_paid: 4900,
            billing_reason,
            parent: { subscription_details: { subscription: 'sub_new' } },
          },
        },
      } as unknown as Stripe.InvoicePaymentSucceededEvent);

    await firstPayment('subscription_cycle');
    assert.deepEqual(voided(), []);
    await firstPayment('subscription_create');
    assert.deepEqual(voided(), ['in_open', 'in_uncollectible']);
  });
});

describe('an invoice of a cancelled subscription paid late', () => {
  // The grant logic itself over a ledger faked in memory, as in the yearly
  // credits block below: refs are unique.
  type Grant = {
    source: string;
    amount: number;
    tier?: string | null;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    externalRef?: string | null;
    expiresAt?: Date | null;
  };
  let ledger: Grant[];
  const currentGrants = async (_org: string, sources: string[]) =>
    ledger
      .filter(
        (grant) =>
          sources.includes(grant.source) &&
          (!grant.expiresAt || grant.expiresAt > new Date()),
      )
      .reverse();
  const credits = {
    currentGrants,
    grantWith: async (
      org: string,
      sources: string[],
      decide: (current: Grant[]) => { grant: Grant } | null,
    ) => {
      const decision = decide(await currentGrants(org, sources));
      if (
        !decision ||
        ledger.some((grant) => grant.externalRef === decision.grant.externalRef)
      ) {
        return { id: null, granted: false };
      }
      ledger.push(decision.grant);
      return { id: 'grant', granted: true };
    },
  };
  // A plan the organization holds some other way, and another account with
  // the owner's email that is subscribed.
  let heldPlan: Record<string, unknown> | null;
  let otherAccount: Record<string, unknown> | null;
  const late = () =>
    new StripeService(
      new SubscriptionService(
        {
          getOrganizationByCustomerId: async (customer: string) =>
            orgOn(customer),
          getSubscriptionByCustomerId: async () => null,
          getSubscriptionByOrganizationId: async () => heldPlan,
        } as any,
        {} as any,
        {} as any,
        credits as any,
      ) as any,
      {
        ...organizationService,
        getTeam: async () => ({
          users: [
            { role: 'SUPERADMIN', user: { id: 'user1', email: 'a@b.co' } },
            { role: 'USER', user: { id: 'user2', email: 'c@d.co' } },
          ],
        }),
      } as any,
      {
        getUserWithActiveSubscriptionByEmail: record(
          'getUserWithActiveSubscriptionByEmail',
          () => otherAccount,
        ),
      } as any,
      {} as any,
      {} as any,
      { announce: async () => false } as any,
    );

  // Server time, faked. The renewal failed on 10 January, Stripe ended the
  // subscription on 10 February, and the customer paid the invoice on the
  // 20th.
  const DAY = 24 * 60 * 60;
  const ENDED = Date.UTC(2027, 1, 10) / 1000;
  const PAID = Date.UTC(2027, 1, 20, 12) / 1000;
  const NEXT = Date.UTC(2027, 2, 20, 12) / 1000;
  const pro = {
    id: 'price_pro_month',
    product: { name: 'PRO' },
    recurring: { interval: 'month', interval_count: 1 },
  };
  const cancelled = (extra: Partial<Sub> = {}) =>
    sub('sub_old', 100, {
      status: 'canceled',
      ended_at: ENDED,
      canceled_at: ENDED,
      cancellation_details: { reason: 'payment_failed' } as any,
      automatic_tax: { enabled: true } as any,
      metadata: {
        service: 'postqueen',
        uniqueId: 'u-old',
        organizationId: 'org1',
        credit_pricing: 'v2',
        userId: 'user1',
        fbc: 'fb.1.1.abc',
        fbp: 'fb.1.2.def',
        twclid: 'tw1',
        li_fat_id: 'li1',
        ttclid: 'ttc1',
        ttp: 'ttp1',
        gclid: 'g1',
        wbraid: 'w1',
        gbraid: 'gb1',
        client_ip: '203.0.113.9',
        client_ua: 'Mozilla/5.0',
        ads_consent: '1',
      },
      items: { data: [{ price: pro, quantity: 1 }] } as any,
      discounts: [],
      ...extra,
    });
  const invoice = (extra: Record<string, unknown> = {}) => ({
    id: 'in_late',
    customer: 'cus_1',
    billing_reason: 'subscription_cycle',
    amount_paid: 4900,
    amount_remaining: 0,
    status_transitions: { paid_at: PAID },
    parent: { subscription_details: { subscription: 'sub_old' } },
    lines: {
      data: [{ quantity: 1, pricing: { price_details: { price: pro.id } } }],
    },
    ...extra,
  });
  const paid = (body: Record<string, unknown> = invoice()) =>
    late().paymentSucceeded({
      data: { object: body },
    } as unknown as Stripe.InvoicePaymentSucceededEvent);
  const resubscribed = () => called('subscriptions.create');

  const faked: [object, string][] = [
    [probe.subscriptions, 'create'],
    [probe.invoices, 'retrieve'],
    [probe.paymentMethods, 'retrieve'],
  ];
  let saved: unknown[];
  before(() => {
    saved = faked.map(
      ([resource, method]) => Object.getPrototypeOf(resource)[method],
    );
    fake(probe.subscriptions, {
      // The new subscription runs from now to its anchor, as Stripe starts
      // one whose anchor is in the future.
      create: record('subscriptions.create', (body) => {
        const created = sub('sub_new', Math.floor(Date.now() / 1000), {
          metadata: body.metadata,
          items: {
            data: [
              {
                price: pro,
                quantity: body.items[0].quantity,
                current_period_start: Math.floor(Date.now() / 1000),
                current_period_end: body.billing_cycle_anchor,
              },
            ],
          } as any,
        });
        subs.push(created);
        return created;
      }),
    });
    fake(probe.invoices, {
      retrieve: async () => ({
        payments: {
          data: [
            {
              payment: {
                payment_intent: {
                  id: 'pi_1',
                  status: 'succeeded',
                  payment_method: 'pm_1',
                },
              },
            },
          ],
        },
      }),
    });
    fake(probe.paymentMethods, {
      retrieve: async () => ({ id: 'pm_1', customer: 'cus_1' }),
    });
  });
  after(() => {
    faked.forEach(([resource, method], i) =>
      fake(resource, { [method]: saved[i] }),
    );
  });
  beforeEach(() => {
    ledger = [];
    heldPlan = null;
    otherAccount = null;
    mock.timers.enable({ apis: ['Date'], now: (PAID + 60) * 1000 });
  });
  afterEach(() => {
    mock.timers.reset();
  });

  it('buys one period on the same plan from the payment on, with its credits once, however often the event comes', async (t) => {
    t.mock.method(Logger, 'warn', () => undefined);
    const errors = t.mock.method(Logger, 'error', () => undefined);
    subs = [cancelled()];
    invoices = [
      {
        id: 'in_older',
        customer: 'cus_1',
        status: 'open',
        parent: { subscription_details: { subscription: 'sub_old' } } as any,
      },
    ];

    await paid();
    await paid();

    assert.equal(resubscribed().length, 1);
    const [body, options] = resubscribed()[0] as [any, any];
    assert.deepEqual(options, { idempotencyKey: 'resubscribe_in_late' });
    assert.equal(body.customer, 'cus_1');
    assert.equal(body.default_payment_method, 'pm_1');
    assert.deepEqual(body.items, [{ price: 'price_pro_month', quantity: 1 }]);
    assert.equal(body.billing_cycle_anchor, NEXT);
    assert.equal(body.proration_behavior, 'none');
    assert.deepEqual(body.automatic_tax, { enabled: true });
    // The price list stays the one it was sold on; the pixel keys and the
    // checkout's address and browser go, the buyer's answer on ads
    // measurement stays, and the invoice it was made for is stamped on it.
    assert.deepEqual(body.metadata, {
      service: 'postqueen',
      uniqueId: 'u-old',
      organizationId: 'org1',
      credit_pricing: 'v2',
      ads_consent: '1',
      late_payment_invoice: 'in_late',
    });
    // The second delivery found its own subscription: nothing to report.
    assert.equal(errors.mock.callCount(), 0);

    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].externalRef, 'in_late');
    assert.equal(ledger[0].amount, planCreditsOn('v2', 'PRO', 'MONTHLY'));
    assert.deepEqual(ledger[0].periodEnd, new Date(NEXT * 1000));

    // The new subscription's own $0 first invoice adds nothing on top.
    await paid({
      id: 'in_zero',
      customer: 'cus_1',
      billing_reason: 'subscription_create',
      amount_paid: 0,
      amount_remaining: 0,
      status_transitions: { paid_at: PAID + 60 },
      parent: { subscription_details: { subscription: 'sub_new' } },
    });
    assert.equal(ledger.length, 1);
    assert.equal(resubscribed().length, 1);

    // The rest of what the cancelled subscription left unpaid is voided.
    assert.deepEqual(
      called('invoices.voidInvoice').map(([id]) => id),
      ['in_older'],
    );
  });

  it('carries only a coupon that never ends', async (t) => {
    t.mock.method(Logger, 'warn', () => undefined);
    const discount = (id: string, duration: string, end: number | null) => ({
      end,
      source: { coupon: { id, valid: true, duration } },
    });
    subs = [
      cancelled({
        discounts: [
          discount('forever', 'forever', null),
          discount('three_months', 'repeating', PAID + 30 * DAY),
          discount('ended', 'repeating', PAID - DAY),
          discount('once', 'once', null),
        ] as any,
      }),
    ];
    await paid();

    // A repeating one would start its whole duration again.
    assert.deepEqual((resubscribed()[0][0] as any).discounts, [
      { coupon: 'forever' },
    ]);
  });

  it('does nothing for a payment made before the subscription ended', async () => {
    subs = [cancelled({ ended_at: PAID + DAY, canceled_at: PAID - DAY })];
    await paid();

    assert.equal(resubscribed().length, 0);
    assert.equal(ledger.length, 0);
  });

  it('does nothing for a subscription still running, another service, or an unpaid invoice', async (t) => {
    const errors = t.mock.method(Logger, 'error', () => undefined);
    subs = [cancelled({ status: 'active' })];
    await paid();
    await paid(invoice({ billing_reason: 'subscription_update' }));
    subs = [cancelled({ metadata: { service: 'redsim' } })];
    await paid();
    subs = [cancelled()];
    await paid(invoice({ amount_remaining: 100 }));
    await paid(
      invoice({ billing_reason: 'subscription_update', amount_paid: 0 }),
    );

    assert.equal(resubscribed().length, 0);
    assert.equal(ledger.length, 0);
    assert.equal(errors.mock.callCount(), 0);
  });

  it('reports a late payment of an invoice that is not a renewal, and buys nothing with it', async (t) => {
    const errors = t.mock.method(Logger, 'error', () => undefined);
    subs = [cancelled()];
    // An upgrade charged at once, paid after Stripe ended the subscription.
    await paid(invoice({ billing_reason: 'subscription_update' }));

    assert.equal(resubscribed().length, 0);
    assert.equal(ledger.length, 0);
    const said = String(errors.mock.calls.at(-1)?.arguments[0]);
    assert.ok(
      said.includes('not resubscribed (the invoice is not a renewal)') &&
        said.includes('The payment was not refunded.'),
      said,
    );

    // Paid while the subscription still ran, it bought what it billed.
    await paid(
      invoice({
        billing_reason: 'subscription_update',
        status_transitions: { paid_at: ENDED - DAY },
      }),
    );
    assert.equal(errors.mock.callCount(), 1);
  });

  it('is skipped, and reported as an error with the reason, where a checkout would be refused', async (t) => {
    const reported = t.mock.method(Logger, 'error', () => undefined);
    const cases: [string, () => void][] = [
      [
        'it ended for cancellation_requested',
        () => {
          subs = [
            cancelled({
              cancellation_details: { reason: 'cancellation_requested' } as any,
            }),
          ];
        },
      ],
      [
        'it ended for payment_disputed',
        () => {
          subs = [
            cancelled({
              cancellation_details: { reason: 'payment_disputed' } as any,
            }),
          ];
        },
      ],
      [
        'another subscription is live',
        () => {
          subs = [cancelled(), sub('sub_live', 50)];
        },
      ],
      [
        'the organization holds a plan',
        () => {
          heldPlan = { isLifetime: true };
        },
      ],
      [
        'another account with the owner’s email is subscribed',
        () => {
          otherAccount = { id: 'user9' };
        },
      ],
      [
        'the invoice does not bill the plan',
        () => {
          subs = [
            cancelled({
              items: {
                data: [{ price: { ...pro, id: 'price_ultimate' }, quantity: 1 }],
              } as any,
            }),
          ];
        },
      ],
    ];
    for (const [reason, setUp] of cases) {
      subs = [cancelled()];
      heldPlan = null;
      otherAccount = null;
      setUp();
      await paid();
      assert.equal(resubscribed().length, 0, reason);
      const said = String(reported.mock.calls.at(-1)?.arguments[0]);
      assert.ok(
        said.includes('not resubscribed') &&
          said.includes(reason) &&
          said.includes('The payment was not refunded.'),
        said,
      );
    }
    assert.equal(ledger.length, 0);
    // The owner's email is checked, a plain member's is not.
    assert.deepEqual(
      called('getUserWithActiveSubscriptionByEmail').map((args) => args),
      [
        ['a@b.co', 'user1'],
        ['a@b.co', 'user1'],
      ],
    );
  });

  it('logs a create Stripe refuses, and leaves anything else for the retry', async (t) => {
    t.mock.method(Logger, 'warn', () => undefined);
    const errors = t.mock.method(Logger, 'error', () => undefined);
    const create = Object.getPrototypeOf(probe.subscriptions).create;
    let failure: Error;
    fake(probe.subscriptions, {
      create: async () => {
        throw failure;
      },
    });
    try {
      subs = [cancelled()];
      failure = Object.assign(new Error('This coupon cannot be redeemed'), {
        type: 'StripeInvalidRequestError',
      });
      await assert.doesNotReject(paid());
      assert.match(
        String(errors.mock.calls.at(-1)?.arguments[0]),
        /Stripe refused the new subscription: This coupon cannot be redeemed/,
      );

      failure = Object.assign(new Error('socket hang up'), {
        type: 'StripeConnectionError',
      });
      await assert.rejects(paid(), /socket hang up/);
      assert.equal(ledger.length, 0);
    } finally {
      fake(probe.subscriptions, { create });
    }
  });
});

describe('a first checkout', () => {
  it('is refused while Stripe already bills the customer', async () => {
    subs = [sub('sub_old', 100)];
    await assert.rejects(
      service().embedded(
        'unique',
        'org1',
        'user1',
        { billing: 'PRO', period: 'MONTHLY' } as any,
        false,
      ),
      (err: any) => err.getStatus?.() === 409,
    );
  });
});

describe('billing history', () => {
  it('names each invoice from what it billed', async () => {
    prices = [proPrice, growthYear];
    invoices = [
      {
        id: 'in_plan',
        customer: 'cus_1',
        number: 'A-1',
        status: 'paid',
        total: 4900,
        currency: 'usd',
        created: 10,
        attempted: true,
        metadata: {},
        invoice_pdf: 'https://pdf',
        hosted_invoice_url: 'https://view',
        // Metadata written at checkout still says PRO; the price says GROWTH.
        parent: {
          subscription_details: {
            subscription: 'sub_1',
            metadata: { billing: 'PRO', period: 'MONTHLY' },
          },
        } as any,
        lines: {
          data: [
            {
              amount: -1000,
              description: 'Unused time on PRO',
              period: { end: 1 },
              pricing: { price_details: { price: 'price_pro_month' } },
            },
            {
              amount: 5900,
              description: 'GROWTH',
              period: { end: 99 },
              pricing: { price_details: { price: 'price_growth_year' } },
            },
          ],
        } as any,
      },
      {
        id: 'in_pack',
        customer: 'cus_1',
        number: 'A-2',
        status: 'open',
        attempted: false,
        total: 1000,
        currency: 'usd',
        created: 20,
        metadata: { kind: 'credit_pack', credits: '100' },
        lines: {
          data: [{ amount: 1000, description: 'PostQueen credits (100)' }],
        } as any,
      },
      {
        id: 'in_founding',
        customer: 'cus_1',
        number: 'A-3',
        status: 'open',
        attempted: true,
        total: 29900,
        currency: 'usd',
        created: 30,
        metadata: {},
        lines: {
          data: [{ amount: 29900, description: 'PostQueen — founding member' }],
        } as any,
      },
      {
        id: 'in_trial',
        customer: 'cus_1',
        status: 'paid',
        total: 0,
        created: 5,
        metadata: {},
        lines: { data: [] } as any,
      },
      {
        id: 'in_draft',
        customer: 'cus_1',
        status: 'draft',
        total: 4900,
        created: 40,
        metadata: {},
        lines: { data: [] } as any,
      },
    ];

    const rows = await service().getInvoices('org1');

    assert.deepEqual(
      rows.map((r) => [r.id, r.kind, r.tier, r.period, r.credits, r.status]),
      [
        ['in_plan', 'plan', 'GROWTH', 'YEARLY', null, 'paid'],
        ['in_pack', 'credits', null, null, 100, 'pending'],
        ['in_founding', 'lifetime', null, null, null, 'failed'],
      ],
    );
    assert.equal(rows[0].periodEnd, 99);
    assert.equal(rows[0].viewUrl, 'https://view');
    assert.equal(rows[0].downloadUrl, 'https://pdf');
  });
});

describe('a plan change', () => {
  // The tier products, and each tier's prices as `subscribe` and `prorate`
  // look for them: VAT included, named after the tier and period, at list
  // price.
  const tiers = ['CREATOR', 'GROWTH', 'PRO'];
  const listed = (tier: string, period: 'MONTHLY' | 'YEARLY') =>
    ({
      id: `price_${tier.toLowerCase()}_${period.toLowerCase()}`,
      product: `prod_${tier.toLowerCase()}`,
      nickname: `${tier} ${period}`,
      tax_behavior: 'inclusive',
      recurring: { interval: period === 'MONTHLY' ? 'month' : 'year' },
      unit_amount:
        (period === 'MONTHLY'
          ? pricing[tier].month_price
          : pricing[tier].year_price) * 100,
    }) as unknown as Stripe.Price;
  const on = (
    tier: string,
    period: 'MONTHLY' | 'YEARLY',
    extra: Partial<Sub> = {},
  ) =>
    sub('sub_1', 100, {
      items: {
        data: [
          {
            id: 'si_1',
            price: listed(tier, period),
            current_period_end: 5_000,
          },
        ],
      } as any,
      ...extra,
    });

  // What this block replaces, put back after it. The SDK's own methods are
  // not enumerable, so each one is saved by name.
  const faked: [object, string][] = [
    [probe.products, 'list'],
    [probe.prices, 'list'],
    [probe.invoices, 'createPreview'],
    [probe.subscriptionSchedules, 'create'],
  ];
  let saved: unknown[];
  before(() => {
    saved = faked.map(
      ([resource, method]) => Object.getPrototypeOf(resource)[method],
    );
    fake(probe.products, {
      list: record('products.list', () => ({
        data: tiers.map((tier) => ({
          id: `prod_${tier.toLowerCase()}`,
          name: tier,
        })),
      })),
    });
    fake(probe.prices, {
      list: record('prices.list', ({ product }) => ({
        data: tiers
          .filter((tier) => product === `prod_${tier.toLowerCase()}`)
          .flatMap((tier) => [
            listed(tier, 'MONTHLY'),
            listed(tier, 'YEARLY'),
          ]),
      })),
    });
    fake(probe.invoices, {
      createPreview: record('invoices.createPreview', () => ({
        amount_due: 12_345,
      })),
    });
    fake(probe.subscriptionSchedules, {
      create: record('subscriptionSchedules.create', refuse),
    });
  });
  after(() => {
    faked.forEach(([resource, method], i) =>
      fake(resource, { [method]: saved[i] }),
    );
  });

  const preview = (billing: string, period: 'MONTHLY' | 'YEARLY') =>
    service().prorate('org1', { billing, period } as any);

  it('charges now for the same tier, monthly to yearly', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    assert.deepEqual(await preview('GROWTH', 'YEARLY'), { price: 123.45 });
    assert.equal(called('invoices.createPreview').length, 1);
  });

  it('charges now for a higher tier, monthly to yearly', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    assert.deepEqual(await preview('PRO', 'YEARLY'), { price: 123.45 });
  });

  it('moves a subscriber off a price that adds tax onto one that includes it', async (t) => {
    const before = (tier: string, period: 'MONTHLY' | 'YEARLY') =>
      ({ ...listed(tier, period), tax_behavior: 'exclusive' }) as Stripe.Price;
    subs = [on('GROWTH', 'MONTHLY', { items: { data: [{ id: 'si_1', price: before('GROWTH', 'MONTHLY'), current_period_end: 5_000 }] } as any })];
    t.mock.method(Object.getPrototypeOf(probe.prices), 'list', async () => ({
      data: [before('PRO', 'YEARLY')],
    }));
    const made: any[] = [];
    t.mock.method(Object.getPrototypeOf(probe.prices), 'create', async (params: any) => {
      made.push(params);
      return { id: 'price_pro_yearly_inclusive', ...params };
    });

    assert.deepEqual(await preview('PRO', 'YEARLY'), { price: 123.45 });
    assert.equal(made.length, 1);
    assert.equal(made[0].tax_behavior, 'inclusive');
    assert.equal(made[0].unit_amount, pricing.PRO.year_price * 100);
    const [asked] = called('invoices.createPreview').at(-1)!;
    assert.equal(
      (asked as any).subscription_details.items[0].price,
      'price_pro_yearly_inclusive',
    );
  });

  it('waits for renewal for a lower tier, monthly to yearly', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    assert.deepEqual(await preview('CREATOR', 'YEARLY'), {
      price: 0,
      scheduledAt: new Date(5_000_000),
    });
    assert.equal(called('invoices.createPreview').length, 0);
  });

  it('still waits for renewal from yearly to monthly', async () => {
    subs = [on('GROWTH', 'YEARLY')];
    assert.deepEqual(await preview('GROWTH', 'MONTHLY'), {
      price: 0,
      scheduledAt: new Date(5_000_000),
    });
  });

  it('still compares price within one period', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    assert.deepEqual(await preview('CREATOR', 'MONTHLY'), {
      price: 0,
      scheduledAt: new Date(5_000_000),
    });
    assert.deepEqual(await preview('PRO', 'MONTHLY'), { price: 123.45 });
  });

  it('still changes at once during a trial', async () => {
    subs = [on('GROWTH', 'MONTHLY', { status: 'trialing' })];
    assert.deepEqual(await preview('CREATOR', 'YEARLY'), { price: 123.45 });
  });

  it('falls back to price for a tier it cannot read', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    (subs[0].items!.data[0].price as any).product = 'prod_unknown';
    // GROWTH's year costs less a month than its month: by price, a downgrade.
    assert.deepEqual(await preview('GROWTH', 'YEARLY'), {
      price: 0,
      scheduledAt: new Date(5_000_000),
    });
  });

  it('switches to yearly on the same tier as an upgrade, once paid', async () => {
    subs = [on('GROWTH', 'MONTHLY', { schedule: 'sub_sched_1' })];
    localPlan = { subscriptionTier: 'GROWTH' };

    const result = await service().subscribe(
      'unique',
      'org1',
      'user1',
      { billing: 'GROWTH', period: 'YEARLY' } as any,
      false,
    );

    assert.equal((result as any).scheduledAt, undefined);
    assert.equal(called('subscriptionSchedules.create').length, 0);
    // A downgrade scheduled earlier gives way to the upgrade.
    assert.deepEqual(called('subscriptionSchedules.release'), [
      ['sub_sched_1'],
    ]);
    const change = called('subscriptions.update')
      .map(([, body]) => body as any)
      .find((body) => body.items);
    assert.equal(change.payment_behavior, 'pending_if_incomplete');
    assert.equal(change.proration_behavior, 'always_invoice');
    assert.equal(change.billing_cycle_anchor, undefined);
    assert.deepEqual(change.items, [
      { id: 'si_1', price: 'price_growth_yearly', quantity: 1 },
    ]);
    // A plan change leaves the credits schedule as it is: a subscription
    // sold before monthly credits keeps its year at once.
    const updates = called('subscriptions.update').map(([, b]) => b as any);
    assert.ok(updates.every((b) => !('credits_schedule' in (b.metadata || {}))));
    assert.equal(change.metadata, undefined);
  });

  const upgrade = () =>
    service().subscribe(
      'unique',
      'org1',
      'user1',
      { billing: 'PRO', period: 'MONTHLY' } as any,
      false,
    );
  const updates = () =>
    called('subscriptions.update').map(([, body]) => body as any);

  it('turns tax on before an upgrade on a subscription without it', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    localPlan = { subscriptionTier: 'GROWTH' };

    await upgrade();

    const tax = updates().findIndex(
      (b) => b.automatic_tax?.enabled && !b.items && !b.metadata,
    );
    const change = updates().findIndex((b) => b.items);
    assert.ok(tax >= 0 && tax < change);
  });

  it('leaves tax alone when the subscription already has it', async () => {
    subs = [
      on('GROWTH', 'MONTHLY', { automatic_tax: { enabled: true } as any }),
    ];
    localPlan = { subscriptionTier: 'GROWTH' };

    await upgrade();

    const change = updates().findIndex((b) => b.items);
    assert.ok(change >= 0);
    assert.equal(
      updates()
        .slice(0, change)
        .filter((b) => b.automatic_tax).length,
      0,
    );
  });

  it('still upgrades when Stripe refuses to turn tax on', async () => {
    subs = [on('GROWTH', 'MONTHLY')];
    localPlan = { subscriptionTier: 'GROWTH' };
    const saved = Object.getPrototypeOf(probe.subscriptions).update;
    fake(probe.subscriptions, {
      update: async (id: string, body: any) => {
        if (body.automatic_tax && !body.metadata) {
          calls.push({ method: 'subscriptions.update', args: [id, body] });
          throw new Error('customer_tax_location_invalid');
        }
        return saved(id, body);
      },
    });
    try {
      const result = await upgrade();
      assert.equal((result as any).portal, undefined);
      assert.ok(updates().some((b) => b.automatic_tax && !b.metadata));
      assert.ok(updates().some((b) => b.items));
    } finally {
      fake(probe.subscriptions, { update: saved });
    }
  });

  it('still takes the withdrawal flag an older app sends, and keeps it and the credits schedule out of Stripe', async () => {
    subs = [
      on('GROWTH', 'MONTHLY', { metadata: { credits_schedule: 'monthly' } }),
    ];
    localPlan = { subscriptionTier: 'GROWTH' };
    // A blank value would unset the stamp, and with it monthly credits.
    await service().subscribe(
      'unique',
      'org1',
      'user1',
      {
        billing: 'GROWTH',
        period: 'YEARLY',
        withdrawalWaiver: true,
        credits_schedule: '',
      } as any,
      false,
    );
    const updates = called('subscriptions.update').map(([, b]) => b as any);
    assert.ok(updates.some((b) => b.items));
    const written = updates.find((b) => b.metadata?.uniqueId);
    assert.equal('withdrawalWaiver' in written.metadata, false);
    assert.equal('credits_schedule' in written.metadata, false);
  });

  it('carries the credits schedule a downgrade at renewal finds, and adds none', async () => {
    const saved = [
      Object.getPrototypeOf(probe.subscriptionSchedules).create,
      Object.getPrototypeOf(probe.subscriptionSchedules).update,
    ];
    fake(probe.subscriptionSchedules, {
      create: record('subscriptionSchedules.create', () => ({
        id: 'sub_sched_1',
        phases: [{ start_date: 100 }],
        current_phase: { start_date: 100 },
      })),
      update: record('subscriptionSchedules.update', () => ({})),
    });
    const renewal = async (metadata: Record<string, string>) => {
      calls = [];
      subs = [on('GROWTH', 'MONTHLY', { metadata })];
      localPlan = { subscriptionTier: 'GROWTH' };
      const result = await service().subscribe(
        'unique',
        'org1',
        'user1',
        { billing: 'CREATOR', period: 'YEARLY' } as any,
        false,
      );
      assert.equal((result as any).scheduledAt?.getTime(), 5_000_000);
      const [, body] = called('subscriptionSchedules.update')[0] as any[];
      return body.phases[1].metadata;
    };
    try {
      assert.equal((await renewal({ credits_schedule: 'monthly' })).credits_schedule, 'monthly');
      assert.equal('credits_schedule' in (await renewal({})), false);
      assert.ok(
        called('subscriptions.update').every(
          ([, b]: any) => !('credits_schedule' in (b.metadata || {})),
        ),
      );
    } finally {
      fake(probe.subscriptionSchedules, { create: saved[0], update: saved[1] });
    }
  });

  // The retention offer (half off for three months, monthly plans only) and
  // a coupon that never ends, as Stripe lists them with the coupon expanded.
  const retention = {
    id: 'di_retention',
    source: {
      coupon: {
        id: 'PQ_RETENTION_50',
        duration: 'repeating',
        duration_in_months: 3,
      },
    },
  };
  const forever = {
    id: 'di_forever',
    source: { coupon: { id: 'FRIENDS', duration: 'forever' } },
  };
  const subscribeTo = (billing: string, period: 'MONTHLY' | 'YEARLY') =>
    service().subscribe(
      'unique',
      'org1',
      'user1',
      { billing, period } as any,
      false,
    );
  // Schedules faked for the downgrades at renewal below.
  const withSchedules = async (
    update: (id: string, body: any) => unknown,
    run: () => Promise<void>,
  ) => {
    const methods = Object.getPrototypeOf(probe.subscriptionSchedules);
    const saved = [methods.create, methods.update];
    fake(probe.subscriptionSchedules, {
      create: record('subscriptionSchedules.create', () => ({
        id: 'sub_sched_new',
        phases: [{ start_date: 100 }],
        current_phase: { start_date: 100 },
      })),
      update: record('subscriptionSchedules.update', update),
    });
    try {
      await run();
    } finally {
      fake(probe.subscriptionSchedules, { create: saved[0], update: saved[1] });
    }
  };

  it('shows no price when the preview fails, not $0', async (t) => {
    t.mock.method(Logger, 'error', () => undefined);
    subs = [on('GROWTH', 'MONTHLY')];
    const saved = Object.getPrototypeOf(probe.invoices).createPreview;
    fake(probe.invoices, {
      createPreview: async () => {
        throw new Error('customer_tax_location_invalid');
      },
    });
    try {
      assert.deepEqual(await preview('PRO', 'MONTHLY'), { price: null });
    } finally {
      fake(probe.invoices, { createPreview: saved });
    }
  });

  it('previews a switch to yearly without a monthly-only discount', async () => {
    const previewed = () => called('invoices.createPreview').at(-1)![0] as any;

    subs = [
      on('GROWTH', 'MONTHLY', { discounts: [retention, forever] as any }),
    ];
    await preview('PRO', 'YEARLY');
    assert.deepEqual(previewed().discounts, [{ discount: 'di_forever' }]);

    subs = [on('GROWTH', 'MONTHLY', { discounts: [retention] as any })];
    await preview('GROWTH', 'YEARLY');
    assert.equal(previewed().discounts, '');

    // A monthly upgrade keeps it, and so does one with nothing to drop.
    await preview('PRO', 'MONTHLY');
    assert.equal('discounts' in previewed(), false);
    subs = [on('GROWTH', 'MONTHLY', { discounts: [forever] as any })];
    await preview('PRO', 'YEARLY');
    assert.equal('discounts' in previewed(), false);
  });

  it('drops a monthly-only discount with the switch to yearly itself, and keeps it on a monthly change', async () => {
    localPlan = { subscriptionTier: 'GROWTH' };
    const tax = { automatic_tax: { enabled: true } as any };

    subs = [
      on('GROWTH', 'MONTHLY', {
        discounts: [retention, forever] as any,
        ...tax,
      }),
    ];
    await subscribeTo('GROWTH', 'YEARLY');
    // Only in the update that is applied once the year is paid: a declined
    // year leaves the month running with its discount.
    const dropping = updates().filter((b) => 'discounts' in b);
    assert.equal(dropping.length, 1);
    assert.equal(dropping[0].payment_behavior, 'pending_if_incomplete');
    assert.ok(dropping[0].items);
    assert.deepEqual(dropping[0].discounts, [{ discount: 'di_forever' }]);

    // In a trial too: the year is billed when it ends.
    calls = [];
    subs = [
      on('GROWTH', 'MONTHLY', {
        status: 'trialing',
        discounts: [retention] as any,
        ...tax,
      }),
    ];
    await subscribeTo('PRO', 'YEARLY');
    const inTrial = updates().filter((b) => 'discounts' in b);
    assert.equal(inTrial.length, 1);
    assert.ok(inTrial[0].items);
    assert.equal(inTrial[0].discounts, '');

    calls = [];
    subs = [on('GROWTH', 'MONTHLY', { discounts: [retention] as any, ...tax })];
    await upgrade();
    assert.ok(updates().some((b) => b.items));
    assert.equal(updates().filter((b) => 'discounts' in b).length, 0);
  });

  it('starts a yearly price at renewal without a monthly-only discount', async () => {
    localPlan = { subscriptionTier: 'GROWTH' };
    const phases = () =>
      (called('subscriptionSchedules.update').at(-1) as any[])[1].phases;
    await withSchedules(
      () => ({}),
      async () => {
        subs = [on('GROWTH', 'MONTHLY', { discounts: [retention] as any })];
        await subscribeTo('CREATOR', 'YEARLY');
        // The month already running keeps it; the year does not.
        assert.deepEqual(phases()[0].discounts, [{ discount: 'di_retention' }]);
        assert.equal(phases()[1].discounts, '');

        subs = [on('GROWTH', 'MONTHLY', { discounts: [retention] as any })];
        await subscribeTo('CREATOR', 'MONTHLY');
        assert.deepEqual(phases()[1].discounts, [{ discount: 'di_retention' }]);
      },
    );
  });

  it('leaves a cancellation in place when the upgrade asked for is declined', async () => {
    subs = [
      on('GROWTH', 'MONTHLY', {
        cancel_at_period_end: true,
        automatic_tax: { enabled: true } as any,
      }),
    ];
    localPlan = { subscriptionTier: 'GROWTH' };
    const saved = Object.getPrototypeOf(probe.subscriptions).update;
    fake(probe.subscriptions, {
      update: record('subscriptions.update', (id, body) =>
        body.items
          ? {
              id,
              pending_update: { expires_at: 1 },
              latest_invoice: {
                hosted_invoice_url: 'https://invoice.stripe.test/in_up',
              },
            }
          : subs.find((s) => s.id === id),
      ),
    });
    try {
      assert.deepEqual(await upgrade(), {
        portal: 'https://invoice.stripe.test/in_up',
      });
      assert.ok(updates().every((b) => !('cancel_at_period_end' in b)));
    } finally {
      fake(probe.subscriptions, { update: saved });
    }
  });

  it('lifts a cancellation with a change that goes through', async () => {
    localPlan = { subscriptionTier: 'GROWTH' };
    const cancelled = {
      cancel_at_period_end: true,
      automatic_tax: { enabled: true } as any,
    };

    // A paid upgrade: after it, with the bookkeeping.
    subs = [on('GROWTH', 'MONTHLY', cancelled)];
    await upgrade();
    const change = updates().findIndex((b) => b.items);
    assert.ok(
      updates()
        .slice(0, change)
        .every((b) => !('cancel_at_period_end' in b)),
    );
    const after = updates().slice(change + 1);
    assert.equal(after.length, 1);
    assert.equal(after[0].cancel_at_period_end, false);
    assert.ok(after[0].metadata);

    // In a trial: with the change itself.
    calls = [];
    subs = [on('GROWTH', 'MONTHLY', { ...cancelled, status: 'trialing' })];
    await upgrade();
    assert.equal(updates().find((b) => b.items).cancel_at_period_end, false);
    assert.equal(
      updates().filter((b) => 'cancel_at_period_end' in b).length,
      1,
    );
  });

  it('sets a cancellation again when the downgrade it was lifted for fails', async (t) => {
    t.mock.method(Logger, 'error', () => undefined);
    subs = [on('GROWTH', 'MONTHLY', { cancel_at_period_end: true })];
    localPlan = { subscriptionTier: 'GROWTH' };
    const portal = Object.getPrototypeOf(probe.billingPortal.sessions).create;
    fake(probe.billingPortal.sessions, {
      create: async () => ({ url: 'https://billing.stripe.test/portal' }),
    });
    try {
      await withSchedules(
        () => {
          throw new Error('schedule refused');
        },
        async () => {
          assert.deepEqual(await subscribeTo('CREATOR', 'MONTHLY'), {
            portal: 'https://billing.stripe.test/portal',
          });
        },
      );
      assert.deepEqual(
        calls
          .map(({ method, args }) =>
            method === 'subscriptions.update'
              ? `update cancel_at_period_end=${(args[1] as any).cancel_at_period_end}`
              : method,
          )
          .filter(
            (step) =>
              step.startsWith('update') ||
              step.startsWith('subscriptionSchedules'),
          ),
        [
          'update cancel_at_period_end=false',
          'subscriptionSchedules.create',
          'subscriptionSchedules.update',
          'subscriptionSchedules.release',
          'update cancel_at_period_end=true',
        ],
      );
      assert.deepEqual(called('subscriptionSchedules.release'), [
        ['sub_sched_new'],
      ]);
    } finally {
      fake(probe.billingPortal.sessions, { create: portal });
    }
  });

  it('writes only the fields meant for it into a subscription, and its own keys over them', async () => {
    // A hand-made body: the server's keys, which the webhooks act on.
    const body = {
      billing: 'GROWTH',
      period: 'YEARLY',
      utm: 'newsletter',
      service: 'someone-else',
      organizationId: 'org_other',
      late_payment_invoice: 'in_forged',
      userId: 'user_other',
    };
    const expectOurs = (metadata: Record<string, unknown>) => {
      assert.equal(metadata.service, 'postqueen');
      assert.equal(metadata.userId, 'user1');
      assert.equal(metadata.utm, 'newsletter');
      assert.equal(metadata.billing, 'GROWTH');
      assert.equal('late_payment_invoice' in metadata, false);
    };

    // A plan change.
    subs = [on('GROWTH', 'MONTHLY')];
    localPlan = { subscriptionTier: 'GROWTH' };
    await service().subscribe('unique', 'org1', 'user1', body as any, false);
    const written = updates().find((b) => b.metadata?.uniqueId).metadata;
    expectOurs(written);
    assert.equal('organizationId' in written, false);

    // A first checkout.
    calls = [];
    subs = [];
    localPlan = null;
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        url: 'https://checkout.stripe.test/c',
      })),
    });
    try {
      await service().subscribe('unique', 'org1', 'user1', body as any, false);
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    const [session] = called('checkout.sessions.create')[0] as any[];
    expectOurs(session.subscription_data.metadata);
    assert.equal(session.subscription_data.metadata.organizationId, 'org1');
  });

  it("writes a plan change's ad ids only with a yes, while an ads platform is configured", async () => {
    const changed = async (measuring: boolean) => {
      calls = [];
      subs = [on('GROWTH', 'MONTHLY')];
      localPlan = { subscriptionTier: 'GROWTH' };
      await service({ isEnabled: () => measuring }).subscribe(
        'unique',
        'org1',
        'user1',
        {
          billing: 'GROWTH',
          period: 'YEARLY',
          fbc: 'fb.1.1.abc',
          twclid: 'tw1',
        } as any,
        false,
        { adsConsent: '1', ip: '203.0.113.7', userAgent: 'Mozilla/5.0' },
      );
      return updates().find((b) => b.metadata?.uniqueId).metadata;
    };

    const measured = await changed(true);
    assert.equal(measured.fbc, 'fb.1.1.abc');
    assert.equal(measured.twclid, 'tw1');

    const unmeasured = await changed(false);
    assert.equal('fbc' in unmeasured, false);
    assert.equal('twclid' in unmeasured, false);
    assert.equal(unmeasured.billing, 'GROWTH');
  });

  it('takes promotion codes on a monthly checkout only, as Postiz does', async () => {
    subs = [];
    localPlan = null;
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        url: 'https://checkout.stripe.test/c',
      })),
    });
    try {
      for (const period of ['MONTHLY', 'YEARLY']) {
        await service().subscribe(
          'unique',
          'org1',
          'user1',
          { billing: 'PRO', period } as any,
          false,
        );
      }
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    assert.deepEqual(
      called('checkout.sessions.create').map(
        ([session]: any[]) => session.allow_promotion_codes,
      ),
      [true, false],
    );
  });

  // The ads pixel keys a first checkout writes

  const checkoutOnce = async (
    allowTrial: boolean,
    body: Record<string, unknown>,
    adsConsent: '1' | '0' = '1',
    // an ads platform is configured (TrackService.isEnabled)
    measuring = true,
  ) => {
    subs = [];
    localPlan = null;
    calls = [];
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        url: 'https://checkout.stripe.test/c',
      })),
    });
    try {
      await service({ isEnabled: () => measuring }).subscribe(
        'unique',
        'org1',
        'user1',
        { billing: 'PRO', period: 'MONTHLY', ...body } as any,
        allowTrial,
        { adsConsent, ip: '203.0.113.7', userAgent: 'U'.repeat(600) },
      );
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    return called('checkout.sessions.create')[0][0] as any;
  };

  it("writes the answer on ads measurement, and with a yes the checkout's address and browser, over anything a body says", async () => {
    const forged = {
      client_ip: '6.6.6.6',
      client_ua: 'forged',
      ttclid: 'ttc1',
      ttp: 'ttp1',
      gclid: 'g1',
      wbraid: 'w1',
      gbraid: 'gb1',
      ads_consent: '0',
    };
    const yes = (await checkoutOnce(false, forged, '1')).subscription_data
      .metadata;
    assert.equal(yes.ads_consent, '1');
    assert.equal(yes.client_ip, '203.0.113.7');
    // the visitor id of the ads pixels (the `track` cookie)
    assert.equal(yes.ud, 'unique');
    // cut to a Stripe metadata value
    assert.equal(yes.client_ua, 'U'.repeat(500));
    for (const [key, value] of Object.entries({
      ttclid: 'ttc1',
      ttp: 'ttp1',
      gclid: 'g1',
      wbraid: 'w1',
      gbraid: 'gb1',
    })) {
      assert.equal(yes[key], value, key);
    }

    // without a yes no address, browser or ad id is kept, and a body's yes
    // is not the server's; the plan and the visit's attribution are, as before
    const no = (
      await checkoutOnce(
        false,
        { ...forged, ads_consent: '1', utm: 'newsletter' },
        '0',
      )
    ).subscription_data.metadata;
    assert.equal(no.ads_consent, '0');
    for (const key of [
      'ud',
      'client_ip',
      'client_ua',
      'fbc',
      'fbp',
      'twclid',
      'li_fat_id',
      'ttclid',
      'ttp',
      'gclid',
      'wbraid',
      'gbraid',
    ]) {
      assert.equal(key in no, false, key);
    }
    assert.equal(no.utm, 'newsletter');
    assert.equal(no.billing, 'PRO');
  });

  it('keeps the yes, but no address, browser or ad id, while no ads platform is configured', async () => {
    const body = {
      fbc: 'fb.1.1.abc',
      fbp: 'fb.1.2.def',
      twclid: 'tw1',
      li_fat_id: 'li1',
      ttclid: 'ttc1',
      ttp: 'ttp1',
      gclid: 'g1',
      wbraid: 'w1',
      gbraid: 'gb1',
      utm: 'newsletter',
    };
    const adKeys = Object.keys(body).filter((key) => key !== 'utm');

    // the hosted checkout
    const hosted = (await checkoutOnce(false, body, '1', false))
      .subscription_data.metadata;

    // the embedded one
    calls = [];
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        client_secret: 'cs_secret',
      })),
    });
    try {
      await new StripeService(
        { ...subscriptionService, getCode: async () => null } as any,
        organizationService as any,
        { getUserById: async () => ({ id: 'user1', email: 'a@b.co' }) } as any,
        { isEnabled: () => false } as any,
        { inAppNotification: async () => ({}) } as any,
        { announce: async () => false } as any,
      ).embedded(
        'unique',
        'org1',
        'user1',
        { billing: 'PRO', period: 'MONTHLY', ...body } as any,
        false,
        { adsConsent: '1', ip: '203.0.113.7', userAgent: 'Mozilla/5.0' },
      );
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    const embedded = (called('checkout.sessions.create')[0][0] as any)
      .subscription_data.metadata;

    for (const [name, metadata] of [
      ['hosted', hosted],
      ['embedded', embedded],
    ] as const) {
      // for the day a platform is configured: a trial that becomes a paid
      // plan after that still sends its Subscribe
      assert.equal(metadata.ads_consent, '1', name);
      for (const key of ['ud', 'client_ip', 'client_ua', ...adKeys]) {
        assert.equal(key in metadata, false, `${name} ${key}`);
      }
      assert.equal(metadata.utm, 'newsletter', name);
    }
  });

  it('says on the way back from the embedded checkout whether it had a trial', async () => {
    subs = [];
    localPlan = null;
    calls = [];
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        client_secret: 'cs_secret',
      })),
    });
    try {
      const embedding = new StripeService(
        { ...subscriptionService, getCode: async () => null } as any,
        organizationService as any,
        { getUserById: async () => ({ id: 'user1', email: 'a@b.co' }) } as any,
        {} as any,
        { inAppNotification: async () => ({}) } as any,
        { announce: async () => false } as any,
      );
      for (const allowTrial of [false, true]) {
        await embedding.embedded(
          'unique',
          'org1',
          'user1',
          { billing: 'PRO', period: 'YEARLY' } as any,
          allowTrial,
        );
      }
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    const [noTrial, trial] = called('checkout.sessions.create').map(
      ([session]: any[]) => session,
    );
    assert.match(noTrial.return_url, /[?&]trialStart=false&/);
    assert.equal('trial_period_days' in noTrial.subscription_data, false);
    assert.match(trial.return_url, /[?&]trialStart=true&/);
    assert.equal(trial.subscription_data.trial_period_days, 7);
  });

  it('says on the way back whether the checkout had a trial', async () => {
    const session = await checkoutOnce(false, {});
    assert.match(session.success_url, /[?&]trialStart=false&/);
    assert.doesNotMatch(session.success_url, /trialStart=true/);
  });
});

describe('the sales card for a paid invoice', () => {
  let posted: any[];
  const withSales = () =>
    new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      { inAppNotification: async () => ({}) } as any,
      { announce: async (sale: any) => posted.push(sale) } as any,
    );
  const paid = (
    id: string,
    created: number,
    extra: Partial<Stripe.Invoice> = {},
  ): Partial<Stripe.Invoice> => ({
    id,
    created,
    customer: 'cus_1',
    amount_paid: 4900,
    currency: 'usd',
    billing_reason: 'subscription_cycle',
    parent: { subscription_details: { subscription: 'sub_1' } } as any,
    lines: { data: [] } as any,
    metadata: {},
    ...extra,
  });
  const announce = (invoice: Partial<Stripe.Invoice>) =>
    (withSales() as any).announceInvoice(invoice, true);

  let savedRetrieve: unknown;
  let savedCustomer: unknown;
  before(() => {
    savedRetrieve = Object.getPrototypeOf(probe.invoices).retrieve;
    savedCustomer = Object.getPrototypeOf(probe.customers).retrieve;
    fake(probe.invoices, {
      retrieve: async (id: string) => invoices.find((i) => i.id === id),
    });
    fake(probe.customers, { retrieve: async () => ({ metadata: {} }) });
  });
  after(() => {
    fake(probe.invoices, { retrieve: savedRetrieve });
    fake(probe.customers, { retrieve: savedCustomer });
  });
  beforeEach(() => {
    posted = [];
    subs = [
      sub('sub_1', 100, {
        metadata: {
          service: 'postqueen',
          utm: 'postqueen.ai',
          utm_medium: 'landing',
        },
      }),
    ];
  });

  it('calls the first money a subscription takes its sale', async () => {
    invoices = [paid('in_1', 200, { billing_reason: 'subscription_create' })];
    await announce(invoices[0]);
    assert.equal(posted[0].kind, 'subscription');
    assert.equal(posted[0].paymentNumber, 1);
    assert.equal(posted[0].attribution.source, 'postqueen.ai');
    assert.equal(posted[0].attribution.medium, 'landing');
  });

  it('hands the card no name, address, sign-up date or link', async () => {
    invoices = [
      paid('in_1', 200, {
        billing_reason: 'subscription_create',
        customer_name: 'Jane Doe',
        customer_email: 'jane.doe@example.com',
      }),
    ];
    await announce(invoices[0]);
    for (const key of [
      'organizationName',
      'customerName',
      'customerEmail',
      'signedUpAt',
      'link',
    ]) {
      assert.equal(key in posted[0], false, key);
    }
    assert.doesNotMatch(JSON.stringify(posted[0]), /jane/i);
  });

  it('a trial ended early from Billing is a conversion, not an upgrade', async () => {
    subs[0].trial_end = 150;
    invoices = [
      paid('in_trial', 100, { amount_paid: 0 }),
      paid('in_1', 200, { billing_reason: 'subscription_update' }),
    ];
    await announce(invoices[1]);
    assert.equal(posted[0].kind, 'trial_converted');
  });

  it('tells a renewal from an upgrade once the subscription has paid', async () => {
    invoices = [
      paid('in_1', 100, { billing_reason: 'subscription_create' }),
      paid('in_2', 200),
      paid('in_3', 300, { billing_reason: 'subscription_update' }),
    ];
    await announce(invoices[1]);
    await announce(invoices[2]);
    assert.deepEqual(
      posted.map((p) => [p.kind, p.paymentNumber]),
      [
        ['renewal', 2],
        ['upgrade', 3],
      ],
    );
  });

  it('leaves a checkout payment and a $0 invoice to the paths that own them', async () => {
    invoices = [
      paid('in_pack', 100, { parent: null, metadata: { kind: 'credit_pack' } }),
      paid('in_trial', 200, { amount_paid: 0 }),
    ];
    await announce(invoices[0]);
    await announce(invoices[1]);
    assert.equal(posted.length, 0);
  });
});

describe('a released card check', () => {
  it('is not a refund: nothing is acted on or announced', async () => {
    let announced = false;
    const watching = new StripeService(
      {
        ...subscriptionService,
        claimStripeEvent: async () => 'claimed',
        completeStripeEvent: async () => ({}),
        releaseStripeEvent: async () => ({}),
      } as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      { inAppNotification: async () => ({}) } as any,
      {
        announce: async () => {
          announced = true;
          return false;
        },
      } as any,
    );
    const result = await watching.processWebhook({
      id: 'evt_hold',
      type: 'charge.refunded',
      livemode: false,
      data: {
        object: {
          id: 'ch_hold',
          object: 'charge',
          captured: false,
          amount: 100,
          amount_refunded: 100,
          customer: 'cus_1',
          metadata: {},
        },
      },
    } as unknown as Stripe.Event);

    assert.equal((result as { ok?: boolean }).ok, true);
    assert.equal(announced, false);
    assert.equal(calls.length, 0);
  });
});

describe('a full refund', () => {
  // The invoice the refunded charge's PaymentIntent paid.
  let paidInvoice: string;

  // What this block replaces, put back after it. The SDK's own methods are
  // not enumerable, so each one is saved by name.
  const faked: [object, string][] = [
    [probe.invoices, 'retrieve'],
    [probe.invoicePayments, 'list'],
    [probe.paymentIntents, 'retrieve'],
  ];
  let saved: unknown[];
  before(() => {
    saved = faked.map(
      ([resource, method]) => Object.getPrototypeOf(resource)[method],
    );
    fake(probe.invoices, {
      retrieve: async (id: string) => invoices.find((i) => i.id === id),
    });
    fake(probe.invoicePayments, {
      list: async () => ({ data: [{ invoice: paidInvoice }] }),
    });
    // Not a credits pack: the plan's own payment.
    fake(probe.paymentIntents, { retrieve: async () => ({ metadata: {} }) });
  });
  after(() => {
    faked.forEach(([resource, method], i) =>
      fake(resource, { [method]: saved[i] }),
    );
  });

  // A line for the period [start, end]: the subscription's own charge for
  // it, or a proration (a change in the middle of a period).
  const line = (start: number, end: number, proration = false, amount = 4900) => ({
    amount,
    period: { start, end },
    parent: {
      type: 'subscription_item_details',
      subscription_item_details: { proration },
    },
  });
  const invoice = (
    id: string,
    billing_reason: Stripe.Invoice.BillingReason,
    lines: ReturnType<typeof line>[],
  ): Partial<Stripe.Invoice> => ({
    id,
    customer: 'cus_1',
    total: 4900,
    billing_reason,
    parent: { subscription_details: { subscription: 'sub_1' } } as any,
    lines: { data: lines } as any,
  });
  // The subscription in the period [start, end], `latest` its latest invoice.
  const running = (start: number, end: number, latest: string) =>
    sub('sub_1', 100, {
      latest_invoice: latest as any,
      items: {
        data: [
          {
            price: proPrice,
            current_period_start: start,
            current_period_end: end,
          },
        ],
      } as any,
    });
  // An upgrade in the middle of [200, 300]: the old price credited and the
  // new one charged for what is left of the period, both prorations.
  const upgrade = (id: string) =>
    invoice(id, 'subscription_update', [
      line(250, 300, true, -4900),
      line(250, 300, true, 9900),
    ]);
  const refund = (invoiceId: string) => {
    paidInvoice = invoiceId;
    return service().chargeRefunded({
      data: {
        object: {
          id: 'ch_1',
          customer: 'cus_1',
          refunded: true,
          payment_intent: 'pi_1',
        },
      },
    } as unknown as Stripe.ChargeRefundedEvent);
  };

  it('ends a plan whose running period is refunded', async () => {
    subs = [running(300, 400, 'in_2')];
    invoices = [
      invoice('in_1', 'subscription_create', [line(200, 300)]),
      invoice('in_2', 'subscription_cycle', [line(300, 400)]),
    ];
    const result = await refund('in_2');
    assert.deepEqual(called('subscriptions.cancel')[0], [
      'sub_1',
      { invoice_now: false, prorate: false },
    ]);
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
    // Told in the app; Stripe emails the refund receipt.
    const [told] = called('inAppNotification');
    assert.equal(told[1], 'Your PostQueen payment was refunded');
    assert.equal(told[3], false);
  });

  it('ends a plan whose trial was ended early from Billing', async () => {
    // Stripe bills that first period as `subscription_update`.
    subs = [running(200, 300, 'in_1')];
    invoices = [invoice('in_1', 'subscription_update', [line(200, 300)])];
    const result = await refund('in_1');
    assert.equal(called('subscriptions.cancel').length, 1);
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('ends a plan when its period is refunded after an upgrade was paid', async () => {
    // The upgrade is the latest invoice; the period's own charge is not.
    subs = [running(200, 300, 'in_2')];
    invoices = [
      invoice('in_1', 'subscription_create', [line(200, 300)]),
      upgrade('in_2'),
    ];
    const result = await refund('in_1');
    assert.equal(called('subscriptions.cancel').length, 1);
    assert.equal(result.revoked, true);
  });

  it('ends a classic-mode plan whose switch to yearly is refunded', async () => {
    // Classic billing restarts the period at the switch and bills the year
    // as one line; flexible billing bills the switch as prorations.
    subs = [running(250, 1250, 'in_2')];
    invoices = [
      invoice('in_1', 'subscription_create', [line(200, 300)]),
      invoice('in_2', 'subscription_update', [
        line(250, 300, true, -2450),
        line(250, 1250, false, 99000),
      ]),
    ];
    const result = await refund('in_2');
    assert.equal(called('subscriptions.cancel').length, 1);
    assert.equal(result.revoked, true);
  });

  it('keeps the plan when only an upgrade’s difference is refunded', async () => {
    subs = [running(200, 300, 'in_2')];
    invoices = [
      invoice('in_1', 'subscription_create', [line(200, 300)]),
      upgrade('in_2'),
    ];
    const result = await refund('in_2');
    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'still subscribed');
  });

  it('keeps a yearly plan when the month before the switch is refunded', async () => {
    // Flexible billing keeps the period's start and moves its end a year on.
    subs = [running(200, 1200, 'in_2')];
    invoices = [
      invoice('in_1', 'subscription_update', [line(200, 300)]),
      invoice('in_2', 'subscription_update', [
        line(250, 300, true, -4900),
        line(250, 1200, true, 99000),
      ]),
    ];
    const result = await refund('in_1');
    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(result.reason, 'still subscribed');
  });

  it('keeps the plan when a past period is refunded', async () => {
    subs = [running(300, 400, 'in_2')];
    invoices = [
      invoice('in_1', 'subscription_create', [line(200, 300)]),
      invoice('in_2', 'subscription_cycle', [line(300, 400)]),
    ];
    const result = await refund('in_1');
    assert.equal(called('subscriptions.cancel').length, 0);
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'still subscribed');
  });
});

describe('a founding member’s plan', () => {
  // What the refunded or disputed charge is found through: its PaymentIntent,
  // the invoice that PaymentIntent paid, and the checkout it came from.
  let intent: { metadata: Record<string, string> };
  let paidInvoice: string | undefined;
  let session: Partial<Stripe.Checkout.Session> | undefined;

  const charge = {
    id: 'ch_1',
    customer: 'cus_1',
    refunded: true,
    payment_intent: 'pi_1',
  };

  // What this block replaces, put back after it, as in the block above.
  const faked: [object, string][] = [
    [probe.invoices, 'retrieve'],
    [probe.invoicePayments, 'list'],
    [probe.paymentIntents, 'retrieve'],
    [probe.checkout.sessions, 'list'],
    [probe.charges, 'retrieve'],
  ];
  let saved: unknown[];
  before(() => {
    saved = faked.map(
      ([resource, method]) => Object.getPrototypeOf(resource)[method],
    );
    fake(probe.invoices, {
      retrieve: async (id: string) => invoices.find((i) => i.id === id),
    });
    fake(probe.invoicePayments, {
      list: async () => ({
        data: paidInvoice ? [{ invoice: paidInvoice }] : [],
      }),
    });
    fake(probe.paymentIntents, { retrieve: async () => intent });
    fake(probe.checkout.sessions, {
      list: record('checkout.sessions.list', () => ({
        data: session ? [session] : [],
      })),
    });
    fake(probe.charges, { retrieve: async () => charge });
  });
  after(() => {
    faked.forEach(([resource, method], i) =>
      fake(resource, { [method]: saved[i] }),
    );
  });

  // An invoice of org1's customer with one line.
  const paid = (
    id: string,
    description: string,
    extra: Partial<Stripe.Invoice> = {},
  ): Partial<Stripe.Invoice> => ({
    id,
    customer: 'cus_1',
    metadata: {},
    parent: null,
    lines: { data: [{ description }] } as any,
    ...extra,
  });
  const founding = { service: 'postqueen', organizationId: 'org1' };

  beforeEach(() => {
    localSub = { isLifetime: true };
    intent = { metadata: {} };
    paidInvoice = undefined;
    session = undefined;
    // The monthly plan they had before they bought the founding one.
    subs = [sub('sub_old', 100, { status: 'canceled' })];
    invoices = [
      paid('in_month', '1 × PRO (at $49.00 / month)', {
        parent: { subscription_details: { subscription: 'sub_old' } } as any,
      }),
      paid('in_founding', 'PostQueen — founding member', {
        metadata: { ...founding, lifetime_charge: '1' },
      }),
      paid('in_retention', 'PostQueen — founding member (retention)', {
        metadata: { ...founding, lifetime_retention: '1', lifetime_charge: '1' },
      }),
      // A checkout paid at once makes its invoice with no metadata.
      paid('in_checkout', 'PostQueen — founding member'),
    ];
  });

  const refund = () =>
    service().chargeRefunded({
      data: { object: charge },
    } as unknown as Stripe.ChargeRefundedEvent);
  const dispute = () =>
    service().disputeCreated({
      data: {
        object: { id: 'dp_1', status: 'needs_response', charge: 'ch_1' },
      },
    } as unknown as Stripe.ChargeDisputeCreatedEvent);

  it('stays when a month paid before it is refunded', async () => {
    paidInvoice = 'in_month';
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'founding plan');
  });

  it('ends when the deferred founding fee is refunded', async () => {
    paidInvoice = 'in_founding';
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('ends when the retention offer that bought it is refunded', async () => {
    // Half the founding fee, paid instead of it: the plan's only payment.
    paidInvoice = 'in_retention';
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('ends when a checkout paid at once is refunded, by its invoice line', async () => {
    paidInvoice = 'in_checkout';
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('ends when a founding fee charged before it had an invoice is refunded', async () => {
    intent = { metadata: { ...founding, lifetime_charge: '1' } };
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('ends when a checkout from before checkouts made invoices is refunded', async () => {
    session = { id: 'cs_1', mode: 'payment', metadata: founding };
    const result = await refund();
    assert.deepEqual(called('checkout.sessions.list')[0], [
      { payment_intent: 'pi_1', limit: 1 },
    ]);
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('stays, and the charge is logged, when it cannot be placed', async (t) => {
    const warn = t.mock.method(Logger, 'warn', () => undefined);
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'founding plan');
    const lines = warn.mock.calls.map((c) => String(c.arguments[0]));
    assert.ok(lines.some((line) => line.includes('ch_1')));
    assert.ok(!lines.some((line) => /cus_1|org1|pi_1/.test(line)));
  });

  it('stays when a month paid before it is disputed', async () => {
    paidInvoice = 'in_month';
    const result = await dispute();
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'founding plan');
  });

  it('is suspended when the founding fee is disputed', async () => {
    paidInvoice = 'in_founding';
    const result = await dispute();
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
  });

  it('changes nothing for a customer without one', async () => {
    // The same refund ends a plan as it always did, and nothing is looked up
    // to place the charge.
    localSub = { isLifetime: false };
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 1);
    assert.equal(result.revoked, true);
    assert.equal(called('checkout.sessions.list').length, 0);
  });

  it('leaves a store plan when a month paid on the web before it is refunded', async () => {
    localSub = { isLifetime: false, provider: 'revenuecat' };
    paidInvoice = 'in_month';
    const result = await refund();
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'another provider');
  });

  it('leaves a plan our team set up when an old web charge is disputed', async () => {
    localSub = { isLifetime: false, provider: 'manual' };
    paidInvoice = 'in_month';
    const result = await dispute();
    assert.equal(called('revokeLocalSubscription').length, 0);
    assert.equal(result.reason, 'another provider');
  });
});

describe('an admin refund', () => {
  // The charges Stripe holds, by id, and what this block replaces.
  let charges: Record<
    string,
    { id: string; customer: string | null; disputed?: boolean }
  >;
  // Each charge's disputes, by status.
  let disputes: Record<string, string[]>;
  const faked: [object, string][] = [
    [probe.charges, 'retrieve'],
    [probe.charges, 'list'],
    [probe.refunds, 'create'],
    [probe.disputes, 'list'],
  ];
  let saved: unknown[];
  before(() => {
    saved = faked.map(
      ([resource, method]) => Object.getPrototypeOf(resource)[method],
    );
    fake(probe.charges, {
      retrieve: async (id: string) => {
        if (!charges[id]) {
          throw new Error('No such charge');
        }
        return charges[id];
      },
      list: async () => ({
        data: Object.values(charges).map((charge) => ({
          status: 'succeeded',
          refunded: false,
          ...charge,
        })),
      }),
    });
    fake(probe.refunds, {
      create: record('refunds.create', (body) => ({ id: 're_1', ...body })),
    });
    fake(probe.disputes, {
      list: async ({ charge }: { charge: string }) => ({
        data: (disputes[charge] || []).map((status) => ({ status })),
      }),
    });
  });
  after(() => {
    faked.forEach(([resource, method], i) =>
      fake(resource, { [method]: saved[i] }),
    );
  });
  beforeEach(() => {
    charges = {
      ch_own: { id: 'ch_own', customer: 'cus_1' },
      ch_other: { id: 'ch_other', customer: 'cus_2' },
      ch_guest: { id: 'ch_guest', customer: null },
    };
    disputes = {};
  });

  it('refunds the organization’s own charge in full', async () => {
    const result = await service().refundCharges('org1', ['ch_own']);
    assert.deepEqual(called('refunds.create'), [[{ charge: 'ch_own' }]]);
    assert.deepEqual(result, { refunded: ['ch_own'], failed: [] });
  });

  it('refuses a charge of another customer, or of none', async (t) => {
    t.mock.method(Logger, 'warn', () => undefined);
    const result = await service().refundCharges('org1', [
      'ch_other',
      'ch_guest',
      'ch_own',
    ]);
    assert.deepEqual(called('refunds.create'), [[{ charge: 'ch_own' }]]);
    assert.deepEqual(result, {
      refunded: ['ch_own'],
      failed: ['ch_other', 'ch_guest'],
    });
  });

  it('refuses a charge Stripe does not know, and says why', async (t) => {
    t.mock.method(Logger, 'warn', () => undefined);
    const result = await service().refundCharges('org1', ['ch_missing']);
    assert.equal(called('refunds.create').length, 0);
    assert.deepEqual(result, {
      refunded: [],
      failed: ['ch_missing'],
      reason: 'No such charge',
    });
  });

  it('refuses a charge while its dispute is open, and refunds one whose dispute was won', async () => {
    charges = {
      ch_open: { id: 'ch_open', customer: 'cus_1', disputed: true },
      ch_won: { id: 'ch_won', customer: 'cus_1', disputed: true },
    };
    disputes = { ch_open: ['needs_response'], ch_won: ['won'] };
    const result = await service().refundCharges('org1', ['ch_open', 'ch_won']);

    assert.deepEqual(called('refunds.create'), [[{ charge: 'ch_won' }]]);
    assert.deepEqual(result, {
      refunded: ['ch_won'],
      failed: ['ch_open'],
      reason: 'Charge ch_open was disputed and thus cannot be refunded',
    });
  });

  it('marks a charge disputed on the list only while its dispute is open', async () => {
    charges = {
      ch_open: { id: 'ch_open', customer: 'cus_1', disputed: true },
      ch_won: { id: 'ch_won', customer: 'cus_1', disputed: true },
      ch_closed: { id: 'ch_closed', customer: 'cus_1', disputed: true },
      ch_prevented: { id: 'ch_prevented', customer: 'cus_1', disputed: true },
      ch_plain: { id: 'ch_plain', customer: 'cus_1', disputed: false },
    };
    disputes = {
      ch_open: ['under_review'],
      ch_won: ['won'],
      ch_closed: ['warning_closed'],
      ch_prevented: ['prevented'],
    };
    const listed = await service().getCharges('org1');

    assert.deepEqual(
      listed.map((charge) => [charge.id, charge.disputed]),
      [
        ['ch_open', true],
        ['ch_won', false],
        ['ch_closed', false],
        ['ch_prevented', false],
        ['ch_plain', false],
      ],
    );
  });
});

describe('yearly credits, a month at a time', () => {
  // The grant logic itself (SubscriptionService), over a ledger faked in
  // memory the way plan.credits.spec.ts fakes it: refs are unique, and
  // `close` ends what is live from those sources.
  type Grant = {
    source: string;
    amount: number;
    tier?: string | null;
    periodStart?: Date | null;
    periodEnd?: Date | null;
    externalRef?: string | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
  };
  let ledger: Grant[];
  const live = (grant: Grant) =>
    !grant.revokedAt && (!grant.expiresAt || grant.expiresAt > new Date());
  const inForce = () => ledger.filter(live);
  const currentGrants = async (_org: string, sources: string[]) =>
    ledger.filter((grant) => sources.includes(grant.source) && live(grant)).reverse();
  const credits = {
    currentGrants,
    grantWith: async (
      org: string,
      sources: string[],
      decide: (current: Grant[]) => { grant: Grant; close?: string[] } | null,
    ) => {
      const decision = decide(await currentGrants(org, sources));
      if (
        !decision ||
        ledger.some((grant) => grant.externalRef === decision.grant.externalRef)
      ) {
        return { id: null, granted: false };
      }
      for (const grant of ledger) {
        if (decision.close?.includes(grant.source) && live(grant)) {
          grant.expiresAt = new Date();
        }
      }
      ledger.push(decision.grant);
      return { id: 'grant', granted: true };
    },
  };
  const withPlans = () =>
    new StripeService(
      new SubscriptionService(
        {
          getOrganizationByCustomerId: async (customer: string) =>
            orgOn(customer),
          getSubscriptionByCustomerId: async () => ({ provider: 'stripe' }),
        } as any,
        {} as any,
        {} as any,
        credits as any,
      ) as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      { inAppNotification: async () => ({}) } as any,
      { announce: async () => false } as any,
    );

  // Server time, faked: every grant reads the clock. Months start on the
  // 15th, n months after 15 January 2027.
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;
  const month = (n: number) => Date.UTC(2027, n, 15, 12);
  const at = (ms: number) => mock.timers.setTime(ms);
  beforeEach(() => {
    ledger = [];
    mock.timers.enable({ apis: ['Date'], now: month(0) + HOUR });
  });
  afterEach(() => {
    mock.timers.reset();
    delete process.env.YEARLY_MONTHLY_CREDITS_FROM;
    process.env.ONE_TARIFF_FROM = '2999-01-01T00:00:00Z';
  });

  const price = (tier: string, interval: 'month' | 'year') =>
    ({
      id: `price_${tier}_${interval}`,
      product: { name: tier },
      recurring: { interval },
    }) as unknown as Stripe.Price;
  const STAMPED = { credits_schedule: 'monthly' };
  // The subscription in the period [from, to], on `tier`'s yearly price
  // unless another is given.
  const running = (
    from: number,
    to: number,
    tier: string,
    metadata: Record<string, string> = {},
    extra: Partial<Sub> = {},
    interval: 'month' | 'year' = 'year',
  ) =>
    sub('sub_y', 100, {
      metadata: { service: 'postqueen', ...metadata },
      items: {
        data: [
          {
            price: price(tier, interval),
            current_period_start: from / 1000,
            current_period_end: to / 1000,
          },
        ],
      } as any,
      ...extra,
    });
  const paid = (invoice: string) =>
    withPlans().paymentSucceeded({
      data: {
        object: {
          id: invoice,
          customer: 'cus_1',
          amount_paid: 100,
          parent: { subscription_details: { subscription: 'sub_y' } },
        },
      },
    } as unknown as Stripe.InvoicePaymentSucceededEvent);
  const daily = () =>
    withPlans().grantMissingPlanCredits({
      organizationId: 'org1',
      provider: 'stripe',
      isLifetime: false,
      subscriptionTier: 'PRO',
      createdAt: new Date(month(0)),
      organization: {
        paymentId: 'cus_1',
        isTrailing: false,
        createdAt: new Date(month(0)),
      },
    });
  const latest = () => ledger[ledger.length - 1];

  it('grants nothing for the first payment of a subscription that gives way to another', async () => {
    const first = () =>
      withPlans().paymentSucceeded({
        data: {
          object: {
            id: 'in_first',
            customer: 'cus_1',
            amount_paid: 100,
            billing_reason: 'subscription_create',
            parent: { subscription_details: { subscription: 'sub_y' } },
          },
        },
      } as unknown as Stripe.InvoicePaymentSucceededEvent);
    // An older subscription of the organization is the one kept.
    subs = [
      sub('sub_old', 50, { metadata: { service: 'postqueen' } }),
      running(month(0), month(1), 'PRO', {}, {}, 'month'),
    ];
    await first();
    assert.equal(ledger.length, 0);

    // On its own, the same first payment brings its period's credits.
    subs = [running(month(0), month(1), 'PRO', {}, {}, 'month')];
    await first();
    assert.equal(ledger.length, 1);
  });

  it('gives a subscription sold on v2, stamped at checkout, the v2 month', async () => {
    subs = [
      running(
        month(0),
        month(1),
        'PRO',
        { ...STAMPED, credit_pricing: 'v2' },
        {},
        'month',
      ),
    ];
    await paid('in_v2');
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].amount, planCreditsOn('v2', 'PRO', 'MONTHLY'));
    assert.equal(ledger[0].amount, 600 * 100);
  });

  it('gives a new subscription its first month with the invoice, then each month the day it starts', async () => {
    subs = [running(month(0), month(12), 'PRO', STAMPED)];
    await paid('in_1');
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].amount, planCredits('PRO', 'MONTHLY'));
    assert.deepEqual(ledger[0].periodEnd, new Date(month(1)));
    at(month(1) - HOUR);
    assert.equal(await daily(), false);

    for (let n = 1; n < 12; n++) {
      at(month(n) + HOUR);
      assert.equal(await daily(), true, `month ${n + 1}`);
      assert.equal(await daily(), false);
      assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
      assert.equal(
        latest().externalRef,
        `period:sub_y:${new Date(month(n)).toISOString()}`,
      );
      // one month's credits in force at a time
      assert.deepEqual(inForce(), [latest()]);
    }
    assert.equal(ledger.length, 12);

    // The next year's first month waits for its invoice, as a new period's
    // credits always have.
    subs = [running(month(12), month(24), 'PRO', STAMPED)];
    at(month(12) + HOUR);
    assert.equal(await daily(), false);
    await paid('in_2');
    assert.equal(ledger.length, 13);
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
    assert.deepEqual(inForce(), [latest()]);
  });

  it('leaves a monthly plan as it was: its renewal waits out the grace days for the invoice', async () => {
    subs = [running(month(0), month(1), 'PRO', STAMPED, {}, 'month')];
    await paid('in_1');
    assert.equal(ledger[0].amount, planCredits('PRO', 'MONTHLY'));
    // renewed, its invoice not paid yet
    subs = [running(month(1), month(2), 'PRO', STAMPED, {}, 'month')];
    at(month(1) + HOUR);
    assert.equal(await daily(), false);
    at(month(1) + 2 * DAY);
    assert.equal(await daily(), false);
    // past them, the daily pass steps in, keyed by the period as before
    at(month(1) + 3 * DAY + HOUR);
    assert.equal(await daily(), true);
    assert.equal(latest().externalRef, `period:sub_y:${month(1) / 1000}`);
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
  });

  it('keeps a subscription sold before with its year up front until the switch, while YEARLY_MONTHLY_CREDITS_FROM is unset', async () => {
    subs = [running(month(0), month(12), 'PRO')];
    await paid('in_1');
    assert.equal(ledger[0].amount, planCredits('PRO', 'YEARLY'));
    at(month(5) + HOUR);
    assert.equal(await daily(), false);
    subs = [running(month(12), month(24), 'PRO')];
    at(month(12) + HOUR);
    await paid('in_2');
    assert.equal(latest().amount, planCredits('PRO', 'YEARLY'));
  });

  it('moves a subscription sold before to monthly credits from its first year that starts on or after YEARLY_MONTHLY_CREDITS_FROM', async () => {
    process.env.YEARLY_MONTHLY_CREDITS_FROM = '2027-07-01';
    subs = [running(month(0), month(12), 'PRO')];
    await paid('in_1');
    assert.equal(ledger[0].amount, planCredits('PRO', 'YEARLY'));
    // this year started before the date, so it stays as it was granted
    at(month(7) + HOUR);
    assert.equal(await daily(), false);
    assert.equal(ledger.length, 1);
    // the next one starts after it
    subs = [running(month(12), month(24), 'PRO')];
    at(month(12) + HOUR);
    await paid('in_2');
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
    at(month(13) + HOUR);
    assert.equal(await daily(), true);
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
    assert.equal(ledger.length, 3);
    // a year that starts on the date itself switches too
    process.env.YEARLY_MONTHLY_CREDITS_FROM = new Date(month(24)).toISOString();
    subs = [running(month(24), month(36), 'PRO')];
    at(month(24) + HOUR);
    await paid('in_3');
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
  });

  it("moves a subscription sold before to today's list and monthly credits from its first year that starts on or after the switch", async () => {
    process.env.ONE_TARIFF_FROM = new Date(month(6)).toISOString();
    subs = [running(month(0), month(12), 'PRO')];
    await paid('in_1');
    assert.equal(ledger[0].amount, planCredits('PRO', 'YEARLY'));
    // past the switch, the year granted whole is neither taken back nor
    // topped up to today's list
    at(month(7) + HOUR);
    assert.equal(await daily(), false);
    assert.equal(ledger.length, 1);
    // its next year comes a month at a time, on today's list
    subs = [running(month(12), month(24), 'PRO')];
    at(month(12) + HOUR);
    await paid('in_2');
    assert.equal(latest().amount, planCreditsOn('v2', 'PRO', 'MONTHLY'));
    at(month(13) + HOUR);
    assert.equal(await daily(), true);
    assert.equal(latest().amount, planCreditsOn('v2', 'PRO', 'MONTHLY'));
  });

  it('keeps a subscription sold before on a year up front when it is upgraded, and at its next renewal', async () => {
    subs = [running(month(0), month(12), 'CREATOR')];
    await paid('in_1');
    assert.equal(ledger[0].amount, planCredits('CREATOR', 'YEARLY'));
    // upgraded mid-year: the year is topped up, as it always was
    subs = [running(month(0), month(12), 'PRO')];
    at(month(6) + HOUR);
    assert.equal(await daily(), false);
    await paid('in_2');
    const left =
      (planCredits('PRO', 'YEARLY') - planCredits('CREATOR', 'YEARLY')) *
      ((month(12) - Date.now()) / (month(12) - month(0)));
    assert.ok(Math.abs(latest().amount - left) <= 1, `${latest().amount} vs ${left}`);
    assert.deepEqual(latest().periodEnd, new Date(month(12)));
    at(month(7) + HOUR);
    assert.equal(await daily(), false);
    // and the next year comes whole, on the higher plan
    subs = [running(month(12), month(24), 'PRO')];
    at(month(12) + HOUR);
    await paid('in_3');
    assert.equal(latest().amount, planCredits('PRO', 'YEARLY'));
    assert.equal(ledger.length, 3);
  });

  it('keeps a subscription sold before on a year up front when it switches from monthly to yearly', async () => {
    subs = [running(month(0), month(1), 'CREATOR', {}, {}, 'month')];
    await paid('in_1');
    at(month(0) + 10 * DAY);
    subs = [running(month(0) + 10 * DAY, month(12) + 10 * DAY, 'PRO')];
    await paid('in_2');
    assert.equal(latest().amount, planCredits('PRO', 'YEARLY'));
    assert.deepEqual(inForce(), [latest()]);
  });

  it('never adds a month on top of a year granted whole, and tops an upgrade on it up as before', async () => {
    subs = [running(month(0), month(12), 'CREATOR')];
    await paid('in_1');
    assert.equal(ledger[0].amount, planCredits('CREATOR', 'YEARLY'));
    // YEARLY_MONTHLY_CREDITS_FROM set after this year was granted whole
    process.env.YEARLY_MONTHLY_CREDITS_FROM = new Date(month(0)).toISOString();
    subs = [running(month(0), month(12), 'PRO')];
    at(month(6) + HOUR);
    assert.equal(await daily(), false);
    await paid('in_2');
    assert.equal(ledger.length, 2);
    assert.deepEqual(latest().periodEnd, new Date(month(12)));
    const left =
      (planCredits('PRO', 'YEARLY') - planCredits('CREATOR', 'YEARLY')) *
      ((month(12) - Date.now()) / (month(12) - month(0)));
    assert.ok(Math.abs(latest().amount - left) <= 1, `${latest().amount} vs ${left}`);
    at(month(7) + HOUR);
    assert.equal(await daily(), false);
    assert.equal(ledger.length, 2);
  });

  it('tops an upgrade in the middle of a month up by that month only', async () => {
    subs = [running(month(0), month(12), 'CREATOR', STAMPED)];
    await paid('in_1');
    at(month(3) + HOUR);
    await daily();
    at((month(3) + month(4)) / 2);
    subs = [running(month(0), month(12), 'PRO', STAMPED)];
    await paid('in_2');
    const half =
      (planCredits('PRO', 'MONTHLY') - planCredits('CREATOR', 'MONTHLY')) / 2;
    assert.ok(Math.abs(latest().amount - half) <= 1, `${latest().amount} vs ${half}`);
    assert.deepEqual(latest().periodEnd, new Date(month(4)));
    // the next month is the new plan's, whole
    at(month(4) + HOUR);
    assert.equal(await daily(), true);
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
  });

  it('gives a plan already running a month, and starts the year after a downgrade on the lower plan', async () => {
    subs = [running(month(0), month(12), 'PRO', STAMPED)];
    // nothing granted yet: a month, not the eleven left
    at(month(11) + HOUR);
    assert.equal(await daily(), true);
    assert.equal(ledger[0].amount, planCredits('PRO', 'MONTHLY'));
    // scheduled down to Creator, which starts with the renewal
    subs = [running(month(12), month(24), 'CREATOR', STAMPED)];
    at(month(12) + HOUR);
    await paid('in_2');
    assert.equal(latest().tier, 'CREATOR');
    assert.equal(latest().amount, planCredits('CREATOR', 'MONTHLY'));
    assert.deepEqual(inForce(), [latest()]);
  });

  it('gives a subscription sold since a month at a time when it switches to yearly, however Stripe bills it', async () => {
    const monthly = () =>
      running(month(0), month(1), 'CREATOR', STAMPED, {}, 'month');
    // Classic billing restarts the period at the switch: its first month
    // replaces what the monthly plan left.
    subs = [monthly()];
    await paid('in_1');
    at(month(0) + 10 * DAY);
    subs = [running(month(0) + 10 * DAY, month(12) + 10 * DAY, 'PRO', STAMPED)];
    await paid('in_2');
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
    assert.deepEqual(latest().periodEnd, new Date(month(1) + 10 * DAY));
    assert.deepEqual(inForce(), [latest()]);

    // Flexible billing keeps the period's start: the month is the one already
    // granted, so only the higher plan's difference is added for what is left.
    ledger = [];
    at(month(0) + HOUR);
    subs = [monthly()];
    await paid('in_3');
    at(month(0) + 10 * DAY);
    subs = [running(month(0), month(12), 'PRO', STAMPED)];
    await paid('in_4');
    const left =
      (planCredits('PRO', 'MONTHLY') - planCredits('CREATOR', 'MONTHLY')) *
      ((month(1) - Date.now()) / (month(1) - month(0)));
    assert.equal(ledger.length, 2);
    assert.ok(Math.abs(latest().amount - left) <= 1, `${latest().amount} vs ${left}`);
    assert.deepEqual(latest().periodEnd, new Date(month(1)));
  });

  it('gives a trial one month, then the first month when it converts to yearly', async () => {
    subs = [
      running(month(0), month(0) + 7 * DAY, 'PRO', STAMPED, {
        status: 'trialing',
        trial_start: month(0) / 1000,
        trial_end: (month(0) + 7 * DAY) / 1000,
      }),
    ];
    assert.equal(await daily(), true);
    assert.equal(ledger[0].source, 'trial');
    assert.equal(ledger[0].amount, planCredits('PRO', 'MONTHLY'));
    subs = [running(month(0) + 7 * DAY, month(12) + 7 * DAY, 'PRO', STAMPED)];
    at(month(0) + 7 * DAY + HOUR);
    await paid('in_1');
    assert.equal(latest().source, 'plan');
    assert.equal(latest().amount, planCredits('PRO', 'MONTHLY'));
    assert.deepEqual(inForce(), [latest()]);
  });
});

describe('ending a trial early', () => {
  const invoiceMethods = Object.getPrototypeOf(probe.invoices);
  const saved = {
    retrieve: invoiceMethods.retrieve,
    pay: invoiceMethods.pay,
    list: invoiceMethods.list,
  };
  let latest: Partial<Stripe.Invoice> | undefined;
  // Subscriptions that have taken money (`hasPaidInvoice`).
  let paidBefore: string[];
  before(() => {
    invoiceMethods.retrieve = record('invoices.retrieve', (id) =>
      latest?.id === id ? latest : undefined,
    );
    invoiceMethods.pay = record('invoices.pay', () => ({}));
    invoiceMethods.list = record('invoices.list', ({ subscription }) => ({
      data: paidBefore.includes(subscription)
        ? [{ id: 'in_paid', status: 'paid', total: 4900 }]
        : [],
    }));
  });
  after(() => {
    Object.assign(invoiceMethods, saved);
  });
  beforeEach(() => {
    latest = undefined;
    paidBefore = [];
  });

  const org = { paymentId: 'cus_1' } as any;
  const trialing = () =>
    sub('sub_trial', 100, { status: 'trialing', latest_invoice: 'in_1' as any });
  const invoice = (
    status: Stripe.Invoice.Status,
    intent?: Partial<Stripe.PaymentIntent>,
  ) =>
    ({
      id: 'in_1',
      status,
      hosted_invoice_url: 'https://invoice.stripe.test/in_1',
      payments: {
        data: intent ? [{ payment: { payment_intent: intent } }] : [],
      },
    }) as unknown as Partial<Stripe.Invoice>;

  it('ends it in Stripe and reports a first payment that went through', async () => {
    subs = [trialing()];
    latest = invoice('paid', { status: 'succeeded', client_secret: 'pi_s' });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, { ended: true });
    assert.deepEqual(called('subscriptions.update'), [
      [
        'sub_trial',
        {
          trial_end: 'now',
          payment_behavior: 'pending_if_incomplete',
          proration_behavior: 'none',
        },
      ],
    ]);
    assert.deepEqual(called('invoices.retrieve'), [
      ['in_1', { expand: ['payments.data.payment.payment_intent'] }],
    ]);
  });

  it('hands a bank check to the browser, with the client secret', async () => {
    subs = [trialing()];
    latest = invoice('open', {
      status: 'requires_action',
      client_secret: 'pi_secret',
    });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, {
      ended: true,
      requiresAction: true,
      trialKept: true,
      clientSecret: 'pi_secret',
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
  });

  it('says declined, never ended, when the card is refused', async () => {
    subs = [trialing()];
    latest = invoice('open', {
      status: 'requires_payment_method',
      client_secret: 'pi_secret',
    });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, {
      ended: false,
      declined: true,
      trialKept: true,
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
  });

  it('reports a payment nobody confirmed as not gone through, not as a bank check', async () => {
    subs = [trialing()];
    latest = invoice('open', {
      status: 'requires_confirmation',
      client_secret: 'pi_secret',
    });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, {
      ended: false,
      declined: true,
      trialKept: true,
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
  });

  it('keeps the trial on a repeat click after a decline, and charges nothing new', async () => {
    // Stripe held the update back: still trialing, the charge waits on the
    // pending update's invoice.
    subs = [
      sub('sub_trial', 100, {
        status: 'trialing',
        latest_invoice: 'in_1' as any,
        pending_update: { expires_at: 1_900_000_000 } as any,
      }),
    ];
    latest = invoice('open', { status: 'requires_payment_method' });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, {
      ended: false,
      declined: true,
      trialKept: true,
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(called('invoices.pay').length, 0);
  });

  it('answers declined again when asked after the decline, and pays nothing', async () => {
    subs = [
      sub('sub_trial', 100, {
        status: 'past_due',
        latest_invoice: 'in_1' as any,
      }),
    ];
    latest = invoice('open', { status: 'requires_payment_method' });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, {
      ended: false,
      declined: true,
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(called('invoices.pay').length, 0);
  });

  it('hands the bank check over again when asked before it was done', async () => {
    subs = [
      sub('sub_trial', 100, {
        status: 'past_due',
        latest_invoice: 'in_1' as any,
      }),
    ];
    latest = invoice('open', {
      status: 'requires_action',
      client_secret: 'pi_secret',
    });
    const result = await service().finishTrial(org);

    assert.equal((result as any).requiresAction, true);
    assert.equal((result as any).clientSecret, 'pi_secret');
    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(called('invoices.pay').length, 0);
  });

  it('leaves a past-due renewal alone: it is not a trial', async () => {
    paidBefore = ['sub_due'];
    subs = [
      sub('sub_due', 100, {
        status: 'past_due',
        latest_invoice: 'in_1' as any,
      }),
    ];
    latest = invoice('open', { status: 'requires_payment_method' });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, { ended: false });
    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(called('invoices.pay').length, 0);
    assert.equal(called('invoices.retrieve').length, 0);
  });

  it('leaves a past-due renewal of a subscription made for a late payment alone', async () => {
    // Its only invoice of its own is $0: the late one paid for it.
    subs = [
      sub('sub_late', 100, {
        status: 'past_due',
        latest_invoice: 'in_1' as any,
        metadata: { uniqueId: 'u-sub_late', late_payment_invoice: 'in_late' },
      }),
    ];
    latest = invoice('open', { status: 'requires_payment_method' });
    const result = await service().finishTrial(org);

    assert.deepEqual(result, { ended: false });
    assert.equal(called('invoices.retrieve').length, 0);
  });

  it('has nothing to end for an organization with no Stripe customer', async () => {
    const result = await service().finishTrial({ paymentId: null } as any);

    assert.deepEqual(result, { ended: false });
    assert.equal(calls.length, 0);
  });
});

describe('the next charge', () => {
  const period = (end: number) =>
    ({ data: [{ price: proPrice, current_period_end: end }] }) as any;

  it('is the end of the period of a paid plan', async () => {
    subs = [sub('sub_paid', 100, { items: period(5_000) })];

    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: 5_000,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: 'PRO',
      period: 'MONTHLY',
    });
  });

  it('is the end of the trial while trialing', async () => {
    subs = [
      sub('sub_trial', 100, {
        status: 'trialing',
        trial_end: 3_000,
        items: period(9_000),
      }),
    ];

    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: 3_000,
      trialing: true,
      amount: null,
      nextCharge: null,
      tier: 'PRO',
      period: 'MONTHLY',
    });
  });

  it('is read from the subscription a duplicate is cancelled in favour of', async () => {
    subs = [
      sub('sub_trial', 200, {
        status: 'trialing',
        trial_end: 3_000,
        items: period(9_000),
      }),
      sub('sub_paid', 300, { items: period(5_000) }),
      sub('sub_old_paid', 100, { items: period(7_000) }),
    ];

    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: 7_000,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: 'PRO',
      period: 'MONTHLY',
    });
  });

  it('is unknown for a plan set to end', async () => {
    subs = [
      sub('sub_ending', 100, {
        cancel_at_period_end: true,
        items: period(5_000),
      }),
    ];
    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: null,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: null,
      period: null,
    });

    subs = [sub('sub_cancel_at', 100, { cancel_at: 5_000, items: period(5_000) })];
    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: null,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: null,
      period: null,
    });
  });

  it('is unknown for a payment that failed, and for no customer', async () => {
    subs = [sub('sub_due', 100, { status: 'past_due', items: period(5_000) })];
    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: null,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: null,
      period: null,
    });

    orgCustomer = '';
    calls = [];
    assert.deepEqual(await service().getRenewalDate('org1'), {
      renewsAt: null,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: null,
      period: null,
    });
    assert.equal(called('subscriptions.list').length, 0);
  });
  describe("what it costs, as Stripe has it", () => {
    let saved: unknown;
    before(() => {
      saved = Object.getPrototypeOf(probe.invoices).createPreview;
      fake(probe.invoices, {
        createPreview: record('invoices.createPreview', () => ({
          total: 60_280,
          amount_due: 58_280,
        })),
      });
    });
    after(() => fake(probe.invoices, { createPreview: saved }));

    it("is Stripe's price, not the catalog's, for a plan priced before a change", async () => {
      // PRO yearly is 396 in the catalog; a subscription made before the
      // change is still on Stripe's 470 price, and 470 is what it pays.
      subs = [
        sub('sub_old_pro', 100, {
          items: {
            data: [
              {
                price: {
                  id: 'price_pro_year_470',
                  product: { name: 'PRO' },
                  recurring: { interval: 'year' },
                  unit_amount: 47_000,
                },
                quantity: 1,
                current_period_end: 5_000,
              },
            ],
          } as any,
        }),
      ];

      assert.deepEqual(await service().getRenewalDate('org1'), {
        renewsAt: 5_000,
        trialing: false,
        amount: 470,
        // what the invoice will take: the customer's Stripe balance is off it
        nextCharge: 582.8,
        tier: 'PRO',
        period: 'YEARLY',
      });
      assert.equal(called('invoices.createPreview').length, 1);
    });

    it('is the plan Stripe bills, when the metadata still names the one before', async () => {
      // As listed, the product is an id. An upgrade to Pro paid after 3D
      // Secure left `billing: GROWTH` in the metadata.
      fake(probe.products, {
        retrieve: record('products.retrieve', (id) =>
          id === 'prod_pro' ? { id, name: 'PRO' } : refuse(),
        ),
      });
      subs = [
        sub('sub_upgraded', 100, {
          metadata: { uniqueId: 'u-sub_upgraded', billing: 'GROWTH' },
          items: {
            data: [
              {
                price: {
                  id: 'price_pro_month',
                  product: 'prod_pro',
                  recurring: { interval: 'month' },
                  unit_amount: 4_900,
                },
                quantity: 1,
                current_period_end: 5_000,
              },
            ],
          } as any,
        }),
      ];

      try {
        const renewal = await service().getRenewalDate('org1');
        assert.equal(renewal.tier, 'PRO');
        assert.equal(renewal.period, 'MONTHLY');
      } finally {
        fake(probe.products, { retrieve: refuse });
      }
    });
  });
});

describe('the ads pixel conversion', () => {
  let tracked: unknown[][];
  let user: Record<string, unknown>;
  let orgName: string;
  const tracking = (track?: () => Promise<void>) =>
    new StripeService(
      subscriptionService as any,
      {
        ...organizationService,
        getOrgById: async () => ({ id: 'org1', name: orgName }),
      } as any,
      { getUserById: async () => user } as any,
      {
        // on while a platform is configured, as TrackService answers
        isEnabled: () =>
          !!process.env.FACEBOOK_PIXEL_ACCESS_TOKEN &&
          !!process.env.NEXT_PUBLIC_FACEBOOK_PIXEL,
        track:
          track ||
          (async (...args: unknown[]) => {
            tracked.push(args);
          }),
      } as any,
      { inAppNotification: async () => ({}) } as any,
      { announce: async () => false } as any,
    ) as any;
  // stamped at checkout with the buyer's yes to ads measurement
  const subscription = (metadata: Record<string, string>) =>
    sub('sub_px', 100, {
      metadata: {
        userId: 'user1',
        organizationId: 'org1',
        ads_consent: '1',
        ...metadata,
      },
    });
  const invoice = (
    id: string,
    amount_paid: number,
    created = 500,
    extra: Partial<Stripe.Invoice> = {},
  ) => ({ id, amount_paid, created, currency: 'usd', ...extra }) as Stripe.Invoice;
  const address = {
    line1: '1 Market St',
    line2: null,
    city: 'San Francisco',
    state: 'CA',
    postal_code: '94105',
    country: 'US',
  };

  beforeEach(() => {
    tracked = [];
    orgName = 'Acme Studio';
    user = {
      id: 'user1',
      email: 'a@b.co',
      ip: '203.0.113.1',
      agent: 'Mozilla/5.0',
      name: null,
      lastName: null,
    };
    process.env.FACEBOOK_PIXEL_ACCESS_TOKEN = 'token';
    process.env.NEXT_PUBLIC_FACEBOOK_PIXEL = '123';
  });
  afterEach(() => {
    delete process.env.FACEBOOK_PIXEL_ACCESS_TOKEN;
    delete process.env.NEXT_PUBLIC_FACEBOOK_PIXEL;
  });

  it('asks Stripe and the database nothing while the pixel is off', async () => {
    delete process.env.FACEBOOK_PIXEL_ACCESS_TOKEN;
    subscriptionInvoices = [invoice('in_first', 4900)];
    await tracking().trackConversion(
      invoice('in_first', 4900),
      subscription({ service: 'postqueen' }),
    );

    assert.equal(called('invoices.list').length, 0);
    assert.equal(tracked.length, 0);
  });

  it("is a Subscribe for the first paid invoice, with what the checkout saved and the invoice's billing details", async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, {
        status_transitions: { paid_at: 1_700_000_100 } as any,
        customer_name: 'John Q. Smith',
        customer_address: address,
        customer_tax_ids: [],
      }),
      subscription({
        service: 'postqueen',
        fbc: 'fb.1.1.abc',
        fbp: 'fb.1.2.def',
        twclid: 'tw1',
        li_fat_id: 'li1',
        ttclid: 'ttc1',
        ttp: 'ttp1',
        client_ip: '198.51.100.4',
        client_ua: 'Checkout UA',
      }),
    );

    assert.equal(tracked.length, 1);
    const [event] = tracked[0] as any[];
    assert.deepEqual(
      { ...event, user: event.user.id, identifiers: undefined },
      {
        eventId: 'in_first',
        event: TrackEnum.Subscribe,
        // the checkout's address and browser, not the sign-up's
        ip: '198.51.100.4',
        userAgent: 'Checkout UA',
        user: 'user1',
        // what the invoice took, VAT included
        value: 49,
        currency: 'usd',
        eventTime: 1_700_000_100,
        customer: {
          // a person's name split at its first and last words
          firstName: 'John',
          lastName: 'Smith',
          city: 'San Francisco',
          state: 'CA',
          postalCode: '94105',
          country: 'US',
          company: 'Acme Studio',
        },
        subscriptionId: 'sub_px',
        contentId: 'PRO',
        orderId: 'in_first',
        identifiers: undefined,
      },
    );
    // every platform reads its own ids from what the checkout saved
    for (const [key, value] of Object.entries({
      fbc: 'fb.1.1.abc',
      fbp: 'fb.1.2.def',
      twclid: 'tw1',
      li_fat_id: 'li1',
      ttclid: 'ttc1',
      ttp: 'ttp1',
    })) {
      assert.equal(event.identifiers[key], value, key);
    }
  });

  it("takes the sign-up's address and browser for a checkout made before they were saved", async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    await tracking().trackConversion(
      invoice('in_first', 4900),
      subscription({ service: 'postqueen' }),
    );
    const [event] = tracked[0] as any[];
    assert.deepEqual(
      [event.ip, event.userAgent, event.eventTime],
      ['203.0.113.1', 'Mozilla/5.0', undefined],
    );
  });

  it('takes a first and a last name from one source: the full name in Settings, else the billing name', async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    const names = async (name: string | null, billingName: string) => {
      tracked = [];
      user = { ...user, name, lastName: null };
      await tracking().trackConversion(
        invoice('in_first', 4900, 500, { customer_name: billingName }),
        subscription({ service: 'postqueen' }),
      );
      const [event] = tracked[0] as any[];
      return [event.customer.firstName, event.customer.lastName];
    };
    // Settings keeps a full name in `name`, never the first name alone
    assert.deepEqual(await names('Ada King Lovelace', 'John Smith'), ['Ada', 'Lovelace']);
    // one word is no first and last name, so both come from the billing name
    assert.deepEqual(await names('Cher', 'John Smith'), ['John', 'Smith']);
    assert.deepEqual(await names(null, 'John Smith'), ['John', 'Smith']);
    assert.deepEqual(await names(null, 'Cher'), [undefined, undefined]);
  });

  it("prefers the account's own names, and reads a name given with a tax id as the company's", async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    user = { ...user, name: 'Gökhan', lastName: 'Kinay' };
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, {
        customer_name: 'Forcegames OÜ',
        customer_address: address,
        customer_tax_ids: [{ type: 'eu_vat', value: 'EE102' }] as any,
      }),
      subscription({ service: 'postqueen' }),
    );
    user = { ...user, name: null, lastName: null };
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, {
        customer_name: 'Forcegames OÜ',
        customer_tax_ids: [{ type: 'eu_vat', value: 'EE102' }] as any,
      }),
      subscription({ service: 'postqueen' }),
    );

    const customers = tracked.map(([event]: any) => event.customer);
    assert.equal(customers[0].firstName, 'Gökhan');
    assert.equal(customers[0].lastName, 'Kinay');
    assert.equal(customers[0].company, 'Forcegames OÜ');
    // the company's name is no one's first and last name
    assert.equal(customers[1].firstName, undefined);
    assert.equal(customers[1].lastName, undefined);
    assert.equal(customers[1].company, 'Forcegames OÜ');
  });

  it('sends no company for a workspace named after the email, nor a single name as two', async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    // what Google, Apple and the emailed code name a workspace (a@b.co is too
    // short a local part, so "Workspace")
    orgName = 'Workspace';
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, { customer_name: 'Cher' }),
      subscription({ service: 'postqueen' }),
    );
    const [event] = tracked[0] as any[];
    assert.equal(event.customer.company, undefined);
    assert.equal(event.customer.firstName, undefined);
  });

  it("never takes the organization's name, which a new customer is given, as the buyer's", async () => {
    // An embedded checkout collects no name: the invoice, the customer and a
    // pack's checkout keep the one `createOrGetCustomer` gave.
    subscriptionInvoices = [invoice('in_first', 4900)];
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, {
        customer_name: 'Acme Studio',
        customer_address: address,
        customer_tax_ids: [],
      }),
      subscription({ service: 'postqueen' }),
    );
    const retrieve = Object.getPrototypeOf(probe.customers).retrieve;
    fake(probe.customers, {
      retrieve: record('customers.retrieve', () => ({
        id: 'cus_1',
        name: 'Acme Studio',
        address,
        tax_ids: { data: [] },
      })),
    });
    try {
      await tracking().trackCheckout(TrackEnum.StartTrial, {
        trial: subscription({ service: 'postqueen' }),
      });
    } finally {
      fake(probe.customers, { retrieve });
    }
    await tracking().trackCheckout(TrackEnum.Purchase, {
      session: {
        id: 'cs_pack',
        amount_total: 1500,
        currency: 'usd',
        customer_details: { name: ' acme studio', address, tax_ids: [] },
        metadata: {
          pack: 'credits_500',
          userId: 'user1',
          organizationId: 'org1',
          ads_consent: '1',
        },
      },
    });

    assert.equal(tracked.length, 3);
    for (const [event] of tracked as any[]) {
      assert.equal(event.customer.firstName, undefined, TrackEnum[event.event]);
      assert.equal(event.customer.lastName, undefined, TrackEnum[event.event]);
      // still the company, and the address is still the buyer's
      assert.equal(event.customer.company, 'Acme Studio', TrackEnum[event.event]);
      assert.equal(event.customer.city, 'San Francisco', TrackEnum[event.event]);
    }

    // a name the checkout collected is a person's, and so is the account's
    tracked = [];
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, { customer_name: 'John Smith' }),
      subscription({ service: 'postqueen' }),
    );
    user = { ...user, name: 'Ada Lovelace' };
    await tracking().trackConversion(
      invoice('in_first', 4900, 500, { customer_name: 'Acme Studio' }),
      subscription({ service: 'postqueen' }),
    );
    assert.deepEqual(
      tracked.map(([event]: any) => [
        event.customer.firstName,
        event.customer.lastName,
      ]),
      [
        ['John', 'Smith'],
        ['Ada', 'Lovelace'],
      ],
    );
  });

  it('is not sent for a renewal, a $0 invoice or another service', async () => {
    subscriptionInvoices = [invoice('in_first', 4900, 100), invoice('in_renewal', 4900)];
    await tracking().trackConversion(
      invoice('in_renewal', 4900),
      subscription({ service: 'postqueen' }),
    );
    await tracking().trackConversion(
      invoice('in_trial', 0),
      subscription({ service: 'postqueen' }),
    );
    subscriptionInvoices = [];
    await tracking().trackConversion(
      invoice('in_other', 4900),
      subscription({ service: 'redsim' }),
    );

    assert.equal(tracked.length, 0);
  });

  it('sends nothing, and asks no one, without a yes to ads measurement on the checkout', async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    let askedForUser = false;
    const svc = tracking();
    svc._userService = {
      getUserById: async () => {
        askedForUser = true;
        return user;
      },
    };
    const retrieve = Object.getPrototypeOf(probe.customers).retrieve;
    fake(probe.customers, {
      retrieve: record('customers.retrieve', () => ({ id: 'cus_1' })),
    });
    try {
      // a no, and a checkout made before the answer was kept
      for (const answer of [{ ads_consent: '0' }, { ads_consent: '' }]) {
        const declined = subscription({ service: 'postqueen', ...answer });
        await svc.trackConversion(invoice('in_first', 4900), declined);
        await svc.trackCheckout(TrackEnum.StartTrial, { trial: declined });
        await svc.trackCheckout(TrackEnum.Purchase, {
          session: { id: 'cs_1', metadata: { userId: 'user1', ...answer } },
        });
      }
      const before = sub('sub_old_px', 100, {
        metadata: { userId: 'user1', service: 'postqueen' },
      });
      await svc.trackConversion(invoice('in_first', 4900), before);
      await svc.trackCheckout(TrackEnum.StartTrial, { trial: before });
    } finally {
      fake(probe.customers, { retrieve });
    }
    assert.equal(tracked.length, 0);
    assert.equal(askedForUser, false);
    assert.equal(called('customers.retrieve').length, 0);
    // a renewal of an unstamped subscription costs no Stripe call either
    assert.equal(called('invoices.list').length, 0);
  });

  it("is a StartTrial at the plan's listed price, when the trial started, with the customer's billing details", async () => {
    const retrieve = Object.getPrototypeOf(probe.customers).retrieve;
    fake(probe.customers, {
      retrieve: record('customers.retrieve', () => ({
        id: 'cus_1',
        name: 'Ada Lovelace',
        address,
        tax_ids: { data: [] },
      })),
    });
    try {
      await tracking().trackCheckout(TrackEnum.StartTrial, {
        trial: subscription({ service: 'postqueen', ttclid: 'ttc1' }),
      });
    } finally {
      fake(probe.customers, { retrieve });
    }
    assert.deepEqual(called('customers.retrieve'), [
      ['cus_1', { expand: ['tax_ids'] }],
    ]);
    const [event] = tracked[0] as any[];
    assert.deepEqual(
      [event.eventId, event.event, event.value, event.currency, event.eventTime],
      ['sub_px', TrackEnum.StartTrial, pricing.PRO.month_price, undefined, 100],
    );
    assert.deepEqual(
      [event.customer.firstName, event.customer.lastName, event.customer.country],
      ['Ada', 'Lovelace', 'US'],
    );
    assert.equal(event.subscriptionId, 'sub_px');
    assert.equal(event.contentId, 'PRO');
    assert.equal(event.orderId, undefined);
    assert.equal(event.identifiers.ttclid, 'ttc1');
  });

  it("is a Purchase for a credits pack, at what its checkout took, with the checkout's billing details", async () => {
    await tracking().trackCheckout(TrackEnum.Purchase, {
      session: {
        id: 'cs_pack',
        amount_total: 6000,
        currency: 'eur',
        invoice: 'in_pack',
        customer_details: {
          name: 'Ada Lovelace',
          address: { ...address, country: 'GB', state: null, postal_code: 'SW1A 1AA' },
          tax_ids: [],
        },
        metadata: {
          kind: 'credit_pack',
          pack: 'credits_500',
          userId: 'user1',
          organizationId: 'org1',
          fbc: 'fb.1.1.abc',
          ads_consent: '1',
          client_ip: '198.51.100.4',
          client_ua: 'Checkout UA',
        },
      },
    });
    const [event] = tracked[0] as any[];
    assert.deepEqual(
      [event.eventId, event.event, event.value, event.currency, event.eventTime],
      ['cs_pack', TrackEnum.Purchase, 60, 'eur', undefined],
    );
    assert.deepEqual([event.ip, event.userAgent], ['198.51.100.4', 'Checkout UA']);
    assert.equal(event.contentId, 'credits_500');
    assert.equal(event.orderId, 'in_pack');
    assert.equal(event.subscriptionId, undefined);
    assert.equal(event.customer.postalCode, 'SW1A 1AA');
    assert.equal(event.identifiers.fbc, 'fb.1.1.abc');
  });

  it("stamps a credits pack's checkout with its buyer, ad ids and answer on ads measurement", async () => {
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        url: 'https://checkout.stripe.test/p',
      })),
    });
    try {
      const org = { id: 'org1', paymentId: 'cus_1' } as any;
      const body = {
        pack: 'credits_500',
        fbc: 'fb.1.1.abc',
        ttclid: 'ttc1',
        // a body never writes these
        ads_consent: '1',
        service: 'someone-else',
        kind: 'lifetime',
      } as any;
      for (const adsConsent of ['1', '0'] as const) {
        await tracking().createCreditPackCheckout(org, 'credits_500', 'user1', body, {
          adsConsent,
          ip: '203.0.113.7',
          userAgent: 'Mozilla/5.0',
        });
      }
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    const [yes, no] = called('checkout.sessions.create').map(
      ([session]: any[]) => session,
    );
    const server = {
      service: 'postqueen',
      organizationId: 'org1',
      kind: 'credit_pack',
      pack: 'credits_500',
    };
    assert.deepEqual(
      { ...yes.metadata, credits: undefined },
      {
        fbc: 'fb.1.1.abc',
        ttclid: 'ttc1',
        ads_consent: '1',
        client_ip: '203.0.113.7',
        client_ua: 'Mozilla/5.0',
        userId: 'user1',
        ...server,
        credits: undefined,
      },
    );
    // the same on the payment and the invoice the refund paths read
    assert.deepEqual(yes.payment_intent_data.metadata, yes.metadata);
    assert.deepEqual(yes.invoice_creation.invoice_data.metadata, yes.metadata);
    // without a yes: the pack, its buyer and the answer, nothing else
    assert.deepEqual(
      { ...no.metadata, credits: undefined },
      { ads_consent: '0', userId: 'user1', ...server, credits: undefined },
    );
  });

  it("keeps a credits pack's yes, but no address, browser or ad id, while no ads platform is configured", async () => {
    delete process.env.FACEBOOK_PIXEL_ACCESS_TOKEN;
    const checkout = Object.getPrototypeOf(probe.checkout.sessions).create;
    fake(probe.checkout.sessions, {
      create: record('checkout.sessions.create', () => ({
        url: 'https://checkout.stripe.test/p',
      })),
    });
    try {
      await tracking().createCreditPackCheckout(
        { id: 'org1', paymentId: 'cus_1' } as any,
        'credits_500',
        'user1',
        {
          pack: 'credits_500',
          fbc: 'fb.1.1.abc',
          ttclid: 'ttc1',
          gclid: 'g1',
        } as any,
        { adsConsent: '1', ip: '203.0.113.7', userAgent: 'Mozilla/5.0' },
      );
    } finally {
      fake(probe.checkout.sessions, { create: checkout });
    }
    const [session] = called('checkout.sessions.create')[0] as any[];
    const expected = {
      ads_consent: '1',
      userId: 'user1',
      service: 'postqueen',
      organizationId: 'org1',
      kind: 'credit_pack',
      pack: 'credits_500',
      credits: undefined,
    };
    // the session, the payment and the invoice alike
    for (const metadata of [
      session.metadata,
      session.payment_intent_data.metadata,
      session.invoice_creation.invoice_data.metadata,
    ]) {
      assert.deepEqual({ ...metadata, credits: undefined }, expected);
    }
  });

  it('is a Purchase once a credits pack is granted, and never for a pack granted before', async () => {
    for (const granted of [true, false]) {
      const told: unknown[][] = [];
      const svc = new StripeService(
        {
          ...subscriptionService,
          claimStripeEvent: async () => 'claimed',
          completeStripeEvent: async () => ({}),
          releaseStripeEvent: async () => ({}),
          grantCreditPack: async () => granted,
        } as any,
        organizationService as any,
        { getUserById: async () => user } as any,
        { isEnabled: () => true, track: async () => undefined } as any,
        { inAppNotification: async () => ({}) } as any,
        { announce: async () => false } as any,
      ) as any;
      svc.trackCheckout = async (...args: unknown[]) => {
        told.push(args);
      };
      const session = {
        id: 'cs_pack',
        object: 'checkout.session',
        mode: 'payment',
        payment_status: 'paid',
        payment_intent: null,
        metadata: {
          service: 'postqueen',
          kind: 'credit_pack',
          organizationId: 'org1',
          pack: 'credits_500',
          credits: '200',
          userId: 'user1',
        },
      };
      await svc.processWebhook({
        id: `evt_pack_${granted}`,
        type: 'checkout.session.completed',
        livemode: false,
        data: { object: session },
      } as unknown as Stripe.Event);
      assert.deepEqual(told, granted ? [[TrackEnum.Purchase, { session }]] : []);
    }
  });

  it('never fails the webhook when tracking does', async () => {
    subscriptionInvoices = [invoice('in_first', 4900)];
    await assert.doesNotReject(
      tracking(async () => {
        throw new Error('Meta is down');
      }).trackConversion(
        invoice('in_first', 4900),
        subscription({ service: 'postqueen' }),
      ),
    );
  });
});

describe('a subscription made for a renewal paid late', () => {
  // `resubscribeOnLatePayment` stamps it with the invoice it was made for,
  // and its only invoice of its own is the $0 one that started it.
  const restored = (status: Stripe.Subscription.Status) =>
    sub('sub_late', 100, {
      status,
      metadata: { uniqueId: 'u-sub_late', late_payment_invoice: 'in_late' },
    });
  const withEndTrial = () =>
    new StripeService(
      subscriptionService as any,
      {
        ...organizationService,
        endTrial: record('endTrial', () => ({})),
      } as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      { inAppNotification: async () => ({}) } as any,
      { announce: async () => false } as any,
    );
  beforeEach(() => {
    subscriptionInvoices = [{ id: 'in_zero', total: 0, status: 'paid' }];
  });

  it('keeps its plan through the retries when its first renewal fails', async () => {
    subs = [restored('past_due')];
    await withEndTrial().updateSubscription(
      updated('sub_late', { status: 'active' }),
    );

    assert.equal(called('deleteSubscription').length, 0);
    assert.equal(called('endTrial').length, 0);
    assert.equal(called('createOrUpdateSubscription').length, 1);
  });

  it('still locks a trial whose first charge failed', async () => {
    subs = [sub('sub_trial', 100, { status: 'past_due' })];
    const result = await withEndTrial().updateSubscription(
      updated('sub_trial', { status: 'trialing' }),
    );

    assert.equal(
      (result as any).reason,
      'first payment after the trial failed',
    );
    assert.equal(called('deleteSubscription').length, 1);
  });

  it('tells the customer a renewal failed, not that PostQueen is paused, in the app only', async () => {
    const said: string[] = [];
    const emailed: boolean[] = [];
    const notifying = new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (
          _org: string,
          subject: string,
          _message: string,
          sendEmail?: boolean,
        ) => {
          said.push(subject);
          emailed.push(!!sendEmail);
        },
      } as any,
      { announce: async () => false } as any,
    );
    const failed = (metadata: Record<string, string>) =>
      notifying.paymentFailed({
        data: {
          object: {
            customer: 'cus_1',
            parent: {
              subscription_details: { subscription: 'sub_late', metadata },
            },
          },
        },
      } as unknown as Stripe.InvoicePaymentFailedEvent);

    await failed({ late_payment_invoice: 'in_late' });
    await failed({});
    assert.deepEqual(said, [
      'We couldn’t charge your card',
      'PostQueen is paused until your first payment goes through',
    ]);
    // Stripe emails the decline ("Send emails when card payments fail").
    assert.deepEqual(emailed, [false, false]);
  });

  it('writes at the first failure, not at every retry, nor for a declined upgrade', async () => {
    const said: string[] = [];
    const notifying = new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (_org: string, subject: string) => {
          said.push(subject);
        },
      } as any,
      { announce: async () => false } as any,
    );
    const failed = (
      attempt: number,
      nextTry: number | null,
      billingReason = 'subscription_cycle',
      metadata: Record<string, string> = { late_payment_invoice: 'in_late' },
    ) =>
      notifying.paymentFailed({
        data: {
          object: {
            customer: 'cus_1',
            attempt_count: attempt,
            next_payment_attempt: nextTry,
            billing_reason: billingReason,
            parent: {
              subscription_details: { subscription: 'sub_late', metadata },
            },
          },
        },
      } as unknown as Stripe.InvoicePaymentFailedEvent);

    // A renewal declined eight times, the last with no try left: one notice.
    for (let attempt = 1; attempt <= 7; attempt++) {
      await failed(attempt, 1_900_000_000);
    }
    await failed(8, null);
    assert.deepEqual(said, ['We couldn’t charge your card']);

    // The first charge after a trial, and one billed by "Finish trial".
    said.length = 0;
    await failed(1, 1_900_000_000, 'subscription_cycle', {});
    await failed(2, 1_900_000_000, 'subscription_cycle', {});
    await failed(1, null, 'subscription_update', {});
    assert.deepEqual(said, [
      'PostQueen is paused until your first payment goes through',
      'PostQueen is paused until your first payment goes through',
    ]);

    // A declined upgrade of a plan that has paid changes nothing.
    said.length = 0;
    await failed(1, null, 'subscription_update');
    assert.deepEqual(said, []);
  });

  it('stays quiet about a declined "Finish trial" that left the trial running', async () => {
    const said: string[] = [];
    const notifying = new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (_org: string, subject: string) => {
          said.push(subject);
        },
      } as any,
      { announce: async () => false } as any,
    );
    const failed = () =>
      notifying.paymentFailed({
        data: {
          object: {
            customer: 'cus_1',
            attempt_count: 1,
            next_payment_attempt: null,
            billing_reason: 'subscription_update',
            parent: {
              subscription_details: { subscription: 'sub_trial', metadata: {} },
            },
          },
        },
      } as unknown as Stripe.InvoicePaymentFailedEvent);

    // pending_if_incomplete held the update back: the trial goes on.
    subs = [
      sub('sub_trial', 100, {
        status: 'trialing',
        pending_update: { expires_at: 1_900_000_000 } as any,
      }),
    ];
    await failed();
    assert.deepEqual(said, []);

    // One that ended the trial the old way is locked, and says so.
    subs = [sub('sub_trial', 100, { status: 'past_due' })];
    await failed();
    assert.deepEqual(said, [
      'PostQueen is paused until your first payment goes through',
    ]);
  });

  it('asks to confirm with the bank, not to update the card, when the bank wants a check', async () => {
    const said: string[] = [];
    const emailed: boolean[] = [];
    const notifying = new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (
          _org: string,
          subject: string,
          message: string,
          sendEmail?: boolean,
        ) => {
          said.push(`${subject}: ${message}`);
          emailed.push(!!sendEmail);
        },
      } as any,
      { announce: async () => false } as any,
    );
    const failed = (metadata: Record<string, string>) =>
      notifying.paymentFailed({
        data: {
          object: {
            id: 'in_3ds',
            customer: 'cus_1',
            attempt_count: 1,
            next_payment_attempt: null,
            billing_reason: 'subscription_cycle',
            parent: {
              subscription_details: { subscription: 'sub_late', metadata },
            },
          },
        },
      } as unknown as Stripe.InvoicePaymentFailedEvent);
    const saved = Object.getPrototypeOf(probe.invoices).retrieve;
    fake(probe.invoices, {
      retrieve: record('invoices.retrieve', () => ({
        payments: {
          data: [{ payment: { payment_intent: { status: 'requires_action' } } }],
        },
      })),
    });
    try {
      await failed({ late_payment_invoice: 'in_late' });
      await failed({});
    } finally {
      fake(probe.invoices, { retrieve: saved });
    }

    assert.equal(said.length, 2);
    assert.ok(
      said.every((s) =>
        s.startsWith('Your bank asks you to confirm your PostQueen payment: '),
      ),
    );
    assert.ok(said[0].includes('nothing is cancelled yet'));
    assert.ok(said[1].includes('PostQueen is paused until it is confirmed'));
    // Stripe emails its own confirmation link.
    assert.deepEqual(emailed, [false, false]);
  });

  it('says the subscription is cancelled when Stripe ends it for a payment, and only then, in the app', async () => {
    const said: string[] = [];
    const emailed: boolean[] = [];
    const notifying = new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (
          _org: string,
          subject: string,
          message: string,
          sendEmail?: boolean,
        ) => {
          said.push(`${subject}: ${message}`);
          emailed.push(!!sendEmail);
        },
      } as any,
      { announce: async () => false } as any,
    );
    const ended = (reason: string) =>
      notifying.deleteSubscription({
        id: `evt_end_${reason}`,
        type: 'customer.subscription.deleted',
        data: {
          object: {
            id: 'sub_late',
            customer: 'cus_1',
            metadata: {},
            cancellation_details: { reason },
          },
        },
      } as unknown as Stripe.CustomerSubscriptionDeletedEvent);

    // A trial whose first charge never went through.
    subscriptionInvoices = [{ id: 'in_trial', total: 0, status: 'paid' }];
    await ended('payment_failed');
    await ended('cancellation_requested');
    assert.equal(said.length, 1);
    assert.match(said[0], /^Your PostQueen subscription has been cancelled: We could not take the first payment/);
    assert.equal(called('deleteSubscription').length, 2);

    // A plan that had paid before.
    said.length = 0;
    subscriptionInvoices = [{ id: 'in_paid', total: 4_900, status: 'paid' }];
    await ended('payment_failed');
    assert.match(said[0], /: We could not take the payment for your PostQueen subscription/);
    assert.ok(emailed.every((e) => e === false));
  });
});

describe('a founding fee paid on the invoice page', () => {
  // The used codes, in memory, behind the real SubscriptionService: the fee
  // was deferred to the end of the trial (`lifetime-setup:`).
  let used: { code: string; orgId: string }[];
  let subscriptions: SubscriptionServiceType;
  const founding = () =>
    new StripeService(
      subscriptions as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      { inAppNotification: async () => ({}) } as any,
      { announce: async () => false } as any,
    );
  beforeEach(() => {
    used = [{ code: 'lifetime-setup:cs_1', orgId: 'org1' }];
    subscriptions = new SubscriptionService(
      {
        getCode: async (code: string) =>
          used.find((row) => row.code === code) || null,
        getCodesByOrgId: async (orgId: string) =>
          used.filter((row) => row.orgId === orgId),
        createUsedCode: record('createUsedCode', (orgId, code) => {
          used.push({ code, orgId });
        }),
      } as any,
      {} as any,
      {} as any,
      {} as any,
    );
  });
  // As `chargeOnceWithTax` opens it; no subscription.
  const invoice = (
    extra: Record<string, unknown> = {},
    metadata: Record<string, string> = {},
  ) => ({
    id: 'in_founding',
    customer: 'cus_1',
    status: 'paid',
    metadata: {
      service: 'postqueen',
      organizationId: 'org1',
      lifetime_charge: '1',
      ...metadata,
    },
    ...extra,
  });
  const paid = (body: Record<string, unknown>) =>
    founding().paymentSucceeded({
      data: { object: body },
    } as unknown as Stripe.InvoicePaymentSucceededEvent);

  it('counts the fee as paid, once, so it is not charged again', async () => {
    assert.equal(await subscriptions.isFoundingFeeUnpaid('org1'), true);

    assert.deepEqual(await paid(invoice()), { ok: true });
    await paid(invoice());

    assert.equal(await subscriptions.isFoundingFeeUnpaid('org1'), false);
    assert.deepEqual(called('createUsedCode'), [
      ['org1', 'lifetime-charge:in_founding'],
    ]);
  });

  it('records the retention offer as taken when its half is paid there', async () => {
    await paid(invoice({}, { lifetime_retention: '1' }));

    assert.deepEqual(called('createUsedCode'), [
      ['org1', 'lifetime-charge:in_founding'],
      ['org1', 'lifetime-retention:in_founding'],
    ]);
  });

  it('records nothing for an invoice not paid, not a founding fee, or not ours', async () => {
    await paid(invoice({ status: 'open' }));
    await paid(invoice({}, { lifetime_charge: '' }));
    await paid(invoice({}, { service: 'redsim' }));
    // Opened for another organization than the one holding its customer.
    await paid(invoice({}, { organizationId: 'org2' }));
    await paid(invoice({ customer: 'cus_other' }));

    assert.equal(called('createUsedCode').length, 0);
    assert.equal(await subscriptions.isFoundingFeeUnpaid('org1'), true);
  });
});

describe('an upgrade paid after the plan change returned', () => {
  // A cancelled Growth plan upgraded to Pro whose invoice needed 3D Secure:
  // Stripe applied the pending update once the invoice was paid.
  const upgraded = (extra: Partial<Sub> = {}) =>
    sub('sub_up', 100, {
      status: 'active',
      cancel_at_period_end: true,
      cancel_at: 1_000_100,
      canceled_at: 500,
      pending_update: null,
      latest_invoice: 'in_up' as any,
      metadata: { uniqueId: 'u-sub_up', service: 'postqueen' },
      ...extra,
    });
  const applied = () =>
    updated('sub_up', { pending_update: { expires_at: 900 } as any });
  let retrieve: unknown;
  beforeEach(() => {
    retrieve = Object.getPrototypeOf(probe.invoices).retrieve;
    fake(probe.invoices, {
      retrieve: record('invoices.retrieve', (id) => ({
        id,
        status: 'paid',
        billing_reason: 'subscription_update',
        created: 600,
      })),
    });
  });
  afterEach(() => {
    fake(probe.invoices, { retrieve });
  });

  it('lifts the cancellation asked for before it, as a paid upgrade at once does', async () => {
    subs = [upgraded()];
    await service().updateSubscription(applied());

    assert.deepEqual(called('subscriptions.update'), [
      ['sub_up', { cancel_at_period_end: false }],
    ]);
    // The row is written without the end date.
    assert.equal(called('createOrUpdateSubscription').at(-1)![7], null);
  });

  it('makes the card that paid the upgrade the subscription’s as it lifts', async () => {
    const methods = Object.getPrototypeOf(probe.paymentMethods).retrieve;
    fake(probe.invoices, {
      retrieve: record('invoices.retrieve', (id) => ({
        id,
        status: 'paid',
        billing_reason: 'subscription_update',
        created: 600,
        payments: {
          data: [
            {
              payment: {
                payment_intent: { status: 'succeeded', payment_method: 'pm_new' },
              },
            },
          ],
        },
      })),
    });
    fake(probe.paymentMethods, {
      retrieve: async (id: string) => ({ id, customer: 'cus_1' }),
    });
    try {
      subs = [upgraded({ default_payment_method: 'pm_declined' } as any)];
      await service().updateSubscription(applied());
    } finally {
      fake(probe.paymentMethods, { retrieve: methods });
    }

    assert.deepEqual(called('subscriptions.update'), [
      ['sub_up', { cancel_at_period_end: false, default_payment_method: 'pm_new' }],
    ]);
  });

  it('keeps a cancellation asked for after the upgrade', async () => {
    subs = [upgraded({ canceled_at: 700 })];
    await service().updateSubscription(applied());

    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(called('createOrUpdateSubscription').at(-1)![7], 1_000_100);
  });

  it('keeps the cancellation of a trial that "End free trial" ended', async () => {
    subs = [upgraded()];
    await service().updateSubscription(
      updated('sub_up', {
        pending_update: { expires_at: 900 } as any,
        status: 'trialing',
      }),
    );

    assert.equal(called('subscriptions.update').length, 0);
    assert.equal(called('createOrUpdateSubscription').at(-1)![7], 1_000_100);
  });

  it('does nothing when no pending update was applied, or its invoice is not a paid upgrade', async () => {
    subs = [upgraded()];
    await service().updateSubscription(updated('sub_up', { status: 'past_due' }));
    assert.equal(called('invoices.retrieve').length, 0);

    fake(probe.invoices, {
      retrieve: record('invoices.retrieve', (id) => ({
        id,
        status: 'paid',
        billing_reason: 'subscription_cycle',
        created: 600,
      })),
    });
    await service().updateSubscription(applied());
    assert.equal(called('subscriptions.update').length, 0);
  });
});

describe('the reminder before a trial ends', () => {
  let said: { subject: string; message: string; email: any }[];
  const reminding = () =>
    new StripeService(
      subscriptionService as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      {
        inAppNotification: async (
          _org: string,
          subject: string,
          message: string,
          sendEmail: boolean | 'admins',
          _digest: boolean,
          _type: string,
          _link: string,
          email: unknown,
        ) => {
          said.push({ subject, message, email, sendEmail });
        },
      } as any,
      { announce: async () => false } as any,
    );
  // The subscription as it is now (`subs`, which the handler retrieves), and
  // the event as Stripe sent it: a trialing subscription whose product is
  // only an id.
  const willEnd = (extra: Record<string, unknown> = {}) => {
    subs = [
      {
        id: 'sub_trial',
        customer: orgCustomer,
        status: 'trialing',
        trial_end: Date.UTC(2030, 0, 16, 12) / 1000,
        cancel_at_period_end: false,
        cancel_at: null,
        metadata: {},
        items: {
          data: [{ price: { ...proPrice, unit_amount: 4900 }, quantity: 1 }],
        },
        ...extra,
      } as any,
    ];
    return {
      // Three days before the trial ends, when Stripe sends it.
      created: Date.UTC(2030, 0, 13, 12) / 1000,
      data: {
        object: {
          ...subs[0],
          status: 'trialing',
          cancel_at_period_end: false,
          cancel_at: null,
          items: {
            data: [{ price: { ...proPrice, product: 'prod_pro' }, quantity: 1 }],
          },
        },
      },
    } as unknown as Stripe.CustomerSubscriptionTrialWillEndEvent;
  };
  beforeEach(() => {
    said = [];
  });

  it('says nothing when Stripe sends it for an "End free trial" the bank declined', async () => {
    // Sent at the click, a week before the trial that goes on ends.
    const event = willEnd();
    (event as any).created = Date.UTC(2030, 0, 9, 12) / 1000;
    const result = await reminding().trialWillEnd(event);

    assert.deepEqual(result, { ok: true, notified: false });
    assert.equal(said.length, 0);
  });

  it('says when it ends, what the first charge is and how to stop', async (t) => {
    t.mock.method(Object.getPrototypeOf(probe.invoices), 'createPreview', async () => ({
      amount_due: 5880,
    }));
    await reminding().trialWillEnd(willEnd());

    assert.equal(said.length, 1);
    assert.equal(said[0].subject, 'Your PostQueen trial ends on January 16');
    assert.match(said[0].message, /January 16, 2030 \(UTC\)/);
    assert.match(said[0].message, /Pro plan starts and we charge \$58\.80/);
    assert.match(said[0].message, /cancel from Billing before then/);
    // It names the charge: for the people who manage the plan, not the team.
    assert.equal(said[0].sendEmail, 'admins');
    assert.deepEqual(said[0].email.blocks[0].rows, [
      ['Plan', 'Pro, billed monthly'],
      ['Trial ends', 'January 16, 2030 (UTC)'],
      ['First charge', '$58.80'],
    ]);
  });

  it('names the plan’s own price when Stripe gives no preview', async (t) => {
    t.mock.method(Object.getPrototypeOf(probe.invoices), 'createPreview', async () => {
      throw new Error('no tax location');
    });
    await reminding().trialWillEnd(willEnd());

    assert.match(said[0].message, /we charge \$49 plus any tax/);
  });

  it('adds no tax to a price that already includes it', async (t) => {
    t.mock.method(Object.getPrototypeOf(probe.invoices), 'createPreview', async () => {
      throw new Error('no tax location');
    });
    await reminding().trialWillEnd(
      willEnd({
        items: {
          data: [
            {
              price: { ...proPrice, unit_amount: 4900, tax_behavior: 'inclusive' },
              quantity: 1,
            },
          ],
        },
      })
    );

    assert.match(said[0].message, /we charge \$49 to your card\./);
  });

  it('says nothing for a trial that is cancelled now, is ending now, or charges nothing', async (t) => {
    const preview = { amount_due: 4900 };
    t.mock.method(Object.getPrototypeOf(probe.invoices), 'createPreview', async () => preview);
    await reminding().trialWillEnd(willEnd({ cancel_at_period_end: true }));
    await reminding().trialWillEnd(willEnd({ cancel_at: Date.UTC(2030, 0, 16) / 1000 }));
    await reminding().trialWillEnd(willEnd({ status: 'active' }));
    // Finish trial now: Stripe sends this event for a trial ended at once.
    await reminding().trialWillEnd(
      willEnd({ trial_end: Math.floor(Date.now() / 1000) }),
    );
    // A coupon, or the customer's credit balance, covers the first charge.
    preview.amount_due = 0;
    await reminding().trialWillEnd(willEnd());
    assert.equal(said.length, 0);
  });
});

describe('the card that pays a charge Stripe was retrying', () => {
  // Each invoice's payments, by the PaymentIntent behind them.
  const withIntents = (intents: Record<string, Record<string, unknown>[]>) =>
    fake(probe.invoices, {
      retrieve: async (id: string) => ({
        payments: {
          data: (intents[id] || []).map((payment_intent) => ({
            payment: { payment_intent },
          })),
        },
      }),
    });
  let restore: Record<string, unknown>;
  beforeEach(() => {
    restore = {
      invoicesRetrieve: Object.getPrototypeOf(probe.invoices).retrieve,
      intentsUpdate: Object.getPrototypeOf(probe.paymentIntents).update,
      methodsRetrieve: Object.getPrototypeOf(probe.paymentMethods).retrieve,
    };
    fake(probe.paymentIntents, {
      update: record('paymentIntents.update', (id) => ({ id })),
    });
  });
  afterEach(() => {
    fake(probe.invoices, { retrieve: restore.invoicesRetrieve });
    fake(probe.paymentIntents, { update: restore.intentsUpdate });
    fake(probe.paymentMethods, { retrieve: restore.methodsRetrieve });
  });

  it('is kept when the subscription is past due, on every open invoice', async () => {
    subscriptionInvoices = [
      { id: 'in_renewal', status: 'open', billing_reason: 'subscription_cycle' },
      { id: 'in_upgrade', status: 'open', billing_reason: 'subscription_update' },
    ];
    withIntents({
      in_renewal: [{ id: 'pi_renewal', status: 'requires_payment_method' }],
      in_upgrade: [{ id: 'pi_upgrade', status: 'requires_payment_method' }],
    });
    await (service() as any).keepCardOfOpenInvoices('sub_late');

    assert.deepEqual(called('invoices.list')[0][0], {
      subscription: 'sub_late',
      status: 'open',
      limit: 100,
    });
    // The upgrade's too: "Finish trial" bills the first charge as one.
    assert.deepEqual(called('paymentIntents.update'), [
      ['pi_renewal', { setup_future_usage: 'off_session' }],
      ['pi_upgrade', { setup_future_usage: 'off_session' }],
    ]);
  });

  it('is asked for on every past_due update or pending update, and not otherwise', async (t) => {
    subscriptionInvoices = [{ id: 'in_zero', total: 0, status: 'paid' }];
    for (const [status, pending] of [
      ['past_due', false],
      ['active', false],
      // An upgrade, or an "End free trial", the card declined.
      ['active', true],
      ['trialing', true],
    ] as const) {
      subs = [
        sub('sub_late', 100, {
          status,
          ...(pending ? { pending_update: { expires_at: 1_900_000_000 } as any } : {}),
        }),
      ];
      const checked = new StripeService(
        subscriptionService as any,
        { ...organizationService, endTrial: async () => ({}) } as any,
        { getUserById: async () => ({ email: 'a@b.co' }) } as any,
        {} as any,
        { inAppNotification: async () => ({}) } as any,
        { announce: async () => false } as any,
      ) as any;
      const kept = t.mock.method(checked, 'keepCardOfOpenInvoices', async () => {});
      // The trial card rules are tested on their own.
      t.mock.method(checked, 'refuseTrialCard', async () => false);
      await checked.updateSubscription(updated('sub_late', { status }));
      assert.equal(
        kept.mock.callCount(),
        status === 'past_due' || pending ? 1 : 0,
        `${status}${pending ? ' pending' : ''}`,
      );
    }
  });

  it('becomes the subscription’s card once a failed charge is paid with it', async () => {
    withIntents({
      in_paid: [{ id: 'pi_paid', status: 'succeeded', payment_method: 'pm_new' }],
    });
    fake(probe.paymentMethods, {
      retrieve: async (id: string) => ({ id, customer: 'cus_1' }),
    });
    subs = [sub('sub_late', 100, { default_payment_method: 'pm_declined' } as any)];
    // Paid by hand after the first charge failed: Stripe still counts one
    // attempt, as it counts only its own retries.
    await (service() as any).useCardThatPaid(
      { id: 'in_paid', customer: 'cus_1', attempt_count: 1 },
      { ...subs[0], metadata: { service: 'postqueen' } },
    );
    assert.deepEqual(called('subscriptions.update'), [
      ['sub_late', { default_payment_method: 'pm_new' }],
    ]);
  });

  it('leaves the card alone when it is the same one, another customer’s, or the plan ends', async () => {
    withIntents({
      in_paid: [{ id: 'pi_paid', status: 'succeeded', payment_method: 'pm_same' }],
      in_other: [{ id: 'pi_other', status: 'succeeded', payment_method: 'pm_other' }],
    });
    fake(probe.paymentMethods, {
      retrieve: async (id: string) => ({
        id,
        customer: id === 'pm_other' ? 'cus_2' : 'cus_1',
      }),
    });
    const ours = { metadata: { service: 'postqueen' } };
    const check = (invoice: string, extra: Record<string, unknown>) =>
      (service() as any).useCardThatPaid(
        { id: invoice, customer: 'cus_1', attempt_count: 1 },
        { ...sub('sub_late', 100), ...ours, ...extra },
      );

    await check('in_paid', { default_payment_method: 'pm_same' });
    await check('in_other', { default_payment_method: 'pm_declined' });
    await check('in_paid', { status: 'canceled', default_payment_method: 'pm_x' });
    await check('in_paid', { cancel_at_period_end: true, default_payment_method: 'pm_x' });
    await check('in_paid', { cancel_at: 9_000, default_payment_method: 'pm_x' });
    await check('in_paid', { metadata: {}, default_payment_method: 'pm_x' });
    assert.equal(called('subscriptions.update').length, 0);
  });
});

describe('product news', () => {
  // Loaded like the service, after the environment above turns billing on.
  let NewsletterService: typeof import('../newsletter/newsletter.service.ts').NewsletterService;
  before(async () => {
    ({ NewsletterService } = await import('../newsletter/newsletter.service.ts'));
  });

  it('does not take a sign-up alone where accounts pay', async (t) => {
    const joined = t.mock.method(NewsletterService, 'register', async () => {});
    await NewsletterService.registerAtSignup('new@b.co');
    assert.equal(joined.mock.callCount(), 0);
  });

  it('takes the buyer when a charge of the plan is paid, and nobody for a $0 one', async (t) => {
    const joined = t.mock.method(NewsletterService, 'register', async () => {});
    const buyer = { metadata: { service: 'postqueen', userId: 'user1' } };
    const paying = service() as any;

    await paying.joinProductNews({ id: 'in_trial', total: 0 }, buyer);
    await paying.joinProductNews({ id: 'in_other', total: 4900 }, {
      metadata: { userId: 'user1' },
    });
    assert.equal(joined.mock.callCount(), 0);

    await paying.joinProductNews({ id: 'in_first', total: 4900, amount_paid: 4900 }, buyer);
    // Settled from the customer's credit balance: no card charge, still a sale.
    await paying.joinProductNews({ id: 'in_balance', total: 4900, amount_paid: 0 }, buyer);
    assert.deepEqual(
      joined.mock.calls.map((c) => c.arguments),
      [['a@b.co'], ['a@b.co']],
    );
  });
});

describe('the retention offer', () => {
  // Half off for three months, for a monthly plan, once, and since Postiz's
  // rule: only for somebody whose latest charge is over $10.
  const offering = () =>
    new StripeService(
      { ...subscriptionService, getCode: async () => null } as any,
      organizationService as any,
      { getUserById: async () => ({ email: 'a@b.co' }) } as any,
      {} as any,
      { inAppNotification: async () => ({}) } as any,
      { announce: async () => false } as any,
    );
  const offered = async (
    t: { mock: { method: (...args: any[]) => unknown } },
    charges: { amount: number }[],
    interval: 'month' | 'year' = 'month',
  ) => {
    t.mock.method(Object.getPrototypeOf(probe.coupons), 'retrieve', async () => ({
      id: 'PQ_RETENTION_50',
      valid: true,
    }));
    t.mock.method(Object.getPrototypeOf(probe.charges), 'list', async () => ({
      data: charges,
    }));
    t.mock.method(Object.getPrototypeOf(probe.subscriptions), 'list', async () => ({
      data: [
        {
          id: 'sub_1',
          status: 'active',
          discounts: [],
          items: { data: [{ price: { recurring: { interval } } }] },
        },
      ],
    }));
    return offering().checkDiscount({ id: 'org1', paymentId: 'cus_1' } as any);
  };
  before(() => {
    process.env.STRIPE_DISCOUNT_ID = 'PQ_RETENTION_50';
  });
  after(() => {
    delete process.env.STRIPE_DISCOUNT_ID;
  });

  it('is offered to a monthly plan whose latest charge is over $10', async (t) => {
    assert.equal(await offered(t, [{ amount: 4900 }]), true);
  });

  it('is not offered to a trial that has paid nothing, or only the $1 check', async (t) => {
    assert.equal(await offered(t, []), false);
    assert.equal(await offered(t, [{ amount: 100 }]), false);
    assert.equal(await offered(t, [{ amount: 1000 }]), false);
  });

  it('is still not offered on a yearly plan', async (t) => {
    assert.equal(await offered(t, [{ amount: 39600 }], 'year'), false);
  });
});

describe('the retention offer on a plan with a downgrade waiting', () => {
  const schedules = Object.getPrototypeOf(probe.subscriptionSchedules);
  const saved = { retrieve: schedules.retrieve, update: schedules.update };
  const end = 2_000_000_000;
  const monthly = (id: string) => ({ id, recurring: { interval: 'month' } });
  let phases: unknown[];
  before(() => {
    schedules.retrieve = record('subscriptionSchedules.retrieve', () => ({
      id: 'sub_sched_1',
      status: 'active',
      current_phase: { start_date: 2, end_date: end },
      phases,
    }));
    schedules.update = record('subscriptionSchedules.update', () => ({}));
  });
  after(() => {
    Object.assign(schedules, saved);
  });

  const offer = async (t: TestContext) => {
    const svc = new StripeService(
      {
        ...subscriptionService,
        createUsedCode: record('createUsedCode', () => ({})),
      } as any,
      organizationService as any,
      {} as any,
      {} as any,
      {} as any,
      { announce: async () => false } as any,
    );
    t.mock.method(svc, 'checkDiscount', async () => ({ offerCoupon: true }));
    return svc.applyDiscount({ id: 'org1', paymentId: 'cus_1' } as any);
  };

  it('carries the offer into the plan the downgrade starts', async (t) => {
    phases = [
      // Ended already: left out, Stripe does not take it back.
      { start_date: 1, end_date: 2, items: [{ price: monthly('price_pro'), quantity: 1 }], discounts: [] },
      { start_date: 2, end_date: end, items: [{ price: monthly('price_pro'), quantity: 1 }], discounts: [], metadata: {} },
      {
        start_date: end,
        end_date: null,
        items: [{ price: monthly('price_creator'), quantity: 1 }],
        proration_behavior: 'none',
        automatic_tax: { enabled: true, liability: null },
        metadata: { service: 'postqueen', credit_pricing: 'v2' },
        discounts: [],
      },
    ];
    subs = [sub('sub_1', 100, { schedule: 'sub_sched_1', discounts: ['di_offer'] as any })];
    assert.equal(await offer(t), true);

    const [[id, body]] = called('subscriptionSchedules.update') as any;
    assert.equal(id, 'sub_sched_1');
    assert.deepEqual(body.phases, [
      {
        items: [{ price: 'price_pro', quantity: 1 }],
        start_date: 2,
        end_date: end,
        proration_behavior: undefined,
        discounts: [{ discount: 'di_offer' }],
      },
      {
        items: [{ price: 'price_creator', quantity: 1 }],
        start_date: end,
        end_date: null,
        proration_behavior: 'none',
        automatic_tax: { enabled: true },
        metadata: { service: 'postqueen', credit_pricing: 'v2' },
        discounts: [{ discount: 'di_offer' }],
      },
    ]);
  });

  it('leaves a yearly phase what it was given', async (t) => {
    phases = [
      { start_date: 2, end_date: end, items: [{ price: monthly('price_pro'), quantity: 1 }], discounts: [] },
      {
        start_date: end,
        end_date: null,
        items: [{ price: { id: 'price_creator_year', recurring: { interval: 'year' } }, quantity: 1 }],
        metadata: { service: 'postqueen' },
        discounts: [
          { discount: 'di_forever', coupon: null, promotion_code: null },
          { discount: null, coupon: null, promotion_code: 'promo_1' },
        ],
      },
    ];
    subs = [sub('sub_1', 100, { schedule: 'sub_sched_1', discounts: ['di_offer'] as any })];
    await offer(t);
    const [[, body]] = called('subscriptionSchedules.update') as any;
    assert.deepEqual(body.phases[0].discounts, [{ discount: 'di_offer' }]);
    assert.deepEqual(body.phases[1].discounts, [
      { discount: 'di_forever' },
      { promotion_code: 'promo_1' },
    ]);
  });

  it('leaves a schedule our code did not write', async (t) => {
    // Made in the Dashboard: it may hold a trial or a coupon of its own.
    phases = [
      { start_date: 2, end_date: end, items: [{ price: monthly('price_pro'), quantity: 1 }], discounts: [] },
      { start_date: end, end_date: end + 1, items: [{ price: monthly('price_creator'), quantity: 1 }], metadata: {}, discounts: [] },
    ];
    subs = [sub('sub_1', 100, { schedule: 'sub_sched_1', discounts: ['di_offer'] as any })];
    assert.equal(await offer(t), true);
    assert.equal(called('subscriptionSchedules.update').length, 0);
    assert.equal(called('createUsedCode').length, 1);
  });

  it('keeps the offer, and its record, when the schedule cannot take it', async (t) => {
    const logged = t.mock.method(Logger, 'error', () => undefined);
    schedules.update = record('subscriptionSchedules.update', () => {
      throw new Error('stripe down');
    });
    phases = [
      { start_date: 2, end_date: end, items: [{ price: monthly('price_pro'), quantity: 1 }], discounts: [] },
      { start_date: end, end_date: end + 1, items: [{ price: monthly('price_creator'), quantity: 1 }], metadata: { service: 'postqueen' }, discounts: [] },
    ];
    subs = [sub('sub_1', 100, { schedule: 'sub_sched_1', discounts: ['di_offer'] as any })];
    assert.equal(await offer(t), true);
    assert.equal(called('createUsedCode').length, 1);
    assert.equal(logged.mock.calls.length, 1);
    schedules.update = record('subscriptionSchedules.update', () => ({}));
  });

  it('touches no schedule when nothing is waiting', async (t) => {
    subs = [sub('sub_1', 100, { discounts: ['di_offer'] as any })];
    assert.equal(await offer(t), true);
    assert.equal(called('subscriptionSchedules.retrieve').length, 0);
    assert.equal(called('subscriptionSchedules.update').length, 0);
  });
});
