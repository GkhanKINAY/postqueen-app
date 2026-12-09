import { useThirdParty } from '@gitroom/frontend/components/third-parties/third-party.media';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { timer } from '@gitroom/helpers/utils/timer';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

// How often a job is asked about, and for how long before it is given up on
// here (the job goes on, and HeyGen keeps the video in the account).
const JOB_POLL_MS = 5000;
const JOB_WAIT_MS = 20 * 60 * 1000;

/**
 * Sends the form and answers `{ media }` once the file is saved, or `{ error }`
 * with the reason it was not. A provider that takes minutes (a HeyGen video)
 * answers a job, which is asked about every few seconds until it is done.
 * Each request carries a key: one that never got an answer is sent again with
 * the same key, so the provider answers with the job the first one started
 * instead of making a second. Any answer ends the key.
 */
export const useThirdPartySubmit = () => {
  const thirdParty = useThirdParty();
  const fetch = useFetch();
  const idempotencyKey = useRef(makeId(20));

  return useCallback(
    async (data?: any): Promise<{ media?: any; error?: string } | undefined> => {
      if (!thirdParty.id) {
        return;
      }

      const response = await fetch(
        `/third-party/${thirdParty.id}/submit?idempotencyKey=${idempotencyKey.current}`,
        {
          body: JSON.stringify(data),
          method: 'POST',
        }
      );
      idempotencyKey.current = makeId(20);
      const body: any = await response.json().catch((): null => null);
      if (!response.ok) {
        return {
          error: typeof body?.message === 'string' ? body.message : undefined,
        };
      }
      if (typeof body?.jobId !== 'string') {
        return { media: body };
      }

      const giveUpAt = Date.now() + JOB_WAIT_MS;
      while (Date.now() < giveUpAt) {
        await timer(JOB_POLL_MS);
        // A read that fails is asked again on the next turn: the job goes on.
        const status: any = await fetch(
          `/third-party/${thirdParty.id}/submit/${encodeURIComponent(
            body.jobId
          )}`,
          { method: 'GET' }
        )
          .then((res) => (res.ok ? res.json() : null))
          .catch((): null => null);
        if (status?.status === 'completed') {
          return { media: status.media };
        }
        if (status?.status === 'failed') {
          return {
            error: typeof status.error === 'string' ? status.error : undefined,
          };
        }
      }
      return {};
    },
    [thirdParty, fetch]
  );
};

export const useThirdPartyFunction = (type: 'EVERYTIME' | 'ONCE') => {
  const thirdParty = useThirdParty();
  const data = useRef<any>(undefined);
  const fetch = useFetch();

  return useCallback(
    async (functionName: string, sendData?: any) => {
      if (data.current && type === 'ONCE') {
        return data.current;
      }

      data.current = await (
        await fetch(`/third-party/function/${thirdParty.id}/${functionName}`, {
          ...(data ? { body: JSON.stringify(sendData) } : {}),
          method: 'POST',
        })
      ).json();

      return data.current;
    },
    [thirdParty, data]
  );
};

export const useThirdPartyFunctionSWR = (
  type: 'SWR' | 'LOAD_ONCE',
  functionName: string,
  data?: any
) => {
  const thirdParty = useThirdParty();
  const fetch = useFetch();

  const callBack = useCallback(
    async (functionName: string, data?: any) => {
      return (
        await fetch(`/third-party/function/${thirdParty.id}/${functionName}`, {
          ...(data ? { body: JSON.stringify(data) } : {}),
          method: 'POST',
        })
      ).json();
    },
    [thirdParty]
  );

  return useSWR<any>(
    `function-${thirdParty.id}-${functionName}`,
    () => {
      // @ts-ignore
      return callBack(functionName, { ...data });
    },
    {
      ...(type === 'LOAD_ONCE'
        ? {
            revalidateOnMount: true,
            revalidateOnFocus: false,
            revalidateOnReconnect: false,
            refreshInterval: 0,
            refreshWhenHidden: false,
            refreshWhenOffline: false,
            revalidateIfStale: false,
          }
        : {}),
    }
  );
};
