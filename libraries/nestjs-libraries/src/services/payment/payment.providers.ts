export const STRIPE_PROVIDER = 'stripe';
export const REVENUECAT_PROVIDER = 'revenuecat';

/**
 * Not a provider: the `provider` of a plan no provider sells, such as one a
 * super admin grants (`SubscriptionService.addSubscription`). No provider is
 * registered under it, so no provider's events or reconcile touch the row,
 * and the daily pass gives it its credits a month at a time
 * (`PaymentService.grantScheduledCredits`).
 */
export const MANUAL_PROVIDER = 'manual';
