import Stripe from 'stripe';
import { createHash } from 'crypto';
import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { Organization, User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { SubscriptionService } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.service';
import { OrganizationService } from '@gitroom/nestjs-libraries/database/prisma/organizations/organization.service';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  BillingSubscribeDto,
  CheckoutAdIdsDto,
} from '@gitroom/nestjs-libraries/dtos/billing/billing.subscribe.dto';
import { groupBy, omit, pick, without } from 'lodash';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { oauthWorkspaceName } from '@gitroom/helpers/auth/account-security';
import {
  CREDIT_PACK_MONTHS,
  CREDIT_PACKS,
  CreditPackId,
  CURRENT_CREDIT_PRICING,
  creditPricingOf,
  oneTariffFrom,
  LIFETIME_GRANT_TIER,
  LIFETIME_PRICE,
  LIFETIME_RETENTION_PRICE,
  foundingChargeCents,
  lifetimeCheckoutQuotedCents,
  normalizeTier,
  PaidTier,
  pricing,
  TIER_ALIASES,
  trialWindow,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { NotificationService } from '@gitroom/nestjs-libraries/database/prisma/notifications/notification.service';
import { TrackService } from '@gitroom/nestjs-libraries/track/track.service';
import { UsersService } from '@gitroom/nestjs-libraries/database/prisma/users/users.service';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import {
  SaleAttribution,
  SaleNotification,
  SalesNotificationService,
} from '@gitroom/nestjs-libraries/track/sales.notification.service';
import {
  CheckoutClient,
  CreditGrantTarget,
  PaymentInvoice,
  PaymentPlatform,
  PaymentProvider,
  PaymentProviderAbstract,
} from '@gitroom/nestjs-libraries/services/payment/payment.provider.interface';

import { STRIPE_PROVIDER } from '@gitroom/nestjs-libraries/services/payment/payment.providers';
import { NewsletterService } from '@gitroom/nestjs-libraries/newsletter/newsletter.service';

dayjs.extend(utc);

/**
 * Pinned on purpose. This file reads deep, version-sensitive shapes —
 * `invoice.parent.subscription_details.subscription`, `discount.source.coupon` —
 * that a Stripe API version bump can move without any type error, because the
 * SDK types travel with the SDK. Unpinned, the version in force is whatever the
 * installed SDK happens to default to, so `pnpm update stripe` silently becomes
 * a billing change. It is the version stripe@23.3.0 is built for, and the live
 * webhook endpoint is created on the same one (scripts/stripe-setup.mjs), so
 * API responses and webhook payloads share one shape.
 */
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || 'sk_nothing', {
  apiVersion: '2026-11-18.endive',
});

/**
 * Stamped on every subscription this app creates. The webhook uses it to ignore
 * events from other integrations that share the same Stripe account, so the
 * value written here and the value accepted there must always agree — if they
 * drift apart, subscription events are silently discarded and nothing errors.
 */
export const SUBSCRIPTION_SERVICE_TAG = 'postqueen';

/**
 * `credits_schedule`, stamped at checkout on every subscription sold since a
 * yearly plan's credits come a month at a time (see `creditMonth`), monthly
 * plans included, so a later switch to yearly finds it there. Only a checkout
 * writes it. A plan change keeps whatever the subscription has: one sold
 * before goes on getting a year's credits at once, whatever it changes to.
 */
const MONTHLY_CREDITS = 'monthly';

/*
 * `credit_pricing`, stamped at checkout with the price list the subscription
 * is sold on (`CURRENT_CREDIT_PRICING`, see `CreditPricing`). The row keeps
 * it as `Subscription.creditPricing`; the stamp is what a row deleted and
 * written again (a first charge that failed, then a retry that paid) is
 * recreated from. Only a checkout writes it, and a plan change keeps it like
 * `credits_schedule`. A subscription without it was sold before and is
 * `legacy`, checkouts already open when v2 shipped included.
 */

/**
 * The ad click and browser ids of a checkout's body (`CheckoutAdIdsDto`), for
 * the pixel events its webhooks send (`trackCheckout`). All a credits pack's
 * checkout keeps of its body. The answer on ads measurement is the server's
 * to write (`clientMetadata`).
 */
const AD_METADATA_KEYS = [
  'fbc',
  'fbp',
  'twclid',
  'li_fat_id',
  'ttclid',
  'ttp',
  'gclid',
  'wbraid',
  'gbraid',
] as const;

/**
 * The fields of a checkout or plan-change request that go into the
 * subscription's metadata, by name: the plan asked for (the fallback
 * `tierOfPrice` reads), the first visit's attribution (the sales card, see
 * `attributionOf`), the affiliate and analytics ids, and the ads pixel ids
 * (`trackCheckout`). The body is not stripped of unknown fields (the
 * global ValidationPipe has no whitelist), and spreading it whole let a
 * request write any key the webhooks act on: `service`, which makes them drop
 * the subscription, `organizationId`, which let the duplicate rule cancel
 * another organization's subscriptions and move it onto this customer
 * (`supersedeSubscriptions`), or `late_payment_invoice`, which counts as paid
 * (`hasPaidInvoice`). The keys the server sets are written after these.
 */
const BODY_METADATA_KEYS = [
  'billing',
  'period',
  'utm',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'referrer',
  'landing',
  'dub',
  'datafast_session_id',
  'datafast_visitor_id',
  ...AD_METADATA_KEYS,
] as const;
// The ad ids only while the checkout is measured (`adsMeasured`); the plan
// and the visit's attribution always.
const bodyMetadata = (body: BillingSubscribeDto, measured: boolean) =>
  pick(
    body,
    measured
      ? BODY_METADATA_KEYS
      : without(BODY_METADATA_KEYS, ...AD_METADATA_KEYS)
  );

/**
 * The buyer's answer on ads measurement as the checkout's request gave it
 * (adsConsent), always: a subscription stamped yes is measured once an ads
 * platform is configured, so a trial that becomes a paid plan after that
 * still sends its Subscribe. While the checkout
 * is measured (`adsMeasured`), also the address and browser it was made
 * from, written by the server (never a body) for the ads pixel events its
 * webhooks send (`trackCheckout`): a webhook has no request of its own, and
 * the sign-up's can be months old. Only `ads_consent` '1' sends anything.
 * Cut to a Stripe metadata value's 500 characters.
 */
const clientMetadata = (
  client: CheckoutClient | undefined,
  measured: boolean
) => ({
  ads_consent: client?.adsConsent === '1' ? '1' : '0',
  ...(measured && client?.ip ? { client_ip: client.ip.slice(0, 500) } : {}),
  ...(measured && client?.userAgent
    ? { client_ua: client.userAgent.slice(0, 500) }
    : {}),
});

/**
 * What an ads pixel event of a sale is told from (`trackCheckout`).
 */
type PaidCheckout =
  // a subscription's first paid invoice
  | { invoice: Stripe.Invoice; subscription: Stripe.Subscription }
  // a trial Stripe has started, which pays nothing yet
  | { trial: Stripe.Subscription }
  // a credits pack's paid checkout
  | { session: Stripe.Checkout.Session };

/**
 * Every price PostQueen lists includes VAT where it applies (owner,
 * 2026-12-09): an EU consumer pays the listed price, with the VAT taken out
 * of it; a business with a valid EU VAT number outside Estonia pays the same
 * price with no VAT (reverse charge); where Stripe Tax collects nothing, the
 * price is the price. Checked in test mode against 2026-11-18.endive. Prices
 * made before were tax-exclusive, and the subscriptions on them keep them
 * until they change plan: the plan prices are found by this behaviour, so a
 * new one is made inclusive the first time it is needed.
 */
const PRICE_TAX_BEHAVIOR = 'inclusive' as const;

/**
 * Written on a trialing subscription cancelled before anything was charged,
 * so `checkSubscription` can tell the checkout why it ended rather than
 * reporting a failed payment: the card already had a free trial on another
 * account, it is a prepaid card, which gets no trial at all, or its bank
 * declined the $1 check (`trialCardHoldDeclined`).
 */
const TRIAL_CARD_REUSED = 'trial-card-reused';
const TRIAL_CARD_PREPAID = 'trial-card-prepaid';
const TRIAL_CARD_DECLINED = 'trial-card-declined';
/**
 * Answers to the $1 trial card check that do not refuse the card: the bank
 * wants the customer to confirm, or asks to try again later.
 */
const SOFT_DECLINES = [
  'authentication_required',
  'processing_error',
  'try_again_later',
  'issuer_not_available',
];
const TRIAL_REFUSALS = [
  TRIAL_CARD_REUSED,
  TRIAL_CARD_PREPAID,
  TRIAL_CARD_DECLINED,
];

/**
 * Written on a subscription cancelled because the customer already had one
 * (see `cancelDuplicateSubscription`), so `checkSubscription` reports the
 * checkout as done: the plan the customer has is the older subscription's.
 */
const DUPLICATE_SUBSCRIPTION = 'duplicate-subscription';

/**
 * Stamped on a subscription made for an invoice paid after its subscription
 * ended (see `resubscribeOnLatePayment`), with that invoice's id, so a retry
 * of the same event knows the work was done.
 */
const LATE_PAYMENT_INVOICE = 'late_payment_invoice';

/** Whether `a` came before `b`; the id breaks a tie in the same second. */
const isOlderSubscription = (a: Stripe.Subscription, b: Stripe.Subscription) =>
  a.id !== b.id &&
  (a.created < b.created || (a.created === b.created && a.id < b.id));

/** An amount in cents as the emails write it: $49, or $58.80. Prices are USD. */
const usd = (cents: number) =>
  `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`;

/**
 * Of two subscriptions on one organization, whether `a` is the one to keep:
 * paid (active, or past_due, which only entitles once it has paid) over a
 * trial, a trial over one not entitled yet (`incomplete`), and between two of
 * a kind the older.
 */
const keepsOver = (a: Stripe.Subscription, b: Stripe.Subscription) => {
  const rank = (s: Stripe.Subscription) =>
    s.status === 'active' || s.status === 'past_due'
      ? 2
      : s.status === 'trialing'
      ? 1
      : 0;
  return rank(a) !== rank(b)
    ? rank(a) > rank(b)
    : isOlderSubscription(a, b);
};

/**
 * How the founding membership's invoice line starts. The hosted checkout
 * leaves no metadata on its invoice, so the billing history knows it by this.
 */
const FOUNDING_MEMBER_PRODUCT = 'PostQueen — founding member';

/**
 * Stripe subscription statuses that mean "this customer is entitled right now".
 *
 * `past_due` is in deliberately: Stripe is still retrying, and dunning is the
 * grace period. Whether it ever ends is a Dashboard setting — with "mark unpaid"
 * no `customer.subscription.deleted` is ever sent, which is why `updateSubscription`
 * revokes on the terminal statuses itself rather than waiting for one.
 */
const ENTITLED_STATUSES: Stripe.Subscription.Status[] = [
  'active',
  'trialing',
  'past_due',
];

/**
 * Every name a tier's Stripe product and prices can carry. They are named
 * after the tier key, and ones created before a key was renamed keep the old
 * name (AGENCY for ULTIMATE) until they are renamed in Stripe. Matching only
 * the current key would make the first sale after a rename mint a second
 * product, or a second price, for the same plan.
 */
const tierNames = (tier: string) => [
  tier.toUpperCase(),
  ...Object.entries(TIER_ALIASES)
    .filter(([, current]) => current === tier)
    .map(([alias]) => alias),
];

const productIsTier = (product: Stripe.Product, tier: string) =>
  tierNames(tier).includes(product.name.toUpperCase());

/**
 * The key a free trial is recorded under for an email address, so the same
 * inbox cannot start a second trial on a new account. Case, a `+tag` and, on
 * Gmail, dots all reach the same inbox, so they are dropped first; the address
 * itself is stored only as a hash.
 */
const trialEmailCode = (email?: string | null) => {
  const [local, domain] = (email || '').trim().toLowerCase().split('@');
  if (!local || !domain) {
    return null;
  }
  const gmail = domain === 'gmail.com' || domain === 'googlemail.com';
  const name = local.split('+')[0];
  const canonical = `${gmail ? name.replace(/\./g, '') : name}@${
    gmail ? 'gmail.com' : domain
  }`;
  return `trial-email:${createHash('sha256').update(canonical).digest('hex')}`;
};

/**
 * How a plan change is applied. During a trial nothing has been paid, so it
 * changes at once. A cheaper plan, or yearly to monthly, waits for the end of
 * the paid period. Everything else (a dearer plan, monthly to yearly) is an
 * upgrade, charged now and applied once paid.
 *
 * Monthly to yearly is ranked by tier, not by the price per month: a year
 * costs less per month than the same tier's month, so comparing prices made
 * every switch to yearly on the same tier wait for renewal, uncharged and
 * without the year's credits. It is an upgrade onto the same tier or a higher
 * one and waits for renewal onto a lower one. The rank is the tier's list
 * price per month in `pricing`, retired tiers included; a tier that cannot be
 * read is compared by price as before.
 */
const planChangeKind = (
  from: { price: Stripe.Price; tier?: string },
  to: { price: Stripe.Price; tier?: string },
  status: Stripe.Subscription.Status
): 'in_trial' | 'at_period_end' | 'upgrade' => {
  if (status === 'trialing') {
    return 'in_trial';
  }
  const fromInterval = from.price.recurring?.interval;
  const toInterval = to.price.recurring?.interval;
  if (fromInterval === 'year' && toInterval === 'month') {
    return 'at_period_end';
  }
  const rank = (tier?: string) =>
    (tier && pricing[normalizeTier(tier)]?.month_price) || undefined;
  const fromRank = rank(from.tier);
  const toRank = rank(to.tier);
  if (fromInterval === 'month' && toInterval === 'year' && fromRank && toRank) {
    return toRank < fromRank ? 'at_period_end' : 'upgrade';
  }
  const perMonth = (price: Stripe.Price) =>
    (price.unit_amount || 0) / (price.recurring?.interval === 'year' ? 12 : 1);
  return perMonth(to.price) < perMonth(from.price) ? 'at_period_end' : 'upgrade';
};

/** Whether a plan change moves a monthly price onto a yearly one. */
const switchesToYearly = (from: Stripe.Price, to: Stripe.Price) =>
  from.recurring?.interval === 'month' && to.recurring?.interval === 'year';

/**
 * The `discounts` a monthly subscription is given when it moves onto a
 * yearly price, or undefined when it keeps every one it has. A coupon
 * counted in months comes off the whole year's invoice: the retention offer
 * (half off for three months, monthly plans only, see `checkDiscount`) taken
 * and then followed by a switch to yearly billed the entire year at half
 * price, and an admin coupon or a one-off does the same. Only a coupon that
 * never ends goes on with the plan, as when a late payment resubscribes
 * (`resubscribeOnLatePayment`). Kept by discount id, so nothing starts its
 * duration again; with none kept it is '', which Stripe reads as no discount
 * (an empty list would inherit the customer's). One whose coupon was not
 * expanded cannot be told apart, and goes.
 */
const discountsOnYearly = (subscription: Stripe.Subscription) => {
  const all = subscription.discounts || [];
  const kept = all
    .filter(
      (discount): discount is Stripe.Discount =>
        typeof discount !== 'string' &&
        typeof discount.source?.coupon === 'object' &&
        discount.source.coupon?.duration === 'forever'
    )
    .map((discount) => ({ discount: discount.id }));
  if (kept.length === all.length) {
    return undefined;
  }
  return kept.length ? kept : ('' as const);
};

/** Whether a schedule phase bills a yearly price. */
const isYearlyPhase = (phase: Stripe.SubscriptionSchedule.Phase) =>
  phase.items.some(
    (item) =>
      typeof item.price !== 'string' &&
      'recurring' in item.price &&
      item.price.recurring?.interval === 'year'
  );

/** A schedule phase's own discounts, in the form an update takes them back. */
const phaseDiscounts = (phase: Stripe.SubscriptionSchedule.Phase) =>
  (phase.discounts || []).map((discount) => {
    const id = (value: string | { id: string } | null) =>
      typeof value === 'string' ? value : value?.id;
    return discount.discount
      ? { discount: id(discount.discount) }
      : discount.promotion_code
      ? { promotion_code: id(discount.promotion_code) }
      : { coupon: id(discount.coupon) };
  });

@PaymentProvider({ provider: STRIPE_PROVIDER })
export class StripeService extends PaymentProviderAbstract {
  platform: PaymentPlatform = 'web';

  constructor(
    private _subscriptionService: SubscriptionService,
    private _organizationService: OrganizationService,
    private _userService: UsersService,
    private _trackService: TrackService,
    // For `paymentFailed` — a failed renewal has to reach the customer, and
    // this is the same service the cancellation email already goes through.
    private _notificationService: NotificationService,
    private _salesNotificationService: SalesNotificationService
  ) {
    super();
  }
  validateRequest(rawBody: Buffer, signature: string, endpointSecret: string) {
    return stripe.webhooks.constructEvent(rawBody, signature, endpointSecret);
  }

