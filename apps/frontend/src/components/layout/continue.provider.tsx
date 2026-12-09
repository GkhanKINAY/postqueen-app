import React, { FC, useCallback, useEffect, useMemo, useState } from 'react';
import { HttpStatusCode } from 'axios';
import { useRouter, useSearchParams } from 'next/navigation';
import { TopTitle } from '@gitroom/frontend/components/launches/helpers/top.title.component';
import { IntegrationContext } from '@gitroom/frontend/components/launches/helpers/use.integration';
import dayjs from 'dayjs';
import useSWR, { useSWRConfig } from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { continueProviderList } from '@gitroom/frontend/components/new-launch/providers/continue-provider/list';
import { newDayjs } from '@gitroom/frontend/components/layout/set.timezone';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import { useIntegrationList } from '@gitroom/frontend/components/launches/helpers/use.integration.list';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Spinner } from '@gitroom/react/ui/spinner';
export const Null: FC<{
  onSave: (data: any) => Promise<void>;
  existingId: string[];
}> = () => null;
export const ContinueProvider: FC = () => {
  const { mutate } = useSWRConfig();
  const searchParams = useSearchParams();
  const added = searchParams.get('added');
  const continueId = searchParams.get('continue');
  const router = useRouter();
  const { data: integrations, isLoading } = useIntegrationList();
  const refreshList = useCallback(() => {
    mutate('/integrations/list');
    const url = new URL(window.location.href);
    url.searchParams.delete('added');
    url.searchParams.delete('continue');
    router.push(url.toString());
  }, []);
  const Provider = useMemo(() => {
    if (!added) {
      return Null;
    }
    return (
      continueProviderList[added as keyof typeof continueProviderList] || Null
    );
  }, [added]);

  // `isLoading`, not `!integrations`: `useIntegrationList` supplies
  // `fallbackData: []`, so the list is never falsy and that guard never fired —
  // a deep-link with ?added=&continue= mounted the modal against an empty list.
  if (!added || !continueId || isLoading) {
    return null;
  }

  return (
    <ContinueModal
      refreshList={refreshList}
      added={added}
      continueId={continueId}
      integrations={integrations.map((p: any) => p.internalId)}
      provider={Provider}
    />
  );
};

// How many pages that are not channels yet a save of this connect takes, as
// the save counts the plan: `maxNew`, left out when there is no limit
const usePagePickerLimits = (continueId: string) => {
  const fetch = useFetch();
  const load = useCallback(
    async (path: string): Promise<{ maxNew?: number }> => {
      const response = await fetch(path);
      if (!response.ok) {
        throw new Error('Could not load the page limits');
      }
      return response.json();
    },
    [fetch]
  );
  // Asked again each time the dialog opens: a count from an earlier opening
  // may be out of date, so it leaves the cache when the dialog closes, and
  // the next opening waits for its own (`revalidate` also drops a request
  // still on its way; with the dialog closed nothing is asked).
  const { mutate } = useSWRConfig();
  useEffect(
    () => () => {
      void mutate(`/integrations/provider/${continueId}/limits`, undefined, {
        revalidate: true,
      });
    },
    [continueId, mutate]
  );
  return useSWR(`/integrations/provider/${continueId}/limits`, load, {
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
    revalidateOnMount: true,
    // A retry put the spinner back over the picker and lost what was picked,
    // again and again while the server kept refusing. One answer is enough:
    // without it the save still checks the plan.
    shouldRetryOnError: false,
  });
};

const ModalContent: FC<{
  continueId: string;
  added: any;
  provider: any;
  closeModal: () => void;
  integrations: string[];
}> = ({ continueId, added, provider: Provider, closeModal, integrations }) => {
  const fetch = useFetch();
  const t = useT();
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Without the count the picker takes any number and the save still refuses
  // what the plan does not, so a failed load only drops the cap, and says
  // so. Once either answer is in, the picker stays.
  const { data: limits, error: limitsError } =
    usePagePickerLimits(continueId);
  const limitsLoading = !limits && !limitsError;

  // A refused save keeps the dialog open with the server's message, as the
  // picker of the connect page does: the channel still waits for its page,
  // and a smaller pick may fit the plan. The payment and trial dialogs have
  // answered a 402 or 406 already: what comes back then is the 402, or the
  // 499 custom.fetch hands back when the dialog leaves the request there.
  const onSave = useCallback(
    async (data: any) => {
      setIsSaving(true);
      setErrorMessage(null);
      try {
        const response = await fetch(
          `/integrations/provider/${continueId}/connect`,
          {
            method: 'POST',
            body: JSON.stringify(data),
          }
        );
        if (
          response.status === HttpStatusCode.Ok ||
          response.status === HttpStatusCode.Created
        ) {
          closeModal();
          return;
        }
        if (
          response.status === HttpStatusCode.PaymentRequired ||
          response.status === 499
        ) {
          return;
        }
        const errorData = await response.json().catch(() => ({}));
        setErrorMessage(
          errorData.message ||
            errorData.msg ||
            t(
              'failed_to_save_channel_configuration',
              'Failed to save channel configuration'
            )
        );
      } catch {
        setErrorMessage(
          t(
            'channel_save_network_error',
            'Could not reach PostQueen to save this channel. Check your connection and try again.'
          )
        );
      } finally {
        setIsSaving(false);
      }
    },
    [continueId, closeModal, fetch, t]
  );

  if (limitsLoading) {
    return (
      <div className="flex justify-center py-[48px] text-btnPrimary">
        <Spinner
          width={32}
          height={32}
          borderWidth={3}
          label={t('loading', 'Loading')}
        />
      </div>
    );
  }

  return (
    <>
      {errorMessage && (
        <div
          role="alert"
          className="mb-[16px] rounded-pqMd bg-pqDangerSoft px-[14px] py-[12px] text-[13.5px] text-pqDanger shadow-[inset_0_0_0_1px_var(--dangerLine)]"
        >
          {errorMessage}
        </div>
      )}
      {limitsError && (
        <div
          role="status"
          className="mb-[16px] rounded-pqSm bg-pqAmberSoft p-[12px] text-[12.5px] leading-[1.55] text-pqText"
        >
          {t(
            'page_limits_load_failed',
            'Could not check how many more channels your plan allows. Saving still checks it.'
          )}
        </div>
      )}
      <IntegrationContext.Provider
        value={{
          date: newDayjs(),
          value: [],
          allIntegrations: [],
          integration: {
            editor: 'normal',
            additionalSettings: '',
            display: '',
            time: [
              {
                time: 0,
              },
            ],
            id: continueId,
            type: '',
            name: '',
            picture: '',
            inBetweenSteps: true,
            changeNickName: false,
            changeProfilePicture: false,
            identifier: added,
          },
        }}
      >
        <Provider
          onSave={onSave}
          existingId={integrations}
          isSaving={isSaving}
          maxNew={
            typeof limits?.maxNew === 'number' ? limits.maxNew : undefined
          }
        />
      </IntegrationContext.Provider>
    </>
  );
};

const ContinueModal: FC<{
  continueId: string;
  added: any;
  provider: any;
  integrations: string[];
  refreshList: () => void;
}> = (props) => {
  const modals = useModals();

  useEffect(() => {
    modals.openModal({
      title: 'Configure Channel',
      children: (close) => (
        <ModalContent
          {...props}
          closeModal={() => {
            props.refreshList();
            close();
          }}
        />
      ),
    });
  }, []);

  return null;
};
