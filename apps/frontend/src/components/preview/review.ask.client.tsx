'use client';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@gitroom/react/form/button';
import { Spinner } from '@gitroom/react/ui/spinner';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useT } from '@gitroom/react/translation/get.transation.service.client';

/**
 * The review link records the click and moves on to the review page at once.
 * "Don't ask me again" waits for the button. A link the backend does not
 * accept reads as one that no longer works; a request that failed can be
 * tried again.
 */
export const ReviewAskClient: FC<{
  /** Null for a link that cannot work: an unknown action, or the ask is off. */
  action: 'review' | 'stop' | null;
  user: string;
  sig: string;
}> = ({ action, user, sig }) => {
  const fetch = useFetch();
  const toast = useToaster();
  const t = useT();
  const started = useRef(false);
  const [state, setState] = useState<
    'opening' | 'confirm' | 'sending' | 'done' | 'failed' | 'invalid'
  >(
    action === 'review' ? 'opening' : action === 'stop' ? 'confirm' : 'invalid',
  );

  const send = useCallback(async () => {
    setState(action === 'review' ? 'opening' : 'sending');
    const response = await fetch(`/public/review-ask/${action}`, {
      method: 'POST',
      body: JSON.stringify({ user, sig }),
    }).catch((): null => null);

    if (response?.status === 404) {
      setState('invalid');
      return;
    }
    const data: { url?: string; done?: boolean } | null = response?.ok
      ? await response.json().catch((): null => null)
      : null;
    if (!data) {
      toast.show(t('something_went_wrong', 'Something went wrong'), 'warning');
      setState(action === 'review' ? 'failed' : 'confirm');
      return;
    }
    if (data.url) {
      window.location.replace(data.url);
      return;
    }
    setState(data.done ? 'done' : 'invalid');
  }, [action, fetch, sig, t, toast, user]);

  useEffect(() => {
    if (action === 'review' && !started.current) {
      started.current = true;
      send();
    }
  }, [action, send]);

  if (state === 'opening') {
    return (
      <div
        role="status"
        className="flex items-center gap-[10px] text-[14px] text-pqMuted"
      >
        <Spinner width={18} height={18} />
        {t('review_ask_opening', 'Opening the review page')}
      </div>
    );
  }

  if (state === 'failed') {
    return (
      <div>
        <Button onClick={send}>{t('try_again', 'Try again')}</Button>
      </div>
    );
  }

  if (state === 'done') {
    return (
      <p className="text-[14px] font-[600] leading-[1.5] text-pqOk">
        {t(
          'review_ask_stop_done',
          "Done. We won't ask you for a review again.",
        )}
      </p>
    );
  }

  if (state === 'invalid') {
    return (
      <h1 className="text-[18px] font-[600] text-pqText">
        {t('review_ask_link_invalid', 'This link no longer works')}
      </h1>
    );
  }

  return (
    <>
      <h1 className="text-[18px] font-[600] text-pqText">
        {t('review_ask_stop_title', 'Stop asking me for a review?')}
      </h1>
      <p className="text-[14px] leading-[1.5] text-pqMuted">
        {t(
          'review_ask_stop_body',
          'We will stop asking, in the app and in your emails.',
        )}
      </p>
      <div>
        <Button onClick={send} loading={state === 'sending'}>
          {t('review_ask_stop_button', "Don't ask me again")}
        </Button>
      </div>
    </>
  );
};
