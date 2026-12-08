'use client';

import { ReactNode, useCallback } from 'react';
import { MantineProvider } from '@mantine/core';
import { FetchWrapperComponent } from '@gitroom/helpers/utils/custom.fetch';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useDecisionModal } from '@gitroom/frontend/components/layout/new-modal';
import i18next from '@gitroom/react/translation/i18next';
import { useReturnUrl } from '@gitroom/frontend/app/(app)/auth/return.url.component';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { markTourPending } from '@gitroom/frontend/components/onboarding/tour';
import { markFinishTrialConfirmed } from '@gitroom/frontend/components/billing/finish.trial';
export default function LayoutContext(params: { children: ReactNode }) {
  if (params?.children) {
    // eslint-disable-next-line react/no-children-prop
    return <LayoutContextInner children={params.children} />;
  }
  return <></>;
}
export function setCookie(cname: string, cvalue: string, exdays: number) {
  if (typeof document === 'undefined') {
    return;
  }
  const d = new Date();
  d.setTime(d.getTime() + exdays * 24 * 60 * 60 * 1000);
  const expires = 'expires=' + d.toUTCString();
  document.cookie = cname + '=' + cvalue + ';' + expires + ';path=/';
}
function LayoutContextInner(params: { children: ReactNode }) {
  const returnUrl = useReturnUrl();
  const { backendUrl, isGeneral, isSecured, billingEnabled } = useVariables();
  const decision = useDecisionModal();
  const afterRequest = useCallback(
    async (url: string, options: RequestInit, response: Response) => {
      // A workspace or impersonation that is gone was refused (403 + reload).
      // The backend cannot clear copies this page set (NOT_SECURED, or left
      // over from it), so they go here, first: before the preview and
      // /provider/ pages return without reloading, and before either reload
      // branch below navigates, so the next request does not send them again.
      // The secured httpOnly cookies are out of reach here; the backend clears
      // those.
      if (response.status === 403 && response?.headers?.get('reload')) {
        setCookie('showorg', '', -10);
        setCookie('impersonate', '', -10);
      }
      if (
        typeof window !== 'undefined' &&
        (window.location.href.includes('/p/') ||
          window.location.pathname.startsWith('/provider/'))
      ) {
        return true;
      }
      const headerAuth =
        response?.headers?.get('auth') || response?.headers?.get('Auth');
      const showOrg =
        response?.headers?.get('showorg') || response?.headers?.get('Showorg');
      const impersonate =
        response?.headers?.get('impersonate') ||
        response?.headers?.get('Impersonate');
      const logout =
        response?.headers?.get('logout') || response?.headers?.get('Logout');
      if (headerAuth) {
        setCookie('auth', headerAuth, 365);
      }
      if (showOrg) {
        setCookie('showorg', showOrg, 365);
      }
      if (impersonate) {
        setCookie('impersonate', impersonate, 365);
      }
      if (logout && !isSecured) {
        setCookie('auth', '', -10);
        setCookie('showorg', '', -10);
        setCookie('impersonate', '', -10);
        window.location.href = '/';
        return true;
      }
      if (response?.headers?.get('onboarding')) {
        // Write the first run down before anything navigates. The overlay is
        // not mounted yet and may not be for a while — on a billing
        // deployment the next screen is the paywall — so the header is the
        // only moment this signal exists. `Tour` picks it up when it can.
        markTourPending();
      }
      const reloadOrOnboarding =
        response?.headers?.get('reload') ||
        response?.headers?.get('onboarding');
      if (reloadOrOnboarding) {
        const getAndClear = returnUrl.getAndClear();
        if (getAndClear) {
          window.location.href = getAndClear;
          return true;
        }
      }
      if (response?.headers?.get('onboarding')) {
        // Design tour is the only first-run (old modal removed).
        window.location.href = isGeneral
          ? '/launches?display=week&tour=true'
          : '/analytics?tour=true';
        return true;
      }

      if (response?.headers?.get('reload')) {
        // Login / register land on /auth*; reload would bounce through bare
        // /launches and revive a stale Posts-list cookie. Always open Calendar.
        if (window.location.pathname.startsWith('/auth')) {
          window.location.href = isGeneral
            ? `/launches?display=week&now=${Date.now()}`
            : '/analytics';
        } else {
          window.location.reload();
        }
        return true;
      }

      if (response.status === 401 || response?.headers?.get('logout')) {
        if (!isSecured) {
          setCookie('auth', '', -10);
          setCookie('showorg', '', -10);
          setCookie('impersonate', '', -10);
        }
        window.location.href = '/';
      }
      if (response.status === 406) {
        // Billing off: there is no trial to finish. The server does not send
        // this then, and the dialog must not appear if something does.
        if (!billingEnabled) {
          return false;
        }
        // This dialog is the confirmation: the billing page it opens ends
        // the trial straight away (`?finishTrial`).
        if (
          await deleteDialog(
            `${i18next.t(
              'trial_feature_locked_end_trial',
              "This feature is not available during the trial. You can end the trial now: your plan's first payment is charged today instead of at the end of the trial."
            )} ${i18next.t(
              'trial_end_admin_only',
              'Only an admin of this workspace can end the trial and pay.'
            )}`,
            i18next.t('finish_trial_charge_me_now', 'End trial and pay now'),
            i18next.t('end_free_trial', 'End free trial'),
            i18next.t('cancel', 'Cancel'),
            false
          )
        ) {
          markFinishTrialConfirmed();
          window.open('/billing?finishTrial=true', '_blank');
          return false;
        }
        return false;
      }

      if (response.status === 402) {
        // Billing off: there is nothing to move to. Hand the response back the
        // way a dismissed dialog does.
        if (!billingEnabled) {
          return true;
        }
        // Settings → Teams owns its upgrade UI (TeamsUpgradeLock). A GET
        // /settings/team 402 must not open the global Payment Required dialog —
        // that was the bug when the plan lacks team_members (or when a DEV
        // billing-stage override claims a richer tier than the real sub).
        const method = (options?.method || 'GET').toUpperCase();
        const path = typeof url === 'string' ? url.split('?')[0] : '';
        if (method === 'GET' && path === '/settings/team') {
          return true;
        }
        // Read from a clone: returning `true` below hands the original response
        // back to the caller, which reads the body again. A proxy can answer
        // 402 with a body that is not JSON; the dialog still opens.
        const { message, canManageBillingUi } = await response
          .clone()
          .json()
          .catch(
            () =>
              ({} as { message?: string; canManageBillingUi?: boolean })
          );
        // Billing is for admins: a plain member has nowhere to be sent, and
        // the message already says who can act.
        if (canManageBillingUi === false) {
          await decision.open({
            title: i18next.t('payment_required', 'Payment Required'),
            onlyApprove: true,
            approveLabel: i18next.t('ok', 'OK'),
            description: message,
          });
          return true;
        }
        if (
          await deleteDialog(message, 'Move to billing', 'Payment Required')
        ) {
          window.open('/billing', '_blank');
          return false;
        }
        return true;
      }
      return true;
    },
    []
  );
  return (
    <FetchWrapperComponent baseUrl={backendUrl} afterRequest={afterRequest}>
      {/* Mantine 7 and later refuse to render their components outside a
          provider — version 5 had no such requirement, which is why there was
          none here. Only three components need it (the two calendar popovers
          and the customer autocomplete) but the provider has to sit above all
          of them, and this wraps the whole client tree.

          `defaultColorScheme="auto"` keeps Mantine off the theme switch: this
          app carries its own `.dark` / `.light` class on <body> and every
          colour these components use is redirected to a pq token in
          global.css, so Mantine's own scheme must not fight it. */}
      <MantineProvider defaultColorScheme="auto">
        {params?.children || <></>}
      </MantineProvider>
    </FetchWrapperComponent>
  );
}
