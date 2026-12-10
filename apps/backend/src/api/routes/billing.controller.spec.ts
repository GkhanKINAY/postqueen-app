import 'reflect-metadata';
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

// Billing is on for these: both keys are set, and neither is a real key.
const KEYS = ['STRIPE_PUBLISHABLE_KEY', 'STRIPE_SECRET_KEY'];
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let BillingController: any;

before(async () => {
  process.env.DATABASE_URL ||= 'postgresql://spec:spec@127.0.0.1:1/spec';
  for (const k of KEYS) {
    process.env[k] = 'spec';
  }
  ({ BillingController } = await import('./billing.controller.ts'));
});
after(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = saved[k];
    }
  }
});

let cleared: string[];
beforeEach(() => {
  for (const k of KEYS) {
    process.env[k] = 'spec';
  }
  cleared = [];
});

const org = { id: 'org-1', paymentId: 'cus_1' };

// Only what the routes under test reach; anything else would throw.
const make = (provider: Record<string, unknown>) =>
  new BillingController(
    {},
    {},
    {},
    {
      endTrial: async (id: string) => {
        cleared.push(id);
      },
    },
    { getProviderForOrganization: async () => provider },
    // Not a founding member: there is no fee to capture.
    { captureFoundingLifetimeIfDue: async () => ({}) },
    {}
  );

