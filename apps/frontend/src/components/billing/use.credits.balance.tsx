'use client';

import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useCallback } from 'react';
import useSWR from 'swr';
import {
  CreditPricing,
  CURRENT_CREDIT_PRICING,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';

export interface CreditsBalance {
  /** Billing is off: nothing is metered. */
  unlimited: boolean;
  /** Credits, not hundredths. Null when unlimited. */
  balance: number | null;
  /** The credits that run out soonest, and when. */
  expiring: { amount: number; at: string } | null;
  /** The price list the organization's credits follow. */
  creditPricing: CreditPricing;
  /** What the plan's credits in force were granted for: a whole year at
   * once, or a month. Null without any. */
  planPeriod: 'MONTHLY' | 'YEARLY' | null;
}

/**
 * The organization's credits balance. One key, so every place that shows it
 * (the user menu, the image and video modals) updates together: call
 * `mutate()` after anything that spends. Nothing is fetched with billing off.
 */
export const useCreditsBalance = () => {
  const fetch = useFetch();
  const { billingEnabled } = useVariables();

  const load = useCallback(async (): Promise<CreditsBalance> => {
    // customFetch resolves a 4xx/5xx; a failed read must not show as a
    // balance of zero and send somebody with credits off to buy more.
    const response = await fetch('/billing/credits');
    if (!response.ok) {
      throw new Error('Could not load the credits balance');
    }
    return response.json();
  }, [fetch]);

  // Read again when the tab comes back into focus: credits bought in the
  // Billing tab show up here without a reload.
  return useSWR(billingEnabled ? 'credits-balance' : null, load);
};

/**
 * The price list the organization's credits follow, for a screen that prices
 * what it shows. Undefined until the balance has been read; today's list with
 * billing off, where nothing is charged, and when the balance could not be
 * read, so a screen waiting on it is never held for good (the server charges
 * on the right list either way).
 */
export const useCreditPricing = (): CreditPricing | undefined => {
  const { billingEnabled } = useVariables();
  const { data, error } = useCreditsBalance();
  if (!billingEnabled) {
    return CURRENT_CREDIT_PRICING;
  }
  return data?.creditPricing ?? (error ? CURRENT_CREDIT_PRICING : undefined);
};

/** A balance as people read it: whole when it is whole, else one decimal. */
export const formatCredits = (credits: number) =>
  Number.isInteger(credits) ? String(credits) : credits.toFixed(1);
