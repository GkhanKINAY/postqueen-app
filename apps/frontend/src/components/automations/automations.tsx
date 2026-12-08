'use client';

import { FC, useCallback, useMemo, useRef, useState } from 'react';
import clsx from 'clsx';
import { useRouter, useSearchParams } from 'next/navigation';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Slider } from '@gitroom/react/form/slider';
import SafeImage from '@gitroom/react/helpers/safe.image';
import { Tabs } from '@gitroom/react/ui/tabs';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import { PageContentSkeleton } from '@gitroom/frontend/components/layout/loading';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';
import { TwoColumnDetailDrawer } from '@gitroom/frontend/components/layout/two-column-detail-drawer';
import { ChannelsPageEmpty } from '@gitroom/frontend/components/ui/no-channels-art';
import { useIntegrationList } from '@gitroom/frontend/components/launches/helpers/use.integration.list';
import { useOpenReconnectInChannels } from '@gitroom/frontend/components/launches/use.open.reconnect';
import {
  ChannelAvatar,
  isBrandMark,
  PlatformMark,
} from '@gitroom/frontend/components/new-launch/channel.avatar';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import {
  AutomationDraft,
  AutomationModal,
} from '@gitroom/frontend/components/automations/automation.modal';
import {
  AutomationInterface,
  AutomationTypeInterface,
  useAutomations,
  useAutomationTypes,
} from '@gitroom/frontend/components/automations/use.automations';

// Creating, changing and deleting a comment automation needs a workspace
// admin (the API refuses the rest); everyone else sees them read-only.
export const useCanManageAutomations = () => {
  const user = useUser();
  return ['ADMIN', 'SUPERADMIN'].includes(user?.role!);
};

// One line about what a comment automation does: its trigger, what it sends
// and where it runs.
export const useAutomationSummary = () => {
  const t = useT();
  return useCallback(
    (
      automation: Pick<
        AutomationInterface,
        'trigger' | 'reply' | 'dm' | 'channels'
      >,
    ) => {
      const trigger =
        automation.trigger.match === 'any'
          ? t('comment_automation_any_comment', 'Any comment')
          : t(
              'comment_automation_with_keywords',
              'Comments with {{keywords}}',
              {
                keywords: automation.trigger.keywords.slice(0, 3).join(', '),
                interpolation: { escapeValue: false },
              },
            );
      const sends =
        automation.reply.length && automation.dm.length
          ? t(
              'comment_automation_sends_both',
              'Public reply and private message',
            )
          : automation.dm.length
            ? t('comment_automation_sends_dm', 'Private message')
            : t('comment_automation_sends_reply', 'Public reply');
      const where = automation.channels.length
        ? t('comment_automation_on_every_post', 'Every post of its channels')
        : t('comment_automation_on_picked_posts', 'Posts you pick');
      return [trigger, sends, where].join(' · ');
    },
    [t],
  );
};

export const openAutomationModal = (
  modals: ReturnType<typeof useModals>,
  title: string,
  props: Parameters<typeof AutomationModal>[0],
) =>
  modals.openModal({
    title,
    withCloseButton: true,
    size: '720px',
    maxSize: '96vw',
    children: <AutomationModal {...props} />,
  });

const StatusChip: FC<{ live: boolean }> = ({ live }) => {
  const t = useT();
  return (
    <span
      className={clsx(
        'grid h-[20px] shrink-0 place-items-center rounded-full px-[8px] text-[11px] font-[600]',
        live ? 'bg-pqOkSoft text-pqOk' : 'bg-pqSettings text-pqMuted',
      )}
    >
      {live
        ? t('comment_automation_live', 'Live')
        : t('comment_automation_paused', 'Paused')}
    </span>
  );
};

const IconButton: FC<{
  label: string;
  onClick: () => void;
  d: string;
  danger?: boolean;
}> = ({ label, onClick, d, danger }) => (
  <button
    type="button"
    onClick={onClick}
    aria-label={label}
    data-tooltip-id="tooltip"
    data-tooltip-content={label}
    className={clsx(
      'grid h-[30px] w-[30px] shrink-0 place-items-center rounded-pqSm text-pqMuted transition-colors hover:bg-pqHover',
      danger ? 'hover:text-pqDanger' : 'hover:text-pqText',
    )}
  >
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
      <path
        d={d}
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  </button>
);

