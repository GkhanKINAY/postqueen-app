'use client';

import { FC, useCallback } from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';
import { CloseIcon } from '@gitroom/frontend/components/ui/icons';
import { useUser } from '@gitroom/frontend/components/layout/user.context';

interface ReviewAsk {
  show: boolean;
  url?: string;
  /** The review site's name, when the backend knows the URL's host. */
  platform?: string | null;
}

const useReviewAsk = () => {
  const fetch = useFetch();

  const load = useCallback(async () => {
    const response = await fetch('/user/review-ask');
    if (!response.ok) {
      throw new Error('Failed to load the review ask');
    }
    return response.json();
  }, [fetch]);

  return useSWR<ReviewAsk>('/user/review-ask', load, {
    // An answer that failed shows no banner; retrying would only repeat it.
    shouldRetryOnError: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });
};

const StarIcon = () => (
  <svg
    viewBox="0 0 24 24"
    width="17"
    height="17"
    fill="none"
    aria-hidden="true"
  >
    <path
      d="m12 3.5 2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.3-4.1 5.9-.9L12 3.5Z"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
    />
  </svg>
);

const ReviewAskCard: FC = () => {
  const t = useT();
  const fetch = useFetch();
  const { mobile, touch } = useViewport();
  const { data, mutate } = useReviewAsk();
  const url = data?.url;

  // Gone once the answer is recorded: one the server did not take would
  // bring the banner back on the next visit, so it stays to be answered
  // again. Clicking through and "Don't ask me again" end the email asks too,
  // closing ends the banner. The review site opens in the click itself, which
  // a browser lets open a tab.
  const act = useCallback(
    (action: 'review' | 'stop' | 'close') => async () => {
      if (action === 'review' && url) {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
      const response = await fetch('/user/review-ask', {
        method: 'POST',
        body: JSON.stringify({ action }),
      }).catch((): Response | undefined => undefined);
      if (response?.ok) {
        mutate({ show: false }, { revalidate: false });
      }
    },
    [url, fetch, mutate],
  );

  if (!data?.show) {
    return null;
  }

  const platform = data.platform || '';
  const button = clsx(
    'shrink-0 rounded-pqSm px-[12px] text-[12.5px] transition-colors',
    touch ? 'h-[44px]' : 'h-[32px]',
  );

  return (
    <section
      aria-label={t('review_ask_title', 'How is PostQueen working for you?')}
      className={clsx(
        'flex shrink-0 gap-[12px] rounded-pqMd bg-pqBrandFaint px-[14px] py-[12px] shadow-[inset_0_0_0_1px_var(--brandSoft)]',
        mobile ? 'items-start' : 'items-center',
      )}
    >
      {/* A phone needs the width for both buttons on one line. */}
      {!mobile && (
        <span className="grid size-[32px] shrink-0 place-items-center rounded-pqSm bg-pqBrandSoft text-pqFocused">
          <StarIcon />
        </span>
      )}
      <div
        className={clsx(
          'flex min-w-0 flex-1 gap-[12px]',
          mobile ? 'flex-col' : 'items-center',
        )}
      >
        <div className="min-w-0 flex-1">
          <div className="text-[13.5px] font-[600] leading-[1.4] text-pqText">
            {t('review_ask_title', 'How is PostQueen working for you?')}
          </div>
          <div className="text-[13px] leading-[1.5] text-pqMuted">
            {platform
              ? t(
                  'review_ask_description',
                  "We'd love an honest review on {{platform}}. It takes about 2 minutes.",
                  { platform, interpolation: { escapeValue: false } },
                )
              : t(
                  'review_ask_description_any',
                  "We'd love an honest review. It takes about 2 minutes.",
                )}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-[6px]">
          <button
            type="button"
            onClick={act('review')}
            className={clsx(
              button,
              'bg-pqBrand font-[600] text-pqOnBrand hover:bg-pqBrandHover',
            )}
          >
            {platform
              ? t('review_ask_button', 'Review us on {{platform}}', {
                  platform,
                  interpolation: { escapeValue: false },
                })
              : t('review_ask_button_any', 'Write a review')}
          </button>
          <button
            type="button"
            onClick={act('stop')}
            className={clsx(
              button,
              'font-[500] text-pqMuted hover:bg-pqHover hover:text-pqText',
            )}
          >
            {t('review_ask_stop_button', "Don't ask me again")}
          </button>
        </div>
      </div>
      <button
        type="button"
        onClick={act('close')}
        aria-label={t('close', 'Close')}
        title={t('close', 'Close')}
        className={clsx(
          'grid shrink-0 place-items-center rounded-pqSm text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText',
          touch ? 'size-[44px]' : 'size-[32px]',
        )}
      >
        <CloseIcon size={16} aria-hidden="true" />
      </button>
    </section>
  );
};

/**
 * The review ask above the calendar: shown from 30 days after sign-up until
 * it is clicked through, stopped or closed. Not mounted at all while
 * REVIEW_ASK_URL is unset, so nothing is asked of the backend either, nor
 * while staff impersonate the person, whose answer it is.
 */
export const ReviewAskBanner: FC = () => {
  const { reviewAskEnabled } = useVariables();
  const user = useUser();
  return reviewAskEnabled && user && !user.impersonate ? (
    <ReviewAskCard />
  ) : null;
};
