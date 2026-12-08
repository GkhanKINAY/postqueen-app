'use client';

import { createContext, FC, ReactNode, useCallback, useContext } from 'react';
import { useSWRConfig } from 'swr';
import type { User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import {
  AnyTier,
  normalizeTier,
  pricing,
  PricingInnerInterface,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { useVariables } from '@gitroom/react/helpers/variable.context';
export const UserContext = createContext<
  | undefined
  | (User & {
      orgId: string;
      tier: PricingInnerInterface;
      publicApi: string;
      role: 'USER' | 'ADMIN' | 'SUPERADMIN';
      totalChannels: number;
      isLifetime?: boolean;
      impersonate: boolean;
      allowTrial: boolean;
      isTrailing: boolean;
      /** Deferred founding fee still owed after the trial window closed. */
      lifetimePaymentPending?: boolean;
      /** Workspace display name for the current organization. */
      orgName?: string;
      streakSince: string | null;
      /** Stripe cancel / subscription end day when known (lapsed paywall). */
      subscriptionEndedAt?: string | Date | null;
      /** Stripe holds a customer for this organization (past invoices). */
      hasBillingCustomer?: boolean;
    })
>(undefined);
export const ContextWrapper: FC<{
  user: User & {
    orgId: string;
    tier: AnyTier;
    role: 'USER' | 'ADMIN' | 'SUPERADMIN';
    publicApi: string;
    totalChannels: number;
  };
  children: ReactNode;
}> = ({ user, children }) => {
  const values = user
    ? {
        ...user,
        // normalizeTier: a backend still on the old key can answer AGENCY
        // for a moment during a deploy.
        tier: pricing[normalizeTier(user.tier)],
      }
    : ({} as any);
  return <UserContext.Provider value={values}>{children}</UserContext.Provider>;
};
export const useUser = () => useContext(UserContext);

/**
 * Header, rail and settings all read identity from different SWR keys.
 * `/user/self` feeds UserContext (name, email, orgName). `organizations`
 * feeds the rail switcher, which does not revalidate on focus. After a
 * settings save, refresh every identity surface together so chrome does not
 * wait for a full page reload.
 */
export const useRevalidateIdentity = () => {
  const { mutate } = useSWRConfig();
  const user = useUser();
  return useCallback(
    async (patch?: { name?: string; email?: string; orgName?: string }) => {
      const orgId = user?.orgId;
      await Promise.all([
        mutate(
          '/user/self',
          (curr: Record<string, unknown> | undefined) => {
            if (!curr || !patch) {
              return curr;
            }
            return {
              ...curr,
              ...(patch.name !== undefined ? { name: patch.name } : {}),
              ...(patch.email !== undefined ? { email: patch.email } : {}),
              ...(patch.orgName !== undefined ? { orgName: patch.orgName } : {}),
            };
          },
          { revalidate: true }
        ),
        mutate(
          'organizations',
          (
            list:
              | Array<{ id: string; name: string; [key: string]: unknown }>
              | undefined
          ) => {
            if (!Array.isArray(list) || !patch?.orgName || !orgId) {
              return list;
            }
            return list.map((org) =>
              org.id === orgId ? { ...org, name: patch.orgName! } : org
            );
          },
          { revalidate: true }
        ),
        mutate('user-identities'),
      ]);
    },
    [mutate, user?.orgId]
  );
};

/**
 * Whether Copilot may be mounted for this account: the installation has an
 * OpenAI key and the tier includes AI. Every AI route answers 402 to a tier
 * without it, and a CopilotKit provider mounted against a route that refuses
 * reads that as a CombinedError, so the providers (the Copilot page, the
 * composer) and every Copilot hook ask this first.
 *
 * With billing off, `permissions.service.ts` grants every policy, so this must
 * not withhold anything either — self-hosters have no tier to be on.
 */
export const useAiAvailable = () => {
  const user = useUser();
  const { aiEnabled, billingEnabled } = useVariables();
  return !!aiEnabled && (!billingEnabled || !!user?.tier?.ai);
};
