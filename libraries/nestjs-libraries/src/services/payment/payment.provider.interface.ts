import { HttpException, Injectable } from '@nestjs/common';
import { Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { BillingSubscribeDto } from '@gitroom/nestjs-libraries/dtos/billing/billing.subscribe.dto';
import { AdminApplyCouponDto } from '@gitroom/nestjs-libraries/dtos/billing/admin.apply.coupon.dto';
import type { SubscriptionRepository } from '@gitroom/nestjs-libraries/database/prisma/subscriptions/subscription.repository';

export type PaymentPlatform = 'web' | 'mobile';

// The request a checkout is made from, for the ads pixel events the webhooks
// send: the buyer's answer on ads measurement (adsConsent), and the address
// and browser, which go on what it sells only with a yes
export interface CheckoutClient {
  adsConsent?: '1' | '0';
  ip?: string;
  userAgent?: string;
}

// One row of the billing history, in a provider neutral shape
export interface PaymentInvoice {
  id: string;
  number: string | null;
  // What was bought: a plan period, a credits pack, the founding membership,
  // or something the provider cannot place (then `description` says it)
  kind: 'plan' | 'credits' | 'lifetime' | 'other';
  // pricing key and MONTHLY / YEARLY of a plan invoice, when known
  tier: string | null;
  period: 'MONTHLY' | 'YEARLY' | null;
  // the size of a credits pack
  credits: number | null;
  description: string | null;
  // minor units (cents)
  amount: number;
  currency: string;
  // unix seconds
  created: number;
  periodEnd: number | null;
  status: 'paid' | 'pending' | 'failed' | 'void';
  downloadUrl: string | null;
  viewUrl: string | null;
}

// Every billing use-case goes through this contract. Webhooks and `platform`
// are mandatory; everything else has a default that says "not supported on
// this platform" so a provider only implements what its platform offers
// (e.g. app stores have no hosted checkout / portal / coupons).
export abstract class PaymentProviderAbstract {
  // Where the subscription is bought / managed. An organization can only be
  // subscribed on one platform at a time, the other platform is blocked.
  abstract platform: PaymentPlatform;

  // Turn the raw webhook request into a trusted event (throw on bad signature / secret)
  abstract validateWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>
  ): Promise<any> | any;

  // Apply a validated webhook event to our subscriptions
  abstract processWebhook(event: any): Promise<any>;

  protected notSupported(): never {
    throw new HttpException(
      `This action is not supported on ${this.platform}`,
      400
    );
  }

  // --- subscription lifecycle -------------------------------------------

  // Client initiated re-check of the organization subscription against the
  // provider (mobile app after purchase / restore)
  async syncSubscription(organizationId: string): Promise<{ active: boolean }> {
    return this.notSupported();
  }

  // Hosted checkout page
  async subscribe(
    uniqueId: string,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean,
    client?: CheckoutClient
  ): Promise<any> {
    return this.notSupported();
  }

  // Embedded checkout (client secret rendered inside our page)
  async embedded(
    uniqueId: string,
    organizationId: string,
    userId: string,
    body: BillingSubscribeDto,
    allowTrial: boolean,
    client?: CheckoutClient
  ): Promise<any> {
    return this.notSupported();
  }

  // Price difference preview when switching plans
  async prorate(
    organizationId: string,
    body: BillingSubscribeDto
  ): Promise<any> {
    return this.notSupported();
  }

  // Set (cancel true) or lift (cancel false) cancel-at-period-end; a request
  // without the intent toggles it
  async setToCancel(organizationId: string, cancel?: boolean): Promise<any> {
    return this.notSupported();
  }

  // Cancel everything right now (account deletion). Must not throw when the
  // provider has nothing to cancel server side.
  async cancelAllSubscriptions(organizationId: string): Promise<any> {
    return this.notSupported();
  }

  // Self-service portal (payment method / invoices)
  async portalLink(organizationId: string): Promise<{ url: string }> {
    return this.notSupported();
  }

  // Billing history (invoices) of the organization
  async getInvoices(organizationId: string): Promise<PaymentInvoice[]> {
    return this.notSupported();
  }

  // When the plan charges next, in unix seconds: the end of the trial while
  // trialing, else the end of the current period. Null when the provider
  // cannot tell (an app store renews on its own schedule).
  // `amount` is what the subscription itself is priced at each period, in
  // dollars before discounts (VAT included, or added on top for a price made
  // before prices included it): the provider's number, which is not
  // always the catalog's (a price changed in place keeps the subscriptions
  // made before it on the old one). `nextCharge` is what the next payment
  // will actually take, tax and discounts included. Both null when unknown.
  // `tier` and `period` name the plan those figures are for, so a screen that
  // has just changed plan never puts the old plan's price on the new one.
  async getRenewalDate(organizationId: string): Promise<{
    renewsAt: number | null;
    trialing: boolean;
    amount: number | null;
    nextCharge: number | null;
    tier: string | null;
    period: 'MONTHLY' | 'YEARLY' | null;
  }> {
    return {
      renewsAt: null,
      trialing: false,
      amount: null,
      nextCharge: null,
      tier: null,
      period: null,
    };
  }

  // Post-checkout poll: is this subscription id active for the org
  async checkSubscription(
    organizationId: string,
    subscriptionId: string
  ): Promise<any> {
    return this.notSupported();
  }

  // Available plans / prices
  async getPackages(): Promise<any> {
    return this.notSupported();
  }

  // --- trial & discounts --------------------------------------------------

  async finishTrial(organization: Organization): Promise<any> {
    return this.notSupported();
  }

  async checkDiscount(organization: Organization): Promise<boolean> {
    return false;
  }

  async applyDiscount(organization: Organization): Promise<any> {
    return this.notSupported();
  }

  // --- admin --------------------------------------------------------------

  async getCharges(organizationId: string): Promise<any> {
    return this.notSupported();
  }

  async refundCharges(
    organizationId: string,
    chargeIds: string[]
  ): Promise<any> {
    return this.notSupported();
  }

  async cancelSubscription(organizationId: string): Promise<any> {
    return this.notSupported();
  }

  async getCouponInfo(organizationId: string): Promise<any> {
    return this.notSupported();
  }

  async applyCoupon(
    organizationId: string,
    body: AdminApplyCouponDto
  ): Promise<any> {
    return this.notSupported();
  }

  async cancelCoupon(organizationId: string): Promise<any> {
    return this.notSupported();
  }

  // After a login swap, an email change or an ownership transfer, keep the
  // provider's customer email on the owner's (no-op by default)
  async syncCustomerEmailsAfterSwitch(
    accounts: { id: string; email: string }[],
    organizationId?: string
  ): Promise<void> {}

  // --- credits --------------------------------------------------------------

  // Asked once a day for each plan this provider owns: grant any plan credits
  // its own events have not brought. A provider whose events always bring
  // them has nothing to do here.
  async grantMissingPlanCredits(target: CreditGrantTarget): Promise<boolean> {
    return false;
  }
}

/** A live plan, as the daily credit pass sees it. */
export type CreditGrantTarget = Awaited<
  ReturnType<SubscriptionRepository['getCreditGrantTargets']>
>[number];

export interface PaymentProviderParams {
  provider: string;
}

export function PaymentProvider(params: PaymentProviderParams) {
  return function (target: any) {
    Injectable()(target);

    const existingMetadata =
      Reflect.getMetadata('payment-provider', PaymentProviderAbstract) || [];

    existingMetadata.push({ target, provider: params.provider });

    Reflect.defineMetadata(
      'payment-provider',
      existingMetadata,
      PaymentProviderAbstract
    );
  };
}
