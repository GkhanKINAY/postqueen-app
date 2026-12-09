import { useThirdParty } from '@gitroom/frontend/components/third-parties/third-party.media';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';

/**
 * Sends the form. Answers `{ media }` when the provider saved the file at
 * once, `{ jobId }` when it started one that takes minutes (a HeyGen video,
 * followed with `useThirdPartyJob`), or `{ error }` with the reason it was
 * refused. Each request carries a key: one that never got an answer is sent
 * again with the same key, so the provider answers with the job the first
 * one started instead of making a second. Any answer ends the key.
 */
export const useThirdPartySubmit = () => {
  const thirdParty = useThirdParty();
  const fetch = useFetch();
  const idempotencyKey = useRef(makeId(20));

  return useCallback(
    async (
      data?: any
    ): Promise<{ media?: any; jobId?: string; error?: string } | undefined> => {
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
      return typeof body?.jobId === 'string'
        ? { jobId: body.jobId }
        : { media: body };
    },
    [thirdParty, fetch]
  );
};

export type ThirdPartyJobStatus =
  | { status: 'pending' }
  | { status: 'completed'; media: any }
  | { status: 'failed'; error?: string };

// One function for SWR's whole life, as useVideoJob's: an inline arrow would
// restart the poll timer on every render.
const thirdPartyJobInterval = (latest?: ThirdPartyJobStatus) =>
  !latest || latest.status === 'pending' ? 5000 : 0;

/**
 * The state of a job `useThirdPartySubmit` started, asked every few seconds
 * while it is pending and left alone once it is done. A read that fails is
 * not the job failing: SWR asks again and the job goes on.
 */
export const useThirdPartyJob = (jobId?: string) => {
  const thirdParty = useThirdParty();
  const fetch = useFetch();
  const load = useCallback(async (): Promise<ThirdPartyJobStatus> => {
    const job = encodeURIComponent(jobId!);
    const response = await fetch(
      `/third-party/${thirdParty.id}/submit/${job}`,
      {
        method: 'GET',
      }
    );
    const body: any = await response.json().catch((): null => null);
    if (!response.ok || !body?.status) {
      throw new Error('Job lookup failed');
    }
    return body as ThirdPartyJobStatus;
  }, [fetch, jobId, thirdParty.id]);
  return useSWR<ThirdPartyJobStatus>(
    jobId && thirdParty.id ? `third-party-job-${thirdParty.id}-${jobId}` : null,
    load,
    {
      refreshInterval: thirdPartyJobInterval,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      dedupingInterval: 4000,
    }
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
