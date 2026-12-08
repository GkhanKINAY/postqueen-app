'use client';

import { FC, useCallback, useMemo, useState } from 'react';
import clsx from 'clsx';
import { useWatch } from 'react-hook-form';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Select } from '@gitroom/react/form/select';
import { FormSection } from '@gitroom/react/form/form.section';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useExistingData } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import { useIntegrationList } from '@gitroom/frontend/components/launches/helpers/use.integration.list';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import {
  openAutomationModal,
  useAutomationSummary,
  useCanManageAutomations,
} from '@gitroom/frontend/components/automations/automations';
import {
  AutomationInterface,
  useAutomationRuns,
  useAutomations,
  useAutomationTypes,
} from '@gitroom/frontend/components/automations/use.automations';

// The comment automation that answers the comments of the post on this
// channel. It is kept in the channel's settings form and saved on the post
// (manage.modal takes it out of the settings). Rendered only for a platform
// with comment automations, which is none while they are off.
export const AutomationSelect: FC = () => {
  const t = useT();
  const form = useSettings();
  const modals = useModals();
  const manage = useCanManageAutomations();
  const summary = useAutomationSummary();
  const { integration, value } = useIntegration();
  const existingData = useExistingData();
  const { data: channels, isLoading: channelsLoading } = useIntegrationList();
  const { data: types } = useAutomationTypes();
  const {
    data: automations,
    mutate,
    isLoading: automationsLoading,
    error: automationsError,
  } = useAutomations();
  const automationId: string =
    useWatch({ control: form.control, name: 'automationId' }) || '';
  const [showRuns, setShowRuns] = useState(false);

  const type = (types || []).find(
    (p) => p.identifier === integration?.identifier,
  );

  // the actions the channel's permissions allow, from the channel list
  const allowed: string[] = useMemo(
    () =>
      (channels || []).find((p: any) => p.id === integration?.id)
        ?.automations || [],
    [channels, integration?.id],
  );
  // nothing is blocked before the channel list has answered: an empty list
  // there is "not loaded yet", not "no permissions"
  const blocked = useCallback(
    (automation: AutomationInterface) =>
      !channelsLoading &&
      [automation.reply.length ? 'reply' : '', automation.dm.length ? 'dm' : '']
        .filter(Boolean)
        .some((action) => !allowed.includes(action)),
    [allowed, channelsLoading],
  );

  const list = useMemo(
    () =>
      (automations || []).filter(
        (automation) =>
          automation.platform === integration?.identifier &&
          (automation.activated || automation.id === automationId),
      ),
    [automations, integration?.identifier, automationId],
  );
  const selected = list.find((p) => p.id === automationId);

  // the post this channel already has, to show who its automation reached
  const postId =
    existingData?.integration === integration?.id
      ? existingData?.posts?.[0]?.id
      : existingData?.siblings?.find((p) => p.integration === integration?.id)
          ?.posts?.[0]?.id;
  const { data: runs } = useAutomationRuns(
    postId && automationId ? postId : undefined,
  );

  // a comment automation that runs on every post of this channel
  const channelAutomation = list.find(
    (automation) =>
      automation.activated &&
      (automation.channels || []).includes(integration?.id || ''),
  );

  // the post does not tell people which word to comment
  const content = stripHtmlValidation(
    'none',
    value?.[0]?.content || '',
  ).toLowerCase();
  const missingKeyword =
    !!selected &&
    selected.trigger.match !== 'any' &&
    !!selected.trigger.keywords.length &&
    !!content.trim() &&
    !selected.trigger.keywords.some((p) => content.includes(p.toLowerCase()))
      ? selected.trigger.keywords[0]
      : '';

  const pick = useCallback(
    (id: string) => form.setValue('automationId', id, { shouldDirty: true }),
    [form],
  );

  const create = useCallback(() => {
    if (!type) {
      return;
    }
    openAutomationModal(
      modals,
      t('comment_automation_new', 'New comment automation'),
      { type, draft: { scope: 'posts' }, reload: mutate, onSaved: pick },
    );
  }, [modals, mutate, pick, t, type]);

  if (!type) {
    return null;
  }

  // The post's automation stays in the form whatever is drawn below: a
  // list that is loading or failed must never read as "no automation".
  const field = <input type="hidden" {...form.register('automationId')} />;

  if (automationsLoading) {
    return (
      <FormSection>
        {field}
        <Skeleton className="h-[40px] w-full rounded-[10px]" />
      </FormSection>
    );
  }

  if (automationsError) {
    return (
      <FormSection>
        {field}
        <div className="text-[12.5px] leading-[1.45] text-pqMuted">
          {t(
            'comment_automations_not_loaded',
            'Comment automations could not be loaded. Please try again.',
          )}
        </div>
      </FormSection>
    );
  }

  return (
    <FormSection>
      {field}
      <Select
        label={t('comment_automation', 'Comment automation')}
        name="automationId"
        disableForm={true}
        hideErrors={true}
        value={automationId}
        onChange={(event) => pick(event.target.value)}
      >
        <option value="">
          {t('comment_automation_none', 'No comment automation')}
        </option>
        {list.map((automation) => (
          <option
            key={automation.id}
            value={automation.id}
            disabled={blocked(automation) && automation.id !== automationId}
          >
            {automation.name}
          </option>
        ))}
      </Select>
      <div className="text-[12.5px] leading-[1.45] text-pqMuted">
        {t(
          'comment_automation_select_description',
          'Reply to the comments of this post and send a private message to the people who comment.',
        )}
      </div>
      {!!selected && (
        <div className="text-[12.5px] leading-[1.45] text-pqMuted">
          {summary(selected)}
        </div>
      )}
      {manage && (
        <button
          type="button"
          onClick={create}
          className="h-[30px] self-start rounded-pqSm bg-pqBtnSimple px-[12px] text-[12.5px] font-[600] text-pqText hover:bg-pqHover"
        >
          {t('comment_automation_new', 'New comment automation')}
        </button>
      )}
      {!!missingKeyword && (
        <div className="text-[12.5px] leading-[1.45] text-pqMuted">
          {t(
            'comment_automation_mention_keyword',
            'Tip: ask people to comment {{keyword}} in your post, so they know what to write.',
            { keyword: missingKeyword, interpolation: { escapeValue: false } },
          )}
        </div>
      )}
      {!automationId && !!channelAutomation && (
        <div className="text-[12.5px] leading-[1.45] text-pqMuted">
          {t(
            'comment_automation_channel_default',
            'Every post of this channel uses {{name}}',
            {
              name: channelAutomation.name,
              interpolation: { escapeValue: false },
            },
          )}
        </div>
      )}
      {!!selected && !selected.activated && (
        <div className="rounded-pqSm bg-pqAmberSoft p-[10px] text-[12.5px] leading-[1.45] text-pqText">
          {t(
            'comment_automation_selected_paused',
            'This comment automation is paused. Turn it on in Comment automations to answer the comments of this post.',
          )}
        </div>
      )}
      {list.some(blocked) && (
        <div className="rounded-pqSm bg-pqAmberSoft p-[10px] text-[12.5px] leading-[1.45] text-pqText">
          {t(
            'comment_automation_reconnect_channel',
            'Reconnect this channel in Channels to allow replies and private messages.',
          )}
        </div>
      )}
      {!!runs?.stats && (
        <div className="flex flex-col gap-[8px]">
          <div className="flex flex-wrap items-center gap-[14px] text-[12px] text-pqSoft">
            <span>
              {t('comment_automation_sent', 'Sent')}{' '}
              <span className="font-[600] tabular-nums text-pqText">
                {runs.stats.sent}
              </span>
            </span>
            <span>
              {t('comment_automation_failed', 'Failed')}{' '}
              <span
                className={clsx(
                  'font-[600] tabular-nums',
                  runs.stats.failed ? 'text-pqDanger' : 'text-pqText',
                )}
              >
                {runs.stats.failed}
              </span>
            </span>
            <span>
              {t('comment_automation_waiting', 'Waiting')}{' '}
              <span className="font-[600] tabular-nums text-pqText">
                {runs.stats.queued}
              </span>
            </span>
            {!!runs.runs?.length && (
              <button
                type="button"
                onClick={() => setShowRuns(!showRuns)}
                className="text-pqMuted hover:text-pqText hover:underline"
              >
                {showRuns
                  ? t('comment_automation_hide_people', 'Hide the people')
                  : t('comment_automation_show_people', 'Show the people')}
              </button>
            )}
          </div>
          {showRuns && !!runs.runs?.length && (
            <div className="max-h-[240px] overflow-y-auto rounded-pqSm bg-pqInner shadow-[inset_0_0_0_1px_var(--border)]">
              {runs.runs.map((run) => (
                <div
                  key={run.id}
                  className="flex min-w-0 flex-col gap-[2px] border-b border-pqLine px-[10px] py-[8px] text-[12.5px] last:border-b-0"
                >
                  <div className="flex min-w-0 items-center gap-[8px]">
                    <span
                      className={clsx(
                        'shrink-0 text-[11px] font-[600] uppercase tracking-[0.04em]',
                        run.status === 'SENT' && 'text-pqOk',
                        run.status === 'FAILED' && 'text-pqDanger',
                        (run.status === 'SKIPPED' || run.status === 'QUEUED') &&
                          'text-pqSoft',
                      )}
                    >
                      {run.status === 'SENT'
                        ? t('comment_automation_sent', 'Sent')
                        : run.status === 'FAILED'
                          ? t('comment_automation_failed', 'Failed')
                          : run.status === 'SKIPPED'
                            ? t('comment_automation_skipped', 'Skipped')
                            : t('comment_automation_waiting', 'Waiting')}
                    </span>
                    <span className="shrink-0 font-[600] text-pqText">
                      {run.senderName ||
                        t('comment_automation_someone', 'Someone')}
                    </span>
                    <span className="truncate text-pqMuted">{run.text}</span>
                  </div>
                  {!!run.reason && (
                    <div className="break-words text-[12px] text-pqSoft">
                      {run.reason}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </FormSection>
  );
};
