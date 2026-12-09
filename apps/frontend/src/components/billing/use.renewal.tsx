'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';

/**
 * When the plan charges next (`GET /billing/renewal`): the trial's end while
 * trialing, else the end of the period. Unix seconds, or null when the
 * provider cannot tell. Only asked for a plan that renews. Also what the
 * provider charges: `amount`, the plan's own price each period before
 * discounts, and `nextCharge`, the next invoice's total. Those, not the
 * catalog, are what this subscriber pays.
 */
export const useRenewal = (enabled: boolean) => {
  const fetch = useFetch();
  const load = useCallback(async (): Promise<{
    renewsAt: number | null;
    trialing: boolean;
    amount: number | null;
    nextCharge: number | null;
    tier: string | null;
    period: 'MONTHLY' | 'YEARLY' | null;
  } | null> => {
    // customFetch resolves a 4xx/5xx; a failed read shows no date, never a
    // wrong one.
    const response = await fetch('/billing/renewal');
    if (!response.ok) {
      throw new Error('Could not load the renewal date');
    }
    return response.json();
  }, [fetch]);
  return useSWR(enabled ? 'billing-renewal' : null, load, {
    revalidateOnFocus: false,
  });
};