  /**
   * Both webhook paths — /stripe, kept for dashboards still pointing at it, and
   * /payment/stripe — come through here and `processWebhook`, so they behave
   * identically.
   */
  validateWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>
  ) {
    try {
      return this.validateRequest(
        rawBody,
        headers['stripe-signature'] as string,
        process.env.STRIPE_SIGNING_KEY
      );
    } catch (e) {
      // A bad or missing signature is the caller's fault, not ours. This used
      // to escape as a 500 with a full stack trace, so every scanner that POSTs
      // to this URL filled the logs with what looks like a crash — and a real
      // signing-key mismatch was indistinguishable from that noise.
      throw new HttpException(
        `Invalid Stripe signature: ${(e as Error)?.message}`,
        HttpStatus.BAD_REQUEST
      );
    }
  }

  async processWebhook(event: Stripe.Event) {
    // One Stripe account can serve several integrations, so ignore anything we
    // did not create.
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    const service = event?.data?.object?.metadata?.service;
    const isOurs = service === SUBSCRIPTION_SERVICE_TAG;

    // Some objects never carry `metadata.service`: an invoice's lives on the
    // subscription it bills, and a charge's on nothing at all. Left to the check
    // above they are dropped before the switch ever sees them, which is why the
    // two invoice events were already exempt. The charge events join them for
    // the same reason — a dispute has to revoke access, and it cannot if it is
    // discarded here.
    //
    // Exempting them does mean events from another integration on the same
    // account reach the switch. That is safe because every handler below
    // resolves the customer to an organization first and returns when there is
    // none: the org lookup, not this tag, is what actually scopes them.
    const UNTAGGED_EVENTS = [
      'invoice.payment_succeeded',
      'invoice.payment_failed',
      'charge.dispute.created',
      'charge.refunded',
    ];

    if (!isOurs && !UNTAGGED_EVENTS.includes(event.type)) {
      return { ok: true };
    }

    // Claimed before the switch so a redelivery cannot run a handler twice, and
    // stamped complete only once one actually succeeds.
    const claim = await this.claimEvent(event.id, event.type);
    if (claim === 'duplicate') {
      return { ok: true, duplicate: true };
    }
    if (claim === 'in_flight') {
      // Another attempt is still running. Answering 2xx here would tell Stripe
      // the event was delivered while that attempt can still fail, and no
      // redelivery would ever come. 409 keeps it in Stripe's retry schedule.
      throw new HttpException(
        `Stripe event ${event.id} is already being processed`,
        HttpStatus.CONFLICT
      );
    }

    // The switch lives in here so every `return` inside it is awaited by one
    // place. Two cases used to `return` a promise without awaiting, which put
    // their rejections outside the try below — so the release never ran and the
    // claim stranded the event for good.
    const handle = async () => {
      switch (event.type) {
        // Lifetime checkout: immediate `mode: 'payment'`, or deferred
        // `mode: 'setup'` (+ lifetime_deferred) that grants now and charges
        // `LIFETIME_PRICE` when the trial ends. Neither is a subscription event.
        // Async methods complete the session before the money lands, so the
        // grant has to wait for this second event. Both share a block because
        // the `payment_status` check below is the whole difference between them.
        case 'checkout.session.async_payment_succeeded':
        case 'checkout.session.completed': {
          // @ts-ignore — the session shape is narrower than Stripe.Event
          const session = event.data.object as any;
          const organizationId = session?.metadata?.organizationId;

          // A credits pack, before anything below: every other paid session
          // here is read as a founding-member purchase, and a pack must never
          // grant lifetime Pro.
          if (session?.metadata?.kind === 'credit_pack') {
            const pack = await this.grantCreditPack(organizationId, session);
            if (pack.granted) {
              await this.announceCheckout(session, 'credits', event.livemode);
              // The ads pixels' Purchase, once per pack. In the background:
              // tracking never holds up or fails this webhook.
              this.trackCheckout(TrackEnum.Purchase, { session }).catch(
                () => {}
              );
            }
            return pack;
          }

          // Deferred founding checkout: card on file, charge later.
          if (
            session?.mode === 'setup' &&
            session?.metadata?.lifetime_deferred === '1'
          ) {
            if (!organizationId) {
              throw new Error(
                `${event.type} setup lifetime missing organizationId`
              );
            }
            return this.completeDeferredLifetimeSetup(organizationId, session);
          }

          if (session?.mode !== 'payment') {
            return { ok: true };
          }
          if (!organizationId) {
            // Nothing to grant it to. Loud rather than silent: a paid session
            // with no organization is a bug in whatever created it.
            throw new Error(
              `${event.type} with mode=payment and no organizationId`
            );
          }
          // `completed` is not the same as settled. An async payment method
          // completes the session as `unpaid` and settles later, and granting
          // on that handed out lifetime PRO before the money landed —
          // `async_payment_succeeded` above is the event that closes it
          // properly.
          //
          // `no_payment_required` is the 100%-off case and IS grantable: a
          // promotion code only exists because the owner created one, so a
          // giveaway should work rather than silently give nothing. It is
          // logged because it is also the shape a mis-scoped code would take —
          // Stripe scopes promotion codes to products, not to this session, so
          // a code meant for a subscription can be typed in here.
          if (
            session?.payment_status !== 'paid' &&
            session?.payment_status !== 'no_payment_required'
          ) {
            return { ok: true, granted: false, reason: session?.payment_status };
          }
          if (session?.payment_status === 'no_payment_required') {
            Logger.warn(
              `[stripe] granting lifetime to org ${organizationId} on a fully discounted session (${session.id})`
            );
          }
          const lifetime = await this.grantLifetimeFromPayment(
            organizationId,
            session.id
          );
          if (!('duplicate' in lifetime)) {
            await this.announceCheckout(session, 'lifetime', event.livemode);
          }
          return lifetime;
        }
        // The sales channel hears about each of these after the handler has
        // done its work, so a delivery Stripe has to retry posts once.
        case 'invoice.payment_succeeded': {
          const paid = await this.paymentSucceeded(event);
          await this.announceInvoice(event.data.object, event.livemode);
          return paid;
        }
        // A renewal that could not be charged. Unhandled until now, so the only
        // thing a customer with a dead card saw was nothing at all — until
        // Stripe gave up weeks later and cancelled the subscription, at which
        // point the app went to the paywall with no explanation.
        case 'invoice.payment_failed':
          return await this.paymentFailed(event);
        case 'customer.subscription.created':
          return await this.createSubscription(event);
        case 'customer.subscription.updated':
          return await this.updateSubscription(event);
        case 'customer.subscription.deleted':
          return await this.deleteSubscription(event);
        // Three days before a trial's first charge.
        case 'customer.subscription.trial_will_end':
          return await this.trialWillEnd(event);
        // Money leaving again. Neither of these used to be handled, so a
        // chargeback cost the payment, the bank's fee, and the plan stayed on.
        case 'charge.dispute.created': {
          const disputed = await this.disputeCreated(event);
          await this.announceDispute(event.data.object, event.livemode);
          return disputed;
        }
        case 'charge.refunded': {
          // An authorization released before capture (the $1 trial card
          // check, `trialCardHoldDeclined`) moved no money: no refund to act
          // on or to post to the sales channel.
          if (!event.data.object.captured) {
            return { ok: true };
          }
          const refunded = await this.chargeRefunded(event);
          await this.announceRefund(
            event.data.object,
            // `amount_refunded` is a running total, and a second partial
            // refund fires this again: the card shows only what this one gave.
            (event.data.previous_attributes as Partial<Stripe.Charge> | undefined)
              ?.amount_refunded || 0,
            event.livemode
          );
          return refunded;
        }
        default:
          return { ok: true };
      }
    };

    try {
      const result = await handle();
      await this.completeEvent(event.id);
      return result;
    } catch (e) {
      // Log BEFORE releasing. The release is a database write, and the most
      // likely reason the handler just failed is that the database is unhappy —
      // so releasing first meant its own throw swallowed the original cause,
      // which is the one thing this block exists to record.
      //
      // The 500 is what makes Stripe retry, and that part always worked. What
      // did not: `new HttpException(e, 500)` serialises an Error to `{}`, and
      // Nest does not log HttpExceptions, so every webhook failure was a blank
      // 500 with no record anywhere of what broke.
      Logger.error(
        `[stripe] handler failed for ${event.type} (${event.id}): ${
          (e as Error)?.message ?? e
        }`,
        (e as Error)?.stack
      );
      try {
        // Hand the event back so Stripe's retry can have another go — the claim
        // is only meant to stop duplicates of work that actually succeeded. If
        // even this fails, the row goes stale and is taken over later.
        await this.releaseEvent(event.id);
      } catch (releaseErr) {
        Logger.error(
          `[stripe] could not release ${event.id}: ${
            (releaseErr as Error)?.message ?? releaseErr
          }`
        );
      }
      throw new HttpException(
        `Stripe handler failed for ${event.type}`,
        HttpStatus.INTERNAL_SERVER_ERROR
      );
    }
  }

  /**
   * Whether this event may be processed now.
   *
   * Stripe redelivers on any non-2xx and may deliver twice regardless, and no
   * handler here is naturally idempotent — a second `invoice.payment_succeeded`
   * fires the purchase conversion again, a second `invoice.payment_failed`
   * re-notifies the customer.
   */
  claimEvent(id: string, type: string) {
    return this._subscriptionService.claimStripeEvent(id, type);
  }

  /** Stamp a claimed event as finished so redeliveries are dropped. */
  completeEvent(id: string) {
    return this._subscriptionService.completeStripeEvent(id);
  }

  /** Undo a claim so a failed handler still gets Stripe's retry. */
  releaseEvent(id: string) {
    return this._subscriptionService.releaseStripeEvent(id);
  }

  /**
   * Whether Stripe still shows something entitling this customer.
   *
   * Every revoke path here is keyed by customer, not by the object that
   * triggered it, so without this a terminal event for ONE subscription — or a
   * refund of ONE old charge — takes the whole account down. The concrete case:
   * a card fails at signup, the customer retries on a working one, and ~23 hours
   * later the abandoned attempt turns `incomplete_expired` and cuts off somebody
   * who has been paying ever since.
   *
   * A founding member has no Stripe subscription at all, so this correctly
   * reports false for them — a disputed or refunded founding payment should
   * revoke. Their other payments are left to `keepsFoundingPlan`.
   *
   * Deliberately does NOT exclude the subscription that triggered the event.
   * Excluding it looked right — "ignore the one that just died" — but it blinds
   * the check to that subscription's *live* status, which is the only status
   * worth reading. Stripe promises no event ordering, so a subscription that
   * went `paused` and then `active` again can deliver `paused` last; excluding
   * it would find nothing else entitling and revoke a customer who is, right
   * now, active. Reading every subscription's current state answers both cases:
   * the abandoned `incomplete_expired` attempt is skipped because the *other*
   * subscription is live, and the out-of-order case is skipped because the
   * subscription itself is.
   */
  private async hasEntitlingSubscription(customer: string) {
    return (await this.entitlingSubscriptions(customer)).length > 0;
  }

  /**
   * Every subscription of this customer that entitles it right now (see
   * `isEntitled`), oldest first. More than one means a duplicate: a second
   * checkout that went through while the first subscription's webhook had not
   * written the plan yet, so both bill.
   */
  private async entitlingSubscriptions(customer: string) {
    const all = await stripe.subscriptions.list({
      customer,
      status: 'all',
      limit: 100,
    });
    const entitled: Stripe.Subscription[] = [];
    for (const subscription of all.data) {
      if (await this.isEntitled(subscription)) {
        entitled.push(subscription);
      }
    }
    return entitled.sort(
      (a, b) => a.created - b.created || (a.id < b.id ? -1 : 1)
    );
  }

  /**
   * Whether a subscription takes part in the duplicate rule
   * (`subscriptionKeptOver`, `supersedeSubscriptions`) and can keep a plan
   * alive when another ends (`deleteSubscription`). One stamped by another
   * service sharing the Stripe account is never ours to cancel, to keep over
   * ours, or to keep a plan on. One with no stamp at all counts as ours: a
   * self-hosted install may still have subscriptions from before the stamp,
   * and leaving them out could drop an organization to FREE.
   */
  private isOurSubscription(subscription: Stripe.Subscription) {
    const service = subscription.metadata?.service;
    return !service || service === SUBSCRIPTION_SERVICE_TAG;
  }

  /**
   * Every subscription of this customer that can still bill: what a cancel
   * has to reach. Not `incomplete_expired` (cancelling it is an error), and
   * not `incomplete` unless asked: it never took a first payment and lapses
   * on its own.
   */
  private async billableSubscriptions(
    customer: string,
    includeIncomplete = false
  ) {
    if (!customer?.startsWith('cus_')) {
      return [];
    }
    return (
      await stripe.subscriptions.list({
        customer,
        status: 'all',
        limit: 100,
        expand: ['data.latest_invoice'],
      })
    ).data.filter(
      (f) =>
        f.status !== 'canceled' &&
        (includeIncomplete || f.status !== 'incomplete') &&
        f.status !== 'incomplete_expired'
    );
  }

  /**
   * Whether a subscription has ever taken money.
   *
   * The total, not the status alone: a trial opens with a $0 invoice that
   * Stripe marks `paid`, so "has a paid invoice" is true of every trial from its
   * first second. Not `amount_paid` either, which is 0 on an invoice settled
   * from the customer's credit balance.
   *
   * A subscription made to restore a renewal paid late
   * (`resubscribeOnLatePayment`, stamped `late_payment_invoice`) has paid:
   * that invoice, on the subscription it replaces. Its own first invoice is
   * $0, so read by its invoices alone its first renewal that failed was taken
   * for a trial's failed first charge, and the account was locked at once
   * instead of getting the retries every paying customer gets. The stamp is
   * only ever written by the server (see `BODY_METADATA_KEYS`).
   *
   * `except` leaves one invoice out: whether it had paid before that one.
   */
  private async hasPaidInvoice(
    subscription: Pick<Stripe.Subscription, 'id' | 'metadata'>,
    except?: string
  ) {
    if (subscription.metadata?.[LATE_PAYMENT_INVOICE]) {
      return true;
    }
    const invoices = await stripe.invoices.list({
      subscription: subscription.id,
      status: 'paid',
      limit: 100,
    });
    return invoices.data.some(
      (invoice) => invoice.total > 0 && invoice.id !== except
    );
  }

  /**
   * `ENTITLED_STATUSES`, except that `past_due` only entitles a subscription
   * that has paid before. The dunning grace is for a customer whose renewal
   * failed; a trial whose first charge failed has paid nothing, and granting it
   * the same two weeks of retries was two more free weeks.
   */
  private async isEntitled(subscription: Stripe.Subscription) {
    if (!ENTITLED_STATUSES.includes(subscription.status)) {
      return false;
    }
    if (subscription.status !== 'past_due') {
      return true;
    }
    return this.hasPaidInvoice(subscription);
  }

  private retrieveSubscription(id: string) {
    return stripe.subscriptions.retrieve(id, {
      expand: ['items.data.price.product'],
    });
  }

  /**
   * The tier and period a subscription is actually billed for, read from its
   * price. `metadata.billing` is only what was written at checkout: a plan
   * change applied by Stripe later (a pending upgrade once paid, a scheduled
   * downgrade at period end) changes the price and leaves the metadata behind.
   * The metadata is the fallback for a price whose product is not one of ours.
   */
  private tierOfSubscription(subscription: Stripe.Subscription) {
    return this.tierOfPrice(
      subscription.items?.data?.[0]?.price,
      subscription.metadata
    );
  }

  /**
   * What the subscription is priced at each period, in dollars, before
   * discounts: Stripe's own price, which is what the customer pays, with VAT
   * included (`PRICE_TAX_BEHAVIOR`), or added on top for a price made before.
   * The catalog can say otherwise for a subscription made before a price
   * change.
   * Null when the item carries no flat amount.
   */
  private planAmountOf(subscription?: Stripe.Subscription) {
    const item = subscription?.items?.data?.[0];
    return typeof item?.price?.unit_amount === 'number'
      ? (item.price.unit_amount * (item.quantity || 1)) / 100
      : null;
  }

  /**
   * A price's tier and period, from its product's name and its interval
   * (`product` expanded); `metadata` is the fallback for a price that is not
   * one of ours.
   */
  private tierOfPrice(
    price: Stripe.Price | undefined,
    metadata?: Stripe.Metadata | null
  ) {
    const product = price?.product;
    const name =
      product && typeof product === 'object' && 'name' in product
        ? product.name.toUpperCase()
        : undefined;
    const fromPrice = name
      ? Object.keys(pricing).find(
          (tier) => tier !== 'FREE' && tierNames(tier).includes(name)
        )
      : undefined;
    const interval = price?.recurring?.interval;
    return {
      billing: (fromPrice || normalizeTier(metadata?.billing)) as PaidTier,
      period: (interval === 'year'
        ? 'YEARLY'
        : interval === 'month'
        ? 'MONTHLY'
        : metadata?.period) as 'MONTHLY' | 'YEARLY',
    };
  }

  /**
   * The tier of a price whose product is only an id, as on a listed
   * subscription, looked up among the products already listed. Undefined
   * when the product is not one of the tiers'.
   */
  private tierOfListedPrice(price: Stripe.Price, products: Stripe.Product[]) {
    const product =
      typeof price.product === 'string'
        ? products.find((p) => p.id === price.product)
        : price.product;
    return product
      ? this.tierOfPrice({ ...price, product } as Stripe.Price).billing
      : undefined;
  }

  /**
   * The price list a subscription was sold on, from its checkout stamp (see
   * `credit_pricing` above): read from Stripe rather than the row, because an
   * invoice can arrive before the row is written, and a row is recreated from
   * it.
   */
  private creditPricingOfSubscription(subscription: Stripe.Subscription) {
    return creditPricingOf({
      creditPricing: subscription.metadata?.credit_pricing,
    });
  }

  /**
   * Adds the credits a subscription's current period carries, or its trial's
   * (see `grantPlanPeriod`), once:
   *
   * - With `invoice`, the one that paid for the period, keyed by it.
   * - Without one (the daily pass, see `grantMissingPlanCredits`), keyed by
   *   the period, and a yearly plan already running gets only the months it
   *   has left.
   * - A yearly plan whose credits come a month at a time gets the month it is
   *   in (see `creditMonth`), keyed by that month when there is no invoice.
   * - A trial is keyed by the subscription, since nothing has been paid for it.
   */
  private async grantPeriodCredits(
    organizationId: string,
    subscription: Stripe.Subscription,
    invoice?: string
  ) {
    const { billing, period } = this.tierOfSubscription(subscription);
    if (!pricing[billing]) {
      return false;
    }

    if (subscription.status === 'trialing') {
      if (!subscription.trial_end) {
        return false;
      }
      return this._subscriptionService.grantPlanPeriod(organizationId, {
        creditPricing: this.creditPricingOfSubscription(subscription),
        tier: billing,
        period,
        start: new Date(
          (subscription.trial_start || subscription.created) * 1000
        ),
        end: new Date(subscription.trial_end * 1000),
        ref: subscription.id,
        trial: true,
      });
    }

    const item = subscription.items?.data?.[0];
    if (!item?.current_period_end) {
      return false;
    }
    const month = this.creditMonth(subscription);
    return this._subscriptionService.grantPlanPeriod(organizationId, {
      creditPricing: this.creditPricingOfSubscription(subscription),
      tier: billing,
      period,
      start: new Date(item.current_period_start * 1000),
      end: new Date(item.current_period_end * 1000),
      ref:
        invoice ||
        `period:${subscription.id}:${
          month ? month.start.toISOString() : item.current_period_start
        }`,
      prorate: !invoice,
      month,
    });
  }

  /**
   * The month of a yearly plan's year that today is in, for a plan whose
   * credits come a month at a time. Undefined for a monthly plan, a trial
   * (one month of credits either way), and a yearly plan whose year of
   * credits comes at once.
   *
   * A subscription stamped with `MONTHLY_CREDITS` gets them monthly. One sold
   * before the stamp keeps its year up front, including after a switch to
   * yearly or an upgrade, until its first year that starts on or after
   * `oneTariffFrom`, when everyone moves to the tariff new customers are on.
   * A year already granted whole is never taken back. An earlier
   * `YEARLY_MONTHLY_CREDITS_FROM` (an ISO date) brings that forward.
   */
  private creditMonth(subscription: Stripe.Subscription) {
    const item = subscription.items?.data?.[0];
    if (
      subscription.status === 'trialing' ||
      this.tierOfSubscription(subscription).period !== 'YEARLY' ||
      !item?.current_period_end
    ) {
      return undefined;
    }
    const start = new Date(item.current_period_start * 1000);
    const from = process.env.YEARLY_MONTHLY_CREDITS_FROM;
    if (
      subscription.metadata?.credits_schedule !== MONTHLY_CREDITS &&
      !(from && start >= new Date(from)) &&
      start < oneTariffFrom()
    ) {
      return undefined;
    }
    return this._subscriptionService.periodMonth(
      start,
      new Date(item.current_period_end * 1000)
    );
  }

  // A trial's credits come with the subscription events, because there is no
  // paid invoice to bring them; a plan change during the trial raises them.
  // Only once the plan itself was written: a refused trial card, or a plan
  // another provider owns, writes nothing and grants nothing.
  private async grantTrialCredits(
    subscription: Stripe.Subscription,
    saved?: { organizationId?: string } | null
  ) {
    if (subscription.status !== 'trialing' || !saved?.organizationId) {
      return;
    }
    await this.grantPeriodCredits(saved.organizationId, subscription);
  }

  /**
   * What a free trial needs to know about the card behind a payment method.
   *
   * The fingerprint is the same for a card on any customer or account, which is
   * what makes it usable against trial reuse. Apple Pay and Google Pay arrive
   * as `card` and carry one; Link carries none, and gets its trial. `prepaid`
   * is the card's funding type: the throwaway virtual cards used to farm trials
   * are prepaid, so those get no trial and subscribe paid from day one.
   */
  private async trialCard(paymentMethodId?: string | null) {
    if (!paymentMethodId) {
      return { fingerprint: null, prepaid: false };
    }
    const method = await stripe.paymentMethods.retrieve(paymentMethodId);
    return {
      fingerprint:
        method.card?.fingerprint || method.sepa_debit?.fingerprint || null,
      prepaid: method.card?.funding === 'prepaid',
    };
  }

  /**
   * Records that this card started a free trial for this organization, or
   * reports that it already started one for another. `UsedCodes` holds the
   * record, and account purge keeps it, so deleting the account and signing up
   * again does not earn a second trial.
   */
  private trialCardUsedElsewhere(organizationId: string, fingerprint: string) {
    return this.trialCodeUsedElsewhere(
      organizationId,
      `trial-card:${fingerprint}`
    );
  }

  /**
   * Claims a `trial-` code for this organization, or reports that another one
   * holds it. The codes are unique in the database
   * (`UsedCodes_trial_code_key`), so of two organizations checking out at the
   * same moment exactly one wins; the loser's insert fails and it reads the
   * winner's row.
   */
  private async trialCodeUsedElsewhere(organizationId: string, code: string) {
    const used = await this._subscriptionService.getCode(code);
    if (used) {
      return used.orgId !== organizationId;
    }
    try {
      await this._subscriptionService.createUsedCode(organizationId, code);
      return false;
    } catch (err) {
      const winner = await this._subscriptionService.getCode(code);
      if (!winner) {
        throw err;
      }
      return winner.orgId !== organizationId;
    }
  }

  /**
   * Whether this checkout may still offer a free trial: the organization is
   * trial-eligible, and the signed-in user's email has not had a trial on
   * another account. When it has, the organization loses its trial for good,
   * so the paywall stops promising one. Checked before the checkout exists, so
   * the customer is shown the right price rather than refused afterwards.
   */
  private async trialStillAllowed(
    organizationId: string,
    userId: string,
    allowTrial: boolean
  ) {
    if (!allowTrial) {
      return false;
    }
    const user = await this._userService.getUserById(userId);
    const code = trialEmailCode(user?.email);
    const used = code ? await this._subscriptionService.getCode(code) : null;
    if (used && used.orgId !== organizationId) {
      await this._organizationService.withdrawTrial(organizationId);
      return false;
    }
    return true;
  }

  /**
   * One free trial per card, and none on a prepaid card. A trialing
   * subscription whose card already started a trial on another organization,
   * or whose card is prepaid, is cancelled before anything is charged, and the
   * organization loses its trial, so the next checkout bills at once. Otherwise
   * the card is recorded against this organization, and its bank is asked to
   * hold $1 (`trialCardHoldDeclined`): a card it declines is cancelled the
   * same way, but the organization keeps its trial for another card.
   *
   * Cancelled rather than ended early (`trial_end: 'now'`): the customer agreed
   * to "7 days free" on the checkout, and charging them today would be a charge
   * they did not agree to.
   */
  private async refuseTrialCard(subscription: Stripe.Subscription) {
    if (subscription.status !== 'trialing') {
      return false;
    }

    const organizationId = subscription.metadata?.organizationId;
    const org =
      (await this._organizationService.getOrgByCustomerId(
        subscription.customer as string
      )) ||
      (organizationId
        ? await this._organizationService.getOrgById(organizationId)
        : null);
    if (!org) {
      return false;
    }

    // Only before anything was granted. Once this organization holds a plan
    // from Stripe, refusing here would leave that plan in place for free (the
    // `deleted` event skips refused trials), and the case that reaches it is a
    // card changed mid-trial, not a second trial.
    const granted =
      await this._subscriptionService.getSubscriptionByOrganizationId(org.id);

    let paymentMethodId =
      typeof subscription.default_payment_method === 'string'
        ? subscription.default_payment_method
        : subscription.default_payment_method?.id;
    if (!paymentMethodId) {
      const methods = await stripe.paymentMethods.list({
        customer: subscription.customer as string,
      });
      paymentMethodId = methods.data.reduce<Stripe.PaymentMethod | undefined>(
        (latest, method) =>
          !latest || method.created > latest.created ? method : latest,
        undefined
      )?.id;
    }

    const { fingerprint, prepaid } = await this.trialCard(paymentMethodId);
    if (!fingerprint && !prepaid) {
      Logger.warn(
        `[stripe] trial ${subscription.id} has no card fingerprint; not checked for reuse`
      );
      return false;
    }

    const refusal = prepaid
      ? TRIAL_CARD_PREPAID
      : (await this.trialCardUsedElsewhere(org.id, fingerprint!))
      ? TRIAL_CARD_REUSED
      : !granted &&
        (await this.trialCardHoldDeclined(subscription, paymentMethodId!))
      ? TRIAL_CARD_DECLINED
      : null;
    if (!refusal || granted) {
      // The trial goes ahead, so the email is recorded with the card.
      const userId = subscription.metadata?.userId;
      const emailCode = userId
        ? trialEmailCode((await this._userService.getUserById(userId))?.email)
        : null;
      if (!refusal && !granted && emailCode) {
        await this.trialCodeUsedElsewhere(org.id, emailCode);
      }
      return false;
    }

    // Linked first, so `checkSubscription` can find the cancelled subscription
    // on this organization's customer and tell the checkout why.
    await this.adoptSubscriptionCustomer(subscription);
    // Read live: `created` and `updated` arrive close together and either can be
    // redelivered, and cancelling a cancelled subscription is an error that
    // would 500 the webhook on every retry, before the trial is withdrawn.
    const live = await stripe.subscriptions.retrieve(subscription.id);
    if (live.status !== 'canceled') {
      await stripe.subscriptions.cancel(subscription.id, {
        cancellation_details: { comment: refusal },
      });
    }
    const declinedRefusal = refusal === TRIAL_CARD_DECLINED;
    // A declined card says nothing about the account: another card still gets
    // the trial.
    if (!declinedRefusal) {
      await this._organizationService.withdrawTrial(org.id);
    }
    const prepaidRefusal = refusal === TRIAL_CARD_PREPAID;
    await this._notificationService.inAppNotification(
      org.id,
      // No "free" in a subject line: spam filters weigh it.
      'Your trial didn’t start',
      declinedRefusal
        ? 'Your bank declined the $1 check we run on a card before a trial starts, so we did not start your trial. Nothing was charged. You can start your trial with another card from Billing.'
        : prepaidRefusal
        ? 'Free trials need a regular debit or credit card, and this one is prepaid. We did not start your trial and you were not charged. You can subscribe without a trial from Billing.'
        : 'This card has already been used for a free trial on another PostQueen account. We did not start your trial and you were not charged. You can subscribe without a trial from Billing.',
      'admins',
      false,
      'info',
      '/billing',
      {
        stream: 'notifications',
        category: 'Billing',
        preheader: declinedRefusal
          ? 'Your bank declined the card check. You weren’t charged.'
          : prepaidRefusal
          ? 'Prepaid cards can’t start a trial. You weren’t charged.'
          : 'This card was already used for a trial. You weren’t charged.',
        tone: 'warn',
        icon: 'card',
        title: 'Your trial didn’t start',
        lead: declinedRefusal
          ? 'Before a trial starts we ask the bank to hold $1 on the card and release it right away. Your bank declined it, so we didn’t start your trial. Nothing was charged.'
          : prepaidRefusal
          ? 'Free trials need a regular debit or credit card, and this one is prepaid. We didn’t start your trial and you weren’t charged.'
          : 'This card has already been used for a free trial on another PostQueen account. We didn’t start your trial and you weren’t charged.',
        blocks: [
          {
            type: 'callout',
            text: declinedRefusal
              ? 'Your trial is still waiting for you. Start it with another card from Billing.'
              : 'You can still subscribe without a trial from Billing.',
          },
          { type: 'button', link: { label: 'Go to Billing', url: '/billing' } },
        ],
        footer: 'billing',
      }
    );
    return true;
  }

  /**
   * Whether the bank declines a $1 hold on a trial's card. Checkout only checks
   * that the card exists; this asks the bank whether it can be charged at all,
   * as Postiz does, so a card that will never pay does not get seven days of
   * the product first. The hold is released at once and nothing is captured.
   *
   * Only a decline counts. A bank that wants the customer to confirm
   * (`authentication_required`, as the error's code or its decline code: what
   * Smart-ID and bank apps answer) has not refused the card: Checkout already
   * authenticated it, and if the bank asks again when the trial ends, the
   * customer is sent to confirm that payment. Postiz cancels those too, which
   * in 2026-08 took out good Estonian cards here. Nor do the bank's "try
   * again" answers (`SOFT_DECLINES`). Any other error (Stripe down, a rate
   * limit) lets the trial through: the check must never cost a good customer
   * their trial.
   *
   * One idempotency key per subscription: `created` and `updated` arrive
   * together, and the bank sees one hold, not two. While the first is still
   * waiting for the bank, the second gets an idempotency error; that one is
   * thrown, so the webhook fails and Stripe redelivers the event once the
   * first answer is in, instead of letting the trial through beside a
   * decline the other event acts on.
   */
  private async trialCardHoldDeclined(
    subscription: Stripe.Subscription,
    paymentMethodId: string
  ) {
    try {
      const hold = await stripe.paymentIntents.create(
        {
          amount: 100,
          currency: subscription.currency || 'usd',
          customer: subscription.customer as string,
          payment_method: paymentMethodId,
          off_session: true,
          confirm: true,
          capture_method: 'manual',
          description: 'Card check before a free trial (released at once)',
          metadata: { trial_card_check: subscription.id },
        },
        { idempotencyKey: `trial-card-check:${subscription.id}` }
      );
      if (hold.status === 'requires_capture') {
        await stripe.paymentIntents.cancel(hold.id).catch((err) => {
          // The other event of the pair released it already.
          if (
            (err as Stripe.errors.StripeError)?.code !==
            'payment_intent_unexpected_state'
          ) {
            Logger.warn(
              `[stripe] trial card check ${hold.id} not released: ${
                (err as Error)?.message || err
              }`
            );
          }
        });
        return false;
      }
      return hold.status === 'requires_payment_method';
    } catch (err) {
      const error = err as Stripe.errors.StripeError;
      if (
        error?.type === 'StripeIdempotencyError' ||
        error?.code === 'idempotency_key_in_use'
      ) {
        throw err;
      }
      if (
        error?.type === 'StripeCardError' &&
        !SOFT_DECLINES.includes(error.code || '') &&
        !SOFT_DECLINES.includes(error.decline_code || '')
      ) {
        Logger.warn(
          `[stripe] trial ${subscription.id}: card check declined (${
            error.decline_code || error.code
          })`
        );
        return true;
      }
      Logger.warn(
        `[stripe] trial ${subscription.id}: card check not decided (${
          error?.code || error?.message || err
        }); the trial goes ahead`
      );
      return false;
    }
  }

  /**
   * Whether Stripe has the money, or the card, for this subscription yet.
   * `incomplete` means it has neither and will send another event when it
   * does, so there is nothing to grant.
   *
   * The $1 trial check that used to live here is `trialCardHoldDeclined`,
   * run with the other trial card rules in `refuseTrialCard`.
   */
  async checkValidCard(
    event:
      | Stripe.CustomerSubscriptionCreatedEvent
      | Stripe.CustomerSubscriptionUpdatedEvent
  ) {
    return event.data.object.status !== 'incomplete';
  }

  /**
   * Points the organization at the customer a subscription is on, when no
   * organization holds that customer yet.
   *
   * Provisioning finds the organization by Stripe customer. A subscription on
   * a customer its organization did not hold (two customers created for one
   * organization, see createOrGetCustomer) matched nothing, the webhook failed
   * for three days, and a trial that became a paid subscription stayed on FREE.
   * The subscription carries the organization it was sold to, and older ones
   * the user who bought it, so that finds it. The organization is repointed
   * only when its current customer has no live subscription of its own, so a
   * paying one is never stranded. Otherwise nothing changes and the webhook
   * fails as before, which the host watchdog now reports.
   */
  private async adoptSubscriptionCustomer(subscription: Stripe.Subscription) {
    const customer = subscription.customer as string;
    if (await this._subscriptionService.getOrganizationByCustomerId(customer)) {
      return;
    }

    const { organizationId, userId } = (subscription.metadata || {}) as {
      organizationId?: string;
      userId?: string;
    };
    let orgId = organizationId;
    if (!orgId && userId) {
      const orgs = await this._organizationService.getOrgsByUserId(userId);
      if (orgs.length === 1) {
        orgId = orgs[0].id;
      }
    }
    if (!orgId) {
      return;
    }

    const org = await this._organizationService.getOrgById(orgId);
    if (!org || org.deletedAt) {
      return;
    }

    if (org.paymentId && org.paymentId !== customer) {
      const current = await stripe.subscriptions.list({
        customer: org.paymentId,
        status: 'all',
        limit: 20,
      });
      if (
        current.data.some(
          (s) => !['canceled', 'incomplete_expired'].includes(s.status)
        )
      ) {
        Logger.error(
          `[stripe] subscription ${subscription.id} is on customer ${customer}, but organization ${orgId} already has a live subscription on ${org.paymentId}; not repointing`
        );
        return;
      }
    }

    Logger.warn(
      `[stripe] organization ${orgId} now uses customer ${customer} (was ${
        org.paymentId || 'none'
      }), the one subscription ${subscription.id} is on`
    );
    await this._subscriptionService.updateCustomerId(orgId, customer);
  }

  /**
   * Cancels a new subscription, or one that has just become entitling (see
   * `updateSubscription`), when another one already entitles the same
   * organization and is the one to keep (`keepsOver`), and says whether it
   * did.
   *
   * Checkout refuses a second subscription (see `embedded`), but only from
   * what this app knows: a second checkout opened before the first one's
   * webhook wrote the plan went through, and the customer was billed twice
   * for one plan. A paid subscription is kept over a trial, and between two
   * of a kind the older. A paid duplicate's first payment is not refunded
   * here; refunds go by request, so it is logged as an error for that.
   *
   * A failed cancel is logged rather than thrown: the subscription is re-read
   * before this, so a retry would find it the same way. A failed read (the
   * list, the organization) still throws, and Stripe retries the event.
   */
  private async cancelDuplicateSubscription(
    event:
      | Stripe.CustomerSubscriptionCreatedEvent
      | Stripe.CustomerSubscriptionUpdatedEvent
  ) {
    const subscription = event.data.object;
    const kept = await this.subscriptionKeptOver(subscription);
    if (!kept) {
      return false;
    }
    await this.cancelAsDuplicate(subscription, kept.id, event.id);
    return true;
  }

  /**
   * The subscription that entitles this one's organization and is the one to
   * keep over it (`keepsOver`), if there is one: the rule
   * `cancelDuplicateSubscription` cancels by, and the one a first payment is
   * granted by (`paymentSucceeded`).
   */
  private async subscriptionKeptOver(subscription: Stripe.Subscription) {
    const customer = subscription.customer as string;
    if (!customer?.startsWith('cus_')) {
      return undefined;
    }

    const beatsThis = (other: Stripe.Subscription) =>
      other.id !== subscription.id &&
      this.isOurSubscription(other) &&
      keepsOver(other, subscription);

    const kept = (await this.entitlingSubscriptions(customer)).find(beatsThis);
    if (kept) {
      return kept;
    }

    // A first checkout creates no customer up front (see `embedded`), so two
    // of them opened together make two customers, and the organization is
    // linked to whichever webhook landed first. When the one to keep is on
    // the organization's customer, this one goes. When this one is to be
    // kept, it is checked like any other first and only then replaces the
    // others (`supersedeSubscriptions`).
    const elsewhere = await this.subscriptionsOnOrganizationCustomer(
      subscription
    );
    return elsewhere?.entitled.find(beatsThis);
  }

  /**
   * The organization this subscription was sold to, and what entitles it on
   * its own customer, when that is not the customer the subscription is on.
   */
  private async subscriptionsOnOrganizationCustomer(
    subscription: Stripe.Subscription
  ) {
    const organizationId = subscription.metadata?.organizationId;
    if (!organizationId) {
      return null;
    }
    const org = await this._organizationService.getOrgById(organizationId);
    if (
      !org?.paymentId?.startsWith('cus_') ||
      org.paymentId === subscription.customer
    ) {
      return null;
    }
    return {
      org,
      entitled: await this.entitlingSubscriptions(org.paymentId),
    };
  }

  /**
   * The other half of a duplicate: this subscription is the one to keep
   * (`keepsOver`), and it has passed every check a grant makes (card, trial,
   * entitlement), so the others entitling the organization go: a trial a
   * paid subscription replaces, or a newer one on another customer.
   *
   * When they are on the organization's customer and this one is not, the
   * organization is moved onto this one's customer first, so their `deleted`
   * events find no organization on theirs and cannot drop the plan to FREE
   * in between. On the same customer, `deleteSubscription` keeps the plan on
   * this one.
   */
  private async supersedeSubscriptions(
    subscription: Stripe.Subscription,
    eventId: string
  ) {
    const customer = subscription.customer as string;
    const sameCustomer = customer?.startsWith('cus_')
      ? (await this.entitlingSubscriptions(customer)).filter(
          (other) =>
            other.id !== subscription.id && this.isOurSubscription(other)
        )
      : [];
    const elsewhere = await this.subscriptionsOnOrganizationCustomer(
      subscription
    );
    const ourElsewhere = (elsewhere?.entitled || []).filter((other) =>
      this.isOurSubscription(other)
    );
    const others = [...sameCustomer, ...ourElsewhere];
    if (
      !others.length ||
      others.some((other) => keepsOver(other, subscription))
    ) {
      return;
    }
    if (elsewhere && ourElsewhere.length) {
      Logger.warn(
        `[stripe] organization ${elsewhere.org.id} now uses customer ${customer} (was ${elsewhere.org.paymentId}): subscription ${subscription.id} there is kept over ${ourElsewhere
          .map((other) => other.id)
          .join(', ')}`
      );
      await this._subscriptionService.updateCustomerId(
        elsewhere.org.id,
        customer
      );
    }
    for (const other of others) {
      await this.cancelAsDuplicate(other, subscription.id, eventId, true);
    }
  }

  /**
   * `superseded`: the duplicate was entitling until the one kept over it
   * became so (see `supersedeSubscriptions`), so it may have held the plan,
   * and what it was paid may have brought credits.
   */
  private async cancelAsDuplicate(
    duplicate: Stripe.Subscription,
    keptId: string,
    eventId: string,
    superseded = false
  ) {
    // Ended already: by an earlier delivery, or by the other event of the
    // pair (`created` and `updated` both get here), which logged it. Saying
    // it again would read as a second payment to refund.
    if (
      duplicate.status === 'canceled' ||
      duplicate.status === 'incomplete_expired'
    ) {
      return;
    }
    try {
      await stripe.subscriptions.cancel(duplicate.id, {
        cancellation_details: { comment: DUPLICATE_SUBSCRIPTION },
      });
    } catch (err) {
      Logger.error(
        `[stripe] subscription ${duplicate.id} duplicates ${keptId}, and cancelling it failed (event ${eventId}): ${
          (err as Error)?.message || err
        }`
      );
      return;
    }
    if (duplicate.status === 'trialing') {
      Logger.warn(
        `[stripe] trial ${duplicate.id} on customer ${duplicate.customer} gave way to ${keptId}; cancelled it, nothing was charged (event ${eventId})`
      );
      return;
    }
    // One made for an invoice paid late (`resubscribeOnLatePayment`) charged
    // nothing of its own: the payment waiting for a refund is that invoice's,
    // and its period's credits were granted with it.
    const paidLate = duplicate.metadata?.[LATE_PAYMENT_INVOICE];
    if (paidLate) {
      Logger.error(
        `[stripe] subscription ${duplicate.id} on customer ${duplicate.customer}, made for invoice ${paidLate} paid late, duplicates ${keptId}; cancelled it (event ${eventId}). The payment of ${paidLate} was not refunded, and its credits stay granted.`
      );
      return;
    }
    if (superseded) {
      Logger.error(
        `[stripe] subscription ${duplicate.id} on customer ${duplicate.customer} was entitling until ${keptId}, which is kept over it, became so; cancelled it (event ${eventId}). Its payments were not refunded, and any credits they brought stay granted.`
      );
      return;
    }
    // An error, not a warning: its first payment is waiting for a refund.
    Logger.error(
      `[stripe] subscription ${duplicate.id} on customer ${duplicate.customer} duplicates ${keptId}; cancelled it, nothing granted (event ${eventId}). Its first payment was not refunded.`
    );
  }

  async createSubscription(event: Stripe.CustomerSubscriptionCreatedEvent) {
    // Decided on the subscription as it is now, not as the event recorded it.
    // Stripe retries a failed event for days and promises no order, so the
    // event copy can be an `active` that was cancelled since; granting from it
    // brought a deleted subscription back, with nothing left to correct it.
    event = {
      ...event,
      data: {
        ...event.data,
        object: await this.retrieveSubscription(event.data.object.id),
      },
    };

    if (await this.cancelDuplicateSubscription(event)) {
      return { ok: true, granted: false, reason: 'duplicate subscription' };
    }

    const { uniqueId } = event.data.object.metadata as { uniqueId: string };
    const { billing, period } = this.tierOfSubscription(event.data.object);

    // `pricing[billing]` used to be dereferenced unguarded a few lines down.
    // `billing` comes from Stripe metadata, so a subscription created outside
    // this app — in the Dashboard, say — that still carries our service tag
    // threw a TypeError, which the webhook answered as 500 and Stripe then
    // retried every few hours for three days. A retry cannot conjure the
    // missing metadata, so this is acknowledged and dropped instead.
    if (!pricing[billing]) {
      Logger.warn(
        `[stripe] subscription ${event.data.object.id} has no usable billing metadata (${billing}); ignoring`
      );
      return { ok: true, granted: false, reason: 'unknown tier' };
    }

    if (await this.refuseTrialCard(event.data.object)) {
      return { ok: true, granted: false, reason: 'trial card refused' };
    }

    // Read live above, so a `created` delivered after the subscription was
    // cancelled or went unpaid no longer grants it.
    if (
      event.data.object.status !== 'incomplete' &&
      !(await this.isEntitled(event.data.object))
    ) {
      return {
        ok: true,
        granted: false,
        reason: `status ${event.data.object.status}`,
      };
    }

    // `checkValidCard` now returns false for exactly one reason: the
    // subscription is still `incomplete`, meaning Stripe has not taken the
    // money yet and will send another event when it does. Answering 2xx there
    // is right — there is nothing to retry.
    //
    // What must NOT happen is answering 2xx after failing to grant. Stripe
    // treats any 2xx as delivered and never sends the event again, so a
    // swallowed error here is a customer who paid and stayed on FREE with no
    // second chance. Anything unexpected is rethrown so the webhook 500s and
    // Stripe retries it for three days.
    if (!(await this.checkValidCard(event))) {
      return { ok: true, granted: false, reason: 'incomplete' };
    }

    await this.supersedeSubscriptions(event.data.object, event.id);
    await this.adoptSubscriptionCustomer(event.data.object);

    const saved = await this._subscriptionService.createOrUpdateSubscription(
      STRIPE_PROVIDER,
      // This argument is the organization's trial flag, and it used to read
      // `status !== 'active'` — which is true of `past_due`, `unpaid`,
      // `incomplete` and `paused` as well as `trialing`. A test clock caught it:
      // advancing to a renewal the card refused left the subscription
      // `past_due`, and the customer was written back into a **trial they were
      // not on** — re-locking X and putting the trial banner in front of
      // somebody who had been paying for a month. Only one status is a trial.
      event.data.object.status === 'trialing',
      uniqueId,
      event.data.object.customer as string,
      pricing[billing].channel!,
      billing,
      period,
      event.data.object.cancel_at,
      undefined,
      undefined,
      this.creditPricingOfSubscription(event.data.object)
    );
    await this.grantTrialCredits(event.data.object, saved);

    // The ads pixels' StartTrial, sent once Stripe has the trial and its card
    // checks have passed. In the background: tracking never holds up or fails
    // this webhook.
    if (event.data.object.status === 'trialing') {
      this.trackCheckout(TrackEnum.StartTrial, {
        trial: event.data.object,
      }).catch(() => {});
    }
    return saved;
  }

  async updateSubscription(event: Stripe.CustomerSubscriptionUpdatedEvent) {
    // Decided on the subscription as it is now, not as the event recorded it.
    // Stripe retries a failed event for days and promises no order, so the
    // event copy can be an `active` that was cancelled since; granting from it
    // brought a deleted subscription back, with nothing left to correct it.
    event = {
      ...event,
      data: {
        ...event.data,
        object: await this.retrieveSubscription(event.data.object.id),
      },
    };
    const { uniqueId } = event.data.object.metadata as { uniqueId: string };
    const { billing, period } = this.tierOfSubscription(event.data.object);

    // A charge Stripe is retrying, or one a pending update waits on (an
    // upgrade or an "End free trial" the card declined, which leaves the
    // subscription active or trialing): whoever pays it on the invoice page
    // keeps the card that paid. In the background, as in `deleteSubscription`.
    if (
      event.data.object.status === 'past_due' ||
      event.data.object.pending_update
    ) {
      this.keepCardOfOpenInvoices(event.data.object.id).catch(() => {});
    }

    // Terminal statuses are handled FIRST, before the metadata and card checks
    // below. Both of those exist to decide what to *grant*, and neither has any
    // bearing on taking access away — running them first meant a subscription
    // with unusable metadata could never be revoked at all, and that every
    // revoke fired a $1 off-session authorization against the card of the very
    // customer being cut off.
    //
    // These three are terminal — Stripe has finished trying and is not coming
    // back — and for `unpaid` and `paused` **no `customer.subscription.deleted`
    // is ever sent**. Merely refusing to re-grant left whatever was already
    // written in place, so the account kept its paid plan, for free, with no
    // further event able to correct it.
    //
    // `canceled` is deliberately absent: it always arrives with a `deleted`
    // event of its own, and revoking twice would race it.
    const TERMINAL: Stripe.Subscription.Status[] = [
      'unpaid',
      'paused',
      'incomplete_expired',
    ];
    if (TERMINAL.includes(event.data.object.status)) {
      const customer = event.data.object.customer as string;

      if (await this.hasEntitlingSubscription(customer)) {
        return {
          ok: true,
          granted: false,
          revoked: false,
          reason: `status ${event.data.object.status}, another subscription is still active`,
        };
      }

      await this._subscriptionService.deleteSubscription(
        customer,
        STRIPE_PROVIDER
      );
      return {
        ok: true,
        granted: false,
        revoked: true,
        reason: `status ${event.data.object.status}`,
      };
    }

    // The first charge after a trial failed. Stripe keeps retrying on its own
    // schedule, and a retry that lands turns the subscription `active`, which
    // grants again below. Until then the account is locked like any lapsed one,
    // and `pendingPayment` shows the open invoice instead of a new checkout.
    const entitled = await this.isEntitled(event.data.object);
    if (!entitled) {
      const customer = event.data.object.customer as string;
      if (
        event.data.object.status === 'past_due' &&
        !(await this.hasEntitlingSubscription(customer))
      ) {
        await this._subscriptionService.deleteSubscription(
          customer,
          STRIPE_PROVIDER
        );
        const org = await this._organizationService.getOrgByCustomerId(
          customer
        );
        if (org) {
          await this._organizationService.endTrial(org.id);
        }
        return {
          ok: true,
          granted: false,
          revoked: true,
          reason: 'first payment after the trial failed',
        };
      }
    }

    // Same guard as createSubscription — see the note there.
    if (!pricing[billing]) {
      Logger.warn(
        `[stripe] subscription ${event.data.object.id} has no usable billing metadata (${billing}); ignoring`
      );
      return { ok: true, granted: false, reason: 'unknown tier' };
    }

    // Stripe promises no event order, so an `updated` can be the first event
    // to grant a trial. It gets the same check as `createSubscription`.
    if (await this.refuseTrialCard(event.data.object)) {
      return { ok: true, granted: false, reason: 'trial card refused' };
    }

    // Same reasoning as createSubscription: false here means `incomplete`, so
    // nothing to grant and nothing to retry.
    if (!(await this.checkValidCard(event))) {
      return { ok: true, granted: false, reason: 'incomplete' };
    }

    // Only an entitled subscription (see `isEntitled`) writes the paid tier.
    // The gate used to be `status !== 'incomplete'`, which let `canceled`,
    // `unpaid`, `incomplete_expired` and `paused` all through and wrote the
    // full tier back with `deletedAt: null`. Stripe does not promise event ordering either, so
    // a `deleted` processed before a trailing `updated` had its row deleted and
    // then recreated — permanently entitled, with nothing left to correct it.
    if (!entitled) {
      return {
        ok: true,
        granted: false,
        reason: `status ${event.data.object.status}`,
      };
    }

    // An upgrade paid after the plan change returned (3D Secure, or the card
    // declined and then paid on the invoice page) is applied by Stripe on its
    // own, from the pending update. The plan change lifts a pending
    // cancellation only when the upgrade goes through at once, so here it is
    // lifted when the pending update is applied: the customer chose to keep
    // the plan. Not when the cancellation was asked for after the upgrade.
    const lifted = await this.liftCancelForPaidUpgrade(event);
    if (lifted) {
      event = {
        ...event,
        data: {
          ...event.data,
          object: {
            ...event.data.object,
            cancel_at: lifted.cancel_at,
            cancel_at_period_end: lifted.cancel_at_period_end,
          },
        },
      };
    }

    // A subscription that has just become entitling (an asynchronous payment
    // that settled, `incomplete` to `active`; a retry that paid) meets the
    // rule a new one meets in `createSubscription`: cancelled when another
    // subscription is the one to keep, and the others cancelled when it is.
    // Without it, a checkout paid by a bank method that settled after a late
    // payment had resubscribed the customer (`resubscribeOnLatePayment`) left
    // both billing. Only on that change: an update of one already entitling
    // (a renewal, a plan change, a trial that converts, and the recovery from
    // dunning of one that had paid before, which `past_due` entitles, see
    // `isEntitled`) leaves the others to the paths that made them.
    const statusBefore = event.data.previous_attributes?.status;
    const latestInvoice = event.data.object.latest_invoice;
    if (
      statusBefore &&
      statusBefore !== 'active' &&
      statusBefore !== 'trialing' &&
      !(
        statusBefore === 'past_due' &&
        (await this.hasPaidInvoice(
          event.data.object,
          typeof latestInvoice === 'string' ? latestInvoice : latestInvoice?.id
        ))
      )
    ) {
      if (await this.cancelDuplicateSubscription(event)) {
        return { ok: true, granted: false, reason: 'duplicate subscription' };
      }
      await this.supersedeSubscriptions(event.data.object, event.id);
    }

    await this.adoptSubscriptionCustomer(event.data.object);

    const saved = await this._subscriptionService.createOrUpdateSubscription(
      STRIPE_PROVIDER,
      event.data.object.status === 'trialing',
      uniqueId,
      event.data.object.customer as string,
      pricing[billing].channel!,
      billing,
      period,
      event.data.object.cancel_at,
      undefined,
      undefined,
      this.creditPricingOfSubscription(event.data.object)
    );
    await this.grantTrialCredits(event.data.object, saved);
    return saved;
  }

  /**
   * The cancellation an upgrade lifts, when the upgrade was paid after the
   * plan change returned: the pending update was applied in this event, its
   * invoice is a paid `subscription_update`, and the cancellation was asked for
   * before that invoice. The subscription as updated, or undefined when there
   * is nothing to lift. A failure throws, for Stripe to redeliver the event.
   *
   * The card that paid becomes the subscription's in the same update.
   * `useCardThatPaid` leaves a plan set to end alone, and its
   * `invoice.paid` can arrive before the cancellation is lifted here, so
   * without this the renewal the lift brings back would go to the card that
   * declined the upgrade.
   */
  private async liftCancelForPaidUpgrade(
    event: Stripe.CustomerSubscriptionUpdatedEvent
  ) {
    const subscription = event.data.object;
    const previous = event.data.previous_attributes as
      | Partial<Stripe.Subscription>
      | undefined;
    // A pending update that ended a trial ("End free trial", `finishTrial`)
    // is not an upgrade: a trial cancelled before keeps its cancellation, and
    // the month it paid for is its last.
    if (
      !previous?.pending_update ||
      previous.status === 'trialing' ||
      subscription.pending_update ||
      !subscription.cancel_at_period_end ||
      subscription.metadata?.service !== SUBSCRIPTION_SERVICE_TAG
    ) {
      return undefined;
    }
    const invoiceId =
      typeof subscription.latest_invoice === 'string'
        ? subscription.latest_invoice
        : subscription.latest_invoice?.id;
    if (!invoiceId) {
      return undefined;
    }
    const invoice = await stripe.invoices.retrieve(invoiceId);
    if (
      invoice.status !== 'paid' ||
      invoice.billing_reason !== 'subscription_update' ||
      !subscription.canceled_at ||
      subscription.canceled_at > invoice.created
    ) {
      return undefined;
    }
    const customer =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;
    const card = customer
      ? await this.getCardKeptByInvoice(invoiceId, customer)
      : undefined;
    const current =
      typeof subscription.default_payment_method === 'string'
        ? subscription.default_payment_method
        : subscription.default_payment_method?.id;
    return stripe.subscriptions.update(subscription.id, {
      cancel_at_period_end: false,
      ...(card && card !== current ? { default_payment_method: card } : {}),
    });
  }

  async deleteSubscription(event: Stripe.CustomerSubscriptionDeletedEvent) {
    // In the background, with its own catch: it only prepares a later
    // payment, so a slow or failing Stripe call must neither hold nor fail the
    // downgrade below.
    this.keepCardOfUnpaidInvoices(
      event.data.object.id,
      event.data.object.cancellation_details?.reason
    ).catch(() => {});

    // A trial refused for its card was never granted, and recording an end
    // date would show "your plan ended" on the paywall of an account that never
    // had one.
    if (
      TRIAL_REFUSALS.includes(
        event.data.object.cancellation_details?.comment || ''
      )
    ) {
      return { ok: true, revoked: false, reason: 'trial card refused' };
    }

    // Another subscription of this customer still entitles it (a duplicate,
    // see `cancelDuplicateSubscription`): the organization stays on that one,
    // re-read from its price, instead of dropping to FREE.
    const customer = event.data.object.customer as string;
    const [survivor] = customer?.startsWith('cus_')
      ? (await this.entitlingSubscriptions(customer)).filter((other) =>
          this.isOurSubscription(other)
        )
      : [];
    if (survivor) {
      return this.keepSurvivingSubscription(event, survivor.id);
    }

    await this._subscriptionService.deleteSubscription(
      customer,
      STRIPE_PROVIDER
    );

    if (event.data.object.cancellation_details?.reason === 'payment_failed') {
      await this.tellCancelledForPayment(event.data.object);
    }
  }

  /**
   * Stripe ended a subscription it could not charge: when its retries ran
   * out, or at once when the card's decline allows no retry. Said here, once,
   * when it happens, rather than at the last failed payment: a decline Stripe
   * may not retry (an expired or stolen card) brings no last failure, and a
   * renewal left payable after the end fails again each time it is tried.
   */
  private async tellCancelledForPayment(subscription: Stripe.Subscription) {
    const customer =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;
    const org = customer
      ? await this._organizationService.getOrgByCustomerId(customer)
      : null;
    if (!org) {
      return;
    }
    const lead = (await this.hasPaidInvoice(subscription))
      ? 'We could not take the payment for your PostQueen subscription, so it has been cancelled.'
      : 'We could not take the first payment for your PostQueen subscription, so it has been cancelled.';
    await this._notificationService.inAppNotification(
      org.id,
      'Your PostQueen subscription has been cancelled',
      `${lead} Your channels and posts are kept. Choose a plan from Billing to continue.`,
      // In the app only, like the failed payments before it (`paymentFailed`):
      // Stripe's emails told the customer about each of them.
      false,
      false,
      'info',
      '/billing'
    );
  }

  private async keepSurvivingSubscription(
    event: Stripe.CustomerSubscriptionDeletedEvent,
    survivorId: string
  ) {
    const customer = event.data.object.customer as string;
    const survivor = await this.retrieveSubscription(survivorId);
    const { billing, period } = this.tierOfSubscription(survivor);
    const org = await this._organizationService.getOrgByCustomerId(customer);
    const current = org
      ? await this._subscriptionService.getSubscriptionByOrganizationId(org.id)
      : null;

    Logger.warn(
      `[stripe] subscription ${event.data.object.id} ended, customer ${customer} stays on ${survivor.id} (event ${event.id})`
    );

    // A founding member's plan is not a mirror of any subscription, a price
    // that is not one of ours has nothing to write, and with no organization
    // on this customer there is nothing to keep (the old revoke found none
    // either).
    if (!org || !pricing[billing] || current?.isLifetime) {
      return {
        ok: true,
        revoked: false,
        reason: 'another subscription is still active',
      };
    }

    return this._subscriptionService.createOrUpdateSubscription(
      STRIPE_PROVIDER,
      survivor.status === 'trialing',
      survivor.metadata?.uniqueId,
      customer,
      pricing[billing].channel!,
      billing,
      period,
      survivor.cancel_at,
      undefined,
      undefined,
      this.creditPricingOfSubscription(survivor)
    );
  }

  /**
   * The PaymentIntents behind an invoice's payments. Never throws: it runs
   * inside Stripe webhooks.
   */
  private async getInvoicePaymentIntents(invoiceId: string) {
    try {
      const invoice = await stripe.invoices.retrieve(invoiceId, {
        expand: ['payments.data.payment.payment_intent'],
      });
      return (invoice.payments?.data || [])
        .map((p) => p.payment.payment_intent)
        .filter(
          (p): p is Stripe.PaymentIntent => typeof p === 'object' && !!p
        );
    } catch (err) {
      Logger.warn(
        `[stripe] payments of invoice ${invoiceId} not read: ${
          (err as Error)?.message || err
        }`
      );
      return [];
    }
  }

  /**
   * Voids what an ended subscription leaves unpaid, except a renewal that
   * paying would restore, and keeps the card that pays that renewal.
   *
   * When Stripe ends a subscription whose renewal it could not charge, the
   * unpaid invoice stays payable from the hosted invoice page. That page
   * keeps the paying card only when the customer has no default card;
   * otherwise it offers an opt-in box, unticked. Flagging each unpaid
   * invoice's payment for off-session use keeps the card in every case, so
   * the subscription a late payment restores (`resubscribeOnLatePayment`)
   * renews on it.
   *
   * Only the renewal of a subscription Stripe ended for a failed payment
   * (`reason`) stays payable: paying it is what brings the plan back. Any
   * other unpaid invoice of the ended subscription (an upgrade charged at
   * once, a first invoice, or any invoice of one that ended for another
   * reason, such as a duplicate or a dispute) would take the money and buy
   * nothing, so it is voided here, as `voidUnpaidInvoices` voids those of a
   * cancel someone asked for.
   *
   * Never throws, and a failure on one invoice does not stop the others. A
   * payment already flagged, and an invoice already void, is skipped, so a
   * redelivered event changes nothing. It runs in the background of
   * `deleteSubscription`, fire-and-forget: a void that fails is warned about
   * and not retried. If that invoice is paid anyway, `resubscribeOnLatePayment`
   * reports the payment as an error for a person to refund.
   */
  private async keepCardOfUnpaidInvoices(
    subscriptionId: string,
    reason?: Stripe.Subscription.CancellationDetails.Reason | null
  ) {
    try {
      const invoices = await stripe.invoices.list({
        subscription: subscriptionId,
        limit: 100,
      });
      for (const invoice of invoices.data) {
        if (invoice.status !== 'open' && invoice.status !== 'uncollectible') {
          continue;
        }
        if (
          reason !== 'payment_failed' ||
          invoice.billing_reason !== 'subscription_cycle'
        ) {
          try {
            await stripe.invoices.voidInvoice(invoice.id!);
          } catch (err) {
            Logger.warn(
              `[stripe] unpaid invoice ${invoice.id} of ended subscription ${subscriptionId}, which paying would not restore, not voided: ${
                (err as Error)?.message || err
              }`
            );
          }
          continue;
        }
        await this.keepCardOfInvoice(invoice.id!, subscriptionId);
      }
    } catch (err) {
      Logger.warn(
        `[stripe] unpaid invoices of ${subscriptionId} not read to keep their card: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  /**
   * The open invoices of a subscription Stripe is still retrying (`past_due`)
   * or whose pending update waits on a payment can be paid on the hosted
   * invoice page: by a trial locked after its first charge failed ("Update
   * card and pay"), by a customer in the retry window, or with another card
   * after an upgrade or "End free trial" was declined. As for an ended one
   * above, the page keeps the paying card only on request, so it is flagged
   * here, and `useCardThatPaid` (or `liftCancelForPaidUpgrade`, for a plan
   * set to end) then makes it the subscription's card. Every open one: a
   * trial that ends naturally is billed as `subscription_cycle`, one ended by
   * "Finish trial" as `subscription_update` (both checked in test mode,
   * 2026-12-09). Never throws.
   */
  private async keepCardOfOpenInvoices(subscriptionId: string) {
    try {
      const invoices = await stripe.invoices.list({
        subscription: subscriptionId,
        status: 'open',
        limit: 100,
      });
      for (const invoice of invoices.data) {
        await this.keepCardOfInvoice(invoice.id!, subscriptionId);
      }
    } catch (err) {
      Logger.warn(
        `[stripe] open renewals of ${subscriptionId} not read to keep their card: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  /**
   * Flags an unpaid invoice's payment for off-session use, so the card that
   * pays it is kept on the customer. A payment already flagged is skipped, so
   * a redelivered event changes nothing. Never throws.
   */
  private async keepCardOfInvoice(invoiceId: string, subscriptionId: string) {
    const notKept = (err: unknown) =>
      Logger.warn(
        `[stripe] card of unpaid invoice ${invoiceId} (subscription ${subscriptionId}) not kept: ${
          (err as Error)?.message || err
        }`
      );
    for (const paymentIntent of await this.getInvoicePaymentIntents(
      invoiceId
    )) {
      // The only statuses Stripe lets the flag be set on;
      // `requires_action` is where a renewal that needed 3D Secure is left.
      if (
        paymentIntent.setup_future_usage ||
        ![
          'requires_payment_method',
          'requires_confirmation',
          'requires_action',
        ].includes(paymentIntent.status)
      ) {
        continue;
      }
      // One refusal does not stop the next.
      try {
        await stripe.paymentIntents.update(paymentIntent.id, {
          setup_future_usage: 'off_session',
        });
      } catch (err) {
        notKept(err);
      }
    }
  }

  /**
   * After a charge that had failed is paid (on the hosted invoice page, or by
   * a retry once the customer added a card), the card that paid becomes the
   * subscription's. Otherwise the next renewal goes back to the card that was
   * declined: Stripe charges the subscription's own default card first, and
   * paying an invoice does not change it. Checked in test mode, 2026-12-09.
   *
   * On every paid invoice, not only those Stripe retried: `attempt_count`
   * counts only automatic retries, so a first charge that failed and was then
   * paid by hand still reads 1 (also checked in test mode). A renewal paid by
   * the subscription's own card changes nothing. A subscription set to end is
   * left alone: it has no renewal to protect, and any update moves its
   * `canceled_at`, which `liftCancelForPaidUpgrade` reads.
   * Never throws: the payment went through either way.
   */
  private async useCardThatPaid(
    invoice: Stripe.Invoice,
    subscription: Stripe.Subscription
  ) {
    const customer =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : invoice.customer?.id;
    if (
      !customer ||
      subscription.status === 'canceled' ||
      subscription.cancel_at_period_end ||
      subscription.cancel_at ||
      subscription.metadata?.service !== SUBSCRIPTION_SERVICE_TAG
    ) {
      return;
    }
    const card = await this.getCardKeptByInvoice(invoice.id!, customer);
    const current =
      typeof subscription.default_payment_method === 'string'
        ? subscription.default_payment_method
        : subscription.default_payment_method?.id;
    if (!card || card === current) {
      return;
    }
    try {
      await stripe.subscriptions.update(subscription.id, {
        default_payment_method: card,
      });
    } catch (err) {
      Logger.warn(
        `[stripe] card ${card} that paid invoice ${invoice.id} not made the card of ${subscription.id}: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  /**
   * Voids the unpaid invoices of this customer's cancelled subscriptions.
   * Stripe leaves them payable on the hosted invoice page, and paying one
   * would buy a period that is no longer provided. Called after every cancel
   * someone asked for (the customer, support, an account deletion, a switch
   * to the founding plan) and when a new subscription's first payment
   * arrives. Not when Stripe itself ends a subscription whose retries ran
   * out: its renewal invoice stays payable (see `keepCardOfUnpaidInvoices`,
   * which voids everything else an ended subscription leaves unpaid).
   *
   * Never throws, and a failure on one invoice does not stop the others.
   */
  private async voidUnpaidInvoices(customer?: string | null) {
    try {
      if (!customer?.startsWith('cus_')) {
        return;
      }

      const cancelled = (
        await stripe.subscriptions.list({
          customer,
          status: 'canceled',
          limit: 100,
        })
      ).data
        .filter((f) => f.metadata?.service === SUBSCRIPTION_SERVICE_TAG)
        .map((f) => f.id);
      if (!cancelled.length) {
        return;
      }

      for (const status of ['open', 'uncollectible'] as const) {
        const invoices = await stripe.invoices.list({
          customer,
          status,
          limit: 100,
        });
        for (const invoice of invoices.data) {
          const subscriptionId = this.subscriptionIdOfInvoice(invoice);
          if (!subscriptionId || !cancelled.includes(subscriptionId)) {
            continue;
          }
          try {
            await stripe.invoices.voidInvoice(invoice.id!);
          } catch (err) {
            Logger.warn(
              `[stripe] unpaid invoice ${invoice.id} of cancelled subscription ${subscriptionId} not voided: ${
                (err as Error)?.message || err
              }`
            );
          }
        }
      }
    } catch (err) {
      Logger.warn(
        `[stripe] unpaid invoices of customer ${customer} not voided: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  // After a login swap, an email change or an ownership transfer, move each
  // Stripe customer's email to the login that now owns it, so receipts and
  // dunning mail reach the owner. Owner-only so a member's switch can't
  // rewrite a shared org's billing email, deduped per customer, and skipping
  // admin-granted subscriptions (their paymentId is a user id, not a
  // `cus_...` customer). `organizationId` limits it to one workspace: a
  // transfer moves that workspace only, not the new owner's others.
  async syncCustomerEmailsAfterSwitch(
    accounts: { id: string; email: string }[],
    organizationId?: string
  ) {
    if (!isBillingEnabled()) {
      return;
    }
    const emailByCustomer = new Map<string, string>();
    for (const account of accounts) {
      const organizations = await this._organizationService.getOrgsByUserId(
        account.id
      );
      for (const org of organizations) {
        if (
          (!organizationId || org.id === organizationId) &&
          org.users?.[0]?.role === 'SUPERADMIN' &&
          org.paymentId?.startsWith('cus_') &&
          !emailByCustomer.has(org.paymentId)
        ) {
          emailByCustomer.set(org.paymentId, account.email);
        }
      }
    }
    await Promise.all(
      [...emailByCustomer].map(([customerId, email]) =>
        stripe.customers
          .update(customerId, {
            email: email.indexOf('@') > -1 ? email : `${email}@postqueen.ai`,
          })
          .catch((err) =>
            Logger.warn(
              `[stripe] customer ${customerId} email not moved to its owner: ${
                (err as Error)?.message || err
              }`
            )
          )
      )
    );
  }

  /**
   * The organization's Stripe customer, created on first use.
   *
   * Two requests for the same organization could create two customers: the
   * billing page asks for a price preview while the checkout loads, and both
   * saw no paymentId. The organization kept one and the subscription landed on
   * the other, so no webhook could find its organization and a trial that
   * turned into a paid subscription was never provisioned.
   *
   * The id is now written only while the organization has none, and every
   * caller returns whatever is stored afterwards, so concurrent requests all
   * check out on the same customer. The idempotency key (per organization, per
   * minute, since Stripe refuses a reused key with different parameters) keeps
   * the losing request from leaving a spare customer behind.
   */
  async createOrGetCustomer(organization: Organization) {
    if (organization.paymentId?.startsWith('cus_')) {
      return organization.paymentId;
    }

    const users = await this._organizationService.getTeam(organization.id);
    const customer = await stripe.customers.create(
      {
        email: users.users[0].user.email.indexOf('@') > -1 ? users.users[0].user.email : `${users.users[0].user.email}@no-reply.invalid`,
        name: organization.name,
      },
      {
        idempotencyKey: `pq-customer-${organization.id}-${Math.floor(
          Date.now() / 60000
        )}`,
      }
    );
    // Empty paymentId: first-writer-wins. A leftover user id (admin-granted
    // lifetime used to store that instead of a Stripe customer) is not a
    // customer — overwrite it so the portal has a real cus_ to open.
    if (!organization.paymentId) {
      await this._subscriptionService.setCustomerIdIfEmpty(
        organization.id,
        customer.id
      );
    } else {
      await this._subscriptionService.updateCustomerId(
        organization.id,
        customer.id
      );
    }
    const stored = await this._organizationService.getOrgById(organization.id);
    return stored?.paymentId?.startsWith('cus_')
      ? stored.paymentId
      : customer.id;
  }

  async getPackages() {
    // A self-hosted install has no key, so line 19 hands Stripe the string
    // 'sk_nothing' and this call comes back 401. That 401 is not harmless: the
    // frontend treats any 401 as an expired session, clears the auth cookie and
    // sends the browser to the login page — so opening /billing on an install
    // with billing switched off *signs the user out*. Billing is hidden from
    // the navigation there, but the route is still reachable by URL.
    //
    // There are no packages to list when nobody can buy one, so say that
    // instead of asking Stripe.
    if (!isBillingEnabled()) {
      return {};
    }

    const products = await stripe.prices.list({
      active: true,
      expand: ['data.tiers', 'data.product'],
      // Lookup keys for tiers still on sale (`!retired`).
      lookup_keys: Object.entries(pricing)
        .filter(([name, plan]) => name !== 'FREE' && !plan.retired)
        .flatMap(([name]) => [
          `${name.toLowerCase()}_monthly`,
          `${name.toLowerCase()}_yearly`,
        ]),
    });

    const productsList = groupBy(
      products.data.map((p) => ({
        name: (p.product as Stripe.Product)?.name,
        recurring: p?.recurring?.interval!,
        // Tiered prices keep the amount on the first tier; a flat price keeps
        // it on the price itself. This read only handled the first, so an
        // ordinary flat price came back with no amount at all — which is what
        // the whole packages list did until the fixtures exposed it.
        price: (p?.tiers?.[0]?.unit_amount ?? p?.unit_amount ?? 0) / 100,
      })),
      'recurring'
    );

    return { ...productsList };
  }

  async prorate(organizationId: string, body: BillingSubscribeDto) {
    const org = await this._organizationService.getOrgById(organizationId);
    const customer = await this.createOrGetCustomer(org!);
    const priceData = pricing[body.billing];
    const allProducts = await stripe.products.list({
      active: true,
      // Stripe defaults to 10 and sorts newest-first. The lifetime checkout
      // mints a fresh Product on every purchase, so after a handful of
      // founding-member sales the four tier products fall off page one, the
      // find below misses, and this creates a duplicate CREATOR/GROWTH/PRO
      // alongside the real one. Same unit_amount, so nobody is overcharged,
      // but the catalog and every report built on it stop making sense.
      limit: 100,
      expand: ['data.prices'],
    });

    const findProduct =
      allProducts.data.find((product) => productIsTier(product, body.billing)) ||
      (await stripe.products.create({
        active: true,
        name: body.billing,
        // Cloud software, business use. Stripe Tax needs this to pick the right
        // treatment per jurisdiction; the generic services code under-collects.
        tax_code: 'txcd_10103001',
      }));

    const pricesList = await stripe.prices.list({
      active: true,
      product: findProduct!.id,
      // Every price is charged in dollars; the account's own default is EUR,
      // so a same-amount price made in the Dashboard must not be picked.
      currency: 'usd',
      // Stripe's default is 10, and the tax-inclusive prices came on top of
      // the ones before them.
      limit: 100,
    });

    const findPrice =
      pricesList.data.find(
        (p) =>
          p?.tax_behavior === PRICE_TAX_BEHAVIOR &&
          p?.recurring?.interval?.toLowerCase() ===
            (body.period === 'MONTHLY' ? 'month' : 'year') &&
          tierNames(body.billing).some(
            (name) => p?.nickname === name + ' ' + body.period
          ) &&
          p?.unit_amount ===
            (body.period === 'MONTHLY'
              ? priceData.month_price
              : priceData.year_price) *
              100
      ) ||
      (await stripe.prices.create({
        active: true,
        product: findProduct!.id,
        currency: 'usd',
        nickname: body.billing + ' ' + body.period,
        unit_amount:
          (body.period === 'MONTHLY'
            ? priceData.month_price
            : priceData.year_price) * 100,
        // See `PRICE_TAX_BEHAVIOR`. A price with no tax_behavior makes
        // Checkout fail once automatic tax is enabled.
        tax_behavior: PRICE_TAX_BEHAVIOR,
        recurring: {
          interval: body.period === 'MONTHLY' ? 'month' : 'year',
        },
      }));

    const currentUserSubscription = {
      data: (
        await stripe.subscriptions.list({
          customer,
          status: 'all',
          // The coupons, to tell which discounts a switch to yearly keeps
          // (`discountsOnYearly`).
          expand: ['data.discounts.source.coupon'],
        })
      ).data.filter((f) => f.status === 'active' || f.status === 'trialing'),
    };

    try {
      const current = currentUserSubscription?.data?.[0];
      const item = current?.items?.data?.[0];
      // Same rule as `subscribe`: a downgrade or yearly to monthly costs
      // nothing now and changes at renewal.
      if (
        current &&
        item &&
        planChangeKind(
          {
            price: item.price,
            tier: this.tierOfListedPrice(item.price, allProducts.data),
          },
          { price: findPrice!, tier: body.billing },
          current.status
        ) === 'at_period_end'
      ) {
        return {
          price: 0,
          scheduledAt: new Date(item.current_period_end * 1000),
        };
      }

      // A switch to yearly ends a monthly-only discount before the year is
      // charged (see `subscribe`), so the preview leaves it out as well:
      // shown at half price, the year was billed in full.
      const yearly =
        current && item && switchesToYearly(item.price, findPrice!)
          ? discountsOnYearly(current)
          : undefined;
      const price = await stripe.invoices.createPreview({
        customer,
        subscription: current?.id,
        automatic_tax: { enabled: true },
        ...(yearly !== undefined ? { discounts: yearly } : {}),
        subscription_details: {
          // The same behaviour as the upgrade itself (the
          // `subscriptions.update` further down), so the "Pay Today" figure on
          // the plan cards is what will actually be charged.
          proration_behavior: 'always_invoice',
          items: [
            {
              id: currentUserSubscription?.data?.[0]?.items?.data?.[0]?.id,
              price: findPrice?.id!,
              quantity: 1,
            },
          ],
        },
      });

      return {
        price: price?.amount_due ? price?.amount_due / 100 : 0,
      };
    } catch (err) {
      // Kept, so a Stripe outage cannot take the Billing screen down with it —
      // but it is no longer hiding a permanent failure.
      //
      // No price, not 0: the plan card read 0 as "(Pay Today $0)", and the
      // upgrade then charged the full amount. The preview can fail where the
      // upgrade goes through: a customer with no tax location fails the
      // `automatic_tax` above, and `subscribe` upgrades them without it. The
      // card shows no figure for anything but a number.
      Logger.error(
        `[stripe] proration preview failed: ${(err as Error)?.message ?? err}`
      );
      return { price: null };
    }
  }

  async getCustomerSubscriptions(organizationId: string) {
    const org = (await this._organizationService.getOrgById(organizationId))!;
    const customer = org.paymentId;
    // A first checkout no longer creates the customer up front (see
    // `embedded`), so between paying and the webhook there is none. An
    // undefined `customer` would list every subscription on the account.
    if (!customer?.startsWith('cus_')) {
      return { data: [] as Stripe.Subscription[] };
    }
    return stripe.subscriptions.list({
      customer,
      status: 'all',
    });
  }

  async setToCancel(organizationId: string, cancel?: boolean) {
    const id = makeId(10);
    const org = await this._organizationService.getOrgById(organizationId);
    const customer = await this.createOrGetCustomer(org!);
    const localSub =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );

    // Founding-member trial is a local row (often with no Stripe subscription).
    // The Plans cancel copy promises an immediate return to FREE — honour that
    // instead of reporting success while leaving `isLifetime` intact.
    if (localSub?.isLifetime && org?.isTrailing) {
      // Nothing here is ever set to cancel, so a reactivate has nothing to
      // undo, and must not end the trial.
      if (cancel === false) {
        return { id, cancel_at: undefined, unchanged: true };
      }
      await this.cancelOpenStripeSubscriptions(customer);
      await this._subscriptionService.revokeLocalSubscription(organizationId);
      await this._organizationService.endTrial(organizationId);
      return {
        id,
        cancel_at: new Date(),
      };
    }

    // All of them: a customer billed twice (see `cancelDuplicateSubscription`)
    // asked to stop paying, not to stop paying for one of the two.
    const subscriptions = await this.billableSubscriptions(customer);

    const sub = subscriptions[0];

    // Nothing left to cancel — a retry of a cancel that already went through.
    // Report it as cancelled rather than throwing; the outcome the caller
    // asked for is already true. A reactivate has nothing to lift.
    if (!sub) {
      return cancel === false
        ? { id, cancel_at: undefined, unchanged: true }
        : {
            id,
            cancel_at: new Date(),
          };
    }

    // The page says what it wants (`cancel`), so a request that matches what
    // Stripe already has changes nothing. A second cancel (a second tab, a
    // stale page) used to toggle the plan back on, and a stale reactivate
    // dropped a scheduled downgrade on its way: this is checked before the
    // schedules below are released for that reason. It reads every
    // subscription this request acts on, not only the newest: with a
    // duplicate, a cancel is done once all of them are set to cancel, and a
    // reactivate once none is. The date Stripe has is saved again, in case
    // the row missed it. A page loaded before the intent was sent toggles on
    // the newest as it always did.
    if (
      cancel === true
        ? subscriptions.every((s) => s.cancel_at_period_end)
        : cancel === false && !subscriptions.some((s) => s.cancel_at_period_end)
    ) {
      const cancelAt = Math.max(
        0,
        ...subscriptions
          .filter((s) => s.cancel_at_period_end)
          .map((s) => s.cancel_at || 0)
      );
      await this.saveCancelAt(organizationId, cancelAt || null);
      return {
        id,
        cancel_at: cancelAt ? new Date(cancelAt * 1000) : undefined,
        unchanged: true,
      };
    }

    // A scheduled downgrade is dropped by cancelling: Stripe refuses to change
    // cancellation on a subscription a schedule manages, which left the
    // customer unable to cancel at all.
    for (const s of subscriptions) {
      const scheduleId =
        typeof s.schedule === 'string' ? s.schedule : s.schedule?.id;
      if (scheduleId) {
        await stripe.subscriptionSchedules.release(scheduleId);
      }
    }

    // If the user is toggling back (un-cancelling), just remove the cancel
    if (cancel === undefined ? sub.cancel_at_period_end : !cancel) {
      let cancel_at: number | null = null;
      for (const s of subscriptions) {
        const updated = await stripe.subscriptions.update(s.id, {
          cancel_at_period_end: false,
          metadata: { service: SUBSCRIPTION_SERVICE_TAG, id },
        });
        cancel_at = cancel_at || updated.cancel_at;
      }
      await this.saveCancelAt(organizationId, cancel_at);

      return {
        id,
        cancel_at: cancel_at ? new Date(cancel_at * 1000) : undefined,
      };
    }

    // Decided per subscription: a leftover duplicate whose payment failed
    // must not take the paid one down with it.
    const hasFailedPayment = (s: Stripe.Subscription) => {
      const latestInvoice = s.latest_invoice as Stripe.Invoice | null;
      // Not an open upgrade invoice (`subscription_update`): that is an
      // upgrade left unpaid, and the period already paid for still stands.
      return (
        s.status === 'past_due' ||
        (latestInvoice?.billing_reason !== 'subscription_update' &&
          (latestInvoice?.status === 'open' ||
            latestInvoice?.status === 'uncollectible'))
      );
    };
    const failed = subscriptions.filter(hasFailedPayment);
    const paid = subscriptions.filter((s) => !hasFailedPayment(s));

    // Payment already failed — cancel those immediately
    for (const s of failed) {
      await stripe.subscriptions.cancel(s.id);
    }
    if (failed.length) {
      await this.voidUnpaidInvoices(customer);
    }

    if (!paid.length) {
      // Nothing paid is left — delete the subscription
      await this._subscriptionService.deleteSubscription(
        customer,
        STRIPE_PROVIDER
      );

      return {
        id,
        cancel_at: new Date(),
      };
    }

    // Payment succeeded — cancel at end of billing period. With two, the plan
    // lasts until the later one ends, so that is the date reported.
    let cancel_at: number | null = null;
    for (const s of paid) {
      const updated = await stripe.subscriptions.update(s.id, {
        cancel_at_period_end: true,
        metadata: { service: SUBSCRIPTION_SERVICE_TAG, id },
      });
      if (updated.cancel_at && updated.cancel_at > (cancel_at || 0)) {
        cancel_at = updated.cancel_at;
      }
    }
    await this.saveCancelAt(organizationId, cancel_at);

    return {
      id,
      cancel_at: cancel_at ? new Date(cancel_at * 1000) : undefined,
    };
  }

  /**
   * Writes the cancel date Stripe just confirmed, instead of waiting for the
   * `customer.subscription.updated` webhook. When that webhook was late or
   * lost, Billing still offered "Cancel subscription" after a reload, and the
   * next click un-cancelled. The webhook writes the same value when it lands,
   * so a failure here is logged rather than turning a done cancel into an
   * error the customer would retry.
   */
  private async saveCancelAt(organizationId: string, cancelAt: number | null) {
    try {
      await this._subscriptionService.updateCancelAt(organizationId, cancelAt);
    } catch (err) {
      Logger.warn(
        `[stripe] cancel date for organization ${organizationId} not saved, waiting for the webhook: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  /**
   * Cancel every non-canceled Stripe subscription on a customer.
   * Used when converting to lifetime so the recurring sub cannot also bill.
   */
  private async cancelOpenStripeSubscriptions(customer: string) {
    const list = await stripe.subscriptions.list({
      customer,
      status: 'all',
    });
    for (const sub of list.data.filter((f) => f.status !== 'canceled')) {
      await stripe.subscriptions.cancel(sub.id);
    }
    await this.voidUnpaidInvoices(customer);
  }

  async cancelAllSubscriptions(organizationId: string) {
    if (!isBillingEnabled()) {
      return;
    }
    // getOrgById must not filter deletedAt, this can run for an organization
    // that was already soft deleted by an account deletion
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      return;
    }

    // Only a Stripe customer (a leftover id would answer "No such customer"),
    // and only what can still charge: incomplete_expired is already over and
    // Stripe refuses to cancel it.
    for (const subscription of await this.billableSubscriptions(
      org.paymentId,
      true
    )) {
      await stripe.subscriptions.cancel(subscription.id);
    }
    await this.voidUnpaidInvoices(org.paymentId);

    await this._subscriptionService.deleteSubscription(
      org.paymentId,
      STRIPE_PROVIDER
    );
  }

  async getCustomerByOrganizationId(organizationId: string) {
    const org = (await this._organizationService.getOrgById(organizationId))!;
    return org.paymentId;
  }

  async createBillingPortalLink(customer: string) {
    const return_url = process.env['FRONTEND_URL'] + '/billing';
    try {
      return await stripe.billingPortal.sessions.create({
        customer,
        return_url,
      });
    } catch (err) {
      const message = String((err as { message?: string })?.message || '');
      if (
        !/portal has not been configured|No configuration provided/i.test(
          message
        )
      ) {
        throw err;
      }
      const configuration = await this.ensureBillingPortalConfiguration();
      return stripe.billingPortal.sessions.create({
        customer,
        configuration: configuration.id,
        return_url,
      });
    }
  }

  /**
   * Invoice history + payment-method update. Used only when the account has
   * no default Customer Portal configuration in Stripe yet.
   */
  private async ensureBillingPortalConfiguration() {
    const existing = await stripe.billingPortal.configurations.list({
      active: true,
      limit: 1,
    });
    if (existing.data[0]) {
      return existing.data[0];
    }
    return stripe.billingPortal.configurations.create({
      business_profile: { headline: 'PostQueen' },
      features: {
        invoice_history: { enabled: true },
        payment_method_update: { enabled: true },
        customer_update: {
          enabled: true,
          allowed_updates: ['email', 'address', 'name', 'phone', 'tax_id'],
        },
      },
    });
  }

  /**
   * Find an active promotion code with autoapply: true metadata
   * Only returns codes that are active and not expired
   * Returns the promotion code string (not the ID) for frontend auto-apply
   */
  private async findAutoApplyPromotionCode(): Promise<string | null> {
    try {
      const promotionCodes = await stripe.promotionCodes.list({
        active: true,
        limit: 100,
        // Without this the coupon arrives as an id string, so the two checks
        // below that read it — coupon-level `autoapply` metadata, and
        // `redeem_by` — were dead code. Marking the *coupon* rather than the
        // promotion code silently did nothing at all.
        expand: ['data.promotion.coupon'],
      });

      const now = Math.floor(Date.now() / 1000);

      for (const promoCode of promotionCodes.data) {
        const coupon =
          typeof promoCode.promotion.coupon === 'string'
            ? null
            : promoCode.promotion.coupon;

        // Check if it has autoapply metadata set to true (check both promo and coupon metadata)
        const autoApply = Object.assign(
          {},
          promoCode.metadata,
          coupon?.metadata
        )?.autoapply;
        if (autoApply !== 'true') continue;

        // Check if the promotion code has expired
        if (promoCode.expires_at && promoCode.expires_at < now) continue;

        // Check if the coupon has expired (redeem_by)
        if (coupon?.redeem_by && coupon.redeem_by < now) continue;

        // Check if max redemptions reached
        if (
          promoCode.max_redemptions &&
          promoCode.times_redeemed >= promoCode.max_redemptions
        )
          continue;

        // Found a valid auto-apply promotion code - return the code string for frontend
        return promoCode.code;
      }

      return null;
    } catch (err) {
      console.error('Error finding auto-apply promotion code:', err);
      return null;
    }
  }

  /**
   * A checkout keeps what the ads pixel events of its webhooks are sent
   * with (the ad ids, the address and browser) only with the buyer's yes to
   * ads measurement, and only while an ads platform is configured to send
   * them to (TrackService.isEnabled): without one, `trackCheckout` never
   * reads them.
   */
  private adsMeasured(client?: CheckoutClient) {
    return client?.adsConsent === '1' && this._trackService.isEnabled();
  }

  private async createEmbeddedCheckout(
    ud: string,
    uniqueId: string,
    customer: string | undefined,
    body: BillingSubscribeDto,
    price: string,
    userId: string,
    allowTrial: boolean,
    organizationId: string,
    client?: CheckoutClient
  ) {
    allowTrial = await this.trialStillAllowed(
      organizationId,
      userId,
      allowTrial
    );
    const user = await this._userService.getUserById(userId);
    const email =
      (user?.email ?? '').indexOf('@') > -1
        ? user!.email
        : `${user?.email}@no-reply.invalid`;

    if (customer) {
      try {
        await stripe.customers.update(customer, {
          email,
          ...(body.dub
            ? {
                metadata: {
                  dubCustomerExternalId: userId,
                  dubClickId: body.dub,
                },
              }
            : {}),
        });
      } catch (err) {}
    }

    // Check for auto-apply promotion code (only for monthly plans)
    let autoApplyPromoCode: string | null = null;
    if (body.period === 'MONTHLY') {
      autoApplyPromoCode = await this.findAutoApplyPromotionCode();
    }

    const isUtm = body.utm ? `&utm_source=${body.utm}` : '';
    const measured = this.adsMeasured(client);
    const { client_secret } = await stripe.checkout.sessions.create({
      ui_mode: 'elements',
      ...(customer ? { customer } : { customer_email: email }),
      // `trialStart` fires the Google Ads trial conversion (TrialTracker), so
      // it says whether this checkout has a trial
      return_url:
        process.env['FRONTEND_URL'] +
        `/launches?onboarding=true&trialStart=${allowTrial}&check=${uniqueId}${isUtm}`,
      mode: 'subscription',
      // A trial is card-only: Link, SEPA and the other methods carry no card
      // fingerprint, so the one-trial-per-card rule could not see them. Apple
      // Pay and Google Pay are cards and stay. Without a trial every method
      // Stripe offers stays on.
      ...(allowTrial ? { allowed_payment_method_types: ['card'] } : {}),
      // Tax needs a location. The customer already exists, so customer_update
      // tells Checkout to write the collected billing address back to it.
      automatic_tax: { enabled: true },
      // Optional business identity for company invoices. Under ui_mode
      // 'elements' this only permits collection — TaxIdElement in
      // embedded.billing.tsx is what actually draws the fields. `required` is
      // deliberately unset: the field stays optional, and the SDK forbids it
      // under ui_mode 'elements'.
      tax_id_collection: { enabled: true },
      // Without name: 'auto' the legal entity name is collected and then
      // dropped, so the invoice would keep showing the signup org name.
      // Stripe only accepts it with an existing customer; one Checkout creates
      // gets the address and name written to it anyway.
      ...(customer
        ? { customer_update: { address: 'auto', name: 'auto' } }
        : {}),
      // Only what tax needs: the country, and a postcode where the country
      // uses one, asked for inside the card form. Stripe Tax finds the
      // location from that (checked in test mode, 2026-12-09); a full street
      // address was four more required fields in front of the card.
      billing_address_collection: 'auto',
      subscription_data: {
        ...(allowTrial ? { trial_period_days: 7 } : {}),
        metadata: {
          // Only the fields meant for it (`BODY_METADATA_KEYS`), then the
          // server's: not the withdrawal flag an app loaded before the box
          // was removed still sends, nor anything else a request adds.
          ...bodyMetadata(body, measured),
          ...clientMetadata(client, measured),
          service: SUBSCRIPTION_SERVICE_TAG,
          userId,
          uniqueId,
          // the visitor id of the ads pixels (the `track` cookie), as the
          // address and browser are
          ...(measured && ud ? { ud } : {}),
          // Lets the webhook find the organization even when the customer is
          // not the one it holds (see adoptSubscriptionCustomer).
          organizationId,
          credits_schedule: MONTHLY_CREDITS,
          credit_pricing: CURRENT_CREDIT_PRICING,
        },
      },
      ...(body.datafast_session_id && body.datafast_visitor_id
        ? {
            metadata: {
              datafast_visitor_id: body.datafast_visitor_id,
              datafast_session_id: body.datafast_session_id,
            },
          }
        : {}),
      // Promotion codes on monthly plans only, as in Postiz (owner,
      // 2026-12-09): yearly already has its months free.
      allow_promotion_codes: body.period === 'MONTHLY',
      line_items: [
        {
          price,
          quantity: 1,
        },
      ],
    });

    // Return auto-apply promo code for frontend to apply. `trial` tells the
    // paywall when `trialStillAllowed` withdrew the trial it was showing.
    return {
      client_secret,
      trial: allowTrial,
      ...(autoApplyPromoCode ? { auto_apply_coupon: autoApplyPromoCode } : {}),
    };
  }

  private async createCheckoutSession(
    ud: string,
    uniqueId: string,
    customer: string,
    body: BillingSubscribeDto,
    price: string,
    userId: string,
    allowTrial: boolean,
    organizationId: string,
    client?: CheckoutClient
  ) {
    allowTrial = await this.trialStillAllowed(
      organizationId,
      userId,
      allowTrial
    );
    const isUtm = body.utm ? `&utm_source=${body.utm}` : '';
    const measured = this.adsMeasured(client);

    if (body.dub) {
      await stripe.customers.update(customer, {
        metadata: {
          dubCustomerExternalId: userId,
          dubClickId: body.dub,
        },
      });
    }

    const { url } = await stripe.checkout.sessions.create({
      customer,
      cancel_url: process.env['FRONTEND_URL'] + `/billing?cancel=true${isUtm}`,
      // As in `createEmbeddedCheckout`.
      success_url:
        process.env['FRONTEND_URL'] +
        `/launches?onboarding=true&trialStart=${allowTrial}&check=${uniqueId}${isUtm}`,
      mode: 'subscription',
      // A trial is card-only: Link, SEPA and the other methods carry no card
      // fingerprint, so the one-trial-per-card rule could not see them. Apple
      // Pay and Google Pay are cards and stay. Without a trial every method
      // Stripe offers stays on.
      ...(allowTrial ? { allowed_payment_method_types: ['card'] } : {}),
      automatic_tax: { enabled: true },
      // Hosted Checkout draws the business name / tax ID fields itself, so the
      // server flag is the whole change on this path.
      tax_id_collection: { enabled: true },
      customer_update: { address: 'auto', name: 'auto' },
      billing_address_collection: 'required',
      subscription_data: {
        ...(allowTrial ? { trial_period_days: 7 } : {}),
        metadata: {
          // Only the fields meant for it (`BODY_METADATA_KEYS`), then the
          // server's: not the withdrawal flag an app loaded before the box
          // was removed still sends, nor anything else a request adds.
          ...bodyMetadata(body, measured),
          ...clientMetadata(client, measured),
          service: SUBSCRIPTION_SERVICE_TAG,
          userId,
          uniqueId,
          // the visitor id of the ads pixels (the `track` cookie), as the
          // address and browser are
          ...(measured && ud ? { ud } : {}),
          // Lets the webhook find the organization even when the customer is
          // not the one it holds (see adoptSubscriptionCustomer).
          organizationId,
          credits_schedule: MONTHLY_CREDITS,
          credit_pricing: CURRENT_CREDIT_PRICING,
        },
      },
      // As in `createEmbeddedCheckout`.
      allow_promotion_codes: body.period === 'MONTHLY',
      line_items: [
        {
          price,
          quantity: 1,
        },
      ],
    });

    return { url };
  }

  async portalLink(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org) {
      throw new HttpException(
        'No billing customer on this organization.',
        HttpStatus.BAD_REQUEST
      );
    }
    // Gifted founding members often have no Stripe customer yet (or a user id
    // stuffed into paymentId). Create one so they can add a card and see
    // invoice history — empty is fine; a 400 is not.
    const customer = await this.createOrGetCustomer(org);
    return this.createBillingPortalLink(customer);
  }

  /**
   * The organization's invoices, newest first, for the billing history on
   * Billing. Only this organization's own customer is read, and none is
   * created for it: no customer means nothing was ever bought.
   *
   * What each one was for is read from what it billed, the same way the plan
   * is (`tierOfPrice`), not from metadata copied at checkout, which a plan
   * change leaves behind. Drafts and $0 invoices (a trial's start) are left
   * out: neither is anything the customer paid or owes.
   */
  override async getInvoices(
    organizationId: string
  ): Promise<PaymentInvoice[]> {
    const customer = await this.getCustomerByOrganizationId(organizationId);
    if (!customer?.startsWith('cus_')) {
      return [];
    }

    const invoices = await stripe.invoices.list({ customer, limit: 100 });

    // Each price a plan invoice billed, once, with its product: what names
    // the tier. Too deep to expand on the invoice list itself.
    const priceIds = new Set<string>();
    for (const invoice of invoices.data) {
      if (!invoice.parent?.subscription_details?.subscription) {
        continue;
      }
      for (const line of invoice.lines.data) {
        const price = line.pricing?.price_details?.price;
        if (typeof price === 'string') {
          priceIds.add(price);
        }
      }
    }
    const priceById = new Map(
      await Promise.all(
        [...priceIds].map(
          async (id) =>
            [
              id,
              await stripe.prices
                .retrieve(id, { expand: ['product'] })
                .catch((): undefined => undefined),
            ] as const
        )
      )
    );

    return invoices.data
      .filter((invoice) => invoice.status !== 'draft' && invoice.total > 0)
      .map((invoice) => {
        // The line that was bought: on a plan change, the new plan's line
        // rather than the credit for the unused time on the old one.
        const line = invoice.lines.data.reduce<
          Stripe.InvoiceLineItem | undefined
        >(
          (top, current) =>
            !top || current.amount > top.amount ? current : top,
          undefined
        );
        const subscriptionDetails = invoice.parent?.subscription_details;
        const lineDescription = line?.description || null;

        let kind: PaymentInvoice['kind'] = 'other';
        let tier: string | null = null;
        let period: PaymentInvoice['period'] = null;
        let credits: number | null = null;
        if (invoice.metadata?.kind === 'credit_pack') {
          kind = 'credits';
          credits = Number(invoice.metadata.credits) || null;
        } else if (
          invoice.metadata?.lifetime_charge === '1' ||
          lineDescription?.startsWith(FOUNDING_MEMBER_PRODUCT)
        ) {
          kind = 'lifetime';
        } else if (subscriptionDetails?.subscription) {
          kind = 'plan';
          const priceId = line?.pricing?.price_details?.price;
          const plan = this.tierOfPrice(
            typeof priceId === 'string' ? priceById.get(priceId) : priceId,
            subscriptionDetails.metadata
          );
          tier = pricing[plan.billing] ? plan.billing : null;
          period =
            plan.period === 'MONTHLY' || plan.period === 'YEARLY'
              ? plan.period
              : null;
        }

        return {
          id: invoice.id!,
          number: invoice.number,
          kind,
          tier,
          period,
          credits,
          description: lineDescription,
          amount: invoice.total,
          currency: invoice.currency,
          created: invoice.created,
          periodEnd: kind === 'plan' ? line?.period?.end || null : null,
          // An open invoice already attempted is a failed charge Stripe is
          // still retrying.
          status:
            invoice.status === 'paid'
              ? 'paid'
              : invoice.status === 'void'
              ? 'void'
              : invoice.status === 'uncollectible' || invoice.attempted
              ? 'failed'
              : 'pending',
          downloadUrl: invoice.invoice_pdf || null,
          viewUrl: invoice.hosted_invoice_url || null,
        };
      });
  }

  /**
   * When the plan charges next: the trial's end while it is trialing, else
   * the end of the period it is in. Read from the subscription the
   * organization is on, the one a duplicate is cancelled in favour of
   * (`keepsOver`). A subscription whose payment failed has no next charge to
   * show (the paywall's pending payment is about it), and nor does an
   * organization with no Stripe customer, like a founding member's local row,
   * or a subscription set to end: it will not charge again, whatever the
   * local `cancelAt` says.
   *
   * It also says what the plan costs as Stripe has it, because that, and not
   * the catalog, is what the customer pays. A catalog price changed in place
   * leaves every subscription made before the change on the old Stripe price
   * (PRO yearly went 470 -> 396 that way), and the screens that read the
   * catalog then quoted a price nobody was charged. `amount` is the plan's own
   * price each period, before discounts, so it compares with the catalog;
   * `nextCharge` is what the next invoice will take, with VAT and any coupon,
   * less any balance the customer has with Stripe, which is what "your first
   * payment" really is. A preview Stripe refuses (no tax
   * location yet) is null, never a guess. `tier` and `period` say which plan
   * these are for: right after a plan change the screen may still hold the
   * old answer, and must not show it on the new plan.
   */
  override async getRenewalDate(organizationId: string) {
    const customer = await this.getCustomerByOrganizationId(organizationId);
    const [subscription] = (await this.billableSubscriptions(customer || ''))
      .filter((s) => s.status === 'active' || s.status === 'trialing')
      .sort((a, b) => (keepsOver(a, b) ? -1 : keepsOver(b, a) ? 1 : 0));
    if (
      !subscription ||
      subscription.cancel_at_period_end ||
      subscription.cancel_at
    ) {
      return {
        renewsAt: null,
        trialing: false,
        amount: null,
        nextCharge: null,
        tier: null,
        period: null,
      };
    }
    const trialing = subscription.status === 'trialing';
    const item = subscription.items.data[0];
    let nextCharge: number | null = null;
    try {
      const preview = await stripe.invoices.createPreview({
        customer: customer!,
        subscription: subscription.id,
      });
      nextCharge = preview.amount_due / 100;
    } catch (err) {
      /* no preview: the screens fall back to the plan's own price */
    }
    // A listed subscription's product is only an id, so the tier came from
    // the metadata, which a plan change Stripe applies later (an upgrade paid
    // after 3D Secure, a downgrade at renewal) leaves behind. Billing then
    // took the answer for another plan and showed the catalog's price.
    const price = item?.price;
    const product =
      typeof price?.product === 'string'
        ? await stripe.products.retrieve(price.product).catch(() => undefined)
        : price?.product;
    const { billing, period } = this.tierOfPrice(
      price && product ? ({ ...price, product } as Stripe.Price) : price,
      subscription.metadata
    );
    return {
      renewsAt:
        (trialing ? subscription.trial_end : item?.current_period_end) || null,
      trialing,
      amount: this.planAmountOf(subscription),
      nextCharge,
      tier: billing || null,
      period: period || null,
    };
  }

  /**
   * Ends a Stripe trial early, and says whether there was one.
   *
   * It used to index `list[0].id` unconditionally, which throws when the
   * customer has no trialing subscription — and a founding member has none at
   * all, because a lifetime entitlement is a local row rather than a Stripe
   * subscription. The controller swallowed the throw and reported success, so
   * the caller polled `is-trial-finished` forever against a flag nothing had
   * cleared. The spinner never stopped.
   *
   * `ended: false` is not a failure. It means Stripe had nothing to end, which
   * the caller needs in order to finish the job locally. An actual error still
   * throws, because "the API call failed" and "there was no trial" must not
   * look the same to whoever decides to clear somebody's trial flag.
   *
   * Ending the trial charges the card off-session, and the update succeeds
   * whatever the bank answers, so the first invoice is read back
   * (`getRequiredActionFromSubscription`). A bank that asks for 3D Secure
   * leaves the payment waiting: `requiresAction` with its client secret, which
   * the browser completes. A declined card is `declined`, never `ended`.
   *
   * The change is applied only once its invoice is paid
   * (`pending_if_incomplete`), so a declined card leaves the trial running
   * (`trialKept`) and the open invoice takes another card. It used to end the
   * trial first: a decline then locked the account with trial days left, and
   * somebody who had asked to pay early lost their trial for it.
   *
   * Asked again after a decline (a second click, or a reload of
   * `?finishTrial`), the change waiting on that invoice (`pending_update`) is
   * reported as it stands rather than made a second time. A subscription that
   * ended its trial the old way is past due and has never been paid: it gets
   * the same answer as the first time, not "no trial", or the route would
   * clear the trial flag itself and the dialog would thank for a charge that
   * never happened. Nothing is charged from here: the open invoice is
   * reported, never paid.
   */
  async finishTrial(organization: Organization) {
    if (!organization?.paymentId) {
      return { ended: false };
    }

    const all = (
      await stripe.subscriptions.list({
        customer: organization.paymentId,
      })
    ).data;
    const list = all.filter((f) => f.status === 'trialing');

    if (!list.length) {
      for (const unpaid of all.filter((f) => f.status === 'past_due')) {
        if (await this.hasPaidInvoice(unpaid)) {
          continue;
        }
        const open = await this.getRequiredActionFromSubscription(unpaid.id);
        if (open.declined) {
          return { ended: false, declined: true, invoiceUrl: open.invoiceUrl };
        }
        // Not `trialKept`: this trial already ended the old way.
        if (open.requiresAction) {
          return {
            ended: true,
            requiresAction: true,
            clientSecret: open.clientSecret,
            invoiceUrl: open.invoiceUrl,
          };
        }
      }
      return { ended: false };
    }

    if (!list[0].pending_update) {
      await stripe.subscriptions.update(list[0].id, {
        trial_end: 'now',
        // Checked in test mode, 2026-12-09: a declined card leaves the
        // subscription trialing with this change waiting on its invoice, and
        // paying that invoice ends the trial.
        payment_behavior: 'pending_if_incomplete',
        proration_behavior: 'none',
      });
    }

    const payment = await this.getRequiredActionFromSubscription(list[0].id);
    if (payment.declined) {
      return {
        ended: false,
        declined: true,
        trialKept: true,
        invoiceUrl: payment.invoiceUrl,
      };
    }
    if (payment.requiresAction) {
      return {
        ended: true,
        requiresAction: true,
        trialKept: true,
        clientSecret: payment.clientSecret,
        invoiceUrl: payment.invoiceUrl,
      };
    }
    return { ended: true };
  }

  /**
   * Where the payment of a subscription's latest invoice stands, after a
   * change that charged it off-session. Only an open invoice is waiting on
   * anything: `requires_action` is a bank asking the customer to confirm,
   * which Stripe.js can complete in the browser (`handleNextAction` handles
   * nothing else). `requires_payment_method` is a card that was declined, or
   * a check that failed, and `requires_confirmation` a payment nobody
   * confirmed: either way the first payment did not go through, and the open
   * invoice is how to pay it.
   *
   * The client secret goes to the paying customer's own browser, which is
   * what it is for:
   * https://docs.stripe.com/api/payment_intents/object#payment_intent_object-client_secret
   * The hosted invoice is where the open invoice can be paid with another
   * card, as the paywall's pending payment does.
   */
  private async getRequiredActionFromSubscription(subscriptionId: string) {
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    const invoiceId =
      typeof subscription.latest_invoice === 'string'
        ? subscription.latest_invoice
        : subscription.latest_invoice?.id;
    const invoice = invoiceId
      ? await stripe.invoices.retrieve(invoiceId, {
          expand: ['payments.data.payment.payment_intent'],
        })
      : null;
    const paymentIntent = invoice?.payments?.data
      .map((p) => p.payment.payment_intent)
      .find((p): p is Stripe.PaymentIntent => typeof p === 'object' && !!p);

    const nothing = {
      requiresAction: false,
      declined: false,
      clientSecret: null as string | null,
      invoiceUrl: null as string | null,
    };
    if (invoice?.status !== 'open' || !paymentIntent) {
      return nothing;
    }
    const invoiceUrl = invoice.hosted_invoice_url || null;
    if (paymentIntent.status === 'requires_action' && paymentIntent.client_secret) {
      return {
        ...nothing,
        requiresAction: true,
        clientSecret: paymentIntent.client_secret,
        invoiceUrl,
      };
    }
    if (
      paymentIntent.status === 'requires_action' ||
      paymentIntent.status === 'requires_payment_method' ||
      paymentIntent.status === 'requires_confirmation'
    ) {
      return { ...nothing, declined: true, invoiceUrl };
    }
    return nothing;
  }

  /**
   * The discount currently running on a subscription, if any.
   *
   * `applyDiscount` puts the retention coupon on the Stripe subscription and
   * nothing read it back, so somebody who accepted 50% off saw a toast and then
   * a Billing screen that looked exactly as it had a moment earlier. Doc 03
   * calls for "a visible active-discount state on Billing"; this is what the
   * banner is drawn from.
   *
   * Returns null rather than throwing when billing is off or the customer has
   * no subscription — the Billing screen must render either way.
   */
  async getActiveDiscount(customer?: string | null) {
    if (!isBillingEnabled() || !customer) {
      return null;
    }

    try {
      const subscription = (
        await stripe.subscriptions.list({
          customer,
          status: 'all',
          expand: ['data.discounts'],
        })
      ).data.find((f) => f.status === 'active' || f.status === 'trialing');

      const discount = subscription?.discounts?.[0];
      if (!discount || typeof discount === 'string') {
        return null;
      }

      // The coupon hangs off `source` in this API version, and expansion only
      // reaches one level in — so it arrives as an id about as often as an
      // object, and both have to be handled.
      const source = discount.source?.coupon;
      const coupon =
        typeof source === 'string' ? await stripe.coupons.retrieve(source) : source;

      const percentOff = coupon?.percent_off ?? null;
      if (!percentOff) {
        return null;
      }

      return {
        percentOff,
        // Stripe reports the end of a repeating coupon as a timestamp; a
        // `forever` one has none, and the banner says so by leaving it out.
        endsAt: discount.end ? new Date(discount.end * 1000).toISOString() : null,
        months: coupon?.duration_in_months ?? null,
      };
    } catch (err) {
      return null;
    }
  }

  async checkDiscount(organization: Organization) {
    const customer = organization?.paymentId;
    // `getActiveDiscount` has always guarded this; these two never did, and
    // `strictNullChecks` is off so nothing caught it at compile time. An org
    // that never reached checkout has no `paymentId`, and the resulting
    // `subscriptions.list({ customer: null })` threw — a 500 on the Billing
    // screen for the exact population least able to explain it.
    if (!isBillingEnabled() || !customer || !process.env.STRIPE_DISCOUNT_ID) {
      return false;
    }

    // Once per customer. Eligibility only asked "monthly, no discount right
    // now", so after the three months ran out, cancelling again earned another
    // three at half price, as often as anyone liked.
    if (await this._subscriptionService.getCode(`retention:${customer}`)) {
      return false;
    }

    // The env var being non-empty says nothing about the coupon existing.
    // Coupon ids are per-mode, so the id that works in test is absent in live —
    // and without this the offer was shown, the customer accepted it, and the
    // apply threw `resource_missing` into an unguarded controller.
    try {
      const coupon = await stripe.coupons.retrieve(
        process.env.STRIPE_DISCOUNT_ID
      );
      if (!coupon?.valid) {
        return false;
      }
    } catch (err) {
      Logger.warn(
        `[stripe] STRIPE_DISCOUNT_ID ${process.env.STRIPE_DISCOUNT_ID} does not resolve in this mode; retention offer disabled`
      );
      return false;
    }

    // Only for somebody who has paid: the customer's latest charge is over
    // $10, as in Postiz (owner, 2026-12-09). A trial that never paid gets no
    // half price, and neither does a card that only had the $1 trial check.
    const charges = await stripe.charges.list({
      customer,
      limit: 1,
    });
    if (!charges.data.filter((f) => f.amount > 1000).length) {
      return false;
    }

    // Monthly, active or trialing, with no discount on it now.
    const currentUserSubscription = (
      await stripe.subscriptions.list({
        customer,
        status: 'all',
        expand: ['data.discounts'],
      })
    ).data.find((f) => f.status === 'active' || f.status === 'trialing');

    if (!currentUserSubscription) {
      return false;
    }

    if (
      currentUserSubscription.items.data[0]?.price.recurring?.interval ===
        'year' ||
      currentUserSubscription.discounts.length
    ) {
      return false;
    }

    return true;
  }

  async applyDiscount(organization: Organization) {
    const customer = organization?.paymentId;
    const check = await this.checkDiscount(organization);
    if (!check) {
      return false;
    }

    const currentUserSubscription = (
      await stripe.subscriptions.list({
        customer,
        status: 'all',
        expand: ['data.discounts'],
      })
    ).data.find((f) => f.status === 'active' || f.status === 'trialing');

    if (!currentUserSubscription) {
      return false;
    }

    const updated = await stripe.subscriptions.update(
      currentUserSubscription.id,
      {
        discounts: [
          {
            coupon: process.env.STRIPE_DISCOUNT_ID!,
          },
        ],
      }
    );
    await this._subscriptionService.createUsedCode(
      organization.id,
      `retention:${customer}`
    );
    // The offer is on and recorded; a schedule that cannot take it is logged,
    // not reported to the customer as an offer that failed.
    try {
      await this.carryDiscountsIntoSchedule(updated);
    } catch (err) {
      Logger.error(
        `[stripe] retention offer on ${updated.id} not carried into its schedule: ${
          (err as Error)?.message || err
        }`
      );
    }

    return true;
  }

  /**
   * A downgrade waiting for renewal is a schedule whose phases were written
   * with the discounts the subscription had then (`changePlan`). An offer
   * taken after it lasted one month: at the change, Stripe applied the next
   * phase as written, without it, and billed the lower plan in full. The
   * phases running or to come get the subscription's discounts, the same
   * discount objects, so the offer keeps its own end. A yearly phase keeps
   * what it was given (`discountsOnYearly`): the offer is for monthly plans,
   * and on a yearly invoice it would come off the whole year.
   *
   * Only a schedule `changePlan` wrote (its last phase carries our service
   * tag) is rewritten: it sets nothing but what is echoed here, while one
   * made in the Dashboard can hold a trial, invoice items or a coupon of its
   * own that a rewrite would drop.
   */
  private async carryDiscountsIntoSchedule(subscription: Stripe.Subscription) {
    const scheduleId =
      typeof subscription.schedule === 'string'
        ? subscription.schedule
        : subscription.schedule?.id;
    if (!scheduleId) {
      return;
    }
    const schedule = await stripe.subscriptionSchedules.retrieve(scheduleId, {
      expand: ['phases.items.price'],
    });
    if (
      (schedule.status !== 'active' && schedule.status !== 'not_started') ||
      schedule.phases.at(-1)?.metadata?.service !== SUBSCRIPTION_SERVICE_TAG
    ) {
      return;
    }
    const discounts = (subscription.discounts || []).map((discount) => ({
      discount: typeof discount === 'string' ? discount : discount.id,
    }));
    // From the phase running now, as `changePlan` counts it: Stripe's clock,
    // not this server's, which near a renewal can be past the phase's end
    // while Stripe has not moved on yet.
    const from = schedule.current_phase?.start_date ?? 0;
    await stripe.subscriptionSchedules.update(scheduleId, {
      phases: schedule.phases
        .filter((phase) => phase.start_date >= from)
        .map((phase) => ({
          items: phase.items.map((item) => ({
            price: typeof item.price === 'string' ? item.price : item.price.id,
            quantity: item.quantity,
          })),
          start_date: phase.start_date,
          end_date: phase.end_date,
          proration_behavior: phase.proration_behavior,
          ...(phase.automatic_tax
            ? { automatic_tax: { enabled: phase.automatic_tax.enabled } }
            : {}),
          ...(Object.keys(phase.metadata || {}).length
            ? { metadata: phase.metadata! }
            : {}),
          discounts: isYearlyPhase(phase) ? phaseDiscounts(phase) : discounts,
        })),
    });
  }

  async checkSubscription(organizationId: string, subscriptionId: string) {
    const orgValue = await this._subscriptionService.checkSubscription(
      organizationId,
      subscriptionId
    );

    if (orgValue) {
      return 2;
    }

    const getCustomerSubscriptions = await this.getCustomerSubscriptions(
      organizationId
    );
    if (getCustomerSubscriptions.data.length === 0) {
      return 0;
    }

    const subscription =
      getCustomerSubscriptions.data.find(
        (p) => p.metadata.uniqueId === subscriptionId
      ) ||
      // A duplicate made on a second customer (see
      // `cancelDuplicateSubscription`) is not on this organization's.
      (await this.subscriptionOfCheckout(organizationId, subscriptionId));
    if (subscription?.canceled_at) {
      // 3 and 4: stopped because the card already had a free trial elsewhere,
      // or because it is prepaid, not because a payment failed. A card whose
      // bank declined the $1 check is 1, Postiz's "could not validate your
      // payment method, please try again": the trial waits for another card.
      const comment = subscription.cancellation_details?.comment;
      // The customer already had a subscription, and has its plan.
      if (comment === DUPLICATE_SUBSCRIPTION) {
        return 2;
      }
      return comment === TRIAL_CARD_REUSED
        ? 3
        : comment === TRIAL_CARD_PREPAID
        ? 4
        : 1;
    }

    return 0;
  }

  /** This organization's subscription from a checkout, on any customer. */
  private async subscriptionOfCheckout(
    organizationId: string,
    uniqueId: string
  ) {
    // Our own ids are word characters; anything else is not one of ours and
    // must not reach the search query.
    if (!/^[\w-]+$/.test(uniqueId)) {
      return undefined;
    }
    const { data } = await stripe.subscriptions.search({
      query: `metadata['uniqueId']:'${uniqueId}'`,
      limit: 5,
    });
    return data.find((s) => s.metadata?.organizationId === organizationId);
  }

  /**
   * The check above each first checkout reads this app's own Subscription
   * row, which the webhook writes moments after Stripe has the subscription.
   * A second checkout in that gap (a second tab, a double click, a retry)
   * passed it and billed the customer twice, so Stripe is asked as well.
   */
  private async assertNoStripeSubscription(customer?: string | null) {
    if (
      customer?.startsWith('cus_') &&
      (await this.hasEntitlingSubscription(customer))
    ) {
      throw new HttpException(
        'This organization already has an active subscription. Reload Billing to see it.',
        HttpStatus.CONFLICT
      );
    }
  }

  async embedded(
    uniqueId: string,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean,
    client?: CheckoutClient
  ) {
    // First-run checkout only. Without this, an org that already pays could
    // reach it again (direct POST, or a stale render that still thinks the tier
    // is FREE) and Stripe would create a *second* subscription on the same
    // customer, billing both. The Subscription row is unique per organization,
    // so it would only ever show whichever webhook landed last, and cancelling
    // acts on one subscription — leaving the other charging invisibly.
    // Plan changes belong to subscribe(), which updates in place.
    const existingSubscription =
      await this._subscriptionService.getSubscription(organizationId);

    if (existingSubscription) {
      throw new Error('This organization already has an active subscription');
    }

    const org = await this._organizationService.getOrgById(organizationId);
    if (await this.pendingPayment(org!)) {
      throw new HttpException(
        'A payment for your subscription is still open. Pay it from Billing instead of starting a new subscription.',
        HttpStatus.CONFLICT
      );
    }
    await this.assertNoStripeSubscription(org!.paymentId);

    const id = makeId(10);
    const priceData = pricing[body.billing];
    // The paywall loads this on render, so creating the customer here left an
    // empty Stripe customer behind for everyone who only looked at it. Without
    // one, Checkout creates the customer when the subscription is made, and
    // `adoptSubscriptionCustomer` links it through `metadata.organizationId`.
    // Still created now: when the org already has a paymentId (a customer to
    // reuse, or a leftover user id `adoptSubscriptionCustomer` cannot list
    // subscriptions for), for a Dub referral (Dub reads its click id off the
    // customer), and when the login has no real email to give Checkout.
    const user = await this._userService.getUserById(userId);
    const customer =
      org!.paymentId || body.dub || (user?.email ?? '').indexOf('@') === -1
        ? await this.createOrGetCustomer(org!)
        : undefined;
    const allProducts = await stripe.products.list({
      active: true,
      // Stripe defaults to 10 and sorts newest-first. The lifetime checkout
      // mints a fresh Product on every purchase, so after a handful of
      // founding-member sales the four tier products fall off page one, the
      // find below misses, and this creates a duplicate CREATOR/GROWTH/PRO
      // alongside the real one. Same unit_amount, so nobody is overcharged,
      // but the catalog and every report built on it stop making sense.
      limit: 100,
      expand: ['data.prices'],
    });

    const findProduct =
      allProducts.data.find((product) => productIsTier(product, body.billing)) ||
      (await stripe.products.create({
        active: true,
        name: body.billing,
        // Cloud software, business use. Stripe Tax needs this to pick the right
        // treatment per jurisdiction; the generic services code under-collects.
        tax_code: 'txcd_10103001',
      }));

    const pricesList = await stripe.prices.list({
      active: true,
      product: findProduct!.id,
      // Every price is charged in dollars; the account's own default is EUR,
      // so a same-amount price made in the Dashboard must not be picked.
      currency: 'usd',
      // Stripe's default is 10, and the tax-inclusive prices came on top of
      // the ones before them.
      limit: 100,
    });

    const findPrice =
      pricesList.data.find(
        (p) =>
          p?.tax_behavior === PRICE_TAX_BEHAVIOR &&
          p?.recurring?.interval?.toLowerCase() ===
            (body.period === 'MONTHLY' ? 'month' : 'year') &&
          p?.unit_amount ===
            (body.period === 'MONTHLY'
              ? priceData.month_price
              : priceData.year_price) *
              100
      ) ||
      (await stripe.prices.create({
        active: true,
        product: findProduct!.id,
        currency: 'usd',
        nickname: body.billing + ' ' + body.period,
        unit_amount:
          (body.period === 'MONTHLY'
            ? priceData.month_price
            : priceData.year_price) * 100,
        // See `PRICE_TAX_BEHAVIOR`. A price with no tax_behavior makes
        // Checkout fail once automatic tax is enabled.
        tax_behavior: PRICE_TAX_BEHAVIOR,
        recurring: {
          interval: body.period === 'MONTHLY' ? 'month' : 'year',
        },
      }));

    return this.createEmbeddedCheckout(
      uniqueId,
      id,
      customer,
      body,
      findPrice!.id,
      userId,
      allowTrial,
      organizationId,
      client
    );
  }

  async subscribe(
    uniqueId: string,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean,
    client?: CheckoutClient
  ) {
    const id = makeId(10);
    const priceData = pricing[body.billing];
    const org = await this._organizationService.getOrgById(organizationId);
    const customer = await this.createOrGetCustomer(org!);
    const allProducts = await stripe.products.list({
      active: true,
      // Stripe defaults to 10 and sorts newest-first. The lifetime checkout
      // mints a fresh Product on every purchase, so after a handful of
      // founding-member sales the four tier products fall off page one, the
      // find below misses, and this creates a duplicate CREATOR/GROWTH/PRO
      // alongside the real one. Same unit_amount, so nobody is overcharged,
      // but the catalog and every report built on it stop making sense.
      limit: 100,
      expand: ['data.prices'],
    });

    const findProduct =
      allProducts.data.find((product) => productIsTier(product, body.billing)) ||
      (await stripe.products.create({
        active: true,
        name: body.billing,
        // Cloud software, business use. Stripe Tax needs this to pick the right
        // treatment per jurisdiction; the generic services code under-collects.
        tax_code: 'txcd_10103001',
      }));

    const pricesList = await stripe.prices.list({
      active: true,
      product: findProduct!.id,
      // Every price is charged in dollars; the account's own default is EUR,
      // so a same-amount price made in the Dashboard must not be picked.
      currency: 'usd',
      // Stripe's default is 10, and the tax-inclusive prices came on top of
      // the ones before them.
      limit: 100,
    });

    const findPrice =
      pricesList.data.find(
        (p) =>
          p?.tax_behavior === PRICE_TAX_BEHAVIOR &&
          p?.recurring?.interval?.toLowerCase() ===
            (body.period === 'MONTHLY' ? 'month' : 'year') &&
          p?.unit_amount ===
            (body.period === 'MONTHLY'
              ? priceData.month_price
              : priceData.year_price) *
              100
      ) ||
      (await stripe.prices.create({
        active: true,
        product: findProduct!.id,
        currency: 'usd',
        nickname: body.billing + ' ' + body.period,
        unit_amount:
          (body.period === 'MONTHLY'
            ? priceData.month_price
            : priceData.year_price) * 100,
        // See `PRICE_TAX_BEHAVIOR`. A price with no tax_behavior makes
        // Checkout fail once automatic tax is enabled.
        tax_behavior: PRICE_TAX_BEHAVIOR,
        recurring: {
          interval: body.period === 'MONTHLY' ? 'month' : 'year',
        },
      }));

    const getCurrentSubscriptions =
      await this._subscriptionService.getSubscription(organizationId);

    if (!getCurrentSubscriptions) {
      // Same guard as `embedded`: no second subscription next to one that is
      // still retrying an unpaid invoice.
      if (await this.pendingPayment(org!)) {
        throw new HttpException(
          'A payment for your subscription is still open. Pay it from Billing instead of starting a new subscription.',
          HttpStatus.CONFLICT
        );
      }
      await this.assertNoStripeSubscription(customer);
      return this.createCheckoutSession(
        uniqueId,
        id,
        customer,
        body,
        findPrice!.id,
        userId,
        allowTrial,
        organizationId,
        client
      );
    }

    const currentUserSubscription = {
      data: (
        await stripe.subscriptions.list({
          customer,
          status: 'all',
          // The coupons, to tell which discounts a switch to yearly keeps
          // (`discountsOnYearly`).
          expand: ['data.discounts.source.coupon'],
        })
      ).data.filter((f) => f.status === 'active' || f.status === 'trialing'),
    };

    const measured = this.adsMeasured(client);
    const metadata = {
      // Only the fields meant for it (`BODY_METADATA_KEYS`), then the server's.
      // So neither the withdrawal flag an app loaded before the box was
      // removed still sends, nor a credits schedule or price list, nor a blank
      // one to remove them: a plan change keeps the ones the subscription has
      // (see `MONTHLY_CREDITS` and `credit_pricing`).
      ...bodyMetadata(body, measured),
      service: SUBSCRIPTION_SERVICE_TAG,
      userId,
      id,
      // Both webhook handlers read `metadata.uniqueId`. This wrote `id` and
      // `ud` and no `uniqueId`, so the resulting subscription.updated carried
      // `identifier: undefined` — Prisma reads undefined as "leave this column
      // alone", so the row silently kept the previous identifier and
      // `/billing/check/<new id>` could never resolve.
      uniqueId,
      ud: uniqueId,
    };

    // A cancellation lifted for a downgrade at renewal, and the schedule made
    // for it, until the schedule is in place (see the catch at the end).
    let cancelLifted: string | undefined;
    let scheduleMade: string | undefined;
    try {
      const current = currentUserSubscription.data[0];
      const item = current.items.data[0];
      const change = planChangeKind(
        {
          price: item.price,
          tier: this.tierOfListedPrice(item.price, allProducts.data),
        },
        { price: findPrice!, tier: body.billing },
        current.status
      );

      // A pending downgrade scheduled earlier is replaced by whatever is asked
      // now; an upgrade or an in-trial change cannot sit under a schedule.
      const scheduleId =
        typeof current.schedule === 'string'
          ? current.schedule
          : current.schedule?.id;

      // A switch from monthly to yearly keeps only the discounts that never
      // end (`discountsOnYearly`); any other change keeps them all.
      const yearly = switchesToYearly(item.price, findPrice!)
        ? discountsOnYearly(current)
        : undefined;

      // Choosing a plan means keeping one, so a pending cancellation is
      // lifted, but only by a change that goes through. It used to be lifted
      // first for every change, so a customer who had cancelled and then
      // asked for an upgrade the card declined was told it failed, and found
      // the old plan renewing after all.
      const cancelling = current.cancel_at_period_end;
      if (change === 'at_period_end') {
        // A schedule cannot be created from a subscription set to cancel, so
        // here it is lifted first, on its own, and set again by the catch
        // below should the schedule fail.
        if (cancelling) {
          await stripe.subscriptions.update(current.id, {
            cancel_at_period_end: false,
          });
          cancelLifted = current.id;
        }
        // A downgrade, or yearly to monthly: the paid period runs out on the
        // plan that was paid for and the new price starts at renewal. Applied
        // at once it used to leave the unused time as account credit, which a
        // refund of the original charge then paid out a second time.
        const schedule = scheduleId
          ? await stripe.subscriptionSchedules.retrieve(scheduleId)
          : await stripe.subscriptionSchedules.create({
              from_subscription: current.id,
            });
        if (!scheduleId) {
          scheduleMade = schedule.id;
        }
        // A running discount (the retention offer) carries over to both
        // phases, except that a yearly price keeps only the ones that never
        // end: the offer is for monthly plans, and on a yearly invoice it
        // would come off the whole year.
        const discounts = (current.discounts || []).map((discount) => ({
          discount: typeof discount === 'string' ? discount : discount.id,
        }));
        await stripe.subscriptionSchedules.update(schedule.id, {
          end_behavior: 'release',
          phases: [
            {
              items: [{ price: item.price.id, quantity: 1 }],
              start_date:
                schedule.current_phase?.start_date ||
                schedule.phases[0].start_date,
              end_date: item.current_period_end,
              discounts,
            },
            {
              items: [{ price: findPrice!.id, quantity: 1 }],
              proration_behavior: 'none',
              automatic_tax: { enabled: true },
              discounts: yearly ?? discounts,
              // Carried as it is, in case the phase sets the metadata whole.
              metadata: {
                ...metadata,
                ...(current.metadata?.credits_schedule
                  ? { credits_schedule: current.metadata.credits_schedule }
                  : {}),
                ...(current.metadata?.credit_pricing
                  ? { credit_pricing: current.metadata.credit_pricing }
                  : {}),
              },
            },
          ],
        });
        return {
          id,
          scheduledAt: new Date(item.current_period_end * 1000),
        };
      }

      if (scheduleId) {
        await stripe.subscriptionSchedules.release(scheduleId);
      }

      // A subscription started before tax was switched on bills its upgrade
      // invoice without it, and a pending update cannot carry automatic_tax,
      // so it is turned on first and on its own. A customer with no usable
      // tax location makes Stripe refuse it; the upgrade still goes ahead.
      if (change === 'upgrade' && !current.automatic_tax?.enabled) {
        try {
          await stripe.subscriptions.update(current.id, {
            automatic_tax: { enabled: true },
          });
        } catch (err) {
          Logger.warn(
            `[stripe] automatic tax not enabled on ${current.id} before upgrade: ${
              (err as Error)?.message || err
            }`
          );
        }
      }

      // An upgrade is applied only once it is paid. With the default
      // `allow_incomplete` Stripe switched the price even when the upgrade
      // invoice was declined, and the higher tier was granted for the whole
      // retry window. `pending_if_incomplete` keeps the old price until the
      // invoice is paid, and the webhook grants from the price actually billed.
      // Metadata cannot ride on a pending update, so it is written after.
      // A switch to yearly drops the discounts it does not keep in the same
      // update: the year is billed without them, and a declined year leaves
      // the month running with them. Ended first and on their own, as they
      // were, a declined year cost the customer the rest of the retention
      // offer, which put back would start its whole duration again. Stripe
      // holds `discounts` in the pending update until the invoice is paid
      // (checked in test mode, 2026-12-09).
      const updated = await stripe.subscriptions.update(current.id, {
        ...(yearly !== undefined ? { discounts: yearly } : {}),
        ...(change === 'upgrade'
          ? {
              payment_behavior: 'pending_if_incomplete' as const,
              proration_behavior: 'always_invoice' as const,
            }
          : {
              proration_behavior: 'none' as const,
              // A change in a trial applies at once, so it lifts a pending
              // cancellation with it.
              ...(cancelling ? { cancel_at_period_end: false } : {}),
            }),
        items: [{ id: item.id, price: findPrice!.id, quantity: 1 }],
        expand: ['latest_invoice'],
      });

      // Not paid: nothing has changed, a pending cancellation included.
      if (updated.pending_update) {
        const invoice = updated.latest_invoice as Stripe.Invoice | null;
        return {
          portal:
            invoice?.hosted_invoice_url ||
            (await this.createBillingPortalLink(customer)).url,
        };
      }

      // Bookkeeping after the change: the webhook grants from the price, so a
      // failure here must not report a paid upgrade as a failed one. A paid
      // upgrade lifts a pending cancellation here, now that it went through.
      const liftsCancel = change === 'upgrade' && cancelling;
      try {
        await stripe.subscriptions.update(current.id, {
          automatic_tax: { enabled: true },
          ...(liftsCancel ? { cancel_at_period_end: false } : {}),
          metadata,
        });
      } catch (err) {
        Logger.warn(
          `[stripe] plan change on ${current.id} applied, metadata${
            liftsCancel ? ' and the lifted cancellation' : ''
          } not written: ${(err as Error)?.message || err}`
        );
      }

      return { id };
    } catch (err) {
      // A cancellation lifted for a schedule that then failed is set again:
      // the customer who had cancelled is told the change did not go through,
      // and must not find the plan renewing as well. Stripe refuses to change
      // the cancellation of a subscription a schedule manages, so one made on
      // the way, still as it was created, is released first.
      if (cancelLifted) {
        try {
          if (scheduleMade) {
            await stripe.subscriptionSchedules.release(scheduleMade);
          }
          await stripe.subscriptions.update(cancelLifted, {
            cancel_at_period_end: true,
          });
        } catch (restoreErr) {
          Logger.error(
            `[stripe] plan change on ${cancelLifted} failed, and its cancellation could not be set again: it renews unless cancelled. ${
              (restoreErr as Error)?.message || restoreErr
            }`
          );
        }
      }
      const { url } = await this.createBillingPortalLink(customer);
      return {
        portal: url,
      };
    }
  }

  async paymentSucceeded(event: Stripe.InvoicePaymentSucceededEvent) {
    // Before the early return below: a founding fee's invoice has no
    // subscription.
    await this.recordFoundingFeePaid(event.data.object);

    // get subscription from payment
    const subscriptionId =
      event.data.object.parent?.subscription_details?.subscription;
    if (!subscriptionId) {
      return { ok: true };
    }
    const subscription = await this.retrieveSubscription(
      typeof subscriptionId === 'string' ? subscriptionId : subscriptionId.id
    );

    // The period this invoice paid for brings its credits. Read from the live
    // subscription, so a late or repeated delivery lands on the period that is
    // current now and adds nothing twice. Before the tracking below: a failure
    // here answers 500 for Stripe to retry, and the purchase should not be
    // counted twice for it.
    //
    // - The customer is linked first. A first checkout's invoice can arrive
    //   before the subscription event that links it, and finding no
    //   organization then would drop the credits until the next daily pass.
    // - A trial's $0 invoice is skipped: its credits come with the
    //   subscription event, after the trial card checks, so a refused card
    //   never has them.
    // - A plan another provider owns is not this invoice's to grant.
    const customer = event.data.object.customer as string | null;
    if (
      customer &&
      subscription.metadata?.service === SUBSCRIPTION_SERVICE_TAG &&
      subscription.status !== 'trialing'
    ) {
      await this.adoptSubscriptionCustomer(subscription);
    }
    const org =
      customer &&
      subscription.metadata?.service === SUBSCRIPTION_SERVICE_TAG &&
      subscription.status !== 'trialing' &&
      (await this._subscriptionService.isManagedBy(customer, STRIPE_PROVIDER))
        ? await this._organizationService.getOrgByCustomerId(customer)
        : null;
    // The first payment of a subscription that gives way to another grants
    // nothing: its subscription event, which can come before or after this
    // one, cancels it as a duplicate (`cancelDuplicateSubscription`), and the
    // payment is refunded by request.
    if (
      org &&
      (await this.isEntitled(subscription)) &&
      !(
        event.data.object.billing_reason === 'subscription_create' &&
        (await this.subscriptionKeptOver(subscription))
      )
    ) {
      await this.grantPeriodCredits(
        org.id,
        subscription,
        event.data.object.id!
      );
    }

    // The ads pixels' Subscribe, after the credits above. In the background:
    // tracking never holds up or fails this webhook.
    this.trackConversion(event.data.object, subscription).catch(() => {});

    // The first payment of a new subscription makes the unpaid invoices of
    // the cancelled ones obsolete.
    if (
      event.data.object.billing_reason === 'subscription_create' &&
      subscription.metadata?.service === SUBSCRIPTION_SERVICE_TAG
    ) {
      await this.voidUnpaidInvoices(customer);
    }

    await this.resubscribeOnLatePayment(event.data.object, subscription);
    await this.useCardThatPaid(event.data.object, subscription);
    // In the background, as the conversion above: a slow mailing list must
    // not hold the payment's webhook past Stripe's timeout.
    this.joinProductNews(event.data.object, subscription).catch(() => {});

    return { ok: true };
  }

  /**
   * Product news goes to customers, the soft opt-in the sign-up form tells
   * them about, so the person who bought the plan joins the list when one of
   * its charges is paid (`NewsletterService.registerAtSignup` no longer adds
   * a sign-up alone). Joining again changes nothing, an unsubscribe included.
   * Never throws: the payment is recorded either way.
   */
  private async joinProductNews(
    invoice: Stripe.Invoice,
    subscription: Stripe.Subscription
  ) {
    const userId = subscription.metadata?.userId;
    // The total, as `hasPaidInvoice` reads it: one settled from the
    // customer's credit balance paid nothing by card and is still a sale.
    if (
      invoice.total <= 0 ||
      subscription.metadata?.service !== SUBSCRIPTION_SERVICE_TAG ||
      !userId
    ) {
      return;
    }
    try {
      const user = await this._userService.getUserById(userId);
      if (user?.email) {
        await NewsletterService.register(user.email);
      }
    } catch (err) {
      Logger.warn(
        `[stripe] buyer of invoice ${invoice.id} not added to product news: ${
          (err as Error)?.message || err
        }`
      );
    }
  }

  /**
   * A renewal Stripe could not charge ends, after its retries, with the
   * subscription cancelled and the invoice left payable on the hosted invoice
   * page (see `keepCardOfUnpaidInvoices`). Paying it took the money and
   * restored nothing. Now it buys one period on the same plan, from the
   * payment on: a new subscription on the same price, its first renewal one
   * period after the payment, nothing charged now. The `created` event writes
   * the plan back as for any subscription, and the period's credits are
   * granted here, keyed by the paid invoice, since that invoice is what paid
   * for them. The ledger grants a period once, so the daily pass, or the new
   * subscription's own $0 invoice, adds nothing on top.
   *
   * It runs once per payment: only for a fully paid renewal of one of our
   * subscriptions that Stripe ended because its payment failed, paid after
   * it ended, and not when anything else is live or was created since the
   * payment (a retried event finds the one made the first time by its
   * stamp). Every other case after the payment is skipped and logged as an
   * error with a reason, including a subscription someone cancelled (its
   * unpaid invoices are voided, see `voidUnpaidInvoices`) or a dispute
   * ended, an invoice that is not a renewal, and the checkout's own rules:
   * one subscription per organization, one per owner's email, and none over
   * a plan held some other way.
   *
   * A failure to read, or a create Stripe could not complete, throws, so the
   * webhook answers 500 and Stripe retries it: a swallowed error here is a
   * customer who paid and has nothing. A create Stripe refuses as invalid
   * would be refused on every retry, so it is logged as an error for a
   * person instead.
   */
  private async resubscribeOnLatePayment(
    invoice: Stripe.Invoice,
    paidFor: Stripe.Subscription
  ) {
    const paidAt = invoice.status_transitions?.paid_at;
    if (
      !(invoice.amount_paid > 0) ||
      invoice.amount_remaining > 0 ||
      !paidAt ||
      paidFor.metadata?.service !== SUBSCRIPTION_SERVICE_TAG ||
      paidFor.status !== 'canceled'
    ) {
      return;
    }

    // Read again for its discounts, which `paymentSucceeded` did not expand.
    const subscription = await stripe.subscriptions.retrieve(paidFor.id, {
      expand: ['items.data.price.product', 'discounts.source.coupon'],
    });

    // Only a payment made after the subscription ended is a late one: Stripe
    // redelivers the event of an earlier payment when the webhook was down,
    // and `canceled_at` is when a period-end cancel was asked for.
    const endedAt = subscription.ended_at || subscription.canceled_at;
    if (!endedAt || paidAt <= endedAt) {
      return;
    }

    const customer = subscription.customer as string;
    // From here on the customer has paid: every skip leaves them with a
    // payment and nothing for it, so it is an error, for a person to look
    // at and refund by request.
    const skipped = (reason: string) => {
      Logger.error(
        `[stripe] invoice ${invoice.id} of cancelled subscription ${subscription.id} was paid late; not resubscribed (${reason}). The payment was not refunded.`
      );
    };

    // Only what Stripe ended after its retries. A subscription the customer
    // or support cancelled, or a dispute ended, does not come back on its own.
    const why = subscription.cancellation_details?.reason;
    if (why !== 'payment_failed') {
      return skipped(`it ended for ${why || 'an unknown reason'}`);
    }

    // Only a renewal bills one full period at the plan's price; an upgrade's
    // proration or a first invoice does not, and restores nothing. Stripe's
    // end of the subscription voids such an invoice (see
    // `keepCardOfUnpaidInvoices`), so one paid late is one that escaped it.
    if (invoice.billing_reason !== 'subscription_cycle') {
      return skipped('the invoice is not a renewal');
    }

    const others = await stripe.subscriptions.list({
      customer,
      status: 'all',
      limit: 100,
    });
    // A retry of an event that already got this far (see the stamp below):
    // the subscription it made is the one to keep.
    if (
      others.data.some(
        (f) => f.metadata?.[LATE_PAYMENT_INVOICE] === invoice.id
      )
    ) {
      return;
    }
    if (
      others.data.some(
        (f) =>
          f.id !== subscription.id &&
          (f.created >= paidAt ||
            !['canceled', 'incomplete', 'incomplete_expired'].includes(
              f.status
            ))
      )
    ) {
      return skipped('another subscription is live or was created since');
    }

    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (!org || org.deletedAt) {
      return skipped('no organization on this customer');
    }
    // A founding member, a store subscription, a plan an admin granted, or
    // a row the webhooks have not removed: nothing to restore.
    if (
      await this._subscriptionService.getSubscriptionByOrganizationId(org.id)
    ) {
      return skipped('the organization holds a plan');
    }
    // The rule every checkout applies (`assertNoOtherSubscribedAccount`):
    // one subscription per email.
    const team = await this._organizationService.getTeam(org.id);
    for (const { user } of (team?.users || []).filter(
      (u) => u.role === 'SUPERADMIN'
    )) {
      if (
        await this._userService.getUserWithActiveSubscriptionByEmail(
          user.email,
          user.id
        )
      ) {
        return skipped('another account with the owner’s email is subscribed');
      }
    }

    const { billing, period } = this.tierOfSubscription(subscription);
    if (!pricing[billing] || !period) {
      return skipped(`unknown tier ${billing}`);
    }

    // The invoice must bill one period of the subscription's own price: an
    // upgrade after the invoice was issued swaps the item for a dearer one.
    const item = subscription.items.data[0];
    const [line, ...moreLines] = invoice.lines?.data || [];
    const linePrice = line?.pricing?.price_details?.price;
    if (
      !item?.price?.recurring ||
      !line ||
      moreLines.length ||
      (typeof linePrice === 'string' ? linePrice : linePrice?.id) !==
        item.price.id ||
      line.quantity !== item.quantity
    ) {
      return skipped('the invoice does not bill the plan');
    }

    // Only a coupon that never ends goes with it. A repeating one would
    // start its whole duration again on the new subscription (the retention
    // offer, once per customer, would run a second time), and a one-off was
    // used by the paid invoice.
    const discounts = (subscription.discounts || [])
      .map((d) => (typeof d === 'string' ? null : d?.source?.coupon))
      .filter(
        (c): c is Stripe.Coupon =>
          typeof c === 'object' && !!c && c.valid && c.duration === 'forever'
      )
      .map((c) => ({ coupon: c.id }));

    const card = await this.getCardKeptByInvoice(invoice.id!, customer);
    let created: Stripe.Subscription;
    try {
      created = await stripe.subscriptions.create(
        {
          customer,
          ...(card ? { default_payment_method: card } : {}),
          items: [{ price: item.price.id, quantity: item.quantity }],
          ...(discounts.length ? { discounts } : {}),
          ...(subscription.automatic_tax?.enabled
            ? { automatic_tax: { enabled: true } }
            : {}),
          // The price list (`credit_pricing`) and the credits schedule go
          // with it. The pixel keys do not: this continues the checkout's
          // conversion, it is not a new one.
          metadata: {
            ...omit(subscription.metadata, [
              'userId',
              ...AD_METADATA_KEYS,
              'client_ip',
              'client_ua',
            ]),
            [LATE_PAYMENT_INVOICE]: invoice.id!,
          },
          // Stripe refuses an anchor more than one period from its own
          // clock, so the period is counted from Stripe's payment time.
          billing_cycle_anchor: dayjs(paidAt * 1000)
            .add(
              item.price.recurring.interval_count,
              // day, week, month or year: every one is a dayjs unit.
              item.price.recurring.interval as dayjs.ManipulateType
            )
            .unix(),
          proration_behavior: 'none',
          expand: ['items.data.price.product'],
        },
        { idempotencyKey: `resubscribe_${invoice.id}` }
      );
    } catch (err) {
      if (
        (err as Stripe.errors.StripeError)?.type === 'StripeInvalidRequestError'
      ) {
        Logger.error(
          `[stripe] invoice ${invoice.id} of cancelled subscription ${
            subscription.id
          } was paid late, and Stripe refused the new subscription: ${
            (err as Error)?.message || err
          }`
        );
        return;
      }
      throw err;
    }
    Logger.warn(
      `[stripe] invoice ${invoice.id} of cancelled subscription ${
        subscription.id
      } was paid late; resubscribed as ${created.id} (card ${
        card || 'none'
      }, coupons ${discounts.map((d) => d.coupon).join(', ') || 'none'})`
    );

    if (await this.isEntitled(created)) {
      await this.grantPeriodCredits(org.id, created, invoice.id!);
    }
    await this.voidUnpaidInvoices(customer);
  }

  /**
   * The card that paid an invoice, when it is kept on the customer (see
   * `keepCardOfUnpaidInvoices`). Never throws: without it the new
   * subscription renews on the customer's default card.
   */
  private async getCardKeptByInvoice(invoiceId: string, customer: string) {
    try {
      const paid = (await this.getInvoicePaymentIntents(invoiceId)).find(
        (p) => p.status === 'succeeded'
      );
      const card =
        typeof paid?.payment_method === 'string'
          ? paid.payment_method
          : paid?.payment_method?.id;
      if (!card) {
        return undefined;
      }

      const owner = (await stripe.paymentMethods.retrieve(card)).customer;
      return (typeof owner === 'string' ? owner : owner?.id) === customer
        ? card
        : undefined;
    } catch (err) {
      Logger.warn(
        `[stripe] card that paid invoice ${invoiceId} not read: ${
          (err as Error)?.message || err
        }`
      );
      return undefined;
    }
  }

  // The first charge of a subscription is its Subscribe: a trial that turned
  // into a paid plan, or a plan paid upfront. The $0 invoice that starts a
  // trial and the renewals are not counted, and neither is a founding fee's
  // invoice, which bills no subscription.
  private async trackConversion(
    invoice: Stripe.Invoice,
    subscription: Stripe.Subscription
  ) {
    if (!this._trackService.isEnabled()) {
      return;
    }
    try {
      // Invoices of the other services sharing the Stripe account stop here,
      // and so does a subscription its checkout did not stamp with the
      // buyer's yes to ads measurement, before the Stripe call below: every
      // renewal of one made before the answer was kept comes this way.
      if (
        invoice.amount_paid <= 0 ||
        subscription.metadata?.service !== SUBSCRIPTION_SERVICE_TAG ||
        !subscription.metadata?.userId ||
        subscription.metadata?.ads_consent !== '1'
      ) {
        return;
      }

      const paidInvoices = await stripe.invoices.list({
        subscription: subscription.id,
        status: 'paid',
        limit: 100,
      });
      const paidBefore = paidInvoices.data.some(
        (f) =>
          f.id !== invoice.id &&
          f.amount_paid > 0 &&
          (f.created < invoice.created ||
            (f.created === invoice.created && f.id! < invoice.id!))
      );
      if (paidBefore) {
        return;
      }

      await this.trackCheckout(TrackEnum.Subscribe, { invoice, subscription });
    } catch (err: any) {
      Logger.warn(
        `[stripe] pixel conversion for ${invoice.id} not sent: ${err?.message}`
      );
    }
  }

  /**
   * What a conversion is worth to the ads platforms, in one place so the
   * figure can change (net of VAT, say) without touching the events: what was
   * paid, VAT included where it applies, in the currency it was paid in; a
   * trial, which pays nothing yet, at its plan's listed price in dollars.
   */
  private conversionValue(paid: PaidCheckout): {
    value?: number;
    currency?: string;
  } {
    if ('invoice' in paid) {
      return {
        value: paid.invoice.amount_paid / 100,
        currency: paid.invoice.currency,
      };
    }
    if ('session' in paid) {
      return {
        value: (paid.session.amount_total || 0) / 100,
        currency: paid.session.currency || undefined,
      };
    }
    const { billing, period } = this.tierOfSubscription(paid.trial);
    return {
      value:
        pricing[billing]?.[period === 'YEARLY' ? 'year_price' : 'month_price'],
    };
  }

  /**
   * The name and address the buyer gave the checkout: the invoice's copy for
   * a payment, the checkout's own for a credits pack, the customer for a
   * trial (its invoice is the $0 one). `business` is a name given with a tax
   * id, which is the company's, not the person's.
   */
  private async billingDetailsOf(paid: PaidCheckout): Promise<{
    name?: string | null;
    address?: Stripe.Address | null;
    business?: boolean;
  }> {
    if ('invoice' in paid) {
      return {
        name: paid.invoice.customer_name,
        address: paid.invoice.customer_address,
        business: !!paid.invoice.customer_tax_ids?.length,
      };
    }
    if ('session' in paid) {
      const details = paid.session.customer_details;
      return {
        name: details?.name,
        address: details?.address,
        business: !!details?.tax_ids?.length,
      };
    }
    const id =
      typeof paid.trial.customer === 'string'
        ? paid.trial.customer
        : paid.trial.customer?.id;
    const customer = id
      ? await stripe.customers.retrieve(id, { expand: ['tax_ids'] })
      : undefined;
    if (!customer || 'deleted' in customer) {
      return {};
    }
    return {
      name: customer.name,
      address: customer.address,
      business: !!customer.tax_ids?.data?.length,
    };
  }

  /**
   * The organization's name for the ads platforms, unless it is only the one
   * a sign-up without the company form was given (`oauthWorkspaceName`),
   * which says nothing about a company.
   */
  private companyOf(name: string | undefined, email: string) {
    return name && name !== oauthWorkspaceName(email) ? name : undefined;
  }

  /**
   * What an ads pixel event is told from, for each kind of sale: what was
   * sold, the metadata its checkout stamped, an id Stripe repeats on a
   * redelivery (so the platforms keep one copy), when it happened (a pack's
   * is now), and the invoice that paid it.
   */
  private checkoutOf(paid: PaidCheckout) {
    if ('invoice' in paid) {
      return {
        subscription: paid.subscription,
        metadata: paid.subscription.metadata,
        eventId: paid.invoice.id!,
        eventTime: paid.invoice.status_transitions?.paid_at || undefined,
        orderId: paid.invoice.id,
      };
    }
    if ('trial' in paid) {
      return {
        subscription: paid.trial,
        metadata: paid.trial.metadata,
        eventId: paid.trial.id,
        eventTime: paid.trial.created,
        orderId: undefined,
      };
    }
    const invoice = paid.session.invoice;
    return {
      subscription: undefined,
      metadata: paid.session.metadata,
      eventId: paid.session.id,
      eventTime: undefined,
      orderId:
        (typeof invoice === 'string' ? invoice : invoice?.id) ||
        paid.session.id,
    };
  }

  /**
   * An ads pixel event (Meta, X, LinkedIn, TikTok) for the user who checked
   * out, with what the checkout saved on what it sold: the ad click and
   * browser ids, and the address and browser it was made from (`client_ip` /
   * `client_ua`, else the sign-up's). Only for a checkout stamped with the
   * buyer's yes to ads measurement (`ads_consent` '1'): a no, or a checkout
   * made before the answer was kept, sends nothing. The billing name and
   * address go with it, for the platforms to match the buyer by. Never
   * throws: tracking must not affect billing.
   */
  private async trackCheckout(tt: TrackEnum, paid: PaidCheckout) {
    if (!this._trackService.isEnabled()) {
      return;
    }
    const { subscription, eventId, eventTime, orderId, ...checkout } =
      this.checkoutOf(paid);
    const metadata = checkout.metadata || {};
    try {
      if (!metadata.userId || metadata.ads_consent !== '1') {
        return;
      }

      const user = await this._userService.getUserById(metadata.userId);
      if (!user) {
        return;
      }

      const billing = await this.billingDetailsOf(paid);
      const address = billing.address;
      const organizationName = metadata.organizationId
        ? (await this._organizationService.getOrgById(metadata.organizationId))
            ?.name || undefined
        : undefined;
      // The billing name is a person's unless it was given with a tax id,
      // which makes it the company's, or it is the organization's: the name
      // `createOrGetCustomer` gives a new customer, which a checkout that
      // collects none (the embedded one) leaves on the customer and its
      // invoices.
      const isOrganizationName = (value?: string | null) =>
        !!value &&
        !!organizationName &&
        value.trim().toLowerCase() === organizationName.trim().toLowerCase();
      const personName =
        billing.business || isOrganizationName(billing.name)
          ? ''
          : billing.name;
      // A first and a last name from one source: the account's (Settings
      // keeps a full name in `name`), else the billing name when it is a
      // person's. A single word is not split into two.
      const firstAndLast = (value?: string | null) => {
        const words = (value || '').trim().split(/\s+/).filter(Boolean);
        return words.length > 1 ? [words[0], words[words.length - 1]] : [];
      };
      const [firstName, lastName] =
        user.name && user.lastName
          ? [user.name, user.lastName]
          : firstAndLast(user.name).length
          ? firstAndLast(user.name)
          : firstAndLast(personName);

      await this._trackService.track({
        eventId,
        event: tt,
        ip: metadata.client_ip || user.ip || undefined,
        userAgent: metadata.client_ua || user.agent || undefined,
        user,
        ...this.conversionValue(paid),
        eventTime,
        customer: {
          firstName,
          lastName,
          city: address?.city || undefined,
          state: address?.state || undefined,
          postalCode: address?.postal_code || undefined,
          country: address?.country || undefined,
          company:
            (billing.business ? billing.name || undefined : undefined) ||
            this.companyOf(organizationName, user.email),
        },
        subscriptionId: subscription?.id,
        contentId: subscription
          ? this.tierOfSubscription(subscription).billing
          : metadata.pack,
        orderId,
        // the checkout saved the ad click / browser ids (fbc, fbp, twclid,
        // li_fat_id, ttclid, ttp)
        identifiers: metadata,
      });
    } catch (err: any) {
      Logger.warn(
        `[stripe] pixel ${TrackEnum[tt]} for ${eventId} not sent: ${err?.message}`
      );
    }
  }

  /**
   * Tells the customer, three days ahead, when the trial ends and what the
   * first charge will be, with the way to cancel before it. Without it the
   * first word after "Pay $0 today" was the charge itself: a card left without
   * the money for it was declined and the account locked, and a charge
   * someone had forgotten about is how a dispute starts.
   *
   * Stripe also sends this event when a trial is ended at once (Finish trial
   * now), and then there is nothing to warn about. Nor for a trial already
   * cancelled, which will not be charged.
   */
  async trialWillEnd(event: Stripe.CustomerSubscriptionTrialWillEndEvent) {
    // Decided on the subscription as it is now, as the other subscription
    // events are: a redelivery can come after a cancellation, and the event's
    // product is only an id, which would leave the plan to the metadata.
    const subscription = await this.retrieveSubscription(event.data.object.id);
    const customer =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : subscription.customer?.id;
    const endsAt = (subscription.trial_end || 0) * 1000;
    // Stripe sends this three days before the trial ends, and also when "End
    // free trial" asks to end it now and the bank declines (checked in test
    // mode, 2026-12-09): then the trial goes on, still days away from that,
    // and the reminder comes again three days before it ends.
    const sentEarly = endsAt > (event.created + 4 * 24 * 60 * 60) * 1000;
    if (
      !customer ||
      subscription.status !== 'trialing' ||
      subscription.cancel_at_period_end ||
      subscription.cancel_at ||
      subscription.pending_update ||
      sentEarly ||
      endsAt < Date.now() + 60 * 60 * 1000
    ) {
      return { ok: true, notified: false };
    }

    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (!org) {
      return { ok: true, notified: false };
    }

    // What the first invoice will take, with VAT and any coupon. A preview
    // Stripe refuses falls back to the plan's own price, said as such.
    // An inclusive price already holds its VAT (`PRICE_TAX_BEHAVIOR`); one
    // made before adds it on top.
    const taxAdded =
      subscription.items?.data?.[0]?.price?.tax_behavior !== 'inclusive';
    let charge: string | null = null;
    try {
      const preview = await stripe.invoices.createPreview({
        customer,
        subscription: subscription.id,
      });
      // Nothing to charge (a coupon, or the customer's credit balance):
      // nothing to warn about.
      if (preview.amount_due <= 0) {
        return { ok: true, notified: false };
      }
      charge = usd(preview.amount_due);
    } catch (err) {
      const amount = this.planAmountOf(subscription);
      charge =
        amount === null
          ? null
          : `${usd(amount * 100)}${taxAdded ? ' plus any tax' : ''}`;
    }

    const { billing, period } = this.tierOfSubscription(subscription);
    const plan = pricing[billing]?.label || 'PostQueen';
    const billed = period === 'YEARLY' ? 'yearly' : 'monthly';
    // Billing shows the date in the user's own timezone, so the two can be a
    // day apart: the email says which one it is (as the cancel email does).
    const date = `${dayjs.utc(endsAt).format('MMMM D, YYYY')} (UTC)`;
    const lead = charge
      ? `Your trial ends on ${date}. Then your ${plan} plan starts and we charge ${charge} to your card.`
      : `Your trial ends on ${date}. Then your ${plan} plan starts and we charge your card.`;

    await this._notificationService.inAppNotification(
      org.id,
      // No "free" in a subject line: spam filters weigh it.
      `Your PostQueen trial ends on ${dayjs.utc(endsAt).format('MMMM D')}`,
      `${lead} To keep it, there is nothing to do. To stop, cancel from Billing before then and you won't be charged.`,
      'admins',
      false,
      'info',
      '/billing',
      {
        stream: 'notifications',
        category: 'Billing',
        preheader: charge
          ? `Your ${plan} plan starts on ${date}: ${charge}. Cancel before then to pay nothing.`
          : `Your ${plan} plan starts on ${date}. Cancel before then to pay nothing.`,
        tone: 'brand',
        icon: 'card',
        title: 'Your trial ends soon',
        lead,
        blocks: [
          {
            type: 'details',
            rows: [
              ['Plan', `${plan}, billed ${billed}`],
              ['Trial ends', date],
              [
                'First charge',
                charge ||
                  (taxAdded
                    ? 'The plan’s price, plus any tax'
                    : 'The plan’s price'),
              ],
            ],
          },
          {
            type: 'text',
            text: 'To keep your plan, there is nothing to do. To stop, cancel from Billing before the trial ends and you won’t be charged.',
          },
          { type: 'button', link: { label: 'Go to Billing', url: '/billing' } },
          {
            type: 'note',
            text: 'Questions about a charge? Reply to this email.',
          },
        ],
        footer: 'billing',
      }
    );

    return { ok: true, notified: true };
  }

  /**
   * A renewal Stripe could not charge.
   *
   * Nothing handled this before, so the customer's first sign that anything was
   * wrong was the app dropping to the paywall weeks later, when Stripe gave up
   * retrying and cancelled the subscription. Now they are told, and the Billing
   * screen has something to draw (`hasFailedPayment` below).
   *
   * Deliberately does not touch the subscription: Stripe retries a failed
   * invoice on its own schedule and most of them succeed on the second attempt.
   * Cancelling here would take the plan away from somebody whose bank simply
   * asked for a confirmation.
   */
  async paymentFailed(event: Stripe.InvoicePaymentFailedEvent) {
    const invoice = event.data.object;
    const customer = invoice.customer as string;
    if (!customer) {
      return { ok: true };
    }

    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (!org) {
      return { ok: true };
    }

    // Stripe tries a declined charge again on its own, up to eight times over
    // two weeks (Smart Retries), and each failure is an event: a card that
    // stayed declined got this same notice up to eight times. It goes out at
    // the first failure only. `attempt_count` counts Stripe's own retries, so
    // a payment tried by hand on the invoice page leaves it as it was. When
    // Stripe gives up and cancels, `deleteSubscription` says so.
    if ((invoice.attempt_count ?? 1) > 1) {
      return { ok: true };
    }

    // `type` defaults to 'success', and sendEmailsToOrg then skips anyone with
    // `sendSuccessEmails: false` — so a customer who had turned success emails
    // off got no email at all about a failed renewal, and the in-app entry was
    // styled as good news. 'info' is the right class: it is neither, and it is
    // the one type the preference filter always lets through. Losing your
    // subscription because a notice was filed as a success is not a preference
    // anyone expressed.
    //
    // The first charge after a trial is told apart: that account is locked
    // right away (see `updateSubscription`), so "nothing is cancelled yet"
    // would be the wrong thing to say. The invoice carries the subscription's
    // metadata, which tells one made for a late payment (`hasPaidInvoice`).
    const subscriptionDetails = invoice.parent?.subscription_details;
    const subscriptionId = subscriptionDetails?.subscription;
    const firstCharge =
      !!subscriptionId &&
      !(await this.hasPaidInvoice({
        id:
          typeof subscriptionId === 'string'
            ? subscriptionId
            : subscriptionId.id,
        metadata: subscriptionDetails?.metadata ?? {},
      }));

    // A declined upgrade changes nothing: the plan stays as it was until the
    // change is paid (`pending_if_incomplete`), Stripe does not retry it, and
    // the customer was told on the screen where they asked for it. "Nothing is
    // cancelled yet, we'll try again" would describe a renewal. Ending a trial
    // early ("Finish trial") is made the same way, so its decline leaves the
    // trial running, which "PostQueen is paused" would contradict: only one
    // that ended its trial before that (past due, no change waiting) is told.
    if (invoice.billing_reason === 'subscription_update') {
      if (!firstCharge) {
        return { ok: true };
      }
      const live = await this.retrieveSubscription(
        typeof subscriptionId === 'string' ? subscriptionId : subscriptionId!.id
      );
      if (live?.status === 'trialing' && live.pending_update) {
        return { ok: true };
      }
    }

    // A bank that asks the customer to confirm the charge (3-D Secure, what
    // Smart-ID or a bank app answers) has not declined the card, and Stripe
    // does not try it again: only the customer can confirm it, on the invoice
    // Billing opens. "Update your card" and "we'll try again" would both be
    // wrong (checked in test mode, 2026-12-09).
    const confirm = (
      invoice.id ? await this.getInvoicePaymentIntents(invoice.id) : []
    ).some((paymentIntent) => paymentIntent.status === 'requires_action');

    await this._notificationService.inAppNotification(
      org.id,
      confirm
        ? 'Your bank asks you to confirm your PostQueen payment'
        : firstCharge
        ? 'PostQueen is paused until your first payment goes through'
        : 'We couldn’t charge your card',
      confirm
        ? firstCharge
          ? 'Your bank asked you to confirm the first payment for your PostQueen subscription, so PostQueen is paused until it is confirmed. Open Billing to confirm it; your channels and posts are kept.'
          : 'Your bank asked you to confirm the payment for your PostQueen subscription. Open Billing to confirm it; nothing is cancelled yet.'
        : firstCharge
        ? "We couldn't take the first payment for your PostQueen subscription, so PostQueen is paused until it goes through. Update your card from Billing to continue; your channels and posts are kept."
        : "We could not charge your card for PostQueen. Update your payment method from Billing and we'll try again — nothing is cancelled yet.",
      // In the app only. The email is Stripe's: "Send emails when card
      // payments fail" and, for a bank that asks for confirmation, its
      // hosted confirmation link, both on in the Dashboard, as Postiz does
      // (owner, 2026-12-09). Two emails for one decline was one too many,
      // and PostQueen's own sending reputation carries only its own mail.
      false,
      false,
      'info',
      '/billing'
    );

    return { ok: true };
  }

  /**
   * The invoice a PaymentIntent paid, if any. A Charge no longer carries its
   * invoice on this API version, so the link is the invoice payment behind
   * the charge's PaymentIntent.
   */
  private async invoiceIdOfPaymentIntent(paymentIntent: string) {
    const payments = await stripe.invoicePayments.list({
      payment: { type: 'payment_intent', payment_intent: paymentIntent },
      limit: 1,
    });
    const invoiceRef = payments.data[0]?.invoice;
    return typeof invoiceRef === 'string' ? invoiceRef : invoiceRef?.id;
  }

  /**
   * The subscription a charge paid for, found through the invoice it settled,
   * and whether that invoice paid for the period now running.
   */
  private async subscriptionOfCharge(charge: Stripe.Charge) {
    const paymentIntent =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;
    if (!paymentIntent) {
      return null;
    }
    const invoiceId = await this.invoiceIdOfPaymentIntent(paymentIntent);
    if (!invoiceId) {
      return null;
    }
    const invoice = await stripe.invoices.retrieve(invoiceId);
    const ref = invoice.parent?.subscription_details?.subscription;
    const subscriptionId = typeof ref === 'string' ? ref : ref?.id;
    if (!subscriptionId) {
      return null;
    }
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    // The current period's own charge, read from the lines: one that is not a
    // proration and covers exactly the period now running. `billing_reason`
    // cannot tell it: ending a trial early from Billing bills the first period
    // as `subscription_update`, the reason an upgrade's proration has, so that
    // period kept running after a full refund. A proration refunded is
    // goodwill, and a month paid before a switch to yearly (its line ends
    // where the month did) or a past period is not a reason to end the period
    // running now.
    const item = subscription.items?.data?.[0];
    const current =
      !!item?.current_period_start &&
      invoice.lines.data.some(
        (line) =>
          line.parent?.subscription_item_details?.proration === false &&
          line.period?.start === item.current_period_start &&
          line.period?.end === item.current_period_end
      );
    return { subscription, current };
  }

  /**
   * Ends the subscription a charge paid for, at once and without a refund or
   * proration. Used when the money for it is gone (a chargeback, a full refund
   * of the current period): leaving it running would bill again next month and
   * keep the plan on in between.
   */
  private async cancelSubscriptionOfCharge(
    charge: Stripe.Charge,
    onlyCurrentPeriod: boolean
  ) {
    const found = await this.subscriptionOfCharge(charge);
    if (
      !found ||
      found.subscription.status === 'canceled' ||
      (onlyCurrentPeriod && !found.current)
    ) {
      return false;
    }
    await stripe.subscriptions.cancel(found.subscription.id, {
      invoice_now: false,
      prorate: false,
    });
    return true;
  }

  /**
   * Whether a charge paid for the founding-member plan, or `null` when nothing
   * tells. The deferred fee and the retention offer carry `lifetime_charge` on
   * their invoice, and on the PaymentIntent they were charged as before they
   * had one. A checkout paid at once has the founding line on its invoice, or,
   * from before the checkout made one (2026-08-09), only its session: paid
   * once, ours, and with no `kind`, which every credits pack has.
   */
  private async isFoundingCharge(charge: Stripe.Charge) {
    const paymentIntent =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;
    if (!paymentIntent) {
      return null;
    }
    const intent = await stripe.paymentIntents.retrieve(paymentIntent);
    if (intent.metadata?.lifetime_charge === '1') {
      return true;
    }
    const invoiceId = await this.invoiceIdOfPaymentIntent(paymentIntent);
    if (invoiceId) {
      const invoice = await stripe.invoices.retrieve(invoiceId);
      if (
        invoice.metadata?.lifetime_charge === '1' ||
        invoice.lines?.data?.some((line) =>
          line.description?.startsWith(FOUNDING_MEMBER_PRODUCT)
        )
      ) {
        return true;
      }
      // A plan's own invoice: a month or a year paid before the founding plan.
      if (invoice.parent?.subscription_details?.subscription) {
        return false;
      }
    }
    const session = (
      await stripe.checkout.sessions.list({
        payment_intent: paymentIntent,
        limit: 1,
      })
    ).data[0];
    if (!session) {
      return null;
    }
    return (
      session.mode === 'payment' &&
      session.metadata?.service === SUBSCRIPTION_SERVICE_TAG &&
      !session.metadata?.kind
    );
  }

  /**
   * Whether a founding member's plan outlives this refunded or disputed
   * charge. The plan has no Stripe subscription for `hasEntitlingSubscription`
   * to find, so any charge of theirs used to end it: a month paid before they
   * bought the plan took the plan with it. Only the payment for the plan
   * itself ends it now. A charge that cannot be placed leaves the plan as it
   * is and is logged, for a look by hand.
   */
  private async keepsFoundingPlan(
    organizationId: string,
    charge: Stripe.Charge
  ) {
    const local =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );
    if (!local?.isLifetime) {
      return false;
    }
    const founding = await this.isFoundingCharge(charge);
    if (founding === null) {
      Logger.warn(
        `[stripe] charge ${charge.id} could not be matched to a founding purchase, so the founding plan stays`
      );
    }
    return founding !== true;
  }

  /**
   * Whether the organization's plan is one Stripe does not bill: a store plan,
   * or a `manual` one our team set up (`SubscriptionService.addSubscription`).
   * Its `paymentId` can still point at the Stripe customer of an earlier web
   * plan, and a refund or a dispute of one of those old charges used to
   * delete it: the store went on billing for a plan that was gone, and a plan
   * no Stripe flow is meant to touch ended.
   */
  private async keepsPlanOfAnotherProvider(organizationId: string) {
    const local =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );
    return !!local && (local.provider ?? STRIPE_PROVIDER) !== STRIPE_PROVIDER;
  }

  /**
   * A chargeback. The money is already gone and the bank has taken a fee on top,
   * so access goes with it — until now a disputed charge cost the payment, the
   * fee, and continued service.
   *
   * `revokeLocalSubscription` rather than `deleteSubscription` because the
   * latter refuses to touch a founding-member row, and a disputed founding
   * payment is exactly the case that most needs revoking.
   */
  async disputeCreated(event: Stripe.ChargeDisputeCreatedEvent) {
    // A Dispute carries the charge, not the customer, so the charge has to be
    // fetched to find out whose plan this is.
    const dispute = event.data.object;

    // Not every dispute event is a chargeback. Card networks send retrieval
    // requests and fraud warnings through the same event with a `warning_`
    // status and no money withdrawn — revoking on those suspends a customer who
    // is still paying, and tells them their bank disputed a payment that was
    // never disputed.
    if (dispute.status?.startsWith('warning_')) {
      return { ok: true, revoked: false, reason: dispute.status };
    }

    const chargeId =
      typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
    if (!chargeId) {
      return { ok: true };
    }
    const charge = await stripe.charges.retrieve(chargeId);

    // A disputed credits pack takes back the pack, not the plan beside it.
    if (await this.revokeCreditPackOfCharge(charge)) {
      return { ok: true, revoked: false, reason: 'credits pack' };
    }

    const customer = charge?.customer as string | null;
    if (!customer) {
      return { ok: true };
    }

    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (!org) {
      return { ok: true };
    }

    // The subscription the disputed money paid for ends now. It used to keep
    // running, since it was still `active`: the check below read it as a live
    // customer, nothing was revoked, and the next month billed again, ready
    // for the next dispute.
    await this.cancelSubscriptionOfCharge(charge, false);

    // A dispute on an old charge must not cut off someone who is currently
    // paying on another live subscription.
    if (await this.hasEntitlingSubscription(customer)) {
      return { ok: true, revoked: false, reason: 'still subscribed' };
    }

    // Nor one on a payment that did not buy the founding plan they hold.
    if (await this.keepsFoundingPlan(org.id, charge)) {
      return { ok: true, revoked: false, reason: 'founding plan' };
    }

    // Nor a plan Stripe does not bill.
    if (await this.keepsPlanOfAnotherProvider(org.id)) {
      return { ok: true, revoked: false, reason: 'another provider' };
    }

    await this._subscriptionService.revokeLocalSubscription(org.id);
    await this._notificationService.inAppNotification(
      org.id,
      'Your PostQueen plan is suspended',
      'A payment for PostQueen was disputed with your bank, so your plan has been suspended. Contact support if this was not you.',
      'admins',
      false,
      'info',
      '/billing',
      {
        stream: 'notifications',
        category: 'Billing',
        preheader: 'A payment for PostQueen was disputed with your bank.',
        tone: 'danger',
        icon: 'shield-alert',
        title: 'Your plan is suspended',
        lead: 'A payment for PostQueen was disputed with your bank, so your plan has been suspended.',
        blocks: [
          {
            type: 'text',
            text: 'Didn’t dispute it? Reply to this email and we’ll help you sort it out.',
          },
          { type: 'button', link: { label: 'Go to Billing', url: '/billing' } },
        ],
        footer: 'billing',
      }
    );

    return { ok: true, revoked: true };
  }

  /**
   * Only a FULL refund revokes. Partial refunds are a normal part of this
   * system — the founding-member retention offer and prorated credits are both
   * partial — and taking someone's plan away because they were given $5 back
   * would be worse than the gap this closes.
   */
  async chargeRefunded(event: Stripe.ChargeRefundedEvent) {
    const charge = event.data.object;
    const customer = charge.customer as string | null;
    // `charge.refunded` is Stripe's own "fully refunded" flag. Comparing
    // `amount_refunded` against `amount` gets a partially-captured charge wrong:
    // there the total that can be refunded is `amount_captured`, so a full
    // refund of a partial capture would read as partial and never revoke.
    if (!customer || !charge.refunded) {
      return { ok: true, revoked: false };
    }

    // A refunded credits pack takes back what is left of the pack. The plan
    // was paid for separately and stays.
    if (await this.revokeCreditPackOfCharge(charge)) {
      return { ok: true, revoked: false, reason: 'credits pack' };
    }

    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (!org) {
      return { ok: true };
    }

    // A full refund of the current period's charge ends that subscription: the
    // period is no longer paid for. Refunding one past invoice is not a reason
    // to end a running subscription, so only that period's own invoice counts.
    await this.cancelSubscriptionOfCharge(charge, true);

    if (await this.hasEntitlingSubscription(customer)) {
      return { ok: true, revoked: false, reason: 'still subscribed' };
    }

    if (await this.keepsFoundingPlan(org.id, charge)) {
      return { ok: true, revoked: false, reason: 'founding plan' };
    }

    // Nor a plan Stripe does not bill.
    if (await this.keepsPlanOfAnotherProvider(org.id)) {
      return { ok: true, revoked: false, reason: 'another provider' };
    }

    await this._subscriptionService.revokeLocalSubscription(org.id);
    // Told, not just done. A refund that silently takes the plan away reads as
    // a bug to the person it happens to.
    await this._notificationService.inAppNotification(
      org.id,
      'Your PostQueen payment was refunded',
      'Your PostQueen payment was refunded, so the plan it paid for has ended. Subscribe again any time from Billing.',
      // In the app only: Stripe emails the refund receipt ("Refunds" in the
      // Dashboard's customer emails), and a refund is given on request.
      false,
      false,
      'info',
      '/billing'
    );
    return { ok: true, revoked: true };
  }

  /**
   * The sales channel's card for a paid invoice: a plan's first payment, its
   * renewals, a trial converting, an upgrade's proration, and a founding fee
   * charged when its trial ended. A checkout paid at once (a credits pack, a
   * founding fee) is announced from its session instead, so its invoice is
   * skipped here and nothing posts twice. A $0 trial invoice is not a sale.
   *
   * Never throws: the card is a side effect of a payment that already
   * happened, and a failure here must not send the event back for a retry.
   */
  private async announceInvoice(invoice: Stripe.Invoice, livemode: boolean) {
    try {
      const subscriptionRef = invoice.parent?.subscription_details?.subscription;
      const subscriptionId =
        typeof subscriptionRef === 'string' ? subscriptionRef : subscriptionRef?.id;
      const lifetime = invoice.metadata?.lifetime_charge === '1';
      const customer = invoice.customer as string | null;
      if (!invoice.amount_paid || !customer || (!subscriptionId && !lifetime)) {
        return;
      }
      const subscription = subscriptionId
        ? await this.retrieveSubscription(subscriptionId)
        : null;
      if (
        subscription &&
        subscription.metadata?.service !== SUBSCRIPTION_SERVICE_TAG
      ) {
        return;
      }

      const earlier = await this.paidInvoicesBefore(
        customer,
        invoice.id!,
        invoice.created
      );
      let kind: SaleNotification['kind'] = 'lifetime';
      let product =
        invoice.metadata?.lifetime_retention === '1'
          ? 'Founding member (retention offer)'
          : 'Founding member';
      if (subscription) {
        // The price this invoice charged, not the subscription's price now: a
        // plan changed since would rename every earlier payment. On an
        // upgrade's proration that is the new plan's line, the larger one.
        const line = [...(invoice.lines?.data || [])].sort(
          (x, y) => y.amount - x.amount
        )[0];
        const linePrice = line?.pricing?.price_details?.price;
        const price = linePrice
          ? await stripe.prices
              .retrieve(typeof linePrice === 'string' ? linePrice : linePrice.id, {
                expand: ['product'],
              })
              .catch((): undefined => undefined)
          : undefined;
        const { billing, period } = price
          ? this.tierOfPrice(price, subscription.metadata)
          : this.tierOfSubscription(subscription);
        product = `${pricing[billing]?.label || billing} · ${
          period === 'YEARLY' ? 'Yearly' : 'Monthly'
        }`;
        const firstOfSubscription = !earlier.some(
          (i) =>
            this.subscriptionIdOfInvoice(i) === subscription.id
        );
        // The first money a subscription takes is its sale, whatever Stripe
        // calls the invoice: ending a trial early from Billing bills it as
        // `subscription_update`, the same reason an upgrade's proration has.
        kind = firstOfSubscription
          ? subscription.trial_end
            ? 'trial_converted'
            : 'subscription'
          : invoice.billing_reason === 'subscription_update'
          ? 'upgrade'
          : 'renewal';
      }

      const full = await stripe.invoices.retrieve(invoice.id!, {
        expand: ['discounts.source.coupon', 'payments'],
      });
      // An invoice keeps every attempt; the one that paid it is the one with a fee.
      const payment = full.payments?.data?.find((p) => p.status === 'paid')
        ?.payment?.payment_intent;
      const coupon = (full.discounts || [])
        .map((d) => (typeof d === 'string' ? null : d.source?.coupon))
        .find((c): c is Stripe.Coupon => !!c && typeof c !== 'string');

      await this.announceSale(customer, {
        kind,
        product,
        amount: invoice.amount_paid,
        currency: invoice.currency,
        tax: (invoice.total_taxes || []).reduce((sum, t) => sum + t.amount, 0),
        taxIncluded: (invoice.total_taxes || []).some(
          (t) => t.amount > 0 && t.tax_behavior === 'inclusive'
        ),
        discount: (invoice.total_discount_amounts || []).reduce(
          (sum, d) => sum + d.amount,
          0
        ),
        discountName: coupon?.name || null,
        fee: await this.feeOfPayment(
          typeof payment === 'string' ? payment : payment?.id,
          invoice.currency
        ),
        business: !!invoice.customer_tax_ids?.length,
        country: invoice.customer_address?.country,
        paymentNumber: earlier.length + 1,
        test: !livemode,
      }, subscription);
    } catch (err) {
      Logger.warn(
        `[sales] no card for invoice ${invoice.id}: ${(err as Error)?.message || err}`
      );
    }
  }

  /** The same for a checkout paid at once: a credits pack or a founding fee. */
  private async announceCheckout(
    session: Stripe.Checkout.Session,
    kind: 'credits' | 'lifetime',
    livemode: boolean
  ) {
    try {
      const customer =
        typeof session.customer === 'string'
          ? session.customer
          : session.customer?.id;
      if (!customer || !session.amount_total) {
        return;
      }
      const invoiceId =
        typeof session.invoice === 'string' ? session.invoice : session.invoice?.id;
      const paymentIntent =
        typeof session.payment_intent === 'string'
          ? session.payment_intent
          : session.payment_intent?.id;
      const earlier = await this.paidInvoicesBefore(
        customer,
        invoiceId || '',
        session.created
      );
      await this.announceSale(customer, {
        kind,
        product:
          kind === 'credits'
            ? `${Number(session.metadata?.credits || 0).toLocaleString('en-US')} credits`
            : 'Founding member',
        amount: session.amount_total,
        currency: session.currency || 'usd',
        tax: session.total_details?.amount_tax || 0,
        // A session says no tax behaviour; tax inside the price is tax the
        // total does not add to the subtotal.
        taxIncluded:
          !!session.total_details?.amount_tax &&
          session.amount_total ===
            (session.amount_subtotal || 0) -
              (session.total_details?.amount_discount || 0),
        discount: session.total_details?.amount_discount || 0,
        fee: await this.feeOfPayment(paymentIntent, session.currency || 'usd'),
        business: !!session.customer_details?.tax_ids?.length,
        country: session.customer_details?.address?.country,
        paymentNumber: earlier.length + 1,
        test: !livemode,
      });
    } catch (err) {
      Logger.warn(
        `[sales] no card for checkout ${session.id}: ${(err as Error)?.message || err}`
      );
    }
  }

  /** Money going back: any refund, partial ones included. */
  private async announceRefund(
    charge: Stripe.Charge,
    refundedBefore: number,
    livemode: boolean
  ) {
    try {
      const customer = charge.customer as string | null;
      const amount = charge.amount_refunded - refundedBefore;
      if (!customer || amount <= 0) {
        return;
      }
      await this.announceSale(customer, {
        kind: 'refund',
        product: await this.productOfCharge(charge),
        amount,
        currency: charge.currency,
        reason: charge.refunded
          ? refundedBefore
            ? 'Rest of the payment refunded'
            : 'Fully refunded'
          : 'Partly refunded',
        country: charge.billing_details?.address?.country,
        test: !livemode,
      });
    } catch (err) {
      Logger.warn(
        `[sales] no card for refund on ${charge.id}: ${(err as Error)?.message || err}`
      );
    }
  }

  /** A chargeback. Early fraud warnings move no money and are left out. */
  private async announceDispute(dispute: Stripe.Dispute, livemode: boolean) {
    try {
      if (dispute.status?.startsWith('warning_')) {
        return;
      }
      const chargeId =
        typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
      if (!chargeId) {
        return;
      }
      const charge = await stripe.charges.retrieve(chargeId);
      const customer = charge.customer as string | null;
      if (!customer) {
        return;
      }
      await this.announceSale(customer, {
        kind: 'dispute',
        product: await this.productOfCharge(charge),
        amount: dispute.amount,
        currency: dispute.currency,
        reason: dispute.reason?.replace(/_/g, ' '),
        country: charge.billing_details?.address?.country,
        test: !livemode,
      });
    } catch (err) {
      Logger.warn(
        `[sales] no card for dispute ${dispute.id}: ${(err as Error)?.message || err}`
      );
    }
  }

  /** What a refunded or disputed charge had paid for, in the card's words. */
  private async productOfCharge(charge: Stripe.Charge) {
    try {
      const paymentIntent =
        typeof charge.payment_intent === 'string'
          ? charge.payment_intent
          : charge.payment_intent?.id;
      if (paymentIntent) {
        const intent = await stripe.paymentIntents.retrieve(paymentIntent);
        if (intent.metadata?.kind === 'credit_pack') {
          return `${Number(intent.metadata.credits || 0).toLocaleString('en-US')} credits`;
        }
      }
      const found = await this.subscriptionOfCharge(charge);
      if (found) {
        const { billing, period } = this.tierOfSubscription(
          await this.retrieveSubscription(found.subscription.id)
        );
        return `${pricing[billing]?.label || billing} · ${
          period === 'YEARLY' ? 'Yearly' : 'Monthly'
        }`;
      }
    } catch (err) {}
    return charge.description || 'a payment';
  }

  /**
   * Adds what every card shares and posts it: the affiliate click on the
   * customer and the attribution the checkout stored on the subscription. A
   * sale with no subscription of its own reads the customer's latest one. The
   * organization is looked up only to scope the card to this app, since the
   * webhook takes untagged events; its name never goes on the card.
   */
  private async announceSale(
    customer: string,
    sale: SaleNotification,
    subscription?: Stripe.Subscription | null
  ) {
    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (!org) {
      return;
    }
    const metadata =
      subscription?.metadata ||
      (
        await stripe.subscriptions
          .list({ customer, status: 'all', limit: 1 })
          .catch((): null => null)
      )?.data?.[0]?.metadata ||
      {};
    const stripeCustomer = await stripe.customers
      .retrieve(customer)
      .catch((): null => null);
    await this._salesNotificationService.announce({
      ...sale,
      attribution: this.attributionOf(metadata),
      affiliate:
        !!stripeCustomer &&
        !('deleted' in stripeCustomer && stripeCustomer.deleted) &&
        !!(stripeCustomer as Stripe.Customer).metadata?.dubClickId,
    });
  }

  /** Written at checkout from the buyer's first visit; see `BillingSubscribeDto`. */
  private attributionOf(metadata: Stripe.Metadata): SaleAttribution | null {
    const attribution = {
      source: metadata.utm || null,
      medium: metadata.utm_medium || null,
      campaign: metadata.utm_campaign || null,
      content: metadata.utm_content || null,
      term: metadata.utm_term || null,
      referrer: metadata.referrer || null,
      landing: metadata.landing || null,
    };
    return Object.values(attribution).some(Boolean) ? attribution : null;
  }

  private subscriptionIdOfInvoice(invoice: Stripe.Invoice) {
    const ref = invoice.parent?.subscription_details?.subscription;
    return typeof ref === 'string' ? ref : ref?.id;
  }

  /** The customer's paid invoices that moved money before this one. */
  private async paidInvoicesBefore(
    customer: string,
    invoiceId: string,
    before: number
  ) {
    const { data } = await stripe.invoices.list({
      customer,
      status: 'paid',
      limit: 100,
    });
    return data.filter(
      (i) => i.id !== invoiceId && i.amount_paid > 0 && i.created <= before
    );
  }

  /**
   * Stripe's fee on a payment, in the payment's currency. The balance
   * transaction is in the account's currency (EUR) while every price here is
   * USD, so it is converted back with the rate Stripe used. null when it
   * cannot be read yet, and the card then says the fee is still to come.
   */
  private async feeOfPayment(paymentIntent: string | undefined, currency: string) {
    if (!paymentIntent) {
      return null;
    }
    try {
      const intent = await stripe.paymentIntents.retrieve(paymentIntent, {
        expand: ['latest_charge.balance_transaction'],
      });
      const transaction = (intent.latest_charge as Stripe.Charge | null)
        ?.balance_transaction;
      if (!transaction || typeof transaction === 'string') {
        return null;
      }
      return transaction.currency === currency.toLowerCase()
        ? transaction.fee
        : Math.round(transaction.fee / (transaction.exchange_rate || 1));
    } catch (err) {
      return null;
    }
  }

  /**
   * Whether the most recent invoice on this customer failed to be paid.
   *
   * Read from Stripe rather than stored, for the same reason the active
   * discount is: the fact lives there, and a copy here is a copy that goes
   * stale the moment Stripe's own retry succeeds.
   */
  async hasFailedPayment(customer?: string | null) {
    if (!isBillingEnabled() || !customer) {
      return false;
    }

    try {
      const invoices = await stripe.invoices.list({ customer, limit: 1 });
      const latest = invoices.data[0];
      return latest?.status === 'open' && (latest?.attempt_count ?? 0) > 0;
    } catch (err) {
      return false;
    }
  }

  /**
   * Releases a $1 trial card check still held (`trialCardHoldDeclined`):
   * one whose answer was lost on the way back, a timeout after Stripe had
   * placed it, or whose release failed. Nothing is ever captured, but the
   * bank would show the $1 on the card for up to a week, and the trial
   * notice says it is released at once. A check younger than ten minutes may
   * still be on its way to its own release and is left to it.
   */
  async releaseTrialCardHolds() {
    const before = Math.floor(Date.now() / 1000) - 10 * 60;
    let released = 0;
    try {
      for await (const intent of stripe.paymentIntents.list({
        // Past the week a bank keeps an uncaptured hold.
        created: { gte: before - 8 * 24 * 60 * 60, lte: before },
        limit: 100,
      })) {
        if (
          intent.status !== 'requires_capture' ||
          intent.capture_method !== 'manual' ||
          intent.amount !== 100 ||
          !intent.metadata?.trial_card_check
        ) {
          continue;
        }
        try {
          await stripe.paymentIntents.cancel(intent.id);
          released++;
        } catch (err) {
          // Released meanwhile by its own event; any other failure waits for
          // the next night, and the rest go on.
          if (
            (err as Stripe.errors.StripeError)?.code !==
            'payment_intent_unexpected_state'
          ) {
            Logger.warn(
              `[stripe] trial card check ${intent.id} not released: ${
                (err as Error)?.message || err
              }`
            );
          }
        }
      }
    } catch (err) {
      Logger.warn(
        `[stripe] trial card checks not released: ${
          (err as Error)?.message || err
        }`
      );
    }
    if (released) {
      Logger.warn(`[stripe] released ${released} trial card check(s) left held`);
    }
    return released;
  }

  /**
   * Revokes every local Stripe plan Stripe no longer backs.
   *
   * Webhooks are the only thing that write plans, and a webhook can be lost:
   * Stripe gives up after three days of failures, and an event handled out of
   * order used to leave a paid row behind a cancelled subscription. Nothing
   * looked again, so that access was permanent. Run nightly by
   * `billingReconcileWorkflowV1`; the same revoke as a `deleted` event.
   *
   * Only a customer Stripe has sold a subscription to is judged: a plan an
   * admin granted (`/add-subscription`) has no Stripe subscription behind it
   * at all, and must not be taken away here. One granted now is a `manual`
   * row and is not listed; one granted before is a `stripe` row on an
   * organization whose `paymentId` is the admin's user id, not a customer.
   * One customer failing to load does not stop the rest.
   */
  async reconcileSubscriptions() {
    const result = { checked: 0, revoked: 0, failed: 0 };
    if (!isBillingEnabled()) {
      return result;
    }
    // Rides the nightly pass rather than a workflow of its own.
    await this.releaseTrialCardHolds();
    for (const row of await this._subscriptionService.getStripeSubscriptionCustomers()) {
      const customer = row.organization?.paymentId;
      if (!customer?.startsWith('cus_')) {
        continue;
      }
      try {
        const subscriptions = await stripe.subscriptions.list({
          customer,
          status: 'all',
          limit: 100,
        });
        if (!subscriptions.data.length) {
          continue;
        }
        result.checked++;
        if (await this.hasEntitlingSubscription(customer)) {
          continue;
        }
        await this._subscriptionService.deleteSubscription(
          customer,
          STRIPE_PROVIDER
        );
        result.revoked++;
        Logger.warn(
          `[stripe] reconcile revoked ${row.organizationId}: no entitling subscription on ${customer}`
        );
      } catch (err) {
        result.failed++;
        Logger.warn(
          `[stripe] reconcile could not check ${row.organizationId}: ${
            (err as Error)?.message || err
          }`
        );
      }
    }
    return result;
  }

  /**
   * Plan credits no Stripe event brings (see `PaymentService.grantScheduledCredits`).
   *
   * - A plan no invoice renews (a founding member, an admin grant) gets its
   *   month here; see `grantScheduledPlanCredits`.
   * - A sold plan gets its credits from the paid invoice. This only steps in
   *   when an organization has none in force: a plan that was already running
   *   when credits started, or an invoice whose webhook was lost. The grant is
   *   keyed by the period rather than by an invoice, because the latest
   *   invoice can be an upgrade not paid yet, and its own grant must still be
   *   able to happen once it is.
   * - A yearly plan whose credits come a month at a time gets every month
   *   after the first here, the day it starts: no invoice brings those.
   */
  override async grantMissingPlanCredits(target: CreditGrantTarget) {
    const customer = target.organization.paymentId;
    if (target.isLifetime || !customer?.startsWith('cus_')) {
      return this._subscriptionService.grantScheduledPlanCredits(target);
    }
    // Nothing is due while the period, or the month, last granted is running.
    if (
      await this._subscriptionService.hasRunningPlanPeriod(
        target.organizationId
      )
    ) {
      return false;
    }

    // Active or trialing only. A `past_due` period is not paid for yet, and
    // its credits come with the invoice once it is.
    const all = await stripe.subscriptions.list({
      customer,
      status: 'all',
      limit: 100,
    });
    const live = all.data.find(
      (subscription) =>
        subscription.metadata?.service === SUBSCRIPTION_SERVICE_TAG &&
        ['active', 'trialing'].includes(subscription.status)
    );
    if (!live) {
      // A Stripe customer with a plan an admin granted and nothing sold.
      return all.data.length
        ? false
        : this._subscriptionService.grantScheduledPlanCredits(target);
    }

    const subscription = await this.retrieveSubscription(live.id);
    // A new period's credits come with the invoice that pays for it, and the
    // last period's grace days are left for that invoice to land. Only a later
    // month of a year already paid for is granted the day it starts.
    const month = this.creditMonth(subscription);
    if (
      (!month ||
        month.start.getTime() ===
          subscription.items.data[0]?.current_period_start * 1000) &&
      (await this._subscriptionService.hasCurrentPlanCredits(
        target.organizationId
      ))
    ) {
      return false;
    }
    return this.grantPeriodCredits(target.organizationId, subscription);
  }

  /**
   * The open invoice of a subscription that has not been paid for, if any.
   *
   * Stripe keeps a `past_due` subscription retrying after the account is
   * locked (see `updateSubscription`), so this is what the paywall offers in
   * place of a new checkout: a second subscription opened next to the one still
   * retrying would bill twice the moment either payment lands.
   */
  async pendingPayment(organization: Organization) {
    const customer = organization?.paymentId;
    if (!isBillingEnabled() || !customer?.startsWith('cus_')) {
      return null;
    }

    const subscriptions = await stripe.subscriptions.list({
      customer,
      status: 'all',
      limit: 20,
      expand: ['data.latest_invoice'],
    });
    for (const subscription of subscriptions.data) {
      // Not `incomplete`: that is a checkout still waiting on an async payment
      // method, not a payment that failed.
      if (!['past_due', 'unpaid'].includes(subscription.status)) {
        continue;
      }
      const invoice = subscription.latest_invoice as Stripe.Invoice | null;
      if (invoice?.status === 'open' && invoice.hosted_invoice_url) {
        return {
          hostedInvoiceUrl: invoice.hosted_invoice_url,
          amountDue: invoice.amount_due,
          currency: invoice.currency,
        };
      }
    }
    return null;
  }

  async getCharges(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      return [];
    }

    const charges = await stripe.charges.list({
      customer: org.paymentId,
      limit: 100,
    });

    const chargeList = charges.data
      .filter((f) => f.status === 'succeeded')
      .map((charge) => ({
        id: charge.id,
        amount: charge.amount,
        currency: charge.currency,
        created: charge.created,
        status: charge.status,
        refunded: charge.refunded,
        amount_refunded: charge.amount_refunded,
        disputed: charge.disputed,
        description: charge.description,
        receipt_url: charge.receipt_url || null,
        invoice: (charge as any).invoice || null,
      }));

    const invoiceIds = chargeList
      .map((c) => c.invoice)
      .filter((id): id is string => !!id && typeof id === 'string');

    const invoicePdfMap: Record<string, string> = {};
    for (const invoiceId of invoiceIds) {
      try {
        const inv = await stripe.invoices.retrieve(invoiceId);
        if (inv.invoice_pdf) {
          invoicePdfMap[invoiceId] = inv.invoice_pdf;
        }
      } catch {
        // ignore if invoice can't be fetched
      }
    }

    // `charge.disputed` stays true after a dispute is won, so the dispute's
    // own status decides. One that cannot be read counts as open.
    const disputedMap: Record<string, boolean> = {};
    for (const charge of chargeList.filter((f) => f.disputed)) {
      try {
        disputedMap[charge.id] = await this.hasUnresolvedDispute(charge.id);
      } catch {
        disputedMap[charge.id] = true;
      }
    }

    return chargeList.map((charge) => ({
      ...charge,
      disputed: !!disputedMap[charge.id],
      invoice_pdf:
        charge.invoice && invoicePdfMap[charge.invoice as string]
          ? invoicePdfMap[charge.invoice as string]
          : null,
    }));
  }

  /** Whether a charge has a dispute that is not won, closed or prevented. */
  private async hasUnresolvedDispute(chargeId: string) {
    const disputes = await stripe.disputes.list({ charge: chargeId });
    // `prevented` took no money either.
    return disputes.data.some(
      (f) => !['won', 'warning_closed', 'prevented'].includes(f.status)
    );
  }

  /**
   * Refunds the given charges in full. What failed comes back with the first
   * reason, for the admin screen to show: a refund Stripe refused used to
   * just reload the list.
   */
  async refundCharges(organizationId: string, chargeIds: string[]) {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      throw new Error('No payment customer found for this organization');
    }

    const refunded: string[] = [];
    const failed: string[] = [];
    let reason: string | undefined;

    for (const chargeId of chargeIds) {
      try {
        // The ids come from the request, so each one is checked to be a
        // payment of this organization's own customer before any money moves.
        const charge = await stripe.charges.retrieve(chargeId);
        const customer =
          typeof charge.customer === 'string'
            ? charge.customer
            : charge.customer?.id;
        if (customer !== org.paymentId) {
          Logger.warn(
            `[stripe] refund of charge ${chargeId} refused: it is not this organization's`
          );
          failed.push(chargeId);
          continue;
        }
        // The bank holds that money now; a refund on top would pay it twice.
        if (charge.disputed && (await this.hasUnresolvedDispute(chargeId))) {
          failed.push(chargeId);
          reason =
            reason ||
            `Charge ${chargeId} was disputed and thus cannot be refunded`;
          continue;
        }
        await stripe.refunds.create({ charge: chargeId });
        refunded.push(chargeId);
      } catch (err) {
        Logger.warn(
          `[stripe] refund of charge ${chargeId} for organization ${organizationId} failed: ${
            (err as Error)?.message || err
          }`
        );
        failed.push(chargeId);
        reason = reason || (err as Error)?.message;
      }
    }

    return { refunded, failed, ...(reason ? { reason } : {}) };
  }

  async cancelSubscription(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      throw new Error('No payment customer found for this organization');
    }

    const customer = org.paymentId;

    // `incomplete` too, as before: an admin stopping everything includes a
    // checkout still waiting on its first payment.
    const subscriptions = await this.billableSubscriptions(customer, true);

    if (!subscriptions.length) {
      throw new Error('No active subscription found');
    }

    for (const subscription of subscriptions) {
      await stripe.subscriptions.cancel(subscription.id);
    }
    await this.voidUnpaidInvoices(customer);
    await this._subscriptionService.deleteSubscription(
      customer,
      STRIPE_PROVIDER
    );

    return { cancelled: true };
  }

  private mapSubscriptionDiscounts(subscription?: Stripe.Subscription) {
    return (subscription?.discounts || [])
      .filter(
        (discount): discount is Stripe.Discount => typeof discount !== 'string'
      )
      .map((discount) => {
        const coupon =
          typeof discount.source?.coupon === 'string'
            ? null
            : discount.source?.coupon;
        return {
          type: coupon?.percent_off ? 'percentage' : 'amount',
          value: coupon?.percent_off || (coupon?.amount_off || 0) / 100,
          duration: coupon?.duration || 'once',
          durationInMonths: coupon?.duration_in_months || null,
          remainingMonths: discount.end
            ? Math.max(
                0,
                Math.ceil(
                  (discount.end - Date.now() / 1000) / (30 * 24 * 60 * 60)
                )
              )
            : null,
        };
      });
  }

  private async getActiveStripeSubscription(paymentId?: string | null) {
    if (!paymentId || !paymentId.startsWith('cus_')) {
      return undefined;
    }

    return (
      await stripe.subscriptions.list({
        customer: paymentId,
        status: 'all',
        expand: ['data.discounts.source.coupon'],
      })
    ).data.find((f) => f.status === 'active' || f.status === 'trialing');
  }

  async getCouponInfo(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );

    const stripeSubscription = await this.getActiveStripeSubscription(
      org?.paymentId
    );

    const coupons = this.mapSubscriptionDiscounts(stripeSubscription);
    const priceData = subscription
      ? pricing[subscription.subscriptionTier]
      : undefined;
    // The ceiling for an amount-off coupon, which only a monthly plan takes:
    // what Stripe charges it, like `planPrice` below.
    const monthlyPrice =
      (subscription?.period === 'MONTHLY'
        ? this.planAmountOf(stripeSubscription)
        : null) ??
      (priceData?.month_price || 0);

    let nextPayment: number | null = null;
    if (stripeSubscription) {
      try {
        const preview = await stripe.invoices.createPreview({
          customer: org!.paymentId!,
          subscription: stripeSubscription.id,
        });
        nextPayment = preview.total / 100;
      } catch (err) {
        /* no upcoming invoice */
      }
    }

    return {
      tier: subscription?.subscriptionTier || null,
      period: subscription?.period || null,
      isLifetime: !!subscription?.isLifetime,
      monthlyPrice,
      // Stripe's price for the subscription when there is one, the catalog's
      // otherwise (a manual grant): see `planAmountOf`.
      planPrice:
        this.planAmountOf(stripeSubscription) ??
        (subscription?.period === 'YEARLY'
          ? priceData?.year_price || 0
          : monthlyPrice),
      nextPayment,
      coupons,
      supported:
        !!subscription &&
        !!stripeSubscription &&
        subscription.period === 'MONTHLY' &&
        !subscription.isLifetime &&
        !coupons.length,
    };
  }

  async applyCoupon(
    organizationId: string,
    body: { type: string; value: number; months: number }
  ) {
    const info = await this.getCouponInfo(organizationId);
    if (!info.supported) {
      return {
        applied: false,
        reason: 'Applying a coupon is not supported for this user',
      };
    }

    if (
      body.type === 'percentage'
        ? body.value < 1 || body.value > 100
        : body.value < 1 || body.value > info.monthlyPrice
    ) {
      return { applied: false, reason: 'Invalid coupon value' };
    }

    const org = await this._organizationService.getOrgById(organizationId);
    const stripeSubscription = await this.getActiveStripeSubscription(
      org?.paymentId
    );

    if (!stripeSubscription) {
      return {
        applied: false,
        reason: 'No active subscription found for this customer',
      };
    }

    const coupon = await stripe.coupons.create({
      name: `Admin coupon for ${org!.name}`,
      ...(body.type === 'percentage'
        ? { percent_off: body.value }
        : { amount_off: Math.round(body.value * 100), currency: 'usd' }),
      ...(body.months === 1
        ? { duration: 'once' }
        : { duration: 'repeating', duration_in_months: body.months }),
      // Was the literal 'gitroom' — the last one in the repo, and a violation
      // of the invariant documented on the constant itself. Nothing read it, so
      // nothing broke, but it hid every admin-issued coupon from any report
      // filtered on this tag.
      metadata: { service: SUBSCRIPTION_SERVICE_TAG, organizationId },
    });

    await stripe.subscriptions.update(stripeSubscription.id, {
      discounts: [
        {
          coupon: coupon.id,
        },
      ],
    });

    return { applied: true };
  }

  async cancelCoupon(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    const stripeSubscription = await this.getActiveStripeSubscription(
      org?.paymentId
    );

    if (!stripeSubscription) {
      return {
        cancelled: false,
        reason: 'No active subscription found for this customer',
      };
    }

    if (!stripeSubscription.discounts.length) {
      return {
        cancelled: false,
        reason: 'No coupon is applied to this subscription',
      };
    }

    await stripe.subscriptions.deleteDiscount(stripeSubscription.id);

    return { cancelled: true };
  }

  /**
   * Freeze the founding fee this customer was quoted. Keep an existing
   * `lifetime_quoted_cents` so a later `LIFETIME_PRICE` change cannot raise an
   * in-flight deferred charge. New checkouts freeze `LIFETIME_PRICE * 100`.
   * Deferred setups that already owe the fee but have no snapshot freeze at
   * `PREVIOUS_LIFETIME_PRICE` — the amount they were shown.
   */
  private async snapshotLifetimeQuotedCents(
    customerId: string,
    opts: { alreadyQuoted?: boolean } = {}
  ): Promise<number> {
    const customer = await stripe.customers.retrieve(customerId);
    if ((customer as { deleted?: boolean }).deleted) {
      return opts.alreadyQuoted
        ? foundingChargeCents()
        : lifetimeCheckoutQuotedCents();
    }
    const live = customer as Stripe.Customer;
    let quotedCents: number;
    if (live.metadata?.lifetime_quoted_cents) {
      quotedCents = lifetimeCheckoutQuotedCents(
        live.metadata.lifetime_quoted_cents
      );
    } else if (opts.alreadyQuoted) {
      quotedCents = foundingChargeCents();
    } else {
      quotedCents = lifetimeCheckoutQuotedCents();
    }
    if (live.metadata?.lifetime_quoted_cents !== String(quotedCents)) {
      await stripe.customers.update(customerId, {
        metadata: { lifetime_quoted_cents: String(quotedCents) },
      });
    }
    return quotedCents;
  }

  /**
   * A founding-member checkout session.
   *
   * When the org is trial-eligible (`allowTrial`), use `mode: 'setup'` so we
   * collect a card without charging today — `$0 due today` on the paywall must
   * match money. The founding fee is captured later via
   * `captureFoundingLifetimeIfDue` (finish-trial or trial window closed).
   *
   * When not trial-eligible, keep `mode: 'payment'` and charge `LIFETIME_PRICE`
   * immediately (lapsed / returning purchasers).
   *
   * Session metadata carries `service` (webhook filter) and `organizationId`.
   * Deferred sessions also set `lifetime_deferred: '1'` and snapshot
   * `lifetime_quoted_cents` on the customer so settle uses the quoted amount.
   */
  async createLifetimeCheckout(organization: Organization) {
    const customer = await this.createOrGetCustomer(organization);
    // Mid-trial converts are usually past `allowTrial` (trial already started).
    // Defer the founding charge until trial end whenever the org is still trailing.
    const deferCharge =
      !!organization.isTrailing || !!organization.allowTrial;
    const urls = {
      cancel_url: process.env['FRONTEND_URL'] + '/billing/lifetime?cancel=true',
      success_url:
        process.env['FRONTEND_URL'] + '/billing/lifetime?purchased=true',
    };

    if (deferCharge) {
      const quotedCents = await this.snapshotLifetimeQuotedCents(customer, {
        alreadyQuoted: await this.isDeferredFoundingFeeOwed(organization.id),
      });
      const { url } = await stripe.checkout.sessions.create({
        customer,
        mode: 'setup',
        currency: 'usd',
        allowed_payment_method_types: ['card'],
        ...urls,
        billing_address_collection: 'required',
        // Nothing is charged here, so there is no tax to reverse-charge; this
        // only saves the entity name and tax ID onto the customer so the
        // deferred path records the same identity as the other three.
        tax_id_collection: { enabled: true },
        customer_update: { address: 'auto', name: 'auto' },
        metadata: {
          service: SUBSCRIPTION_SERVICE_TAG,
          organizationId: organization.id,
          lifetime_deferred: '1',
          lifetime_quoted_cents: String(quotedCents),
        },
      });
      return { url };
    }

    const { url } = await stripe.checkout.sessions.create({
      customer,
      mode: 'payment',
      ...urls,
      automatic_tax: { enabled: true },
      tax_id_collection: { enabled: true },
      customer_update: { address: 'auto', name: 'auto' },
      billing_address_collection: 'required',
      // A payment-mode session leaves only a charge unless this is set, so a
      // founding member who needs a company invoice had nothing to hand over.
      invoice_creation: { enabled: true },
      allow_promotion_codes: true,
      metadata: {
        service: SUBSCRIPTION_SERVICE_TAG,
        organizationId: organization.id,
      },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: LIFETIME_PRICE * 100,
            // Same treatment as every subscription price. Without these the
            // founding fee was taxed as generic services under the account's
            // default preset,
            // not as SaaS, and the listed price silently became tax-inclusive or
            // not depending on that preset rather than on this line.
            tax_behavior: PRICE_TAX_BEHAVIOR,
            product_data: {
              name: 'PostQueen — founding member',
              description:
                'One payment. Your plan stays unlocked with nothing to renew.',
              tax_code: 'txcd_10103001',
            },
          },
        },
      ],
    });

    return { url };
  }

  /**
   * A credits pack, bought on top of a plan through hosted Checkout. The
   * session is tagged `kind: 'credit_pack'` (and so is its payment) so the
   * webhook, a refund and a dispute all tell it apart from the founding-member
   * purchase that shares `mode: 'payment'`. No promotion codes: a 100%-off
   * code would hand out credits for nothing.
   */
  async createCreditPackCheckout(
    organization: Organization,
    packId: CreditPackId,
    // who buys it, for the Purchase its webhook sends (`trackCheckout`)
    userId?: string,
    body?: CheckoutAdIdsDto,
    client?: CheckoutClient
  ) {
    const pack = CREDIT_PACKS.find((p) => p.id === packId);
    if (!pack) {
      throw new HttpException('Unknown credits pack', HttpStatus.BAD_REQUEST);
    }

    const customer = await this.createOrGetCustomer(organization);
    const measured = this.adsMeasured(client);
    const metadata = {
      // Only the ads fields of the body (`AD_METADATA_KEYS`), and only while
      // the checkout is measured (`adsMeasured`), then the server's, as a
      // plan's checkout does.
      ...(measured ? pick(body || {}, AD_METADATA_KEYS) : {}),
      ...clientMetadata(client, measured),
      ...(userId ? { userId } : {}),
      service: SUBSCRIPTION_SERVICE_TAG,
      organizationId: organization.id,
      kind: 'credit_pack',
      pack: pack.id,
      credits: String(pack.credits),
    };
    const { url } = await stripe.checkout.sessions.create({
      customer,
      mode: 'payment',
      success_url: process.env['FRONTEND_URL'] + '/billing?credits=purchased',
      cancel_url: process.env['FRONTEND_URL'] + '/billing',
      automatic_tax: { enabled: true },
      tax_id_collection: { enabled: true },
      customer_update: { address: 'auto', name: 'auto' },
      billing_address_collection: 'required',
      allow_promotion_codes: false,
      invoice_creation: {
        enabled: true,
        invoice_data: { metadata },
      },
      metadata,
      payment_intent_data: { metadata },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: 'usd',
            unit_amount: pack.price * 100,
            // Taxed as the plans are (see createLifetimeCheckout).
            tax_behavior: PRICE_TAX_BEHAVIOR,
            product_data: {
              name: `PostQueen credits (${pack.credits})`,
              description: `${pack.credits} credits for AI images, videos and more, usable for ${CREDIT_PACK_MONTHS} months.`,
              tax_code: 'txcd_10103001',
            },
          },
        },
      ],
    });
    return { url };
  }

  /**
   * A paid credits pack: its credits, once per checkout session. An async
   * payment completes the session before the money lands and is granted on
   * `async_payment_succeeded` instead. The amount is the one the session was
   * sold with.
   */
  private async grantCreditPack(
    organizationId: string | undefined,
    session: {
      id: string;
      payment_status?: string;
      payment_intent?: string | { id?: string } | null;
      metadata?: Record<string, string>;
    }
  ) {
    if (!organizationId) {
      throw new Error(`credits pack session ${session.id} has no organizationId`);
    }
    if (session.payment_status !== 'paid') {
      return { ok: true, granted: false, reason: session.payment_status };
    }
    const credits =
      Number(session.metadata?.credits) ||
      CREDIT_PACKS.find((p) => p.id === session.metadata?.pack)?.credits;
    if (!credits) {
      throw new Error(`credits pack session ${session.id} names no pack`);
    }
    const paymentIntent =
      typeof session.payment_intent === 'string'
        ? session.payment_intent
        : session.payment_intent?.id;
    // A retry that lands after the payment was refunded or disputed grants
    // nothing: the revoke then ran before there was anything to take back.
    if (paymentIntent) {
      const intent = await stripe.paymentIntents.retrieve(paymentIntent, {
        expand: ['latest_charge'],
      });
      const charge = intent.latest_charge as Stripe.Charge | null;
      if (charge?.refunded || charge?.disputed) {
        return { ok: true, granted: false, reason: 'refunded or disputed' };
      }
    }
    const granted = await this._subscriptionService.grantCreditPack(
      organizationId,
      { credits, externalRef: session.id, paymentRef: paymentIntent || null }
    );
    return { ok: true, granted };
  }

  /**
   * Whether a charge paid for a credits pack, taking back what is left of it
   * when it did. A pack is not a plan: the refund and dispute paths below
   * would otherwise end the plan, a founding member's above all, over a pack.
   */
  private async revokeCreditPackOfCharge(charge: Stripe.Charge) {
    const paymentIntent =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;
    if (!paymentIntent) {
      return false;
    }
    const intent = await stripe.paymentIntents.retrieve(paymentIntent);
    if (
      intent.metadata?.service !== SUBSCRIPTION_SERVICE_TAG ||
      intent.metadata?.kind !== 'credit_pack'
    ) {
      return false;
    }
    const organizationId = intent.metadata.organizationId;
    const { count } = organizationId
      ? await this._subscriptionService.revokeCreditPack(
          organizationId,
          paymentIntent
        )
      : { count: 0 };
    if (!count) {
      Logger.warn(
        `[stripe] credits pack ${paymentIntent} left without its credits, but none were found to take back`
      );
    }
    return true;
  }

  /**
   * After a deferred (setup) founding checkout: attach the payment method as
   * the customer default, then grant lifetime while the trial is still running.
   * Money is not taken here — `captureFoundingLifetimeIfDue` does that later.
   */
  async completeDeferredLifetimeSetup(
    organizationId: string,
    session: {
      id: string;
      customer?: string | { id?: string } | null;
      setup_intent?: string | { id?: string } | null;
    }
  ) {
    const setupIntentId =
      typeof session.setup_intent === 'string'
        ? session.setup_intent
        : session.setup_intent?.id;
    if (!setupIntentId) {
      throw new Error('lifetime setup session missing setup_intent');
    }

    const setupIntent = await stripe.setupIntents.retrieve(setupIntentId);
    const paymentMethodId =
      typeof setupIntent.payment_method === 'string'
        ? setupIntent.payment_method
        : setupIntent.payment_method?.id;
    const customerId =
      (typeof session.customer === 'string'
        ? session.customer
        : session.customer?.id) ||
      (typeof setupIntent.customer === 'string'
        ? setupIntent.customer
        : setupIntent.customer?.id);

    if (customerId && paymentMethodId) {
      await stripe.customers.update(customerId, {
        invoice_settings: { default_payment_method: paymentMethodId },
      });
    }

    // A deferred fee is a free trial too: the plan now, the charge when the
    // trial window closes. Same card rules as subscriptions.
    const { fingerprint, prepaid } = await this.trialCard(paymentMethodId);
    if (
      prepaid ||
      (fingerprint &&
        (await this.trialCardUsedElsewhere(organizationId, fingerprint)))
    ) {
      await this._organizationService.withdrawTrial(organizationId);
      const message = prepaid
        ? 'Free trials need a regular debit or credit card, and this one is prepaid, so the founding-member fee cannot wait for the end of a trial. Nothing was charged and the plan was not added. You can buy it with a payment today from Billing.'
        : 'This card has already been used for a free trial on another PostQueen account, so the founding-member fee cannot wait for the end of a trial. Nothing was charged and the plan was not added. You can buy it with a payment today from Billing.';
      await this._notificationService.inAppNotification(
        organizationId,
        'Your founding-member plan wasn’t added',
        message,
        'admins',
        false,
        'info',
        '/billing',
        {
          stream: 'notifications',
          category: 'Billing',
          preheader:
            'The fee can’t wait for the end of a trial on this card. Nothing was charged.',
          tone: 'warn',
          icon: 'card',
          title: 'Your founding-member plan wasn’t added',
          lead: message.replace(' You can buy it with a payment today from Billing.', ''),
          blocks: [
            {
              type: 'callout',
              text: 'You can buy it with a payment today from Billing.',
            },
            { type: 'button', link: { label: 'Go to Billing', url: '/billing' } },
          ],
          footer: 'billing',
        }
      );
      return { ok: true, granted: false, reason: 'trial card refused' };
    }

    return this.grantLifetimeFromPayment(
      organizationId,
      `lifetime-setup:${session.id}`
    );
  }

  /**
   * Charge the founding-member fee once when a deferred lifetime purchase's
   * trial ends (button or window). No-ops for code redemption, immediate
   * payment checkouts, or orgs already charged.
   *
   * `force: true` — finish-trial (early end while window still open).
   * `force: false` (default) — only charge once the trial window has closed.
   */
  /**
   * Deferred founding checkout (`lifetime-setup:`) that has not yet recorded a
   * charge (`lifetime-charge:` / immediate `cs_`). Used by FinishTrial polling
   * and `/user/self` lock-until-paid — does not talk to Stripe.
   */
  async isDeferredFoundingFeeOwed(organizationId: string): Promise<boolean> {
    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );
    if (!subscription?.isLifetime) {
      return false;
    }
    return this._subscriptionService.isFoundingFeeUnpaid(organizationId);
  }

  /**
   * Take a one-off payment off-session through an Invoice instead of a bare
   * PaymentIntent.
   *
   * A PaymentIntent has no `automatic_tax` — the parameter does not exist on it
   * — so anything charged that way collects zero tax and leaves the customer no
   * document. That was invisible while the account held no tax registration and
   * every calculation came to zero. With one in place it became a live
   * under-collection on the founding-member path, and that is not a corner:
   * `deferCharge` is true whenever the org is trialing or trial-eligible, and
   * every new organization is created as both, so essentially every founding
   * purchase is billed here rather than through the taxed Checkout Session.
   *
   * The item is attached to an invoice created with
   * `pending_invoice_items_behavior: 'exclude'`. The default is to sweep every
   * pending invoice item the customer has into this invoice, which would bill a
   * founding member for unrelated amounts.
   *
   * Re-reads the invoice after creating it because an idempotent replay returns
   * the original response body, not the current state — so a retry would see
   * `draft` for an invoice that is already paid and try to finalize it again.
   */
  private async chargeOnceWithTax(opts: {
    customer: string;
    amountCents: number;
    description: string;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }) {
    const created = await stripe.invoices.create(
      {
        customer: opts.customer,
        // Explicit, and load-bearing. Left out, the invoice takes the account's
        // default currency — EUR on this account — while every amount in this
        // codebase is USD, and Stripe rejects the item with "You cannot combine
        // currencies on a single invoice". The old PaymentIntent set `currency`
        // per charge, so nothing surfaced the mismatch until the charge moved
        // onto an invoice.
        currency: 'usd',
        automatic_tax: { enabled: true },
        collection_method: 'charge_automatically',
        auto_advance: false,
        pending_invoice_items_behavior: 'exclude',
        description: opts.description,
        metadata: opts.metadata,
      },
      { idempotencyKey: `${opts.idempotencyKey}-invoice` }
    );

    let invoice = await stripe.invoices.retrieve(created.id!);

    if (invoice.status === 'draft') {
      await stripe.invoiceItems.create(
        {
          customer: opts.customer,
          invoice: invoice.id!,
          amount: opts.amountCents,
          currency: 'usd',
          description: opts.description,
          tax_behavior: PRICE_TAX_BEHAVIOR,
          tax_code: 'txcd_10103001',
        },
        { idempotencyKey: `${opts.idempotencyKey}-item` }
      );
      invoice = await stripe.invoices.finalizeInvoice(invoice.id!);
    }

    if (invoice.status === 'open') {
      invoice = await stripe.invoices.pay(invoice.id!);
    }

    return invoice;
  }

  /**
   * A founding fee, or the retention offer's half of it, paid on Stripe's
   * hosted invoice page instead of by the charge that opened the invoice: a
   * declined charge leaves it open, and the customer can pay it there. The
   * fee counts as paid only by the code the charge writes when it sees the
   * invoice paid (`lifetime-charge:`, see `isFoundingFeeUnpaid`), and this
   * invoice has no subscription, so `paymentSucceeded` stopped before it.
   * The fee stayed owed, and the hourly settle charged the card again
   * (`captureFoundingLifetimeIfDue` opens a new invoice once the open one is
   * gone). The same codes are written here, once each: the charge path, and
   * a redelivered event, look for them first. Like every handler of an
   * untagged event (see `processWebhook`), only for the organization that
   * holds the invoice's customer, and the one the invoice was opened for.
   */
  private async recordFoundingFeePaid(invoice: Stripe.Invoice) {
    const organizationId = invoice.metadata?.organizationId;
    const customer = invoice.customer as string | null;
    if (
      invoice.metadata?.lifetime_charge !== '1' ||
      invoice.metadata?.service !== SUBSCRIPTION_SERVICE_TAG ||
      !organizationId ||
      !customer ||
      invoice.status !== 'paid'
    ) {
      return;
    }
    const org = await this._organizationService.getOrgByCustomerId(customer);
    if (org?.id !== organizationId) {
      return;
    }
    const codes = [
      `lifetime-charge:${invoice.id}`,
      ...(invoice.metadata.lifetime_retention === '1'
        ? [`lifetime-retention:${invoice.id}`]
        : []),
    ];
    for (const code of codes) {
      if (!(await this._subscriptionService.getCode(code))) {
        await this._subscriptionService.createUsedCode(organizationId, code);
      }
    }
  }

  async captureFoundingLifetimeIfDue(
    organizationId: string,
    opts: { force?: boolean } = {}
  ) {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId) {
      return { charged: false };
    }

    if (!(await this.isDeferredFoundingFeeOwed(organizationId))) {
      return { charged: false };
    }

    const windowOpen = trialWindow(org.createdAt).open;
    if (windowOpen && !opts.force) {
      return { charged: false };
    }

    const customer = await stripe.customers.retrieve(org.paymentId);
    if ((customer as { deleted?: boolean }).deleted) {
      return { charged: false };
    }
    const live = customer as Stripe.Customer;
    const defaultPm =
      typeof live.invoice_settings?.default_payment_method === 'string'
        ? live.invoice_settings.default_payment_method
        : live.invoice_settings?.default_payment_method?.id;

    if (!defaultPm) {
      return { charged: false, error: 'no_payment_method' };
    }

    try {
      // A founding invoice left open by an earlier attempt that was declined.
      // Paying it again with the same card only repeats the decline, and since
      // this also runs on a schedule it would repeat every hour, each failure
      // emailing the customer through `invoice.payment_failed`. So an open one
      // is retried only when the card on file has changed since the last
      // attempt, or when the customer asks for it (`force`, from the "End free
      // trial" button). A changed card pays the same invoice instead of opening
      // another, so no declined invoice is left stranded beside a paid one.
      const openInvoice = (
        await stripe.invoices.list({
          customer: org.paymentId,
          status: 'open',
          limit: 20,
        })
      ).data.find((i) => i.metadata?.lifetime_charge === '1');

      let invoice: Stripe.Invoice;
      if (openInvoice) {
        // Invoices opened before this marker existed were attempted with the
        // card on file at the time, which is the best record there is.
        const lastAttemptPm = openInvoice.metadata?.last_attempt_pm || defaultPm;
        if (lastAttemptPm === defaultPm && !opts.force) {
          if (!openInvoice.metadata?.last_attempt_pm) {
            await stripe.invoices.update(openInvoice.id!, {
              metadata: { ...openInvoice.metadata, last_attempt_pm: defaultPm },
            });
          }
          return { charged: false, status: 'awaiting_payment_method' };
        }
        await stripe.invoices.update(openInvoice.id!, {
          metadata: { ...openInvoice.metadata, last_attempt_pm: defaultPm },
        });
        invoice = await stripe.invoices.pay(openInvoice.id!, {
          payment_method: defaultPm,
        });
      } else {
        const amountCents = foundingChargeCents(
          live.metadata?.lifetime_quoted_cents
        );
        if (live.metadata?.lifetime_quoted_cents !== String(amountCents)) {
          await stripe.customers.update(org.paymentId, {
            metadata: { lifetime_quoted_cents: String(amountCents) },
          });
        }
        invoice = await this.chargeOnceWithTax({
          customer: org.paymentId,
          amountCents,
          description: 'PostQueen — founding member',
          metadata: {
            service: SUBSCRIPTION_SERVICE_TAG,
            organizationId,
            lifetime_charge: '1',
            last_attempt_pm: defaultPm,
            lifetime_quoted_cents: String(amountCents),
          },
          // Keyed by payment method, not by org alone. Stripe replays a cached
          // response — including a cached decline — for 24 hours, so an
          // org-only key meant a customer who was declined, fixed their card,
          // and tried again got the same decline played back at them for the
          // rest of the day. Same card still dedupes, which is the
          // double-charge this guards.
          idempotencyKey: `lifetime-charge-${organizationId}-${defaultPm}`,
        });
      }

      if (invoice.status === 'paid') {
        // The used code carries the invoice id now rather than a PaymentIntent
        // id. Only the `lifetime-charge:` prefix is ever matched
        // (`isDeferredFoundingFeeOwed`), so the change is transparent.
        const existing = await this._subscriptionService.getCode(
          `lifetime-charge:${invoice.id}`
        );
        if (!existing) {
          await this._subscriptionService.createUsedCode(
            organizationId,
            `lifetime-charge:${invoice.id}`
          );
        }
        return { charged: true };
      }
      return { charged: false, status: invoice.status ?? 'unknown' };
    } catch (err) {
      // This used to collapse every failure into the string 'stripe_error' with
      // nothing logged, so an expired card, a hard decline and a 3DS challenge
      // were indistinguishable — from the outside and from the logs. The
      // authentication case matters most: it is recoverable, but only if the
      // PaymentIntent's client secret survives long enough to re-present it
      // on-session.
      const e = err as Stripe.errors.StripeError;
      // `raw` is the untyped payload Stripe echoed back; on an SCA decline it
      // carries the PaymentIntent whose client secret can re-present the charge
      // on-session. Nothing else in the error object can.
      const raw = e?.raw as
        | { payment_intent?: { client_secret?: string } }
        | undefined;
      Logger.error(
        `[stripe] founding charge failed for org ${organizationId}: ` +
          `${e?.code ?? e?.type ?? 'unknown'}${
            e?.decline_code ? ` / ${e.decline_code}` : ''
          } — ${e?.message ?? ''}`
      );
      return {
        charged: false,
        error: 'stripe_error',
        code: e?.code,
        declineCode: e?.decline_code,
        requiresAction: e?.code === 'authentication_required',
        clientSecret: raw?.payment_intent?.client_secret,
      };
    }
  }

  /**
   * Cancel-flow retention for founding-member trial: charge half of
   * `LIFETIME_PRICE`, mark the founding fee settled (so a later
   * `captureFoundingLifetimeIfDue` cannot bill the full founding fee), and
   * end the trial.
   */
  async applyLifetimeRetentionOffer(organizationId: string): Promise<{
    ok: boolean;
    error?: 'not_eligible' | 'no_payment_method' | 'capture_failed' | 'stripe_error';
    status?: string;
    /** Stripe's own decline/error code, so the cause is not lost. */
    code?: string;
    /** 3DS was demanded: recoverable, but only on-session. */
    requiresAction?: boolean;
  }> {
    const org = await this._organizationService.getOrgById(organizationId);
    if (!org?.paymentId || !org.isTrailing) {
      return { ok: false, error: 'not_eligible' };
    }

    const subscription =
      await this._subscriptionService.getSubscriptionByOrganizationId(
        organizationId
      );
    if (!subscription?.isLifetime) {
      return { ok: false, error: 'not_eligible' };
    }

    const codes = await this._subscriptionService.getCodesByOrgId(
      organizationId
    );
    const codeList = codes.map((c) => c.code);
    if (codeList.some((c) => c.startsWith('lifetime-retention:'))) {
      await this._organizationService.endTrial(organizationId);
      return { ok: true };
    }

    const customer = await stripe.customers.retrieve(org.paymentId);
    if ((customer as { deleted?: boolean }).deleted) {
      return { ok: false, error: 'no_payment_method' };
    }
    const live = customer as Stripe.Customer;
    const defaultPm =
      typeof live.invoice_settings?.default_payment_method === 'string'
        ? live.invoice_settings.default_payment_method
        : live.invoice_settings?.default_payment_method?.id;

    if (!defaultPm) {
      return { ok: false, error: 'no_payment_method' };
    }

    try {
      const invoice = await this.chargeOnceWithTax({
        customer: org.paymentId,
        amountCents: Math.round(LIFETIME_RETENTION_PRICE * 100),
        description: 'PostQueen — founding member (retention)',
        metadata: {
          service: SUBSCRIPTION_SERVICE_TAG,
          organizationId,
          lifetime_retention: '1',
          lifetime_charge: '1',
        },
        // Same reasoning as the founding charge: an org-only key replays a
        // cached decline for 24 hours, which on a save-the-customer flow means
        // the save cannot be retried on a working card.
        idempotencyKey: `lifetime-retention-${organizationId}-${defaultPm}`,
      });

      if (invoice.status === 'paid') {
        const chargeCode = `lifetime-charge:${invoice.id}`;
        const retentionCode = `lifetime-retention:${invoice.id}`;
        if (!(await this._subscriptionService.getCode(chargeCode))) {
          await this._subscriptionService.createUsedCode(
            organizationId,
            chargeCode
          );
        }
        if (!(await this._subscriptionService.getCode(retentionCode))) {
          await this._subscriptionService.createUsedCode(
            organizationId,
            retentionCode
          );
        }
        await this._organizationService.endTrial(organizationId);
        return { ok: true };
      }
      return {
        ok: false,
        error: 'capture_failed',
        status: invoice.status ?? 'unknown',
      };
    } catch (err) {
      // See the founding charge above: swallowing this made a 3DS challenge
      // look identical to a dead card, on the one flow whose entire purpose is
      // to keep a customer who is already trying to leave.
      const e = err as Stripe.errors.StripeError;
      Logger.error(
        `[stripe] retention charge failed for org ${organizationId}: ` +
          `${e?.code ?? e?.type ?? 'unknown'}${
            e?.decline_code ? ` / ${e.decline_code}` : ''
          } — ${e?.message ?? ''}`
      );
      return {
        ok: false,
        error: 'stripe_error',
        code: e?.code,
        requiresAction: e?.code === 'authentication_required',
      };
    }
  }

  /**
   * Lazy settlement when a deferred founding purchase's trial window has
   * closed: charge once (idempotent), then clear the DB trial flag.
   *
   * Needed because `captureFoundingLifetimeIfDue` used to run only from
   * `/billing/is-trial-finished`, which the FinishTrial overlay alone polls —
   * somebody who waited out the seven days and never pressed the button kept
   * lifetime without ever being charged. Auth middleware derives `isTrailing`
   * read-only and cannot write or charge.
   *
   * If the founding fee is still owed and the charge fails, leave `isTrailing`
   * set in the DB. Middleware already hides the trial UI once the window
   * closes; clearing the flag here would unlock a founding member who never
   * paid.
   */
  async settleFoundingLifetimeAfterTrial(organizationId: string) {
    const capture = await this.captureFoundingLifetimeIfDue(organizationId, {
      force: false,
    });
    const captureBlocked = !!(
      ('error' in capture && capture.error) ||
      ('status' in capture && capture.status)
    );
    if (captureBlocked) {
      return capture;
    }
    const org = await this._organizationService.getOrgById(organizationId);
    if (org?.isTrailing && !trialWindow(org.createdAt).open) {
      await this._organizationService.endTrial(organizationId);
    }
    return capture;
  }

  /**
   * Whether this organization's free trial is still running.
   *
   * The lifetime grant below used to hardcode `false` here, which ended the
   * trial the instant somebody bought the founding-member deal. The owner's
   * rule is the opposite: buying it leaves the trial running, and the person
   * becomes a founding member when it expires — or sooner, from the "End free
   * trial" button that the X panel and the Billing screen both offer.
   */
  private async stillTrialing(organizationId: string) {
    const org = await this._organizationService.getOrgById(organizationId);
    return !!org?.isTrailing && trialWindow(org.createdAt).open;
  }

  /**
   * Grants a lifetime entitlement that was paid for.
   *
   * `paymentRef` is stored as the used-code row. The repository derives
   * `isLifetime` from that argument being present, and using the Stripe session
   * id (or `lifetime-setup:…`) means the row records which checkout granted it.
   *
   * Idempotent: a ref already stored as a used code is a webhook Stripe
   * delivered twice, and it grants nothing the second time.
   */
  async grantLifetimeFromPayment(organizationId: string, paymentRef: string) {
    const existing = await this._subscriptionService.getCode(paymentRef);
    if (existing) {
      return { success: true, duplicate: true };
    }

    // Founding purchase always grants Pro — not the trial tier, not one rung up.
    const nextPackage = LIFETIME_GRANT_TIER;
    const findPricing = pricing[nextPackage];

    await this._subscriptionService.createOrUpdateSubscription(
      STRIPE_PROVIDER,
      await this.stillTrialing(organizationId),
      makeId(10),
      organizationId,
      findPricing.channel!,
      nextPackage,
      'MONTHLY',
      null,
      paymentRef,
      organizationId
    );

    // Mid-trial convert: cancel any recurring Stripe subscription so trial-end
    // cannot bill the plan price *and* the founding fee. Safe now that
    // `deleteSubscription` leaves lifetime rows alone.
    const org = await this._organizationService.getOrgById(organizationId);
    if (org?.paymentId) {
      await this.cancelOpenStripeSubscriptions(org.paymentId);
    }

    return { success: true, tier: nextPackage };
  }
}
