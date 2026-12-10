'use client';

import React, { FC, useCallback, useEffect, useRef, useState } from 'react';
import useSWR from 'swr';
import { Web3ProviderInterface } from '@gitroom/frontend/components/launches/web3/web3.provider.interface';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { timer } from '@gitroom/helpers/utils/timer';
import { Input } from '@gitroom/react/form/input';
import { Button } from '@gitroom/react/form/button';
import { Tabs } from '@gitroom/react/ui/tabs';
import { Spinner } from '@gitroom/react/ui/spinner';
import copy from 'copy-to-clipboard';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useUser } from '@gitroom/frontend/components/layout/user.context';

interface TelegramLink {
  url: string;
  qrCode: string;
}

type TelegramChat = 'channel' | 'group';

const TelegramIcon: FC = () => (
  <svg
    width="51"
    height="22"
    viewBox="0 0 72 63"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
  >
    <path
      d="M71.85 3.00001L60.612 60.378C60.612 60.378 60.129 63 56.877 63C55.149 63 54.258 62.178 54.258 62.178L29.916 41.979L18.006 35.976L2.721 31.911C2.721 31.911 0 31.125 0 28.875C0 27 2.799 26.106 2.799 26.106L66.747 0.70201C66.747 0.70201 68.7 -0.00299041 70.125 9.58803e-06C71.001 9.58803e-06 72 0.37501 72 1.50001C72 2.25001 71.85 3.00001 71.85 3.00001Z"
      fill="white"
    />
    <path
      d="M39.0005 49.5147L28.7225 59.6367C28.7225 59.6367 28.2755 59.9817 27.6785 59.9967C27.4715 60.0027 27.2495 59.9697 27.0215 59.8677L29.9135 41.9727L39.0005 49.5147Z"
      fill="#B0BEC5"
    />
    <path
      d="M59.691 12.5877C59.184 11.9277 58.248 11.8077 57.588 12.3087L18 35.9997C18 35.9997 24.318 53.6757 25.281 56.7357C26.247 59.7987 27.021 59.8707 27.021 59.8707L29.913 41.9757L59.409 14.6877C60.069 14.1867 60.192 13.2477 59.691 12.5877Z"
      fill="#CFD8DC"
    />
  </svg>
);

const OrDivider: FC<{ label: string }> = ({ label }) => (
  <div className="flex w-full items-center gap-[12px] text-[12px] text-pqMuted">
    <div className="h-[1px] flex-1 bg-pqLine" />
    <div>{label}</div>
    <div className="h-[1px] flex-1 bg-pqLine" />
  </div>
);

// Telegram's admin links for the bot, read once. The server answers empty
// without a bot token; that, or a failed read, keeps the dialog's earlier
// steps.
const useTelegramLinks = (enabled: boolean) => {
  const fetch = useFetch();
  const load = useCallback(async (): Promise<{
    username?: string;
    channel?: TelegramLink;
    group?: TelegramLink;
  }> => {
    // customFetch resolves a 4xx/5xx
    const response = await fetch('/integrations/telegram/links');
    if (!response.ok) {
      throw new Error('Could not load the Telegram links');
    }
    return response.json();
  }, [fetch]);
  return useSWR(enabled ? 'telegram-links' : null, load, {
    // a retry would bring the spinner back over the earlier steps
    shouldRetryOnError: false,
    revalidateOnFocus: false,
    revalidateOnReconnect: false,
    revalidateIfStale: false,
  });
};

