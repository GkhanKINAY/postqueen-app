'use client';

import { useCallback } from 'react';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useVariables } from '@gitroom/react/helpers/variable.context';

export type AutomationActionType = 'reply' | 'dm';
export type AutomationMatch = 'any' | 'contains' | 'word' | 'exact';

export interface AutomationActionInterface {
  type: AutomationActionType;
  title: string;
  description: string;
  scopes: string[];
  maxLength: number;
  linksClickable: boolean;
  methodName: string;
}

export interface AutomationTypeInterface {
  name: string;
  identifier: string;
  actions: AutomationActionInterface[];
}

export interface AutomationInterface {
  id: string;
  name: string;
  platform: string;
  activated: boolean;
  trigger: {
    match: AutomationMatch;
    keywords: string[];
    exclude: string[];
  };
  reply: string[];
  dm: string[];
  channels: string[];
  stats: { sent: number; failed: number; skipped: number };
}

export interface AutomationRunsInterface {
  stats: { queued: number; sent: number; failed: number; skipped: number };
  runs: {
    id: string;
    senderName?: string;
    text: string;
    status: 'QUEUED' | 'SENT' | 'SKIPPED' | 'FAILED';
    reason?: string;
    createdAt: string;
  }[];
}

// Loaded once on mount, like the channel list. `revalidateOnMount` is what
// makes the first snapshot `isLoading: true` with `fallbackData`, so an empty
// list is never shown before the fetch has answered.
const swrOptions = {
  revalidateOnFocus: false,
  revalidateOnReconnect: false,
  revalidateIfStale: false,
  revalidateOnMount: true,
  refreshWhenHidden: false,
  refreshWhenOffline: false,
};

// `customFetch` resolves 4xx/5xx: a failed load must not read as "none".
const useLoad = () => {
  const fetch = useFetch();
  return useCallback(
    async (path: string) => {
      const response = await fetch(path);
      if (!response.ok) {
        throw new Error('Could not load comment automations');
      }
      return response.json();
    },
    [fetch],
  );
};

// The platforms that can run comment automations and their actions. Nothing
// is loaded while comment automations are off on this deployment.
export const useAutomationTypes = () => {
  const { automations } = useVariables();
  const load = useLoad();
  return useSWR<AutomationTypeInterface[]>(
    automations ? '/automations/types' : null,
    load,
    { ...swrOptions, fallbackData: [] },
  );
};

export const useAutomations = () => {
  const { automations } = useVariables();
  const load = useLoad();
  return useSWR<AutomationInterface[]>(
    automations ? '/automations' : null,
    load,
    { ...swrOptions, fallbackData: [] },
  );
};

// The people the comment automation of a published post reached. The key
// carries the post's id, so it never keeps the previous post's data.
export const useAutomationRuns = (postId?: string) => {
  const { automations } = useVariables();
  const load = useLoad();
  return useSWR<AutomationRunsInterface>(
    automations && postId ? `/automations/post/${postId}` : null,
    load,
    swrOptions,
  );
};