const AutomationRow: FC<{
  automation: AutomationInterface;
  manage: boolean;
  edit: () => void;
  duplicate: () => void;
  reload: () => void;
}> = ({ automation, manage, edit, duplicate, reload }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const summary = useAutomationSummary();
  const activated = automation.activated;

  const changeActivation = useCallback(
    async (status: 'on' | 'off') => {
      const response = await fetch(`/automations/${automation.id}/activate`, {
        method: 'PUT',
        body: JSON.stringify({ status: status === 'on' }),
      });
      if (!response.ok) {
        const { message } = await response.json().catch(() => ({}));
        toaster.show(
          typeof message === 'string'
            ? message
            : t(
                'comment_automation_not_saved',
                'Could not save the comment automation',
              ),
          'warning',
        );
        return;
      }
      toaster.show(
        status === 'on'
          ? t('comment_automation_turned_on', '{{name}} is live', {
              name: automation.name,
              interpolation: { escapeValue: false },
            })
          : t('comment_automation_turned_off', '{{name}} is paused', {
              name: automation.name,
              interpolation: { escapeValue: false },
            }),
        'success',
      );
      reload();
    },
    [automation.id, automation.name, fetch, reload, t, toaster],
  );

  const remove = useCallback(async () => {
    if (
      !(await deleteDialog(
        t(
          'are_you_sure_you_want_to_delete',
          'Are you sure you want to delete {{name}}?',
          { name: automation.name, interpolation: { escapeValue: false } },
        ),
      ))
    ) {
      return;
    }
    const response = await fetch(`/automations/${automation.id}`, {
      method: 'DELETE',
    });
    if (!response.ok) {
      toaster.show(
        t('something_went_wrong', 'Something went wrong'),
        'warning',
      );
      return;
    }
    toaster.show(
      t('comment_automation_deleted', 'Comment automation deleted'),
      'success',
    );
    reload();
  }, [automation.id, automation.name, fetch, reload, t, toaster]);

  return (
    <div className="flex flex-col gap-[8px] border-b border-pqLine px-[15px] py-[14px] last:border-b-0">
      <div className="flex items-center gap-[11px]">
        {manage ? (
          <button
            type="button"
            onClick={edit}
            className="min-w-0 flex-1 truncate text-start text-[13.5px] font-[600] text-pqText hover:underline"
          >
            {automation.name}
          </button>
        ) : (
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-[600] text-pqText">
            {automation.name}
          </span>
        )}
        <StatusChip live={activated} />
        {manage && (
          <Slider
            value={activated ? 'on' : 'off'}
            onChange={changeActivation}
            fill={true}
            label={automation.name}
          />
        )}
      </div>
      <div className="text-[12.5px] leading-[1.55] text-pqMuted">
        {summary(automation)}
      </div>
      <div className="flex flex-wrap items-center gap-[12px]">
        <div className="flex min-w-0 flex-1 items-center gap-[14px] text-[12px] text-pqSoft">
          <span>
            {t('comment_automation_sent', 'Sent')}{' '}
            <span className="font-[600] tabular-nums text-pqText">
              {automation.stats.sent}
            </span>
          </span>
          <span>
            {t('comment_automation_failed', 'Failed')}{' '}
            <span
              className={clsx(
                'font-[600] tabular-nums',
                automation.stats.failed ? 'text-pqDanger' : 'text-pqText',
              )}
            >
              {automation.stats.failed}
            </span>
          </span>
        </div>
        {manage && (
          <div className="flex shrink-0 items-center gap-[2px]">
            <IconButton
              label={t('edit', 'Edit')}
              onClick={edit}
              d="M4 20h4L19 9l-4-4L4 16v4ZM13.5 6.5l4 4"
            />
            <IconButton
              label={t('comment_automation_duplicate', 'Duplicate')}
              onClick={duplicate}
              d="M9 9h10v10H9V9ZM5 15V5h10"
            />
            <IconButton
              label={t('delete', 'Delete')}
              onClick={remove}
              danger={true}
              d="M5 7h14M10 11v6M14 11v6M6 7l1 12h10l1-12M9 7V4h6v3"
            />
          </div>
        )}
      </div>
    </div>
  );
};