export const TelegramProvider: FC<Web3ProviderInterface> = (props) => {
  const { onComplete, nonce } = props;
  // The server makes the connect word and pairs the chat with it
  const [pairWord, state] = nonce.split('||');
  const { telegramBotName, billingEnabled } = useVariables();
  const user = useUser();
  const fetch = useFetch();
  const word = useRef(pairWord);
  const stop = useRef(false);
  // Each wait for the connect command gets its own number, so a wait left
  // through Back stops at its next poll.
  const run = useRef(0);
  const [step, setStep] = useState(false);
  const [tab, setTab] = useState<TelegramChat>('channel');
  const [slow, setSlow] = useState(false);
  const slowTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  );
  const { data: links, isLoading } = useTelegramLinks(!!telegramBotName);
  const toaster = useToaster();
  async function* load() {
    let id = '';
    while (true) {
      const data = await (
        await fetch(
          `/integrations/telegram/updates?word=${word.current}${
            id ? `&id=${id}` : ''
          }`
        )
      ).json();
      if (data.lastChatId) {
        id = data.lastChatId;
      }
      yield data;
    }
  }
  const t = useT();

  const loadAll = async () => {
    stop.current = false;
    const current = ++run.current;
    setStep(true);
    clearTimeout(slowTimer.current);
    slowTimer.current = setTimeout(() => setSlow(true), 60000);
    const generator = load();
    for await (const data of generator) {
      if (stop.current) {
        return;
      }
      // A match is spent on the read that finds it, so one that arrives on
      // the last poll of a wait left through Back still connects.
      if (data.chatId) {
        onComplete(data.chatId, state);
        return;
      }
      if (current !== run.current) {
        return;
      }
      await timer(2000);
    }
  };
  const back = useCallback((e: React.MouseEvent) => {
    // the command step copies the command on any click inside it
    e.stopPropagation();
    run.current++;
    clearTimeout(slowTimer.current);
    setSlow(false);
    setStep(false);
  }, []);
  const copyText = useCallback(() => {
    copy(`/connect ${word.current}`);
    toaster.show('Copied to clipboard', 'success');
  }, []);
  useEffect(() => {
    return () => {
      stop.current = true;
      clearTimeout(slowTimer.current);
    };
  }, []);
  // Without a bot name there is nothing to add to the group, and the connect
  // button would poll for a /connect message that can never arrive. Say so
  // instead of rendering "Please add @" with an empty handle. A self-hosted
  // instance gets the same admin / member split as FeatureSetupHint; on the
  // hosted service the customer cannot fix it, so it only says so.
  if (!telegramBotName) {
    const isAdmin = ['ADMIN', 'SUPERADMIN'].includes(user?.role!);
    return (
      <div className="pt-[16px] text-center">
        {billingEnabled
          ? t(
              'telegram_unavailable',
              'Telegram cannot be connected right now. Please contact support.'
            )
          : isAdmin
          ? t(
              'feature_setup_admin',
              '{{feature}} is not set up on this installation. Add {{env}} to the server environment and restart PostQueen.',
              {
                feature: 'Telegram',
                env: 'TELEGRAM_TOKEN and TELEGRAM_BOT_NAME',
              }
            )
          : t(
              'feature_setup_member',
              '{{feature}} is not set up on this installation yet. Ask a workspace admin to turn it on.',
              { feature: 'Telegram' }
            )}
      </div>
    );
  }

  if (!step && isLoading) {
    return (
      <div className="flex justify-center py-[20px]">
        <Spinner width={40} height={40} label={t('loading', 'Loading')} />
      </div>
    );
  }

  const link = links?.[tab];
  const searchRisk = t(
    'telegram_search_risk',
    'Make sure the bot you add has exactly the username shown here. Adding any other bot gives a third party access to your channel or group.'
  );

  return (
    <>
      <div className="justify-center items-center flex flex-col pt-[16px]">
        {step ? (
          <div className="w-full text-center" onClick={copyText}>
            {t(
              'please_add_the_following_command_in_your_chat',
              'Please add the following command in your chat:'
            )}
            <div className="mt-[16px] flex">
              <div className="flex-1">
                <Input
                  label=""
                  value={`/connect ${word.current}`}
                  readOnly
                  name=""
                  disableForm={true}
                />
              </div>
              <Button>{t('copy', 'Copy')}</Button>
            </div>
            {!!link?.url && (
              <button
                type="button"
                className="mt-[16px] text-sm underline"
                onClick={back}
              >
                {t('back', 'Back')}
              </button>
            )}
            {slow && (
              <div className="mt-[16px] text-sm text-pqMuted">
                {t(
                  'telegram_still_waiting',
                  'Still waiting? Check that the bot is an admin of the chat where you posted the command.'
                )}
              </div>
            )}
          </div>
        ) : link?.url ? (
          <div className="flex w-full flex-col gap-[16px] pb-[4px]">
            <Tabs
              items={[
                {
                  key: 'channel',
                  label: t('telegram_channel_tab', 'Channel'),
                },
                { key: 'group', label: t('telegram_group_tab', 'Group') },
              ]}
              active={tab}
              onChange={(key) => setTab(key as TelegramChat)}
            />
            <div className="flex flex-col items-center gap-[10px]">
              <div className="text-[12px] text-pqMuted">
                {t('telegram_option_qr', 'Scan the QR code with your phone')}
              </div>
              <img
                src={link.qrCode}
                alt=""
                className="h-[200px] w-[200px] rounded-[8px] bg-pqQrPlate"
              />
            </div>
            <OrDivider label={t('or', 'or')} />
            <div className="flex flex-col items-center gap-[10px]">
              <div className="text-[12px] text-pqMuted">
                {t(
                  'telegram_option_link',
                  'Open the link on a device where Telegram is installed'
                )}
              </div>
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex h-[44px] items-center justify-center gap-[4px] rounded-[4px] bg-pqTelegram px-[16px] text-pqOnBrand"
              >
                <TelegramIcon />
                <div>{t('telegram_open_in_telegram', 'Open in Telegram')}</div>
              </a>
            </div>
            <OrDivider label={t('or', 'or')} />
            <div className="flex flex-col items-center gap-[10px]">
              <div className="flex items-center gap-[6px] text-[12px]">
                <span className="text-pqMuted">
                  {tab === 'channel'
                    ? t(
                        'telegram_option_search_channel',
                        'Search for the bot in Telegram and add it as an admin of your channel'
                      )
                    : t(
                        'telegram_option_search_group',
                        'Search for the bot in Telegram and add it as an admin of your group'
                      )}
                </span>
                <span
                  data-tooltip-id="tooltip"
                  data-tooltip-content={searchRisk}
                  aria-label={searchRisk}
                  role="img"
                  tabIndex={0}
                  className="flex cursor-help text-pqAmber"
                >
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    aria-hidden="true"
                  >
                    <path
                      d="M12 3L22 20H2L12 3Z"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinejoin="round"
                    />
                    <path
                      d="M12 10V14.5M12 17.5V17.6"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                    />
                  </svg>
                </span>
              </div>
              <strong>
                <bdi>@{links?.username}</bdi>
              </strong>
            </div>
            <div className="flex justify-end pt-[8px]">
              <Button onClick={loadAll}>
                {t('telegram_bot_added', 'I added the bot, continue')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div>
              {t('please_add', 'Please add')}{' '}
              <strong>
                <bdi>@{telegramBotName}</bdi>
              </strong>{' '}
              {t(
                'to_your_telegram_group_channel_and_click_here',
                'to your\n          telegram group / channel and click here:'
              )}
            </div>
            <div className="w-full mt-[16px]" onClick={loadAll}>
              <div className="cursor-pointer bg-pqTelegram h-[44px] rounded-[4px] flex justify-center items-center text-pqOnBrand gap-[4px]">
                <TelegramIcon />
                <div>{t('connect_telegram', 'Connect Telegram')}</div>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
};
