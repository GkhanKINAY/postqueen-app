'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import useSWR, { useSWRConfig } from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useSaveVideoPoster } from '@gitroom/frontend/components/media/use.video.poster';

export type VideoJobStart = { jobId: string };

/**
 * Why a video job did not start. `cancelled` is the person dismissing the
 * billing dialog customFetch opens on a 402: their own choice, not a failure.
 * `unavailable` is a 503: no workflow runner to hand the job to.
 */
export type VideoJobStartFailure = {
  reason: 'cancelled' | 'unavailable' | 'failed';
  message?: string;
};

export type VideoJobStatus = {
  /** `expired` is a 404: the runner no longer has the job; the video, if
   *  it finished, is in the media library. */
  status: 'pending' | 'completed' | 'failed' | 'expired';
  id?: string;
  path?: string;
  /** From the live media row, so a card drawn again keeps the poster it has. */
  thumbnail?: string | null;
  alt?: string | null;
  /** Made by one of our generators, which a finished video always is. */
  aiGenerated?: boolean | null;
  error?: string;
};

export type VideoJobMedia = {
  id: string;
  path: string;
  thumbnail?: string;
  /** Attaching it ticks the platform's "Made with AI" label. */
  aiGenerated?: boolean;
};

/**
 * Starts a video job on `/media/generate-video/start`, the async path the
 * MCP tools already used: the request returns at once with a job id and
 * `useVideoJob` polls it. The sync `/media/generate-video` held one request
 * open for the minutes a provider takes, which proxies cut and a reload lost.
 */
export const useStartVideo = () => {
  const fetch = useFetch();
  return useCallback(
    async (
      type: string,
      output: 'vertical' | 'horizontal',
      customParams: Record<string, unknown>
    ): Promise<VideoJobStart | VideoJobStartFailure> => {
      const response = await fetch('/media/generate-video/start', {
        method: 'POST',
        body: JSON.stringify({ type, output, customParams }),
      });
      const body: any = await response.json().catch((): null => null);
      if (response.ok && typeof body?.jobId === 'string') {
        return { jobId: body.jobId };
      }
      if (body?.cancelled) {
        return { reason: 'cancelled' };
      }
      if (response.status === 503) {
        return { reason: 'unavailable' };
      }
      return {
        reason: 'failed',
        message: typeof body?.message === 'string' ? body.message : undefined,
      };
    },
    [fetch]
  );
};

export const isVideoJobStart = (
  result: VideoJobStart | VideoJobStartFailure
): result is VideoJobStart => 'jobId' in result;

/** What the person reads when a video job did not start. */
export const useVideoStartFailureCopy = () => {
  const t = useT();
  return useCallback(
    (failure: VideoJobStartFailure) =>
      failure.reason === 'unavailable'
        ? t('video_generation_unavailable', 'Video generation is not available right now.')
        : failure.reason === 'cancelled'
        ? t('video_generation_cancelled', 'Video generation was cancelled.')
        : failure.message ||
          t('ai_generation_failed', 'AI generation failed, please try again later.'),
    [t]
  );
};

/**
 * What a video with these settings costs, in credits, before it is made.
 * Keyed by the settings, so changing one reads the price again; the last
 * price stays on screen while the next loads. Nothing is fetched with billing
 * off, where nothing is metered. A generator's form passes only what changes
 * its price, not the prompt, so typing does not re-read it.
 */
export const useVideoQuote = (
  type: string,
  output: 'vertical' | 'horizontal',
  customParams: Record<string, unknown>
) => {
  const fetch = useFetch();
  const { billingEnabled } = useVariables();
  const load = useCallback(
    async ([, params]: [string, string]): Promise<{ credits: number }> => {
      const response = await fetch('/media/generate-video/quote', {
        method: 'POST',
        body: JSON.stringify({
          type,
          output,
          customParams: JSON.parse(params),
        }),
      });
      if (!response.ok) {
        throw new Error('Could not price this video');
      }
      return response.json();
    },
    [fetch, type, output]
  );
  return useSWR(
    billingEnabled
      ? [`video-quote-${type}-${output}`, JSON.stringify(customParams)]
      : null,
    load,
    { keepPreviousData: true, revalidateOnFocus: false }
  );
};

