import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';
import useSWR, { mutate } from 'swr';
import { useRouter } from 'next/navigation';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { timer } from '@gitroom/helpers/utils/timer';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import {
  LIFETIME_PRICE,
  pricing,
  tierLabel,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import clsx from 'clsx';
import { usePaymentAction } from '@gitroom/frontend/components/billing/use.payment.action';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';

/** Load period/tier when lock-card opens FinishTrial without billing props. */
const useFinishTrialSubscription = (enabled: boolean) => {
  const fetch = useFetch();
  const load = useCallback(async (path: string) => {
    return await (await fetch(path)).json();
  }, []);
  return useSWR(enabled ? '/user/subscription' : null, load);
};

type FinishPhase =
  | 'pending'
  | 'action'
  | 'charged'
  | 'founder'
  | 'failed'
  | 'declined'
  | 'stalled';

/**
 * The question asked before a button ends the trial. Ending it charges the
 * card at once, so it is asked first, and says what is charged: the plan's
 * own first payment, earlier, and nothing on top. Not asked when the trial is
 * ended from a dialog that already said so (the trial 406 and the channel
 * precondition, through `?finishTrial`).
 */
export const useConfirmFinishTrial = () => {
  const t = useT();
  return useCallback(
    () =>
      deleteDialog(
        t(
          'finish_trial_confirmation',
          "Ending the trial charges your plan's first payment today instead of at the end of the trial. Nothing extra is added."
        ),
        t('finish_trial_charge_me_now', 'End trial and pay now'),
        t('end_free_trial', 'End free trial'),
        t('cancel', 'Cancel'),
        false
      ),
    [t]
  );
};

// `/billing?finishTrial=true` ends the trial as soon as Billing opens, so a
// link to it alone must not charge the card. The two dialogs that already
// asked (the trial 406 and the channel precondition) leave a short-lived mark
// here; anything else gets the question first.
const FINISH_TRIAL_CONFIRMED = 'finishTrialConfirmedAt';
const FINISH_TRIAL_CONFIRMED_TTL = 2 * 60 * 1000;

export const markFinishTrialConfirmed = () => {
  try {
    localStorage.setItem(FINISH_TRIAL_CONFIRMED, String(Date.now()));
  } catch {}
};

export const takeFinishTrialConfirmed = () => {
  try {
    const at = Number(localStorage.getItem(FINISH_TRIAL_CONFIRMED));
    localStorage.removeItem(FINISH_TRIAL_CONFIRMED);
    return !!at && Date.now() - at < FINISH_TRIAL_CONFIRMED_TTL;
  } catch {
    return false;
  }
};

/** ~60 seconds at the 2s poll interval. */
const MAX_POLL_ATTEMPTS = 30;

/**
 * The trial routes answer 402 to a member who is not an admin, and the app's
 * fetch shows that as a dialog; 499 is that dialog sending them to Billing.
 */
const refusedForMember = (response: Response) =>
  response.status === 402 || response.status === 499;

/**
 * End-trial overlay — LOOK from the prototype `finishTrialOpen` sheet
 * (`PostQueen App v2.dc.html` ~3090–3141 + `ft*` vals). WORK stays the repo's:
 * POST `/billing/finish-trial`, poll until clear, then revalidate on close.
 *
 * Charged amount / renew label use real tier prices and lifetime rules. Renewal
 * *dates* live in Stripe and are not invented here — lifetime shows "Never";
 * a subscription shows "Active" rather than a staged calendar day.
 *
 * Capture failure (dead card / incomplete PI) stops polling and shows the
 * payment-failed strip tone + portal CTA — never a false thank-you.
 *
 * A bank that asks for 3D Secure gets its challenge here (`action`), before
 * the poll. A declined card, or a challenge that failed, is `declined`. The
 * server applies the early end only once it is paid, so the trial is still
 * running (`trialKept`) and its open invoice takes another card. Without
 * `trialKept` the trial had already ended the old way, and paying that invoice
 * is the only way on.
 */
export const FinishTrial: FC<{
  close: () => void;
  /** What Stripe will / did charge — from the billing screen when known. */
  charged?: number;
  period?: 'MONTHLY' | 'YEARLY';
}> = (props) => {
  const [phase, setPhase] = useState<FinishPhase>('pending');
  // The open invoice of a declined first payment, and Stripe's own reason.
  const [invoiceUrl, setInvoiceUrl] = useState<string | null>(null);
  const [declineReason, setDeclineReason] = useState<string | null>(null);
  const [trialKept, setTrialKept] = useState(false);
  const paymentAction = usePaymentAction();
  const fetch = useFetch();
  const user = useUser();
  const t = useT();
  const router = useRouter();
  const lifetime = !!user?.isLifetime;
  const needsSubLookup =
    typeof props.charged !== 'number' && !lifetime && props.period === undefined;
  const { data: subPayload } = useFinishTrialSubscription(needsSubLookup);
  const resolvedPeriod =
    props.period ??
    (subPayload?.subscription?.period as 'MONTHLY' | 'YEARLY' | undefined);
  const plan =
    (subPayload?.subscription?.subscriptionTier as string | undefined) ||
    user?.tier?.current ||
    'PRO';
  const planName = tierLabel(plan);

  const chargedAmount = useMemo(() => {
    if (typeof props.charged === 'number') return props.charged;
    if (lifetime) return LIFETIME_PRICE;
    const tier = pricing[plan as keyof typeof pricing];
    if (!tier) return 0;
    return resolvedPeriod === 'YEARLY' ? tier.year_price : tier.month_price;
  }, [props.charged, resolvedPeriod, lifetime, plan]);

  const chargedLabel = useMemo(() => {
    const value = chargedAmount;
    return value % 1 === 0 ? `$${value}.00` : `$${value.toFixed(2)}`;
  }, [chargedAmount]);

  /**
   * The poll had no ceiling. `billing.controller.ts:114` swallows every Stripe
   * error and still answers `{finish:true, captureBlocked:false}`, so a Stripe
   * hiccup leaves the org still flagged as trialing and `finished` false — and
   * this recursed every 2s until the trial window closed on its own, which can
   * be days of "Charging your card…" on screen. Same if the request fails.
   *
   * `stalled` is deliberately NOT `failed`: the charge may well have gone
   * through, so the card-declined copy would be a lie in the other direction.
   */
  const checkFinished = useCallback(
    async (attempt = 0) => {
      let body: any;
      try {
        const response = await fetch('/billing/is-trial-finished');
        // Only an admin can end the trial: the dialog the refusal opened
        // already said so, and asking again would open it again.
        if (refusedForMember(response)) {
          props.close();
          return;
        }
        body = response.ok ? await response.json() : null;
      } catch (e) {
        body = null;
      }

      if (body?.captureBlocked) {
        setPhase('failed');
        return;
      }
      if (!body?.finished) {
        // ~60s at 2s intervals, then hand the screen back.
        if (attempt >= MAX_POLL_ATTEMPTS) {
          setPhase('stalled');
          return;
        }
        await timer(2000);
        return checkFinished(attempt + 1);
      }
      setPhase(lifetime ? 'founder' : 'charged');
    },
    [fetch, lifetime, props.close]
  );

  /**
   * After the bank's check, the plan itself. A trial whose first payment
   * waited on the bank went past due in Stripe, and the webhook took the plan
   * away and cleared the trial flag, so the flag alone would read as finished
   * before the paid plan is back. Wait until a subscription is stored again
   * (the webhook of the paid invoice writes it) and Stripe no longer reports
   * the payment as failed, then poll as usual. The same ceiling as the poll;
   * past it, the same stalled screen.
   */
  const waitForPlan = useCallback(async () => {
    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
      try {
        const response = await fetch('/user/subscription');
        const body = response.ok ? await response.json() : null;
        if (body?.subscription && !body?.paymentFailed) {
          return true;
        }
      } catch (e) {
        // asked again below
      }
      await timer(2000);
    }
    return false;
  }, [fetch]);

  const finishSubscription = useCallback(async () => {
    let body: any;
    try {
      const response = await fetch('/billing/finish-trial', {
        method: 'POST',
      });
      // Only an admin can end the trial, and nothing was charged: there is
      // nothing to wait for.
      if (refusedForMember(response)) {
        props.close();
        return;
      }
      body = response.ok ? await response.json() : null;
    } catch (e) {
      body = null;
    }

    if (body?.captureBlocked) {
      setPhase('failed');
      return;
    }
    if (body?.declined) {
      setInvoiceUrl(body.invoiceUrl || null);
      setTrialKept(!!body.trialKept);
      setPhase('declined');
      return;
    }
    if (body?.requiresAction && body?.clientSecret) {
      setInvoiceUrl(body.invoiceUrl || null);
      setTrialKept(!!body.trialKept);
      setPhase('action');
      const { failed, message } = await paymentAction(body.clientSecret);
      if (failed) {
        setDeclineReason(message || null);
        setPhase('declined');
        return;
      }
      setPhase('pending');
      if (!(await waitForPlan())) {
        setPhase('stalled');
        return;
      }
    }
    checkFinished();
  }, [fetch, checkFinished, paymentAction, waitForPlan, props.close]);

  // Revalidate on the way out — not while open — so a trial-locked parent
  // (X panel / AI lock) does not unmount this dialog before the thank-you is read.
  // The plan, the first invoice, the next charge and the credits all moved.
  const close = useCallback(() => {
    props.close();
    mutate('/user/self');
    mutate('/user/subscription');
    mutate('billing-invoices');
    mutate('billing-renewal');
    mutate('credits-balance');
  }, [props.close]);

  const backToBilling = useCallback(() => {
    close();
    router.push('/billing');
  }, [close, router]);

  // The hosted invoice takes another card and runs the bank's check itself,
  // like the paywall's pending payment. Billing shows the same invoice once
  // the webhook has caught up.
  const payInvoice = useCallback(() => {
    if (invoiceUrl) {
      window.open(invoiceUrl, '_blank', 'noopener');
      return;
    }
    backToBilling();
  }, [invoiceUrl, backToBilling]);

  const openPortal = useCallback(async () => {
    try {
      const { portal } = await (await fetch('/billing/portal')).json();
      if (portal) {
        window.location.href = portal;
        return;
      }
    } catch {
      /* fall through to billing */
    }
    backToBilling();
  }, [fetch, backToBilling]);

  const closeToApp = useCallback(() => {
    // Opened from the 406 trial-lock popup — close the window. Otherwise the
    // design's "Close" returns to the calendar (/launches).
    if (typeof window !== 'undefined' && window.opener) {
      close();
      window.close();
      return;
    }
    close();
    router.push('/launches');
  }, [close, router]);

  useEffect(() => {
    finishSubscription();
  }, []);

  const finished = phase === 'charged' || phase === 'founder';
  const failed = phase === 'failed' || phase === 'declined';
  const declined = phase === 'declined';

  return (
    <div
      data-finish-trial-overlay="1"
      className="fixed inset-0 z-[300] flex items-center justify-center bg-pqPopup p-[40px_24px] text-pqText"
    >
      <div className="relative flex w-full max-w-[440px] flex-col items-center gap-[18px] rounded-[18px] bg-pqPop p-[30px] text-center shadow-pqE3">
        <button
          type="button"
          onClick={close}
          aria-label={t('close', 'Close')}
          className="absolute end-[12px] top-[12px] grid size-[30px] place-items-center rounded-[8px] bg-transparent text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
        >
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none">
            <path
              d="M6 6l12 12M18 6 6 18"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          </svg>
        </button>

        {phase === 'pending' && (
          <div
            data-finish-trial="pending"
            className="flex flex-col items-center gap-[18px] py-[8px]"
          >
            <div className="relative size-[64px]">
              <div className="absolute inset-0 rounded-full border-[3px] border-pqBorder" />
              <div className="pq-loop absolute inset-0 animate-[pqspin_0.9s_linear_infinite] rounded-full border-[3px] border-transparent border-t-pqBrand" />
            </div>
            <div className="flex flex-col gap-[5px]">
              <h3 className="m-0 font-display text-[19px] font-[600] -tracking-[0.015em] text-pqText">
                {t('finishing_your_trial', 'Finishing your trial')}
              </h3>
              <div className="text-[13.5px] leading-[1.6] text-pqMuted">
                {t(
                  'finishing_trial_charging',
                  'Charging your card and activating the paid plan — this takes a few seconds.'
                )}
              </div>
            </div>
          </div>
        )}

        {phase === 'action' && (
          <div
            data-finish-trial="action"
            className="flex flex-col items-center gap-[18px] py-[8px]"
          >
            <div className="relative size-[64px]">
              <div className="absolute inset-0 rounded-full border-[3px] border-pqBorder" />
              <div className="pq-loop absolute inset-0 animate-[pqspin_0.9s_linear_infinite] rounded-full border-[3px] border-transparent border-t-pqBrand" />
            </div>
            <div className="flex flex-col gap-[5px]">
              <h3 className="m-0 font-display text-[19px] font-[600] -tracking-[0.015em] text-pqText">
                {t('ft_action_title', 'Confirm the payment with your bank')}
              </h3>
              <div className="text-[13.5px] leading-[1.6] text-pqMuted">
                {t(
                  'ft_action_body',
                  'Your bank asks you to confirm this payment. Finish the check in the window that opened.'
                )}
              </div>
            </div>
          </div>
        )}

        {phase === 'stalled' && (
          <div
            data-finish-trial="stalled"
            className="flex w-full flex-col items-center gap-[18px] py-[8px]"
          >
            <span className="grid size-[56px] place-items-center rounded-full bg-pqAmberSoft text-pqAmber">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none">
                <path
                  d="M12 7v5l3 2M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18Z"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <div className="flex flex-col gap-[5px]">
              <h3 className="m-0 font-display text-[19px] font-[600] -tracking-[0.015em] text-pqText">
                {t('ft_stalled_title', 'This is taking longer than usual')}
              </h3>
              <div className="text-[13.5px] leading-[1.6] text-pqMuted">
                {t(
                  'ft_stalled_body',
                  'Your payment may still be going through. Check the billing page in a moment — you have not been charged twice.'
                )}
              </div>
            </div>
            <div className="flex w-full gap-[9px]">
              <button
                type="button"
                onClick={backToBilling}
                className="h-[42px] flex-1 rounded-[10px] bg-pqBrand text-[13.5px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover"
              >
                {t('go_to_billing', 'Go to billing')}
              </button>
              <button
                type="button"
                onClick={close}
                className="h-[42px] w-[104px] shrink-0 rounded-[10px] bg-transparent text-[13.5px] font-[600] text-pqMuted shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover hover:text-pqText"
              >
                {t('close', 'Close')}
              </button>
            </div>
          </div>
        )}
        {failed && (
          <div
            data-finish-trial={phase}
            className="flex w-full flex-col items-center gap-[18px] py-[8px]"
          >
            <span className="grid size-[56px] place-items-center rounded-full bg-pqDangerSoft text-pqDanger">
              <svg viewBox="0 0 24 24" width="28" height="28" fill="none">
                <path
                  d="M2.5 9.5h19M4.5 5.5h15a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </span>
            <div className="flex flex-col gap-[5px]">
              <h3 className="m-0 font-display text-[19px] font-[600] -tracking-[0.015em] text-pqText">
                {t(
                  'ft_failed_title',
                  'We could not charge your credit card'
                )}
              </h3>
              <div className="text-[13.5px] leading-[1.6] text-pqMuted">
                {declined && trialKept
                  ? t(
                      'ft_declined_trial_kept_body',
                      'Nothing has changed: your free trial continues as before. Pay with another card to end it now, or keep using your trial.'
                    )
                  : declined
                  ? t(
                      'ft_declined_body',
                      'Your trial has ended, but its first payment did not go through. Pay the open invoice with a working card to keep using PostQueen.'
                    )
                  : t(
                      'ft_failed_body',
                      'Update your payment method and try again. Your trial stays active until payment succeeds.'
                    )}
              </div>
              {declined && !!declineReason && (
                <div className="text-[12.5px] leading-[1.5] text-pqSoft">
                  {declineReason}
                </div>
              )}
            </div>
            <div className="flex w-full gap-[9px]">
              <button
                type="button"
                onClick={declined ? payInvoice : openPortal}
                className="h-[42px] flex-1 rounded-[10px] bg-pqDanger text-[13.5px] font-[600] text-pqOnBrand transition-[filter] hover:brightness-110"
              >
                {declined && trialKept
                  ? t('ft_pay_with_another_card', 'Pay with another card')
                  : declined
                  ? t('billing_pending_payment_cta', 'Update card and pay')
                  : t('update_payment_method', 'Update payment method')}
              </button>
              <button
                type="button"
                onClick={backToBilling}
                className="h-[42px] w-[104px] shrink-0 rounded-[10px] bg-transparent text-[13.5px] font-[600] text-pqMuted shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover hover:text-pqText"
              >
                {t('close', 'Close')}
              </button>
            </div>
          </div>
        )}

        {finished && (
          <div
            data-finish-trial={phase === 'founder' ? 'founder' : 'charged'}
            className="flex w-full flex-col items-center gap-[18px] py-[8px]"
          >
            <span
              className={clsx(
                'grid size-[56px] place-items-center rounded-full',
                phase === 'founder'
                  ? 'bg-pqLtChipBg text-pqLtAmber'
                  : 'bg-pqOkSoft text-pqOk'
              )}
            >
              {phase === 'founder' ? (
                <svg viewBox="0 0 24 24" width="28" height="28" fill="currentColor">
                  <path d="M3 18h18l1.2-11-5.4 3.6L12 3 7.2 10.6 1.8 7 3 18Z" />
                </svg>
              ) : (
                <svg viewBox="0 0 24 24" width="28" height="28" fill="none">
                  <path
                    d="M6 12.5 10.5 17 18.5 8"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              )}
            </span>

            <div className="flex flex-col gap-[5px]">
              <h3 className="m-0 font-display text-[19px] font-[600] -tracking-[0.015em] text-pqText">
                {phase === 'founder'
                  ? t('ft_title_founding', 'You are a founding member')
                  : t('ft_title_plan', 'You are on the {{plan}} plan', {
                      plan: planName,
                    })}
              </h3>
              <div className="text-[13.5px] leading-[1.6] text-pqMuted">
                {phase === 'founder'
                  ? t(
                      'ft_body_founding',
                      'That was the only payment. PostQueen {{plan}} stays unlocked, and everything we build for it comes with it.',
                      { plan: planName }
                    )
                  : t(
                      'ft_body_charged',
                      'Your trial is finished and your card has been charged.'
                    )}
              </div>
              <div
                className={clsx(
                  'mt-[4px] flex items-center justify-center gap-[8px] text-[13.5px] font-[600]',
                  phase === 'founder' ? 'text-pqLtAmber' : 'text-pqBrand'
                )}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="currentColor"
                  className="shrink-0"
                >
                  <path d="M12 20.5 4.2 13a4.6 4.6 0 0 1 6.5-6.5l1.3 1.3 1.3-1.3A4.6 4.6 0 1 1 19.8 13L12 20.5Z" />
                </svg>
                {phase === 'founder'
                  ? t(
                      'ft_thanks_founding',
                      'Thank you for backing PostQueen early.'
                    )
                  : t(
                      'ft_thanks_plan',
                      'Thank you for choosing PostQueen.'
                    )}
              </div>
            </div>

            <div className="flex w-full flex-col gap-[7px] rounded-[12px] bg-pqTableHeader p-[13px_15px] text-start">
              <div className="flex items-center gap-[8px] text-[12.5px] text-pqMuted">
                <span className="min-w-0 flex-1">
                  {t('ft_charged_today', 'Charged today')}
                </span>
                <span className="font-[600] text-pqText">{chargedLabel}</span>
              </div>
              <div className="flex items-center gap-[8px] text-[12.5px] text-pqMuted">
                <span className="min-w-0 flex-1">
                  {phase === 'founder'
                    ? t('lt_renews', 'Renews')
                    : t('ft_next_renewal', 'Next renewal')}
                </span>
                <span
                  className={clsx(
                    'font-[600]',
                    phase === 'founder' ? 'text-pqLtAmber' : 'text-pqText'
                  )}
                >
                  {phase === 'founder'
                    ? t('lt_never', 'Never')
                    : t('ft_renewal_active', 'Active')}
                </span>
              </div>
            </div>

            <div className="flex w-full gap-[9px]">
              <button
                type="button"
                onClick={backToBilling}
                className={clsx(
                  'h-[42px] flex-1 rounded-[10px] text-[13.5px] font-[600] transition-[filter] hover:brightness-110',
                  phase === 'founder'
                    ? 'bg-pqLtSolid text-pqLtSolidFg'
                    : 'bg-pqBrand text-pqOnBrand'
                )}
              >
                {t('back_to_billing', 'Back to billing')}
              </button>
              <button
                type="button"
                onClick={closeToApp}
                className="h-[42px] w-[104px] shrink-0 rounded-[10px] bg-transparent text-[13.5px] font-[600] text-pqMuted shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover hover:text-pqText"
              >
                {t('close', 'Close')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
