'use client';

import useSWR from 'swr';
import { ContextWrapper } from '@gitroom/frontend/components/layout/user.context';
import { ReactNode, useCallback } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Toaster } from '@gitroom/react/toaster/toaster';
import { MantineWrapper } from '@gitroom/react/helpers/mantine.wrapper';
import { ToolTip } from '@gitroom/frontend/components/layout/top.tip';
import { applyUserTimezone } from '@gitroom/frontend/components/layout/set.timezone';
export const PreviewWrapper = ({ children }: { children: ReactNode }) => {
  const fetch = useFetch();
  const load = useCallback(async (path: string) => {
    return await (await fetch(path)).json();
  }, []);
  const { data: user } = useSWR('/user/self', load, {
    // The extension's composer runs here, in an iframe whose storage is
    // partitioned, so the zone the app stored is not there: it comes from the
    // user, before the composer renders (it waits for the user).
    onSuccess: (data) => {
      if (data?.id) {
        applyUserTimezone(data.timezoneName);
      }
    },
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    refreshWhenOffline: false,
    refreshWhenHidden: false,
  });
  // No CopilotKit provider: the extension's composer mounts its own (see
  // ComposerCopilotProvider), and nothing else on these pages uses one.
  return (
    <ContextWrapper user={user}>
      <MantineWrapper>
        <Toaster />
        <ToolTip />
        {children}
      </MantineWrapper>
    </ContextWrapper>
  );
};