// One function for SWR's whole life: an inline arrow is a new value on every
// render, and SWR restarts its poll timer whenever it changes, so a card that
// re-renders on each streamed token would never reach the five seconds.
const videoJobInterval = (latest?: VideoJobStatus) =>
  !latest || latest.status === 'pending' ? 5000 : 0;

/**
 * The state of one video job, polled every few seconds while it is pending
 * and left alone once it is done. The job id is the key, so a card that is
 * drawn again for the same job (a reopened thread) reads the same answer.
 */
export const useVideoJob = (jobId?: string) => {
  const fetch = useFetch();
  const load = useCallback(async (): Promise<VideoJobStatus> => {
    const response = await fetch(`/media/generate-video/status/${jobId}`, {
      method: 'GET',
    });
    if (response.status === 404) {
      return { status: 'expired' };
    }
    const body: any = await response.json().catch((): null => null);
    if (!response.ok || !body?.status) {
      throw new Error(
        typeof body?.message === 'string' ? body.message : 'Video job lookup failed'
      );
    }
    return body as VideoJobStatus;
  }, [fetch, jobId]);
  return useSWR<VideoJobStatus>(jobId ? `video-job-${jobId}` : null, load, {
    refreshInterval: videoJobInterval,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    // A finished job never changes; a card drawn again reads it, not refetches.
    revalidateIfStale: false,
    dedupingInterval: 4000,
  });
};

/**
 * One video job followed to its end: polls while it runs, and when the video
 * lands gives its library row a poster (unless it has one already) before
 * handing it over. The poster is for the card (`poster`); what attaches the
 * video gets a thumbnail only when it came with one. `onReady` and `onFailed`
 * fire once per job per mount, whatever the caller re-renders. A lookup that
 * throws is not the job failing: SWR retries it and the job goes on, so only
 * the runner's own `failed` and `expired` answers settle the card. The
 * toolbar's Generate video and the chat cards share it.
 */
export const useVideoJobResult = (
  jobId: string | undefined,
  callbacks?: {
    onReady?: (media: VideoJobMedia) => void;
    /** Once per job, with the line the person reads. */
    onFailed?: (failure: string) => void;
  }
) => {
  const t = useT();
  const { data } = useVideoJob(jobId);
  const savePoster = useSaveVideoPoster();
  const { mutate } = useSWRConfig();
  // Keyed by job, so a new job id never shows the previous job's video.
  const [ready, setReady] = useState<{
    jobId: string;
    media: VideoJobMedia;
    poster?: string;
  } | null>(null);
  const media = ready && ready.jobId === jobId ? ready.media : null;
  const poster = (ready && ready.jobId === jobId && ready.poster) || undefined;
  const settledFor = useRef<string | null>(null);
  const callbacksRef = useRef(callbacks);
  useEffect(() => {
    callbacksRef.current = callbacks;
  });
  const done = data?.status === 'completed' && data.id && data.path ? data : undefined;
  const failure =
    data?.status === 'failed'
      ? data.error || t('ai_generation_failed', 'AI generation failed, please try again later.')
      : data?.status === 'expired'
      ? t(
          'video_result_expired',
          'The result is no longer available here; a finished video is in the Media library.'
        )
      : undefined;

  useEffect(() => {
    if (!jobId || settledFor.current === jobId) {
      return;
    }
    if (failure) {
      settledFor.current = jobId;
      // A failed video hands its credits back.
      mutate('credits-balance');
      callbacksRef.current?.onFailed?.(failure);
      return;
    }
    if (!done) {
      return;
    }
    settledFor.current = jobId;
    mutate('credits-balance');
    const row = {
      id: done.id as string,
      path: done.path as string,
      thumbnail: done.thumbnail || undefined,
      alt: done.alt || undefined,
    };
    const made = done.aiGenerated ? { aiGenerated: true } : {};
    savePoster(row).then((thumbnail) => {
      // What a post gets: the video, and a thumbnail only when it came with
      // one. The poster made here is drawn on the card, and is not sent as
      // the video's custom thumbnail (see withPosters in new.uploader).
      const result = row.thumbnail
        ? { id: row.id, path: row.path, thumbnail: row.thumbnail, ...made }
        : { id: row.id, path: row.path, ...made };
      setReady({ jobId, media: result, poster: thumbnail });
      callbacksRef.current?.onReady?.(result);
    });
  }, [jobId, done, failure, savePoster, mutate]);

  return { media, poster, failure, pending: !!jobId && !media && !failure };
};
