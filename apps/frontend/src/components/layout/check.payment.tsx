import { FC, ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import Loading from '@gitroom/frontend/components/layout/loading';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { timer } from '@gitroom/helpers/utils/timer';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useDecisionModal } from '@gitroom/frontend/components/layout/new-modal';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useTourRunning } from '@gitroom/frontend/components/onboarding/tour';
import { useUser } from '@gitroom/frontend/components/layout/user.context';

/** ~60 seconds at the 1s poll interval, matching FinishTrial's cap. */
const MAX_POLL_ATTEMPTS = 60;

export const CheckPayment: FC<{
  check: string;
  mutate: () => void;
  children: ReactNode;
}> = (props) => {
  if (!props.check) {
    return <>{props.children}</>;
  }
  return <CheckPaymentInner {...props} />;
};

export const CheckPaymentInner: FC<{
  check: string;
  mutate: () => void;
  children: ReactNode;
}> = (props) => {
  const [showLoader, setShowLoader] = useState(true);
  const fetch = useFetch();
  const toaster = useToaster();
  const modal = useDecisionModal();
  const t = useT();

  useEffect(() => {
    if (showLoader) {
      document.querySelector('body')?.classList.add('overflow-hidden');
      Array.from(document.querySelectorAll('.blurMe') || []).map((p) =>
        p.classList.add('blur-xs', 'pointer-events-none')
      );
    } else {
      document.querySelector('body')?.classList.remove('overflow-hidden');
      Array.from(document.querySelectorAll('.blurMe') || []).map((p) =>
        p.classList.remove('blur-xs', 'pointer-events-none')
      );
    }
  }, [showLoader]);

  const checkSubscription = useCallback(async (attempt = 0) => {
    let status: number | undefined;
    try {
      const response = await fetch('/billing/check/' + props.check);
      if (!response.ok) {
        throw new Error(`check responded ${response.status}`);
      }
      ({ status } = await response.json());
    } catch {
      // A failed poll used to break the recursion with an unhandled rejection,
      // which left the overlay up with nothing driving it. Treat it as "not
      // resolved yet" and let the attempt cap decide when to stop.
      status = 0;
    }
    if (status === 0) {
      // ~60s at 1s intervals, then hand the screen back. Without a cap this
      // polled forever behind a blurred, pointer-events-none overlay, and
      // `/billing/check` answers 0 for "no row was written and never will be"
      // as well as for "still processing" — so a webhook that failed to grant
      // trapped the customer with no way out but editing the URL.
      if (attempt >= MAX_POLL_ATTEMPTS) {
        setShowLoader(false);
        modal.open({
          title: t('billing_still_processing_title', 'Payment still processing'),
          onlyApprove: true,
          approveLabel: t('close', 'Close'),
          description: t(
            'billing_still_processing',
            'Your payment is taking longer than usual to confirm. Your card has not been charged twice — if your plan does not appear in a few minutes, contact support and we will sort it out.'
          ),
        });
        props.mutate();
        return;
      }
      await timer(1000);
      return checkSubscription(attempt + 1);
    }
    if (status === 1) {
      modal.open({
        title: 'Invalid Payment',
        onlyApprove: true,
        approveLabel: 'OK',
        description:
          'We could not validate your payment method, please try again',
      });
      setShowLoader(false);
    }
    if (status === 2) {
      setShowLoader(false);
      props.mutate();
    }
    if (status === 3) {
      setShowLoader(false);
      modal.open({
        title: t('billing_trial_card_used_title', 'Free trial not available'),
        onlyApprove: true,
        approveLabel: t('close', 'Close'),
        description: t(
          'billing_trial_card_used',
          'This card has already been used for a free trial on another PostQueen account. We did not start your trial and you were not charged. You can subscribe without a trial.'
        ),
      });
      props.mutate();
    }
    if (status === 4) {
      setShowLoader(false);
      modal.open({
        title: t('billing_trial_card_used_title', 'Free trial not available'),
        onlyApprove: true,
        approveLabel: t('close', 'Close'),
        description: t(
          'billing_trial_card_prepaid',
          'Free trials need a regular debit or credit card, and this one is prepaid. We did not start your trial and you were not charged. You can subscribe without a trial.'
        ),
      });
      props.mutate();
    }
  }, []);
  useEffect(() => {
    checkSubscription();
  }, []);
  if (showLoader) {
    return (
      <div className="fixed bg-black/40 w-full h-full flex justify-center items-center z-[400]">
        <div className="text-pqBrand">
          <Loading height={250} width={250} />
        </div>
      </div>
    );
  }
  return props.children;
};

