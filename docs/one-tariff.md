# One tariff for everyone (from 15 January 2027)

Until now, subscriptions sold before the current credit prices (23 October 2026) kept
the deal they were sold: the `legacy` credit list and, on a yearly plan, the whole
year's credits at once. Accounts created before 22 October 2026 also stayed on the
previous Terms of Service. From **15 January 2027, 00:00 UTC** that ends: every
subscription is on the tariff new customers get, and every account is on the current
Terms.

## Why the date

The Terms (§21, in both versions) promise at least 30 days' notice by email for a
change that matters, and fewer credits a month on the Creator and Growth plans is
one. The notice goes out by 16 December 2026. Whoever disagrees can end the plan
before the date, on the refund terms their version of the Terms gives.

**If the notice goes out later than 16 December 2026, the date moves with it.** Change
the default in `oneTariffFrom` (`pricing.ts`) and release, so that there are still 30
full days. `ONE_TARIFF_FROM` (an ISO date) also moves it, but only if it reaches both
the backend and the orchestrator, which needs a line in the deploy compose file; a
value that is not a date is ignored. Move the scheduled cleanup task with it.

## What switches by itself

Nothing has to be deployed or run on the day. Both checks read the clock:

- `creditPricingOf` (`pricing.ts`) answers today's list (`v2`) for every
  subscription from `oneTariffFrom()`. Every credit price and every plan grant is
  read through it, so from that moment everyone is charged and granted on `v2`.
- `creditMonth` (`stripe.service.ts`) gives a yearly plan its credits a month at a
  time from its first year that starts on or after the date. A year already granted
  whole is never taken back. This is Stripe's: a yearly store plan (RevenueCat)
  still gets its year at once, from the store's purchase. No store plan was
  sold when this was written; give it a month at a time before one is.

Credits already granted stay where they are. A month that started before the date
is not topped up or cut; the next grant is on the new list.

## Prices shown and prices charged

A running Stripe subscription stays on the Stripe price it was created with, even
when the catalog price changes. The billing screens therefore show the price Stripe
has for the current subscription, not the catalog's (`GET /billing/renewal`
returns `amount` and `nextCharge`). Before changing a price in `pricing.ts`, decide
what happens to running subscriptions: a lower price can be moved onto them at once;
a higher one needs the same 30 days' notice.

## After the date

A cleanup removes what nothing reads any more: the `legacy` list and its per-action
prices, the `credits_schedule` and `credit_pricing` distinctions, the
`ONE_TARIFF_FROM` and `YEARLY_MONTHLY_CREDITS_FROM` switches, the `legacy` default
of `Subscription.creditPricing` (with a migration), and the specs that pin
`ONE_TARIFF_FROM` to test the old list. On the website, the notice that older
accounts stay on the previous Terms goes.