type Status = 'all' | 'live' | 'paused';

const AutomationsList: FC<{
  type: AutomationTypeInterface;
  automations: AutomationInterface[];
  channels: any[];
  reload: () => unknown;
}> = ({ type, automations, channels, reload }) => {
  const t = useT();
  const modals = useModals();
  const manage = useCanManageAutomations();
  const openReconnect = useOpenReconnectInChannels();
  const [status, setStatus] = useState<Status>('all');

  const open = useCallback(
    (automation?: AutomationInterface, draft?: AutomationDraft) =>
      openAutomationModal(
        modals,
        automation
          ? t('comment_automation_edit', 'Edit comment automation')
          : t('comment_automation_new', 'New comment automation'),
        { type, automation, draft, reload },
      ),
    [modals, reload, t, type],
  );

  const duplicate = useCallback(
    (automation: AutomationInterface) =>
      open(undefined, {
        name: t('comment_automation_copy_of', 'Copy of {{name}}', {
          name: automation.name,
          interpolation: { escapeValue: false },
        }).slice(0, 100),
        match: automation.trigger.match,
        keywords: automation.trigger.keywords,
        exclude: automation.trigger.exclude,
        reply: automation.reply,
        dm: automation.dm,
        channels: automation.channels,
      }),
    [open, t],
  );

  // The channels of this platform whose permissions do not allow every
  // action yet: connected before comment automations, or a permission was
  // declined. A reconnect asks for them again.
  const needsReconnect = useMemo(
    () =>
      channels.filter(
        (channel: any) =>
          !channel.disabled &&
          type.actions.some(
            (action) => !(channel.automations || []).includes(action.type),
          ),
      ),
    [channels, type],
  );

  const live = automations.filter((p) => p.activated);
  const paused = automations.filter((p) => !p.activated);
  const shown =
    status === 'live' ? live : status === 'paused' ? paused : automations;

  return (
    <div className="flex flex-col gap-[16px]">
      <div className="flex flex-wrap items-start gap-[12px]">
        <div className="flex min-w-0 flex-1 flex-col gap-[4px]">
          <h2 className="truncate text-[16px] font-[600] text-pqText">
            {type.name.split('\n')[0]}
          </h2>
          <div className="text-[12.5px] leading-[1.55] text-pqMuted">
            {t(
              'comment_automations_description',
              'Reply to comments and send a private message to the people who comment. Pick a comment automation on a post when you schedule it, or run it on every post of a channel.',
            )}
          </div>
        </div>
        {manage && (
          <button
            type="button"
            onClick={() => open()}
            className="h-[34px] shrink-0 rounded-pqSm bg-pqBrand px-[14px] text-[13px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover"
          >
            {t('comment_automation_new', 'New comment automation')}
          </button>
        )}
      </div>

      {!!needsReconnect.length && (
        <div
          role="status"
          className="flex flex-col gap-[10px] rounded-pqMd bg-pqAmberSoft p-[14px]"
        >
          <div className="text-[13px] leading-[1.5] text-pqText">
            {t(
              'comment_automation_reconnect_needed',
              'Reconnect these channels to allow replies and private messages. Nothing is sent from them until then.',
            )}
          </div>
          <div className="flex flex-wrap gap-[8px]">
            {needsReconnect.map((channel: any) => (
              <button
                key={channel.id}
                type="button"
                onClick={() => openReconnect(channel.id)}
                className="flex h-[34px] max-w-full items-center gap-[8px] rounded-full bg-pqInner pe-[12px] ps-[4px] text-[12.5px] font-[600] text-pqText shadow-[inset_0_0_0_1px_var(--border)] hover:bg-pqHover"
              >
                <ChannelAvatar integration={channel} size={26} rounded="full" />
                <span className="truncate">{channel.name}</span>
                <span className="text-pqMuted">
                  {t('reconnect', 'Reconnect')}
                </span>
              </button>
            ))}
          </div>
        </div>
      )}

      {!automations.length ? (
        <div className="flex flex-col items-center gap-[10px] rounded-pqMd bg-pqPop px-[20px] py-[36px] text-center shadow-[inset_0_0_0_1px_var(--border)]">
          <div className="text-[15px] font-[600] text-pqText">
            {t('comment_automations_empty_title', 'No comment automations yet')}
          </div>
          <div className="max-w-[420px] text-[12.5px] leading-[1.55] text-pqMuted">
            {manage
              ? t(
                  'comment_automations_empty_description',
                  'Someone comments a keyword on your post, PostQueen replies under the comment and sends them your link in a private message.',
                )
              : t(
                  'comment_automations_ask_admin',
                  'Ask an admin of this workspace to create one.',
                )}
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-[10px]">
          <div className="flex flex-wrap items-end justify-between gap-[8px]">
            <Tabs
              items={[
                {
                  key: 'all',
                  label: `${t('all', 'All')} ${automations.length}`,
                },
                {
                  key: 'live',
                  label: `${t('comment_automation_live', 'Live')} ${
                    live.length
                  }`,
                },
                {
                  key: 'paused',
                  label: `${t('comment_automation_paused', 'Paused')} ${
                    paused.length
                  }`,
                },
              ]}
              active={status}
              onChange={(key) => setStatus(key as Status)}
            />
            <div className="pb-[6px] text-[11.5px] text-pqSoft">
              {t(
                'comment_automation_last_30_days',
                'Results of the last 30 days',
              )}
            </div>
          </div>
          {!shown.length ? (
            <div className="py-[24px] text-center text-[12.5px] text-pqMuted">
              {status === 'live'
                ? t(
                    'comment_automation_none_live',
                    'No comment automation is live',
                  )
                : t(
                    'comment_automation_none_paused',
                    'No comment automation is paused',
                  )}
            </div>
          ) : (
            <div className="overflow-hidden rounded-pqMd bg-pqPop shadow-[inset_0_0_0_1px_var(--border)]">
              {shown.map((automation) => (
                <AutomationRow
                  key={automation.id}
                  automation={automation}
                  manage={manage}
                  edit={() => open(automation)}
                  duplicate={() => duplicate(automation)}
                  reload={reload}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export const Automations = () => {
  const t = useT();
  const router = useRouter();
  const user = useUser();
  const { billingEnabled } = useVariables();
  const { mobile, touch } = useViewport();
  const rowRef = useRef<HTMLDivElement>(null);
  // Channels links here with its platform (`?platform=`), which opens it
  const searchParams = useSearchParams();
  const [current, setCurrent] = useState(searchParams.get('platform') || '');
  const [detailOpen, setDetailOpen] = useState(!!searchParams.get('platform'));
  const closeDetail = useCallback(() => setDetailOpen(false), []);

  const {
    data: types,
    isLoading: typesLoading,
    error: typesError,
    mutate: mutateTypes,
  } = useAutomationTypes();
  const {
    data: channels,
    isLoading: channelsLoading,
    error: channelsError,
    mutate: mutateChannels,
  } = useIntegrationList();
  const {
    data: automations,
    isLoading: automationsLoading,
    error: automationsError,
    mutate,
  } = useAutomations();

  // only the platforms the workspace has a channel of
  const platforms = useMemo(
    () =>
      (types || []).filter((type) =>
        (channels || []).some(
          (channel: any) => channel.identifier === type.identifier,
        ),
      ),
    [types, channels],
  );
  const platform =
    platforms.find((p) => p.identifier === current) || platforms[0];

  const reload = useCallback(() => mutate(), [mutate]);

  if (typesLoading || channelsLoading || automationsLoading) {
    return <PageContentSkeleton />;
  }

  const action = (label: string, onClick: () => void) => (
    <button
      type="button"
      onClick={onClick}
      className={clsx(
        'mt-[4px] rounded-pqSm bg-pqBrand px-[14px] text-[13px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover',
        touch ? 'h-[44px] min-h-[44px] px-[18px]' : 'h-[34px]',
      )}
    >
      {label}
    </button>
  );

  if (typesError || channelsError || automationsError) {
    return (
      <div className="flex flex-1 flex-col bg-pqInner">
        <ChannelsPageEmpty
          title={t('something_went_wrong', 'Something went wrong')}
          description={t(
            'comment_automations_not_loaded',
            'Comment automations could not be loaded. Please try again.',
          )}
          action={action(t('comment_automation_try_again', 'Try again'), () => {
            mutateTypes();
            mutateChannels();
            mutate();
          })}
        />
      </div>
    );
  }

  // The plan has no comment automations: creating one would only be refused.
  if (billingEnabled && user && !user.tier?.automation_runs) {
    return (
      <div className="flex flex-1 flex-col bg-pqInner">
        <ChannelsPageEmpty
          title={t(
            'comment_automations_need_a_plan',
            'Comment automations are part of the paid plans',
          )}
          action={action(t('upgrade', 'Upgrade'), () =>
            router.push('/billing'),
          )}
        />
      </div>
    );
  }

  if (!platform) {
    return (
      <div className="flex flex-1 flex-col bg-pqInner">
        <ChannelsPageEmpty
          title={t(
            'comment_automations_need_a_channel',
            'Connect Facebook or Instagram first',
          )}
          description={t(
            'comment_automations_supported_channels',
            'Comment automations work on Facebook Pages and Instagram. Connect one of those to start.',
          )}
          action={action(t('connect_a_channel', 'Connect a channel'), () =>
            router.push('/channels?add=1'),
          )}
        />
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      className="relative flex min-h-0 flex-1 gap-[1px] bg-pqLine"
    >
      <div
        className={clsx(
          'relative flex shrink-0 flex-col bg-pqInner',
          mobile ? 'w-full max-w-full' : 'w-[260px] flex-[0_0_260px]',
        )}
      >
        <div className="flex shrink-0 items-baseline gap-[7px] border-b border-pqLine p-[16px_14px_12px]">
          <span className="whitespace-nowrap text-[12px] font-[600] uppercase tracking-[0.06em] text-pqMuted">
            {t('comment_automations', 'Comment automations')}
          </span>
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-[2px] overflow-y-auto overflow-x-hidden p-[8px]">
          {platforms.map((type) => {
            const selected = platform.identifier === type.identifier;
            const live = (automations || []).filter(
              (p) => p.platform === type.identifier && p.activated,
            ).length;
            const [name, detail] = type.name.split('\n');
            return (
              <button
                type="button"
                key={type.identifier}
                aria-pressed={selected}
                onClick={() => {
                  setCurrent(type.identifier);
                  setDetailOpen(true);
                }}
                className={clsx(
                  'flex items-center gap-[10px] rounded-pqSm py-[7px] pe-[6px] ps-[9px] text-start transition-colors',
                  selected ? 'bg-pqNavActive' : 'hover:bg-pqHover',
                )}
              >
                {isBrandMark(type.identifier) ? (
                  <PlatformMark identifier={type.identifier} size={32} />
                ) : (
                  <SafeImage
                    src={`/icons/platforms/${type.identifier}.png`}
                    alt=""
                    width={32}
                    height={32}
                    className="h-[32px] w-[32px] shrink-0 rounded-full"
                  />
                )}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14px] text-pqText">
                    {name}
                  </span>
                  <span className="block truncate text-[12px] text-pqMuted">
                    {[
                      detail,
                      live
                        ? t(
                            'comment_automations_live_count',
                            '{{count}} live',
                            {
                              count: live,
                            },
                          )
                        : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <TwoColumnDetailDrawer
        open={detailOpen}
        onClose={closeDetail}
        label={platform.name.split('\n')[0]}
        anchorRef={rowRef}
        scrollResetKey={platform.identifier}
        className="bg-pqInner px-[22px] pb-[40px] pt-[18px]"
      >
        <AutomationsList
          key={platform.identifier}
          type={platform}
          automations={(automations || []).filter(
            (automation) => automation.platform === platform.identifier,
          )}
          channels={(channels || []).filter(
            (channel: any) => channel.identifier === platform.identifier,
          )}
          reload={reload}
        />
      </TwoColumnDetailDrawer>
    </div>
  );
};