describe('ending a trial from Billing', () => {
  it('reports a declined first payment and leaves the trial flag to the webhook', async () => {
    const result = await make({
      finishTrial: async () => ({
        ended: false,
        declined: true,
        invoiceUrl: 'https://invoice.stripe.test/in_1',
      }),
    }).finishTrial(org);

    assert.deepEqual(result, {
      finish: false,
      declined: true,
      captureBlocked: false,
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
    assert.deepEqual(cleared, []);
  });

  it('says so when a declined card left the trial running', async () => {
    const result = await make({
      finishTrial: async () => ({
        ended: false,
        declined: true,
        trialKept: true,
        invoiceUrl: 'https://invoice.stripe.test/in_1',
      }),
    }).finishTrial(org);

    assert.deepEqual(result, {
      finish: false,
      declined: true,
      trialKept: true,
      captureBlocked: false,
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
    assert.deepEqual(cleared, []);
  });

  it('hands a bank check to the browser and clears nothing itself', async () => {
    const result = await make({
      finishTrial: async () => ({
        ended: true,
        requiresAction: true,
        clientSecret: 'pi_secret',
        invoiceUrl: 'https://invoice.stripe.test/in_1',
      }),
    }).finishTrial(org);

    assert.deepEqual(result, {
      finish: true,
      captureBlocked: false,
      requiresAction: true,
      clientSecret: 'pi_secret',
      invoiceUrl: 'https://invoice.stripe.test/in_1',
    });
    assert.deepEqual(cleared, []);
  });

  it('leaves a trial Stripe ended to the webhook', async () => {
    const result = await make({
      finishTrial: async () => ({ ended: true }),
    }).finishTrial(org);

    assert.deepEqual(result, { finish: true, captureBlocked: false });
    assert.deepEqual(cleared, []);
  });

  it('clears the flag itself when Stripe had no trial to end', async () => {
    await make({ finishTrial: async () => ({ ended: false }) }).finishTrial(
      org
    );

    assert.deepEqual(cleared, ['org-1']);
  });
});

describe('cancelling from Billing', () => {
  const user = { email: 'owner@example.com' };
  const cancelling = (provider: Record<string, unknown>) => {
    const sent: string[] = [];
    const controller = new BillingController(
      { getSubscriptionByOrganizationId: async () => ({ cancelAt: null }) },
      {},
      {},
      {
        sendCancellationFeedback: async () => {
          sent.push('feedback');
        },
        sendCancellationConfirmation: async () => {
          sent.push('confirmation');
        },
      },
      { getProviderForOrganization: async () => provider },
      {},
      {}
    );
    return { controller, sent };
  };
  const later = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  it('hands the intent to the provider and mails a new cancellation', async () => {
    const asked: unknown[] = [];
    const { controller, sent } = cancelling({
      setToCancel: async (_id: string, cancel?: boolean) => {
        asked.push(cancel);
        return { cancel_at: later };
      },
    });
    await controller.cancel(org, user, { cancel: true, feedback: 'x'.repeat(20) });

    assert.deepEqual(asked, [true]);
    assert.deepEqual(sent, ['feedback', 'confirmation']);
  });

  it('mails nothing for a cancel that was already in place', async () => {
    const { controller, sent } = cancelling({
      setToCancel: async () => ({ cancel_at: later, unchanged: true }),
    });
    await controller.cancel(org, user, { cancel: true, feedback: 'x'.repeat(20) });

    assert.deepEqual(sent, []);
  });
});

describe('the next charge, from Billing', () => {
  it('is null with billing off, without asking a provider', async () => {
    delete process.env.STRIPE_SECRET_KEY;
    const result = await make({
      getRenewalDate: async () => {
        throw new Error('no provider is asked');
      },
    }).getRenewal(org);

    assert.equal(result, null);
  });

  it("is the organization's provider's answer", async () => {
    const result = await make({
      getRenewalDate: async (id: string) => ({
        renewsAt: id === 'org-1' ? 3_000 : null,
        trialing: true,
      }),
    }).getRenewal(org);

    assert.deepEqual(result, { renewsAt: 3_000, trialing: true });
  });

  it('is null for a plan no web provider charges, instead of a 400', async () => {
    const controller = new BillingController(
      {},
      {},
      {},
      {},
      {
        getProviderForOrganization: async () => {
          throw new Error('Payment provider manual not found');
        },
      },
      {},
      {}
    );

    assert.equal(await controller.getRenewal(org), null);
  });
});

describe('an admin granting a plan', () => {
  const admin = { id: 'admin-1', isSuperAdmin: true };
  const granting = (result: unknown, asked: unknown[][] = []) =>
    new BillingController(
      {
        addSubscription: async (...args: unknown[]) => {
          asked.push(args);
          return result;
        },
      },
      {},
      {},
      {},
      {},
      {},
      {}
    );

  it('grants by organization alone', async () => {
    const asked: unknown[][] = [];
    await granting({ organizationId: 'org-1' }, asked).addSubscription(
      { subscription: 'PRO' },
      admin,
      org
    );
    assert.deepEqual(asked, [['org-1', 'PRO']]);
  });

  it('says so when the organization keeps the plan it has', async () => {
    await assert.rejects(
      granting({}).addSubscription({ subscription: 'PRO' }, admin, org),
      (err: any) => err.getStatus?.() === 409
    );
  });
});

describe('the credits balance, from Billing', () => {
  it("carries what the plan's credits in force were granted for", async () => {
    const controller = new BillingController(
      { planCreditsPeriod: async (id: string) => (id === 'org-1' ? 'MONTHLY' : null) },
      {},
      {},
      {},
      {},
      {},
      {
        balance: async () => ({
          unlimited: false,
          balance: 12.5,
          expiring: null,
          creditPricing: 'v2',
        }),
      }
    );

    assert.deepEqual(await controller.credits(org), {
      unlimited: false,
      balance: 12.5,
      expiring: null,
      creditPricing: 'v2',
      planPeriod: 'MONTHLY',
    });
  });
});

// A plain member never reaches a billing route that reads or changes what the
// organization is charged: the Billing page being hidden from them is not
// what stops them.
describe('who can call the billing routes', () => {
  const policies = (handler: string) =>
    (Reflect.getMetadata(
      'check_policy',
      BillingController.prototype[handler]
    ) || []) as Array<[string, string]>;

  for (const handler of [
    'checkId',
    'checkDiscount',
    'isTrialFinished',
    'applyDiscount',
    'applyLifetimeRetention',
    'finishTrial',
    'embedded',
    'subscribe',
    'modifyPayment',
    'pendingPayment',
    'getInvoices',
    'getRenewal',
    'cancel',
    'prorate',
    'lifetimeCheckout',
    'creditsCheckout',
  ]) {
    it(`${handler} is for admins`, () => {
      assert.ok(
        policies(handler).some(([, section]) => section === 'admin'),
        handler
      );
    });
  }
});

describe('the checkout of an email sign-up', () => {
  // A sign-up that waited on its activation link may check out in another
  // browser than its visit: the visit the sign-up form sent fills what this
  // one does not (UsersService.withSignupAttribution, specced in
  // email.activation.spec.ts).
  const checkout = async (
    route: 'embedded' | 'subscribe',
    cookies: Record<string, string> = {},
    answer: Record<string, string> = {}
  ) => {
    const handed: unknown[][] = [];
    const filled: unknown[][] = [];
    const controller = new BillingController(
      {},
      {},
      {
        getUserWithActiveSubscriptionByEmail: async () => null,
        withSignupAttribution: async (userId: string, body: object) => {
          filled.push([userId, body]);
          return { ...body, utm: 'kept-at-sign-up' };
        },
      },
      {},
      {
        getProviderForOrganization: async () => ({
          [route]: async (...args: unknown[]) => {
            handed.push(args);
            return { ok: true };
          },
        }),
      },
      {},
      {}
    );
    const body = { billing: 'PRO', period: 'MONTHLY', ...answer };
    await controller[route](
      { id: 'org-1', allowTrial: true },
      { id: 'user-1', email: 'member@example.com' },
      body,
      { cookies: { track: 'visitor-1', ...cookies } },
      '203.0.113.7',
      'Mozilla/5.0'
    );
    return { handed, filled, body };
  };

  for (const route of ['embedded', 'subscribe'] as const) {
    it(`fills /billing/${route} from the sign-up`, async () => {
      const { handed, filled, body } = await checkout(route);
      assert.deepEqual(filled, [['user-1', body]]);
      assert.deepEqual(handed, [
        [
          'visitor-1',
          'org-1',
          'user-1',
          { billing: 'PRO', period: 'MONTHLY', utm: 'kept-at-sign-up' },
          true,
          // the request's answer on ads measurement (none: no), address and
          // browser, for the ads pixel events
          { adsConsent: '0', ip: '203.0.113.7', userAgent: 'Mozilla/5.0' },
        ],
      ]);
    });

    it(`hands /billing/${route} the yes of the body or the cookies`, async () => {
      for (const [cookies, answer, expected] of [
        [{ pq_ads_consent: '1' }, {}, '1'],
        [{ pq_consent: 'v=4&marketing=1&analytics=0' }, {}, '1'],
        [{ pq_consent: 'v=3&marketing=1&analytics=0' }, {}, '0'],
        [{}, { ads_consent: '1' }, '1'],
        [{ pq_ads_consent: '1' }, { ads_consent: '0' }, '0'],
      ] as const) {
        const { handed } = await checkout(route, { ...cookies }, { ...answer });
        assert.equal((handed[0][5] as any).adsConsent, expected);
      }
    });
  }

  it('names the buyer of a credits pack, with the ids the sign-up kept', async () => {
    const handed: unknown[][] = [];
    const controller = new BillingController(
      {
        getSubscriptionByOrganizationId: async () => ({ id: 'sub-row' }),
      },
      {},
      {
        withSignupAttribution: async (_userId: string, body: object) => ({
          ...body,
          fbp: 'fb.1.2.kept',
        }),
      },
      {},
      {},
      {
        createCreditPackCheckout: async (...args: unknown[]) => {
          handed.push(args);
          return { url: 'https://checkout.stripe.test/p' };
        },
      },
      {}
    );
    const org = { id: 'org-1' };
    await controller.creditsCheckout(
      org,
      { id: 'user-1', email: 'member@example.com' },
      { pack: 'credits_500', fbc: 'fb.1.1.here' },
      { cookies: { pq_ads_consent: '1' } },
      '203.0.113.7',
      'Mozilla/5.0'
    );
    assert.deepEqual(handed, [
      [
        org,
        'credits_500',
        'user-1',
        { pack: 'credits_500', fbc: 'fb.1.1.here', fbp: 'fb.1.2.kept' },
        { adsConsent: '1', ip: '203.0.113.7', userAgent: 'Mozilla/5.0' },
      ],
    ]);
  });
});