/**
 * Set once a checkout is settled, until the notice below has been shown. It
 * holds the workspace the checkout was for, so switching workspace in the
 * meantime does not show one workspace's channels as another's.
 */
const CHANNELS_NOTICE_KEY = 'pq-channels-after-checkout';
const channelsNoticePending = (orgId?: string) => {
  try {
    return !!orgId && sessionStorage.getItem(CHANNELS_NOTICE_KEY) === orgId;
  } catch (err) {
    return false;
  }
};

/**
 * After a checkout, says what happened to the workspace's channels, as Postiz
 * does (owner, 2026-12-09). A paid plan gives back the channels a smaller plan
 * or a lapse switched off, up to its limit (`restoreChannelsUpTo`); the ones
 * the person turned off themselves stay off. So a channel still disabled after
 * the payment is either theirs to switch on or over the plan's limit, and the
 * notice says both.
 *
 * Mounted by the calendar, which the checkout returns to with `?check=`. It
 * renders inside `CheckPayment`, so by the time it mounts the payment has been
 * settled. It waits for the channel list itself: the list's fallback is `[]`,
 * so "no channels" and "not loaded yet" look alike until `isLoading` clears.
 * A workspace with no channels gets nothing.
 *
 * The return address also carries `?onboarding=`, which starts the tour for a
 * workspace that has not seen it, and the notice waits for the tour to end
 * rather than open under its scrim. The tour moves the calendar to its demo
 * week and the address loses `check` on the way, so a settled checkout is
 * kept in sessionStorage until the notice has been shown.
 */
export const ChannelsAfterPayment: FC<{
  integrations?: { disabled: boolean }[];
  isLoading: boolean;
}> = ({ integrations, isLoading }) => {
  const check = useSearchParams().get('check');
  const fetch = useFetch();
  const modal = useDecisionModal();
  const t = useT();
  const tourRunning = useTourRunning();
  const orgId = useUser()?.orgId;
  const asked = useRef(false);
  const shown = useRef(false);
  const [settled, setSettled] = useState(false);
  const pending = settled || channelsNoticePending(orgId);

  useEffect(() => {
    if (
      !check ||
      !orgId ||
      asked.current ||
      isLoading ||
      !integrations?.length
    ) {
      return;
    }
    asked.current = true;
    (async () => {
      try {
        const { status } = await (
          await fetch('/billing/check/' + check)
        ).json();
        // Already shown from a flag a moment ago: setting it again would
        // bring the notice back on the next calendar visit.
        if (status !== 2 || shown.current) {
          return;
        }
        try {
          sessionStorage.setItem(CHANNELS_NOTICE_KEY, orgId);
        } catch (err) {}
        setSettled(true);
      } catch (err) {}
    })();
  }, [check, orgId, integrations, isLoading]);

  useEffect(() => {
    if (!pending || tourRunning || isLoading || shown.current) {
      return;
    }
    shown.current = true;
    try {
      sessionStorage.removeItem(CHANNELS_NOTICE_KEY);
    } catch (err) {}
    if (!integrations?.length) {
      return;
    }
    if (integrations.some((p) => p.disabled)) {
      modal.open({
        title: t(
          'channels_after_checkout_some_disabled',
          'Some channels are still disabled'
        ),
        onlyApprove: true,
        approveLabel: t('ok', 'OK'),
        description: t(
          'channels_after_checkout_some_disabled_body',
          'The channels your plan covers were enabled again. The rest stay disabled: the ones you turned off yourself, and any over your plan’s limit. Enable them from each channel’s menu, up to your plan’s limit, or upgrade your plan to use more.'
        ),
      });
      return;
    }
    modal.open({
      title: t('channels_after_checkout_enabled', 'Your channels are enabled'),
      onlyApprove: true,
      approveLabel: t('ok', 'OK'),
      description: t(
        'channels_after_checkout_enabled_body',
        'All of your connected channels are enabled and ready to publish.'
      ),
    });
  }, [pending, tourRunning, isLoading, integrations]);

  return null;
};
