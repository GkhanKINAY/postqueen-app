'use client';

import React, {
  FC,
  ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { AddEditModalProps } from '@gitroom/frontend/components/new-launch/add.edit.modal';
import clsx from 'clsx';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { PicksSocialsComponent } from '@gitroom/frontend/components/new-launch/picks.socials.component';
import { EditorWrapper } from '@gitroom/frontend/components/new-launch/editor';
import { SelectCurrent } from '@gitroom/frontend/components/new-launch/select.current';
import { ShowAllProviders } from '@gitroom/frontend/components/new-launch/providers/show.all.providers';
import { useExistingData } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import { usePostErrorText } from '@gitroom/frontend/components/launches/helpers/use.post.error.text';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';
import {
  ComposePublishedAt,
  ComposeWhen,
  PostAgainDialog,
} from '@gitroom/frontend/components/new-launch/compose.when';
import { ComposeNotify } from '@gitroom/frontend/components/new-launch/compose.notify';
import {
  PQ_NOTIFY_SETTING,
  postWantsPublishNotice,
} from '@gitroom/helpers/utils/post.publish.notice';
import { useDateFormat } from '@gitroom/frontend/components/launches/helpers/date.format';
import { useShallow } from 'zustand/react/shallow';
import { useSWRConfig } from 'swr';
import { usePublishCreditsConfirm } from '@gitroom/frontend/components/new-launch/compose.credits';
import { RepeatComponent } from '@gitroom/frontend/components/launches/repeat.component';
import { canJustUpdateDate } from '@gitroom/frontend/components/launches/calendar.drop';
import { TagsComponent } from '@gitroom/frontend/components/launches/tags.component';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  ModalFormActions,
  useModals,
} from '@gitroom/frontend/components/layout/new-modal';
import { channelNameWithHandle } from '@gitroom/frontend/components/channels/channel-handle';
import {
  ChannelAvatar,
  isBrandMark,
} from '@gitroom/frontend/components/new-launch/channel.avatar';
import { sortBy } from 'lodash';
import { SelectCustomer } from '@gitroom/frontend/components/launches/select.customer';
import { DummyCodeComponent } from '@gitroom/frontend/components/new-launch/dummy.code.component';
import {
  ComposeAiAssistant,
  ComposeAiBindings,
  ComposeAiRail,
  CopilotMark,
  StudioRail,
  StudioRailProvider,
  StudioRailTabs,
  useComposerThread,
} from '@gitroom/frontend/components/new-launch/compose.ai.assistant';
import { PQ_AI_THREAD_SETTING } from '@gitroom/helpers/utils/copilot.context';
import { CreationMethodBadge } from '@gitroom/frontend/components/launches/creation.method.badge';
import {
  CloseIcon,
  ExpandIcon,
  CollapseIcon,
  TrashIcon,
  ChevronDownIcon,
  ScheduleIcon,
  SendIcon,
  DraftIcon,
  DuplicateIcon,
  RepeatIcon,
} from '@gitroom/frontend/components/ui/icons';
import { useHasScroll } from '@gitroom/frontend/components/ui/is.scroll.hook';
import { useShortlinkPreference } from '@gitroom/frontend/components/settings/shortlink-preference.component';
import dayjs from 'dayjs';
import { Button } from '@gitroom/react/form/button';
import {
  PQ_COMPOSER_SPLIT_MIN,
  useViewport,
} from '@gitroom/frontend/components/layout/use.viewport';
import { useCalendar } from '@gitroom/frontend/components/launches/calendar.context';
import { useClickOutside } from '@mantine/hooks';
import { useAnchoredPopover } from '@gitroom/frontend/components/layout/use.anchored.popover';
import { Spinner } from '@gitroom/react/ui/spinner';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { isUnconfirmedPostError } from '@gitroom/helpers/utils/post.error.message';
import { MediaSettingsSection } from '@gitroom/frontend/components/new-launch/media.settings.section';
import {
  fromUtc,
  newDayjs,
} from '@gitroom/frontend/components/layout/set.timezone';

/** Side-by-side editor + preview once the viewport can hold a 420px preview. */
export const COMPOSER_SPLIT_MIN = PQ_COMPOSER_SPLIT_MIN;

export type ComposerPane = 'edit' | 'preview' | 'schedule';

const postHasPreviewableContent = (
  global: { content?: string; media?: unknown[] }[],
  internal: { integrationValue: { content?: string; media?: unknown[] }[] }[]
) => {
  const items = [...global, ...internal.flatMap((item) => item.integrationValue)];
  return items.some(
    (item) =>
      stripHtmlValidation('normal', item.content || '', true).trim().length >
        0 || (item.media?.length ?? 0) > 0
  );
};

const ComposerStepTabs: FC<{
  pane: ComposerPane;
  phone: boolean;
  onPane: (pane: ComposerPane) => void;
}> = ({ pane, phone, onPane }) => {
  const t = useT();
  const steps = (
    phone
      ? [
          ['edit', t('write', 'Write')],
          ['preview', t('preview', 'Preview')],
          ['schedule', t('schedule', 'Schedule')],
        ]
      : [
          ['edit', t('edit', 'Edit')],
          ['preview', t('preview', 'Preview')],
        ]
  ) as ReadonlyArray<readonly [ComposerPane, string]>;

  return (
    <div
      role="tablist"
      aria-label={t('create_post_title', 'Create Post')}
      className={clsx(
        'flex rounded-pqSm bg-pqSettings p-[2px]',
        phone && 'w-full'
      )}
    >
      {steps.map(([id, label]) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={pane === id}
          onClick={() => onPane(id)}
          className={clsx(
            'h-[44px] min-w-[44px] flex-1 rounded-[6px] px-[10px] text-[12.5px] font-[600]',
            pane === id ? 'bg-pqInner text-pqText shadow-pqE1' : 'text-pqSoft'
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );
};

export const ManageModal: FC<AddEditModalProps> = (props) => {
  const t = useT();
  const postErrorTooltip = usePostErrorText();
  const fetch = useFetch();
  // Scheduling sets credits aside, and a draft or a delete hands them back.
  const { mutate: mutateKey } = useSWRConfig();
  const confirmPublishCredits = usePublishCreditsConfirm();
  const { mobile, touch, splitComposer } = useViewport();
  const compactChrome = !splitComposer;
  const compactFooter = touch;
  const phoneFlow = mobile;
  const [composerPane, setComposerPane] = useState<ComposerPane>('edit');
  const [studioRail, setStudioRail] = useState<StudioRail>('assistant');
  const [maximized, setMaximized] = useState(false);
  // Desktop default: one right rail, AI Copilot first. Post Preview is
  // revealed once when text or media appears.
  // Full screen keeps write | preview | AI as three columns.
  const tabbedRail = !compactChrome && !maximized;
  const previewRevealedRef = useRef(false);
  const ref = useRef(null);
  const existingData = useExistingData();
  const copilotThread = useComposerThread();
  const { automations } = useVariables();
  const [loading, setLoading] = useState(false);
  const [postNowOpen, setPostNowOpen] = useState(false);
  const [notifyOnPublish, setNotifyOnPublish] = useState(() =>
    postWantsPublishNotice(existingData.settings)
  );
  const toaster = useToaster();
  const { dropPostGroupFromView } = useCalendar();
  const modal = useModals();
  const { formatShortWeekdayTime } = useDateFormat();
  const { data: shortlinkPreferenceData } = useShortlinkPreference();
  const { referenceRef: postNowRef, floatingRef: postNowMenuRef } =
    useAnchoredPopover<HTMLDivElement, HTMLDivElement>(postNowOpen, 'end', {
      offsetPx: 6,
      placement: 'top-end',
      matchWidth: true,
    });
  const postNowClickRef = useClickOutside(() => {
    if (postNowOpen) {
      setPostNowOpen(false);
    }
  });

  const { addEditSets, mutate, customClose, dummy, duplicatePost, onClose } =
    props;
  // The composer's own way out. Opened from the post search it closes just
  // itself and leaves the search open; everywhere else it closes every modal.
  const closeComposer = useCallback(
    () => (onClose || modal.closeAll)(),
    [onClose, modal]
  );
  // A published post is already out there: Update would only rewrite our copy,
  // and the time is history. Offer Duplicate instead of scheduling controls.
  const publishedView =
    existingData?.posts?.[0]?.state === 'PUBLISHED' && !!duplicatePost;

  const {
    selectedIntegrations,
    hide,
    date,
    setDate,
    repeater,
    setRepeater,
    tags,
    setTags,
    integrations,
    setSelectedIntegrations,
    locked,
    current,
    activateExitButton,
    setHide,
    global,
    internal,
    channelDates,
    setChannelDate,
  } = useLaunchStore(
    useShallow((state) => ({
      hide: state.hide,
      setHide: state.setHide,
      date: state.date,
      setDate: state.setDate,
      channelDates: state.channelDates,
      setChannelDate: state.setChannelDate,
      current: state.current,
      repeater: state.repeater,
      setRepeater: state.setRepeater,
      tags: state.tags,
      setTags: state.setTags,
      selectedIntegrations: state.selectedIntegrations,
      integrations: state.integrations,
      setSelectedIntegrations: state.setSelectedIntegrations,
      locked: state.locked,
      activateExitButton: state.activateExitButton,
      global: state.global,
      internal: state.internal,
    }))
  );

  const hasChannels = selectedIntegrations.length > 0;

  // The channels the post already has, each its own post (upstream
  // a194e3f4), in the order of the channels at the top of the editor, and
  // the one in view, or the one that was opened.
  // A sibling whose channel is gone is not in the editor, so it is left out
  // of what the editor saves, asks about and deletes.
  const existingPosts = sortBy(
    [
      existingData,
      ...(existingData.siblings || []).filter((sibling) =>
        integrations.some((p) => p.id === sibling.integration)
      ),
    ],
    (p) => integrations.findIndex((i) => i.id === p.integration)
  );
  const hasSiblings = existingPosts.length > 1;
  const channel =
    existingPosts.find((p) => p.integration === current) || existingData;
  const channelName = (integrationId: string) =>
    integrations.find((p) => p.id === integrationId)?.name || '';
  // The channel's date already passed.
  const passed = (p: (typeof existingPosts)[number]) =>
    dayjs().isAfter((channelDates[p.integration] || date).utc());
  // The channel is scheduled and still waits for the date it was saved with.
  const waiting = (p: (typeof existingPosts)[number]) =>
    p.posts?.[0]?.state === 'QUEUE' &&
    dayjs().isBefore(dayjs.utc(p.posts[0].publishDate));
  // A channel of the post as the channel checklists list it.
  const channelRow = (p: (typeof existingPosts)[number]) => {
    const integration = integrations.find((i) => i.id === p.integration);
    const state = p.posts?.[0]?.state;
    return {
      id: p.integration,
      name: integration?.name,
      picture: integration?.picture,
      identifier: integration?.identifier,
      status:
        state === 'PUBLISHED'
          ? t('post_state_published', 'Published')
          : state === 'ERROR'
          ? t('post_state_error', 'Failed')
          : state === 'DRAFT'
          ? t('post_state_draft', 'Draft')
          : passed(p) && !waiting(p)
          ? t('channel_posting_now', 'Posting now')
          : t('post_state_scheduled', 'Scheduled'),
    };
  };

  // The other channels of a post being edited show and move only their own
  // time; the one that was opened, and every new post, use the post's.
  const channelDate = channelDates[current];
  const pickerDate = channelDate || date;
  const setPickerDate = useCallback(
    (newDate: dayjs.Dayjs) => {
      if (channelDate) {
        setChannelDate(current, newDate);
        return;
      }
      setDate(newDate);
    },
    [channelDate, current, setChannelDate, setDate]
  );
  const pickerLabel =
    hasSiblings && current !== 'global'
      ? t('channel_time_for', 'Time for {{name}}', {
          name: channelName(current),
          interpolation: { escapeValue: false },
        })
      : undefined;
  const setRail = useCallback(
    (rail: StudioRail) => {
      setStudioRail(rail);
      if (compactChrome && rail === 'assistant') {
        setComposerPane('preview');
      }
    },
    [compactChrome]
  );

  useEffect(() => {
    if (hide) {
      setHide(false);
    }
  }, [hide]);

  useEffect(() => {
    if (previewRevealedRef.current || !hasChannels) {
      return;
    }
    if (!postHasPreviewableContent(global, internal)) {
      return;
    }
    previewRevealedRef.current = true;
    setStudioRail('preview');
  }, [global, internal, hasChannels]);

  useEffect(() => {
    if (!hasChannels && composerPane !== 'edit') {
      setComposerPane('edit');
    }
  }, [hasChannels, composerPane]);

  // Schedule is a phone-only column. Leaving the mobile bucket while that
  // pane is selected would hide both Edit and Preview with nothing to show.
  useEffect(() => {
    if (!phoneFlow && composerPane === 'schedule') {
      setComposerPane('edit');
    }
  }, [phoneFlow, composerPane]);

  const changeCustomer = useCallback(
    (customer: string) => {
      const neededIntegrations = integrations.filter(
        (p) => p?.customer?.id === customer
      );
      setSelectedIntegrations(
        neededIntegrations.map((p) => ({
          settings: {},
          selectedIntegrations: p,
        }))
      );
    },
    [integrations]
  );

  const askClose = useCallback(async () => {
    if (!activateExitButton || dummy) {
      return;
    }

    // Nothing picked and nothing written: there is no data to lose, so the
    // confirmation would only be in the way.
    const nothingToLose =
      selectedIntegrations.length === 0 &&
      !postHasPreviewableContent(global, internal);

    if (
      nothingToLose ||
      (await deleteDialog(
        t(
          'are_you_sure_you_want_to_close_this_modal_all_data_will_be_lost',
          'Are you sure you want to close this modal? (all data will be lost)'
        ),
        t('yes_close_it', 'Yes, close it!'),
        undefined,
        undefined,
        false
      ))
    ) {
      if (customClose) {
        customClose();
        return;
      }
      closeComposer();
    }
  }, [
    activateExitButton,
    dummy,
    selectedIntegrations,
    global,
    internal,
    closeComposer,
  ]);

  const deletePost = useCallback(async () => {
    setLoading(true);

    // Saved with other channels: from the channels ticked in the list. Only
    // the one in view starts ticked, as the old "Only from" came first.
    if (hasSiblings) {
      const hasPublished = existingPosts.some(
        (p) => p.posts?.[0]?.state === 'PUBLISHED'
      );
      const groups = await new Promise<string[]>((resolve) => {
        modal.openModal({
          id: 'delete-post-channels',
          title: publishedView
            ? t('delete_published_title', 'Delete from PostQueen?')
            : t('delete_post', 'Delete Post'),
          compact: 460,
          onClose: () => resolve([]),
          children: (
            <ChannelsChecklist
              description={
                <>
                  {t(
                    'delete_post_choose_channels',
                    'Choose the channels to delete it from.'
                  )}
                  {hasPublished && (
                    <span className="mt-[8px] block">
                      {t(
                        'delete_published_post_note',
                        'A published post is removed from PostQueen only and stays live where it was published.'
                      )}
                    </span>
                  )}
                </>
              }
              channels={existingPosts.map((p) => ({
                ...channelRow(p),
                checked: p === channel,
              }))}
              needsChannel={true}
              danger={true}
              confirmLabel={(ids) =>
                !ids.length
                  ? t('delete_post', 'Delete Post')
                  : ids.length === 1
                  ? t('delete_from_one_channel', 'Delete from 1 channel')
                  : t(
                      'delete_from_channels',
                      'Delete from {{channels}} channels',
                      { channels: ids.length }
                    )
              }
              onConfirm={(ids) => {
                modal.closeById('delete-post-channels');
                resolve(
                  existingPosts
                    .filter((p) => ids.includes(p.integration))
                    .map((p) => p.group!)
                );
              }}
              onCancel={() => {
                modal.closeById('delete-post-channels');
                resolve([]);
              }}
            />
          ),
        });
      });

      if (!groups.length) {
        setLoading(false);
        return;
      }

      // One at a time, so the ones that went are off the calendar even
      // when a later one fails.
      for (const group of groups) {
        const response = await fetch(`/posts/${group}`, {
          method: 'DELETE',
        });

        if (!response?.ok) {
          setLoading(false);
          toaster.show(
            t(
              'post_delete_failed',
              'Could not delete this post, please try again'
            ),
            'warning'
          );
          mutate();
          mutateKey('credits-balance');
          return;
        }

        dropPostGroupFromView(group);
      }

      mutate();
      mutateKey('credits-balance');
      closeComposer();
      return;
    }

    if (
      !(await (publishedView
        ? // No network lets PostQueen take a post down, so a published one
          // stays live; say so before anyone counts on it.
          deleteDialog(
            t(
              'delete_published_body',
              'It stays live on the network. PostQueen removes it from your calendar and stops any repeats.'
            ),
            t('delete_from_postqueen', 'Delete from PostQueen'),
            t('delete_published_title', 'Delete from PostQueen?')
          )
        : deleteDialog(
            t(
              'are_you_sure_you_want_to_delete_post',
              'Are you sure you want to delete this post?'
            ),
            t('yes_delete_it', 'Yes, delete it!')
          )))
    ) {
      setLoading(false);
      return;
    }
    // customFetch resolves on 4xx/5xx, so an unchecked delete closed the editor
    // and refreshed the calendar as if the post were gone — it was still there,
    // and reappeared on the next load.
    const response = await fetch(`/posts/${existingData.group}`, {
      method: 'DELETE',
    });

    if (!response?.ok) {
      setLoading(false);
      toaster.show(
        t('post_delete_failed', 'Could not delete this post, please try again'),
        'warning'
      );
      return;
    }

    dropPostGroupFromView(existingData.group);
    mutate();
    mutateKey('credits-balance');
    closeComposer();
    return;
  }, [
    existingData,
    mutate,
    mutateKey,
    modal,
    closeComposer,
    toaster,
    t,
    dropPostGroupFromView,
    publishedView,
    channel,
    integrations,
    fetch,
    date,
    channelDates,
  ]);

  // Once a repeating post has published, the view offers Duplicate only, so
  // without this the one way to stop the repeats was to delete the post.
  const repeating =
    publishedView && !!existingData?.posts?.[0]?.intervalInDays;

  const stopRepeating = useCallback(async () => {
    if (
      !(await deleteDialog(
        t(
          'stop_repeating_confirm',
          'It will not be posted again. Everything it already published stays published.'
        ),
        t('stop_repeating', 'Stop repeating'),
        t('stop_repeating_title', 'Stop repeating this post?'),
        undefined,
        false
      ))
    ) {
      return;
    }
    setLoading(true);
    const response = await fetch(`/posts/${existingData.group}/repeat`, {
      method: 'DELETE',
    });
    setLoading(false);

    if (!response.ok) {
      const { message } = await response
        .json()
        .catch(() => ({ message: '' }));
      toaster.show(
        message ||
          t(
            'stop_repeating_failed',
            'Could not stop this post from repeating, please try again'
          ),
        'warning'
      );
      return;
    }

    toaster.show(
      t('stop_repeating_done', 'This post no longer repeats'),
      'success'
    );
    mutate();
    mutateKey('credits-balance');
    closeComposer();
  }, [existingData, fetch, mutate, mutateKey, closeComposer, toaster, t]);

  // Same request as dragging a published post to a new time and choosing
  // Reschedule: the post goes back in the queue and publishes again.
  const postAgain = useCallback(() => {
    modal.openModal({
      title: t('post_it_again', 'Post it again'),
      withCloseButton: true,
      compact: 460,
      children: (close) => (
        <PostAgainDialog
          date={newDayjs().add(1, 'hour').startOf('hour')}
          onClose={close}
          onConfirm={async (next) => {
            const item = existingData.posts[0];
            let ok = false;
            try {
              const response = await fetch(`/posts/${item.id}/date`, {
                method: 'PUT',
                body: JSON.stringify({
                  date: next.utc().format('YYYY-MM-DDTHH:mm:ss'),
                  action: 'schedule',
                  republish: true,
                }),
              });
              ok = response.ok;
            } catch {
              ok = false;
            }
            if (!ok) {
              toaster.show(
                t(
                  'post_again_failed',
                  'Could not schedule this post again, please try again'
                ),
                'warning'
              );
              return;
            }
            toaster.show(
              t('post_again_done', 'It will post again at the time you picked'),
              'success'
            );
            mutate();
            close();
            closeComposer();
          }}
        />
      ),
    });
  }, [existingData, fetch, mutate, modal, toaster, t, closeComposer]);

  // Carry what is in the editor, so edits made here are not dropped. If the
  // values cannot be read, the duplicate falls back to the saved post.
  // The composer modal holds the fixed id `add-edit-modal`, and openModal
  // ignores an id that is already open, so this one has to close first.
  const openDuplicate = useCallback(async () => {
    const allValues = await ref.current?.getAllValues?.().catch((): null => null);
    const first = allValues?.[0];
    closeComposer();
    duplicatePost?.(
      first?.values?.map((value: any) => ({
        content: value.content,
        image: value.media || [],
        settings: first.settings,
      }))
    );
  }, [closeComposer, duplicatePost]);

  const schedule = useCallback(
    (type: 'draft' | 'now' | 'schedule' | 'update') => async () => {
      let republish = false;
      // The channels saved as another type than `type`, when the post was
      // saved with other channels (upstream 003a77eb). A post on one channel
      // never sets any, and saves as `type` as it always has.
      const saveAs: Record<string, 'draft' | 'schedule' | 'update'> = {};
      const saveTypeOf = (id: string) => saveAs[id] || type;
      const dateOf = (integrationId: string) =>
        channelDates[integrationId] || date;
      // The channels that already went out, or are scheduled to a date that
      // passed.
      const published = existingPosts.filter(
        (p) =>
          p.posts?.[0]?.state === 'PUBLISHED' ||
          (p.posts?.[0]?.state === 'QUEUE' && passed(p))
      );

      // The save that leaves a channel in its state.
      const asItIs = (p: (typeof existingPosts)[number]) =>
        p.posts?.[0]?.state === 'DRAFT'
          ? 'draft'
          : p.posts?.[0]?.state === 'QUEUE' && !published.includes(p)
          ? 'schedule'
          : 'update';

      const isRecurring =
        !!repeater || !!existingData?.posts?.[0]?.intervalInDays;

      // A post with other channels asks which of them the save applies to.
      // The unticked ones keep their state and still get the edits. A channel
      // that already went out is posted again only when it is ticked, so
      // retrying the channel in view cannot post a sibling twice.
      if (hasSiblings && type !== 'update') {
        // The opened channel is a draft, the save schedules it.
        const scheduling = existingData?.posts?.[0]?.state === 'DRAFT';
        const rows = existingPosts.map((p) => {
          const state = p.posts?.[0]?.state;
          // the save leaves the channel in its state
          const same = asItIs(p) === type;
          // the channel went out, or is going out right now
          const out = published.includes(p) && !waiting(p);
          // a channel that went out goes out again
          const again = type !== 'draft' && out;
          // a channel whose date already passed goes out right away
          const late = type === 'schedule' && !out && passed(p);
          // a published channel stays published on a draft
          const locked = same || (type === 'draft' && state === 'PUBLISHED');
          return {
            ...channelRow(p),
            // a channel with nothing to choose says what it stays
            ...(locked
              ? {
                  status:
                    state === 'PUBLISHED'
                      ? t('channel_stays_published', 'Stays published')
                      : state === 'DRAFT'
                      ? t('channel_stays_draft', 'Stays a draft')
                      : t('channel_stays_scheduled', 'Stays scheduled'),
                }
              : {}),
            locked,
            // a channel that would go out right away starts ticked only when
            // it failed, or is the draft in view
            checked:
              same ||
              (!out &&
                (!late ||
                  state === 'ERROR' ||
                  (state === 'DRAFT' && p === channel))),
            effect:
              again && type === 'schedule' && state === 'PUBLISHED' && passed(p)
                ? {
                    ticked: t(
                      'channel_will_post_again_now',
                      'will be posted again now'
                    ),
                    unticked: t(
                      'channel_tick_to_post_again_now',
                      'tick to post it again now'
                    ),
                  }
                : again
                ? {
                    ticked: t('channel_will_post_again', 'will be posted again'),
                    unticked: t(
                      'channel_tick_to_post_again',
                      'tick to post it again'
                    ),
                  }
                : late
                ? {
                    ticked: t('channel_will_post_now', 'will be posted now'),
                    unticked: t('channel_tick_to_post_now', 'tick to post it now'),
                  }
                : undefined,
          };
        });

        // The channels saved as `type`, the others keep their state.
        let ticked = rows.filter((p) => p.checked).map((p) => p.id);

        // Nothing to ask when the save leaves no channel to choose.
        if (rows.some((p) => !p.locked)) {
          const answer = await new Promise<string[] | undefined>((resolve) => {
            modal.openModal({
              id: 'change-post-channels',
              title:
                type === 'draft'
                  ? t('save_as_draft', 'Save as draft')
                  : type === 'now'
                  ? t('post_now', 'Post now')
                  : scheduling
                  ? t('schedule', 'Schedule')
                  : t('update', 'Update'),
              compact: 460,
              onClose: () => resolve(undefined),
              children: (
                <ChannelsChecklist
                  description={
                    <>
                      {type === 'draft'
                        ? t(
                            'draft_post_choose_channels',
                            'Choose the channels to move to drafts.'
                          )
                        : type === 'now'
                        ? t(
                            'post_now_choose_channels',
                            'Choose the channels to post now.'
                          )
                        : scheduling
                        ? t(
                            'schedule_post_choose_channels',
                            'Choose the channels to schedule.'
                          )
                        : t(
                            'update_post_choose_channels',
                            'Choose the channels to post or reschedule.'
                          )}
                      <span className="mt-[8px] block">
                        {t(
                          'unticked_channels_saved_note',
                          'Unticked channels keep their status, but your edits are still saved to them.'
                        )}
                      </span>
                      {isRecurring &&
                        type !== 'draft' &&
                        !!published.length && (
                          <span className="mt-[8px] block">
                            {t(
                              'republish_recurring_note',
                              'This is a recurring post: your changes apply to all future recurrences starting now.'
                            )}
                          </span>
                        )}
                    </>
                  }
                  channels={rows}
                  confirmLabel={(ids) => {
                    // the ticked channels the save moves to another state
                    const moving = existingPosts.filter(
                      (p) => ids.includes(p.integration) && asItIs(p) !== type
                    );
                    if (!moving.length) {
                      return t(
                        'just_update_post_details',
                        'Just update the post details'
                      );
                    }
                    if (type === 'draft') {
                      return t('save_as_draft', 'Save as draft');
                    }
                    // channels whose date already passed are posted now
                    const now = type === 'now' || moving.every(passed);
                    if (type === 'now' || scheduling) {
                      return now
                        ? t('post_now', 'Post now')
                        : t('schedule', 'Schedule');
                    }
                    return now
                      ? t('update_and_post_now', 'Update and post now')
                      : t('update_and_reschedule', 'Update and reschedule');
                  }}
                  onConfirm={(ids) => {
                    modal.closeById('change-post-channels');
                    resolve(ids);
                  }}
                  onCancel={() => {
                    modal.closeById('change-post-channels');
                    resolve(undefined);
                  }}
                />
              ),
            });
          });

          if (!answer) {
            return;
          }

          ticked = answer;
        }

        for (const p of existingPosts) {
          if (!ticked.includes(p.integration)) {
            saveAs[p.integration] = asItIs(p);
          }
        }

        republish =
          type !== 'draft' &&
          published.some((p) => ticked.includes(p.integration));
      }

      // The single channel that would go out again, or right away.
      const republishing = hasSiblings ? [] : published;

      if ((type === 'now' || type === 'schedule') && republishing.length) {
        // The post still waits for its saved date, only the editor's date
        // passed.
        const waits = republishing.every(waiting);
        // The server refuses `update` for a scheduled post moved to a time
        // already past, so it is offered only where it works.
        const canJustUpdate = republishing.every((p) =>
          canJustUpdateDate(
            p.posts?.[0]?.state,
            dateOf(p.integration),
            dayjs(),
            dayjs.utc(p.posts?.[0]?.publishDate)
          )
        );
        const channels = republishing
          .map(
            (p) =>
              `${channelName(p.integration)} ${t('republish_at', 'at')} ${dateOf(
                p.integration
              ).format('DD/MM/YYYY HH:mm')}`
          )
          .join(', ');

        // It closes on a choice, so a save that then fails its checks shows
        // the channel to fix.
        const whatToDo = await new Promise((resolve) => {
          modal.openModal({
            id: 'republish-post',
            title: t('what_do_you_want_to_do', 'What do you want to do?'),
            onClose: () => resolve(undefined),
            children: (
              <div className="flex flex-col">
                <div className="text-[20px] mb-[20px]">
                  {waits ? (
                    t(
                      'post_date_passed_post_now_warning',
                      'The date of this post already passed, so it will be posted now.'
                    )
                  ) : (
                    <>
                      {t(
                        'post_already_published_republish_warning',
                        'This post was already published. Republishing will publish it again to'
                      )}{' '}
                      {channels}.
                    </>
                  )}
                  {isRecurring && (
                    <div className="mt-[10px]">
                      {t(
                        'republish_recurring_note',
                        'This is a recurring post: your changes apply to all future recurrences starting now.'
                      )}
                    </div>
                  )}
                </div>
                <div className="flex w-full gap-[10px]">
                  {canJustUpdate && (
                    <div className="flex-1 flex">
                      <Button
                        type="button"
                        className="flex-1"
                        onClick={() => {
                          modal.closeById('republish-post');
                          resolve('update');
                        }}
                      >
                        {t(
                          'just_update_post_details',
                          'Just update the post details'
                        )}
                      </Button>
                    </div>
                  )}
                  <div className="flex-1 flex">
                    <Button
                      type="button"
                      className="flex-1"
                      onClick={() => {
                        modal.closeById('republish-post');
                        resolve('republish');
                      }}
                    >
                      {waits
                        ? t('post_now', 'Post now')
                        : t('republish_the_post', 'Republish the post')}
                    </Button>
                  </div>
                </div>
              </div>
            ),
          });
        });

        if (!whatToDo) {
          return;
        }

        if (whatToDo === 'update') {
          for (const p of republishing) {
            saveAs[p.integration] = 'update';
          }
        }

        if (whatToDo === 'republish') {
          republish = true;
        }
      }

      setLoading(true);

      // Backstop for everything below. `schedule` is wired straight to onClick,
      // so any throw was an unhandled rejection that left `loading` true — and
      // with it every submit button disabled, trapping an unsaved post. The
      // guards above handle the known cases; this catches the rest.
      // `saved` marks the point after which the post exists server-side, so the
      // catch can tell "failed" from "succeeded then stumbled".
      let saved = false;
      try {
      const publishAt = date;
      // Pull the local values to build the payload, but rely on the server
      // (`/posts/valid`) for the actual validation — checkValidity now lives
      // server-side so it can't be bypassed.
      const editorValues = await ref.current?.getAllValues?.();
      if (!editorValues) {
        setLoading(false);
        toaster.show(
          t('something_went_wrong', 'Something went wrong'),
          'warning'
        );
        return;
      }
      const allValues = editorValues;

      const integrationById = (id: string) =>
        selectedIntegrations.find((p) => p.integration.id === id);

      const channelToastLabel = (item: {
        id: string;
        identifier?: string;
        name?: string;
      }) =>
        channelNameWithHandle({
          name: integrationById(item.id)?.integration.name || item.name,
          display: integrationById(item.id)?.integration.display,
        }) || item.identifier || '';

      const group = existingData.group || makeId(10);

      // The Copilot thread this post was written with, kept like the notify
      // flag so reopening the draft brings the chat back. Only once the chat
      // was used, and never for Sets or the standalone JSON mode.
      const copilotThreadSetting =
        !addEditSets && !dummy && copilotThread.used()
          ? { [PQ_AI_THREAD_SETTING]: copilotThread.threadId }
          : {};

      const posts = allValues.map((post: any) => {
        // The comment automation is saved on the post, not with its
        // settings. Only sent while comment automations are on, so the
        // request stays what it was otherwise.
        const { automationId, ...settings } = post.settings || {};
        return {
          integration: {
            id: post.id,
          },
          // Every channel of a post being edited updates its own post, at its
          // own time when it has one.
          group:
            existingPosts.find((p) => p.integration === post.id)?.group || group,
          ...(channelDates[post.id]
            ? {
                date: channelDates[post.id]
                  .utc()
                  .format('YYYY-MM-DDTHH:mm:ss'),
              }
            : {}),
          ...(automations ? { automationId: automationId || '' } : {}),
          settings: {
            ...settings,
            [PQ_NOTIFY_SETTING]: notifyOnPublish,
            ...copilotThreadSetting,
          },
          value: post.values.map((value: any) => ({
            ...(value.id ? { id: value.id } : {}),
            content: value.content,
            delay: value.delay || 0,
            image:
              (value?.media || []).map(
                ({
                  id,
                  path,
                  alt,
                  thumbnail,
                  thumbnailTimestamp,
                  aiGenerated,
                }: any) => ({
                  id,
                  path,
                  alt,
                  thumbnail,
                  thumbnailTimestamp,
                  // A set brings its media back into Create Post, where
                  // this ticks the "Made with AI" label again.
                  ...(addEditSets && aiGenerated ? { aiGenerated: true } : {}),
                })
              ) || [],
          })),
        };
      });

      if (!dummy) {
        const validResponse = await fetch('/posts/valid', {
          method: 'POST',
          body: JSON.stringify({ type, posts }),
        });

        // customFetch resolves on 4xx/5xx, so this used to hand a Nest error
        // object to `.filter` below. That threw out of an un-caught click
        // handler and left `loading` true forever — every submit button is
        // disabled on it, so the user's unsaved post was sealed inside a modal
        // with no close button.
        if (!validResponse.ok) {
          setLoading(false);
          // A billing dialog has already answered: 402 when Payment Required
          // was dismissed, 499 when a dialog was cancelled or sent the person
          // to Billing. Anything else says why when the server did.
          if (validResponse.status !== 402 && validResponse.status !== 499) {
            const body = await validResponse.json().catch((): null => null);
            toaster.show(
              typeof body?.message === 'string' && body.message
                ? body.message
                : t(
                    'post_validation_failed',
                    'Could not check the post, please try again'
                  ),
              'warning'
            );
          }
          return;
        }

        const checkAllValid = await validResponse
          .json()
          .catch((): null => null);

        if (!Array.isArray(checkAllValid)) {
          setLoading(false);
          toaster.show(
            t('post_validation_failed', 'Could not check the post, please try again'),
            'warning'
          );
          return;
        }

        const focus = (id: string, where: 'fix' | 'preview') => {
          integrationById(id)?.ref?.current?.[where]?.();
        };

        // Phone submit lives on Schedule; tablet submit can be on Preview.
        // Bounce back to Write so the toast has a visible surface to fix.
        // Content errors must not call preview()/setCurrent — that switches
        // off global editing and locks the editor behind "Write a separate
        // version".
        const revealWriteForIssue = (kind: 'settings' | 'content') => {
          setComposerPane('edit');
          if (kind === 'settings') {
            document
              .getElementById('composer-quick-settings')
              ?.scrollIntoView({ block: 'nearest' });
            document
              .getElementById('wrapper-settings')
              ?.scrollIntoView({ block: 'nearest' });
          }
        };

        const notEnoughChars = checkAllValid.filter((p: any) => p.emptyContent);

        for (const item of notEnoughChars) {
          toaster.show(
            `${channelToastLabel(item)}: ` +
              t(
                'post_needs_content_or_image',
                'Your post should have at least one character or one image.'
              ),
            'warning'
          );
          setLoading(false);
          revealWriteForIssue('content');
          return;
        }

        // A channel saved as a draft gets these checks once it is scheduled.
        for (const item of checkAllValid) {
          if (saveTypeOf(item.id) !== 'draft') {
            if (item.valid === false) {
              toaster.show(
                `${channelToastLabel(item)}: ${
                  item.settingsError ||
                  t('please_fix_your_settings', 'Please fix your settings')
                }`,
                'warning'
              );
              focus(item.id, 'fix');
              setLoading(false);
              revealWriteForIssue('settings');
              return;
            }

            if (item.errors !== true) {
              toaster.show(
                `${channelToastLabel(item)}: ${item.errors}`,
                'warning'
              );
              setLoading(false);
              revealWriteForIssue('content');
              return;
            }

            if (item.tooLong) {
              toaster.show(
                `${channelToastLabel(item)} ${t(
                  'post_is_too_long',
                  'post is too long, please fix it'
                )}`,
                'warning'
              );
              setLoading(false);
              revealWriteForIssue('content');
              return;
            }
          }
        }
      }

      const shortlinkPreference = shortlinkPreferenceData?.shortlink || 'ASK';

      let shortLink = false;

      if (!dummy && shortlinkPreference !== 'NO') {
        const shortLinkResponse = await fetch('/posts/should-shortlink', {
          method: 'POST',
          body: JSON.stringify({
            messages: allValues
              // platforms that remove links won't keep shortlinks either
              .filter(
                (p: any) => !integrationById(p.id)?.integration?.stripLinks
              )
              .flatMap((p: any) => p.values.flatMap((a: any) => a.content)),
          }),
        });

        // Same shape as `/posts/valid` above. Shortlinking is an optional
        // nicety, so a failure here must not block the save — fall through
        // with `ask: false` rather than stranding the post.
        const shortLinkUrl = shortLinkResponse.ok
          ? await shortLinkResponse.json().catch(() => ({}))
          : {};

        if (shortLinkUrl?.ask) {
          if (shortlinkPreference === 'YES') {
            // Automatically shortlink without asking
            shortLink = true;
          } else {
            // ASK: Show the dialog
            shortLink = await deleteDialog(
              t(
                'shortlink_urls_question',
                'Do you want to shortlink the URLs? it will let you get statistics over clicks'
              ),
              t('yes_shortlink_it', 'Yes, shortlink it!'),
              undefined,
              t('no_original_urls', 'No, original URLs')
            );
          }
        }
      }

      // One request per type of save, the drafts last, since a draft save
      // skips the checks the others still run. A post on one channel is one
      // request, as it always was.
      const requests = (['update', 'schedule', 'now', 'draft'] as const)
        .map((requestType) => ({
          type: requestType,
          posts: posts.filter(
            (p: any) => saveTypeOf(p.integration.id) === requestType
          ),
        }))
        .filter((request) => request.posts.length);
      // What the save is, for the toast: the one type every channel saves as,
      // or the one picked when some channel saves as it.
      const savedType =
        requests.length === 1 ||
        !requests.some((request) => request.type === type)
          ? requests[0].type
          : type;
      // What goes out, for the credits dialog. Schedule and Post Now are
      // priced alike; with one type of save, it is that save, as before.
      const quoted =
        requests.length === 1
          ? requests[0]
          : {
              type: type === 'now' ? ('now' as const) : ('schedule' as const),
              posts: posts.filter((p: any) =>
                ['schedule', 'now'].includes(saveTypeOf(p.integration.id))
              ),
            };

      // Last before the save: what a network that bills each post takes
      // from the credits balance, and why. Sets never publish.
      if (
        !dummy &&
        !addEditSets &&
        quoted.posts.length &&
        !(await confirmPublishCredits({
          type: quoted.type,
          posts: quoted.posts,
          confirmLabel:
            savedType === 'now'
              ? t('post_now', 'Post Now')
              : savedType === 'update' ||
                (existingData?.posts?.[0]?.state &&
                  existingData.posts[0].state !== 'DRAFT')
              ? t('update', 'Update')
              : t('schedule', 'Schedule'),
        }))
      ) {
        setLoading(false);
        return;
      }

      const data = {
        type: savedType,
        ...(republish ? { republish } : {}),
        ...(repeater ? { inter: repeater } : {}),
        tags,
        shortLink,
        date: publishAt.utc().format('YYYY-MM-DDTHH:mm:ss'),
        posts,
      };

      if (dummy) {
        modal.openModal({
          title: '',
          children: <DummyCodeComponent code={data} />,
          classNames: {
            modal: 'w-[100%] bg-transparent text-textColor',
          },
          size: '100%',
          withCloseButton: false,
          closeOnEscape: true,
          closeOnClickOutside: true,
        });

        setLoading(false);
      }

      if (!dummy) {
        let response: Response | undefined;
        let savedSome = false;
        if (addEditSets) {
          addEditSets(data);
        } else {
          for (const request of requests) {
            response = await fetch('/posts', {
              method: 'POST',
              body: JSON.stringify({ ...data, ...request }),
            });
            if (!response.ok) {
              break;
            }
            savedSome = true;
          }
        }

        // The result used to be discarded, so a rejected save — over the monthly
        // post cap, or failing server-side validation — still showed "Added
        // successfully" and closed the editor, losing everything the user wrote.
        if (response && !response.ok) {
          // 499: a dialog already spoke (Payment Required, whose Move to
          // billing opens Billing in another tab), so a toast would say it
          // twice. 402 is the same dialog, dismissed. The post stays open here.
          const dialogSpoke =
            response.status === 499 || response.status === 402;
          // The channels of an earlier request are saved, and saving gave
          // them new groups, so the editor would act on groups that are gone.
          // The calendar shows what was saved; reopening the post shows the
          // rest as it still is.
          const closeAfter = () => {
            if (savedSome) {
              mutate();
              mutateKey('credits-balance');
              closeComposer();
            }
          };
          if (dialogSpoke) {
            setLoading(false);
            closeAfter();
            return;
          }
          // The body is a Nest error object; showing it raw put
          // {"statusCode":400,...} in front of the user.
          const reason = await response
            .json()
            .then((body) => body?.message)
            .catch(() => '');

          setLoading(false);
          toaster.show(
            typeof reason === 'string' && reason
              ? reason
              : t('post_save_failed', 'Could not save the post, please try again'),
            'warning'
          );
          closeAfter();
          return;
        }

        // Past this line the post exists on the server (or the set callback has
        // been handed the data), so no later failure may be reported as one.
        saved = true;

        if (!addEditSets) {
          mutate();
          mutateKey('credits-balance');
          if (savedType === 'draft') {
            toaster.show(
              t('saved_as_draft', 'Saved as draft'),
              'success'
            );
          } else if (savedType === 'schedule') {
            toaster.show(
              t('scheduled_for_when', 'Scheduled for {when}').replace(
                '{when}',
                formatShortWeekdayTime(publishAt.local())
              ),
              'success'
            );
          } else if (savedType === 'now') {
            toaster.show(
              t('publishing_now', 'Publishing now…'),
              'success'
            );
          } else {
            toaster.show(
              !existingData.integration
                ? t('added_successfully', 'Added successfully')
                : t('updated_successfully', 'Updated successfully')
            );
          }
        }
        if (customClose) {
          setTimeout(() => {
            customClose();
          }, 2000);
        }

        if (!addEditSets) {
          closeComposer();
        }
      }
      } catch (e) {
        // Keep this reachable in the console / Sentry: before the try existed
        // these were unhandled rejections, which at least got reported.
        console.error(e);
        setLoading(false);

        // Everything from the toasts down runs AFTER the post is already saved.
        // A throw there (mutate, date formatting) must not say "went wrong" and
        // leave the composer open — the user would submit again and, because a
        // new post mints a fresh `group`, get a duplicate.
        if (saved) {
          if (!addEditSets) {
            closeComposer();
          }
          return;
        }

        toaster.show(
          t('something_went_wrong', 'Something went wrong'),
          'warning'
        );
      }
    },
    [
      ref,
      repeater,
      tags,
      date,
      channelDates,
      current,
      integrations,
      selectedIntegrations,
      addEditSets,
      dummy,
      shortlinkPreferenceData,
      toaster,
      t,
      notifyOnPublish,
      fetch,
      mutateKey,
      confirmPublishCredits,
      // Start over gives the rail a new thread id; the post saves that one.
      copilotThread,
      closeComposer,
      automations,
    ]
  );

  return (
    <StudioRailProvider rail={studioRail} setRail={setRail}>
    <div
      id="add-edit-modal"
      data-pq="composer"
      data-pq-composer-max={maximized ? '1' : '0'}
      data-pq-composer-empty={hasChannels ? '0' : '1'}
      className={clsx(
        'relative flex min-h-0 w-full flex-1',
        (hasChannels || maximized || touch) && 'h-full'
      )}
    >
      <ComposeAiBindings />
      <div
        className={clsx(
          'flex min-h-0 flex-1 flex-col overflow-hidden shadow-pq',
          touch ? 'rounded-none bg-pqInner' : 'rounded-[20px] bg-pqBg'
        )}
      >
        <div
          className={clsx(
            'flex min-h-0 flex-1',
            compactChrome ? 'flex-col' : 'flex-row gap-[12px] p-[12px]'
          )}
        >
          <div
            className={clsx(
              'flex min-h-0 flex-1 flex-col overflow-hidden',
              !compactChrome &&
                'rounded-[16px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)]',
              compactChrome && composerPane !== 'edit' && 'hidden'
            )}
          >
            <div
              className={clsx(
                'flex shrink-0 flex-col border-b border-pqLine bg-pqInner text-pqText',
                !compactChrome && 'rounded-ss-[16px]'
              )}
            >
              <div
                className={clsx(
                  'flex items-center gap-[12px] px-[16px] font-display font-[600] -tracking-[0.015em]',
                  phoneFlow ? 'h-[52px]' : 'h-[65px] px-[20px] text-[20px]'
                )}
              >
                <div className="min-w-0 flex-1 truncate text-[17px] min-[1024px]:text-[20px]">
                  {existingData?.integration
                    ? t('edit_post_title', 'Edit Post')
                    : t('create_post_title', 'Create Post')}
                  <span className="ms-[8px] inline-flex align-middle">
                    <CreationMethodBadge
                      creationMethod={existingData?.posts?.[0]?.creationMethod}
                      size="sm"
                    />
                  </span>
                </div>
                {compactChrome && !phoneFlow && (
                  <ComposerStepTabs
                    pane={composerPane === 'schedule' ? 'preview' : composerPane}
                    phone={false}
                    onPane={setComposerPane}
                  />
                )}
                {(compactChrome || !hasChannels) && (
                  <button
                    type="button"
                    onClick={askClose}
                    aria-label={t('close', 'Close')}
                    className="grid size-[44px] shrink-0 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
                  >
                    <CloseIcon size={16} />
                  </button>
                )}
              </div>
              {phoneFlow && (
                <div className="px-[12px] pb-[8px]">
                  <ComposerStepTabs
                    pane={composerPane}
                    phone
                    onPane={setComposerPane}
                  />
                </div>
              )}
            </div>
            <div
              className={clsx(
                'flex min-h-0 flex-col',
                hasChannels || compactChrome ? 'flex-1' : 'flex-none'
              )}
            >
              <div
              className={clsx(
                hasChannels || compactChrome
                  ? 'relative min-h-0 flex-1'
                  : 'relative'
              )}
              >
                <div
                  id="social-content"
                  className={clsx(
                    'gap-[32px] flex flex-col px-[20px] pt-[20px] pb-[32px]',
                    hasChannels || compactChrome
                      ? 'absolute top-0 left-0 w-full h-full overflow-x-hidden overflow-y-scroll'
                      : 'overflow-visible'
                  )}
                >
                  {/* A failed post says when it should have gone out and what
                      the network answered, before anyone edits it. */}
                  {existingData?.posts?.[0]?.state === 'ERROR' && (
                    <div
                      role="alert"
                      data-pq="composer-failed"
                      className="flex items-start gap-[10px] rounded-[12px] bg-pqDangerSoft px-[14px] py-[12px] text-[13px] leading-[1.5] text-pqText"
                    >
                      <svg
                        viewBox="0 0 24 24"
                        width="16"
                        height="16"
                        fill="none"
                        aria-hidden="true"
                        className="mt-[2px] shrink-0 text-pqDanger"
                      >
                        <path
                          d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"
                          stroke="currentColor"
                          strokeWidth="1.9"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                      <div className="min-w-0">
                        <b className="font-[600] text-pqDanger">
                          {t(
                            'post_failed_when',
                            "This post didn't go out on {{date}}.",
                            {
                              date: formatShortWeekdayTime(
                                fromUtc(existingData.posts[0].publishDate)
                              ),
                            }
                          )}
                        </b>{' '}
                        {!!existingData.posts[0].error && (
                          <span className="break-words">
                            {t('post_failed_reason', 'Reason: {{error}}', {
                              error: postErrorTooltip(
                                existingData.posts[0].error
                              ),
                              interpolation: { escapeValue: false },
                            })}{' '}
                          </span>
                        )}
                        {/* A post that was sent but never confirmed, or that
                            the network failed while taking, may be live
                            already: posting it again could post it twice. */}
                        {isUnconfirmedPostError(existingData.posts[0].error)
                          ? t(
                              'post_unconfirmed_check_first',
                              "Check the network first. If the post isn't there, schedule it again or post it now."
                            )
                          : t(
                              'post_failed_fix',
                              'Fix it, then schedule it again or post it now.'
                            )}
                      </div>
                    </div>
                  )}
                  <div className={clsx(
                    'flex w-full items-start gap-[16px]',
                    compactChrome && 'flex-col'
                  )}>
                    <div className="flex min-w-0 flex-1 flex-col gap-[12px]">
                      <div className="flex items-center gap-[8px]">
                        <span className="text-[13px] font-[600] text-pqText">
                          {t('post_to', 'Post to')}
                        </span>
                        <span className="rounded-full bg-pqInner px-[8px] py-[2px] text-[11px] font-[600] text-pqMuted shadow-[inset_0_0_0_1px_var(--border)]">
                          {selectedIntegrations.length === 0
                            ? t('none_yet', 'none yet')
                            : selectedIntegrations.length === 1
                            ? t('one_selected', '1 selected')
                            : t('n_selected', '{{count}} selected', {
                                count: selectedIntegrations.length,
                              })}
                        </span>
                      </div>
                      <PicksSocialsComponent toolTip={true} />
                    </div>
                    <div>
                      {!dummy && (
                        <SelectCustomer
                          onChange={changeCustomer}
                          integrations={integrations}
                        />
                      )}
                    </div>
                  </div>
                  <div className="flex flex-1 gap-[6px] flex-col">
                    {!hasChannels && (
                      <div
                        data-pq="composer-empty"
                        className="flex flex-col items-center justify-center px-[16px] py-[48px] text-center"
                      >
                        <p className="text-[14px] leading-[1.5] text-pqMuted">
                          {t(
                            'select_a_channel_to_create_a_post',
                            'Select a channel to create a post.'
                          )}
                        </p>
                      </div>
                    )}
                    <div className={clsx(!hasChannels && 'hidden')}>
                      <SelectCurrent />
                    </div>
                    <div
                      className={clsx(
                        !hasChannels && 'hidden',
                        compactChrome ? 'flex flex-1' : 'w-full shrink-0'
                      )}
                    >
                      {!hide && <EditorWrapper totalPosts={1} value="" />}
                    </div>
                    <div
                      data-pq="composer-settings-block"
                      className={clsx(
                        'flex flex-col gap-[12px] pb-[32px]',
                        !hasChannels && 'hidden'
                      )}
                    >
                    <div
                      data-pq="composer-settings-heading"
                      id="composer-settings-heading"
                      className="px-[4px] pt-[8px] text-[11px] font-[700] uppercase tracking-[0.06em] text-pqSoft"
                    >
                      {t('settings', 'Settings')}
                    </div>
                    <MediaSettingsSection />
                    <div
                      id="composer-quick-settings"
                      data-pq="composer-quick-settings"
                      className="flex flex-col empty:hidden px-[4px]"
                    />
                    <div
                      id="wrapper-settings"
                      data-pq="composer-settings"
                      role="region"
                      aria-labelledby="composer-settings-heading"
                      aria-label={t('channel_settings', 'Channel settings')}
                      className={clsx(
                        'flex min-w-0 flex-col select-none px-[4px]',
                        (selectedIntegrations.length === 0 ||
                          current !== 'global') &&
                          'hidden'
                      )}
                    >
                      <div
                        id="social-settings"
                        className="flex min-w-0 flex-col gap-[8px] text-[14px] font-[500] text-pqText empty:hidden"
                      />
                      <style>
                        {`#social-settings [data-id="${current}"] {display: block !important;}`}
                      </style>
                    </div>
                    <div
                      id="social-empty"
                      className="pb-[8px]"
                    />
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
          <div
            data-pq="composer-preview"
            className={clsx(
              'flex min-h-0 flex-col overflow-hidden',
              compactChrome
                ? clsx(
                    'w-full flex-1',
                    (composerPane !== 'preview' || !hasChannels) && 'hidden'
                  )
                : clsx(
                    'rounded-[16px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)]',
                    hasChannels
                      ? 'w-[min(520px,38vw)] shrink-0'
                      : 'pointer-events-none hidden w-0 min-w-0'
                  )
            )}
          >
            <div
              className={clsx(
                'flex shrink-0 flex-col border-b border-pqLine bg-pqInner text-pqText',
                !compactChrome && 'rounded-t-[16px]'
              )}
            >
              <div
                className={clsx(
                  'flex items-center gap-[8px] px-[16px] font-display font-[600] -tracking-[0.015em] min-[1024px]:px-[20px]',
                  phoneFlow ? 'h-[52px] text-[17px]' : 'h-[65px] text-[20px]'
                )}
              >
                {compactChrome || tabbedRail ? (
                  <StudioRailTabs />
                ) : (
                  <div className="min-w-0 flex-1 truncate text-[17px] min-[1024px]:text-[20px]">
                    {t('post_preview', 'Post Preview')}
                  </div>
                )}
                {compactChrome && !phoneFlow && (
                  <ComposerStepTabs
                    pane={composerPane === 'schedule' ? 'preview' : composerPane}
                    phone={false}
                    onPane={setComposerPane}
                  />
                )}
                {(compactChrome || tabbedRail) && (
                <div className="ms-auto flex shrink-0 items-center gap-[8px]">
                  {tabbedRail && !touch && (
                    <button
                      type="button"
                      onClick={() => setMaximized(true)}
                      aria-label={t('full_screen', 'Full screen')}
                      className="grid size-[44px] shrink-0 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
                    >
                      <ExpandIcon size={16} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={askClose}
                    aria-label={t('close', 'Close')}
                    className="grid size-[44px] shrink-0 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
                  >
                    <CloseIcon size={16} />
                  </button>
                </div>
                )}
              </div>
              {phoneFlow && (
                <div className="px-[12px] pb-[8px]">
                  <ComposerStepTabs
                    pane={composerPane}
                    phone
                    onPane={setComposerPane}
                  />
                </div>
              )}
            </div>
            <div className="relative min-h-0 flex-1">
              <div
                className={clsx(
                  'absolute inset-0',
                  (compactChrome || tabbedRail) &&
                    studioRail === 'assistant' &&
                    'hidden'
                )}
              >
                <Scrollable
                  scrollClasses="!pe-[20px]"
                  className={clsx(
                    'absolute top-0 p-[20px] pe-[8px] left-0 w-full h-full overflow-x-hidden overflow-y-scroll',
                    compactChrome
                      ? 'pb-[min(34vh,260px)] snap-y snap-proximity'
                      : 'pb-[20px]'
                  )}
                >
                  <ShowAllProviders ref={ref} />
                </Scrollable>
              </div>
              {hasChannels && (compactChrome || tabbedRail) && (
                <div
                  className={clsx(
                    'absolute inset-0',
                    studioRail !== 'assistant' && 'hidden'
                  )}
                >
                  <ComposeAiRail />
                </div>
              )}
            </div>
          </div>
          {!compactChrome && hasChannels && maximized && (
            <div
              data-pq="composer-ai"
              className="flex min-h-0 w-[min(400px,30vw)] shrink-0 flex-col overflow-hidden rounded-[16px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)]"
            >
              <div className="flex h-[65px] shrink-0 items-center gap-[8px] border-b border-pqLine px-[20px] font-display text-[20px] font-[600] -tracking-[0.015em] text-pqText">
                <CopilotMark size={18} className="text-pqFocused" />
                <div className="min-w-0 flex-1 truncate">
                  {t('ai_copilot', 'AI Copilot')}
                </div>
                <div className="ms-auto flex shrink-0 items-center gap-[8px]">
                  {!touch && (
                    <button
                      type="button"
                      onClick={() => setMaximized((v) => !v)}
                      aria-label={
                        maximized
                          ? t('restore', 'Restore')
                          : t('full_screen', 'Full screen')
                      }
                      className="grid size-[44px] shrink-0 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
                    >
                      {maximized ? (
                        <CollapseIcon size={16} />
                      ) : (
                        <ExpandIcon size={16} />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={askClose}
                    aria-label={t('close', 'Close')}
                    className="grid size-[44px] shrink-0 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
                  >
                    <CloseIcon size={16} />
                  </button>
                </div>
              </div>
              <div className="relative min-h-0 flex-1">
                <div className="absolute inset-0">
                  <ComposeAiRail />
                </div>
              </div>
            </div>
          )}
          {phoneFlow && (
            <div
              className={clsx(
                'flex min-h-0 w-full flex-1 flex-col',
                composerPane !== 'schedule' && 'hidden'
              )}
            >
              <div className="flex h-[52px] shrink-0 items-center gap-[8px] border-b border-pqLine bg-pqBg px-[16px] font-display text-[17px] font-[600] text-pqText">
                <div className="min-w-0 flex-1 truncate">
                  {t('schedule', 'Schedule')}
                </div>
                <button
                  type="button"
                  onClick={askClose}
                  aria-label={t('close', 'Close')}
                  className="grid size-[44px] shrink-0 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText"
                >
                  <CloseIcon size={16} />
                </button>
              </div>
              <div className="px-[12px] pb-[8px]">
                <ComposerStepTabs
                  pane={composerPane}
                  phone
                  onPane={setComposerPane}
                />
              </div>
              <div className="flex min-h-0 flex-1 flex-col gap-[12px] overflow-y-auto px-[16px] py-[12px]">
                {publishedView ? (
                  <ComposePublishedAt date={date} />
                ) : (
                  <ComposeWhen
                    date={pickerDate}
                    onChange={setPickerDate}
                    label={pickerLabel}
                  />
                )}
                {!dummy && !publishedView && selectedIntegrations.length > 0 && (
                  <ComposeNotify
                    notify={notifyOnPublish}
                    onChange={setNotifyOnPublish}
                  />
                )}
                {!dummy && !publishedView && hasChannels && (
                  <div className="w-full [&>*]:w-full">
                    <TagsComponent
                      name="tags"
                      label={t('tags', 'Tags')}
                      initial={tags}
                      onChange={(e) => {
                        setTags(e.target.value);
                      }}
                    />
                  </div>
                )}
                {!dummy && !publishedView && hasChannels && (
                  <div className="w-full [&>*]:w-full">
                    <RepeatComponent repeat={repeater} onChange={setRepeater} />
                  </div>
                )}
                {repeating && (
                  <button
                    type="button"
                    onClick={stopRepeating}
                    disabled={loading}
                    className="flex cursor-pointer items-center gap-[8px] text-[15px] font-[600] text-pqText disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    <RepeatIcon />
                    <div>{t('stop_repeating', 'Stop repeating')}</div>
                  </button>
                )}
                {existingData?.integration && (
                  <button
                    onClick={deletePost}
                    className="flex cursor-pointer items-center gap-[8px] text-[15px] font-[600] text-pqWarn"
                  >
                    <TrashIcon />
                    <div>
                      {publishedView
                        ? t('delete_from_postqueen', 'Delete from PostQueen')
                        : t('delete_post', 'Delete Post')}
                    </div>
                  </button>
                )}
                {/* The phone footer has room for two buttons; the link to the
                    live post sits here with Delete. */}
                {publishedView && !!existingData?.posts?.[0]?.releaseURL && (
                  <a
                    href={existingData.posts[0].releaseURL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex min-h-[44px] items-center text-[15px] font-[600] text-pqText"
                  >
                    {t('go_to_post', 'Go to post')}
                  </a>
                )}
              </div>
            </div>
          )}
        </div>
        {phoneFlow && composerPane !== 'schedule' && (
          <div className="flex min-w-0 shrink-0 gap-[8px] border-t border-pqBorder px-[16px] py-[12px] pb-[max(12px,env(safe-area-inset-bottom))]">
            {composerPane === 'preview' && (
              <button
                type="button"
                onClick={() => setComposerPane('edit')}
                className="flex h-[44px] min-w-0 flex-1 items-center justify-center rounded-[10px] bg-btnSimple text-[15px] font-[600]"
              >
                {t('back', 'Back')}
              </button>
            )}
            {composerPane === 'edit' && hasChannels && (
              <div className="min-w-0 flex-1 [&>*]:w-full">
                <ComposeAiAssistant className="h-[44px] w-full justify-center" />
              </div>
            )}
            <button
              type="button"
              onClick={() =>
                setComposerPane(
                  composerPane === 'edit' ? 'preview' : 'schedule'
                )
              }
              className="btnSub flex h-[44px] min-w-0 flex-1 items-center justify-center rounded-[10px] bg-pqBrand px-[12px] text-[15px] font-[600] text-white"
            >
              {composerPane === 'edit'
                ? t('preview', 'Preview')
                : t('next', 'Next')}
            </button>
          </div>
        )}
        <div
          className={clsx(
            'flex min-w-0 select-none border-t border-pqBorder bg-pqInner pb-[max(12px,env(safe-area-inset-bottom))]',
            phoneFlow && composerPane !== 'schedule' && 'hidden',
            // On desktop, when the two halves do not fit side by side, the
            // second goes to a row of its own rather than over the first.
            compactFooter
              ? 'flex-col gap-[10px] overflow-x-hidden px-[16px] py-[12px]'
              : 'min-h-[84px] w-full flex-wrap items-end justify-between gap-x-[8px] gap-y-[12px] overflow-x-auto overflow-y-hidden py-[20px] min-[1180px]:flex-row'
          )}
        >
          {!phoneFlow && (
          <div
            className={clsx(
              'gap-[8px]',
              // On tablet, bottom-aligned so Notify lines up with the date
              // picker under the channel's "Time for" label. On desktop the
              // half keeps its controls' width, so it can no longer be
              // squeezed under them and have Notify drawn over the picker.
              compactFooter
                ? 'grid w-full grid-cols-2 min-w-0 items-end'
                : 'flex flex-1 items-center ps-[20px]'
            )}
          >
            {!dummy && !compactFooter && !publishedView && (
              <div data-pq="composer-footer-tag" className="shrink-0">
                <TagsComponent
                  name="tags"
                  label={t('tags', 'Tags')}
                  initial={tags}
                  menuPlacement="top-start"
                  onChange={(e) => {
                    setTags(e.target.value);
                  }}
                />
              </div>
            )}
            {compactFooter && !dummy && !publishedView && hasChannels && (
              <div className={clsx('min-w-0', compactFooter && 'w-full [&>*]:w-full')}>
                <TagsComponent
                  name="tags"
                  label={t('tags', 'Tags')}
                  initial={tags}
                  onChange={(e) => {
                    setTags(e.target.value);
                  }}
                />
              </div>
            )}

            {compactFooter && !dummy && !publishedView && hasChannels && (
              <div className={clsx('min-w-0', compactFooter && 'w-full [&>*]:w-full')}>
                <RepeatComponent repeat={repeater} onChange={setRepeater} />
              </div>
            )}
            {!dummy && !publishedView && hasChannels && !compactFooter && (
              <div data-pq="composer-footer-repeat" className="shrink-0">
                <RepeatComponent
                  repeat={repeater}
                  menuPlacement="top-start"
                  onChange={setRepeater}
                />
              </div>
            )}
            {!dummy && !publishedView && hasChannels && !compactFooter && (
              <div data-pq="composer-footer-notify" className="shrink-0">
                <ComposeNotify
                  notify={notifyOnPublish}
                  menuPlacement="top-start"
                  onChange={setNotifyOnPublish}
                />
              </div>
            )}
            {compactFooter && hasChannels && publishedView && (
              <ComposePublishedAt date={date} />
            )}
            {compactFooter && hasChannels && !publishedView && (
              <ComposeWhen
                date={pickerDate}
                onChange={setPickerDate}
                label={pickerLabel}
              />
            )}
            {compactFooter &&
              !dummy &&
              !publishedView &&
              selectedIntegrations.length > 0 && (
              <ComposeNotify
                notify={notifyOnPublish}
                onChange={setNotifyOnPublish}
              />
            )}
          </div>
          )}
          <div
            className={clsx(
              'flex min-w-0 justify-end gap-[8px]',
              compactFooter
                ? 'w-full flex-col items-center'
                : 'ms-auto items-end shrink-0 pe-[20px]',
              phoneFlow && 'flex-row'
            )}
          >
            {!phoneFlow && (!compactFooter || !hasChannels) && (
              <>
                {publishedView ? (
                  <ComposePublishedAt date={date} />
                ) : (
                  <ComposeWhen
                    date={pickerDate}
                    onChange={setPickerDate}
                    label={pickerLabel}
                  />
                )}
              </>
            )}
            {!phoneFlow && repeating && (
              <button
                type="button"
                onClick={stopRepeating}
                disabled={loading}
                className={clsx(
                  'cursor-pointer flex text-pqText gap-[8px] items-center text-[15px] font-[600] disabled:cursor-not-allowed disabled:opacity-60',
                  !compactFooter && 'h-[44px]'
                )}
              >
                <div>
                  <RepeatIcon />
                </div>
                <div className="whitespace-nowrap">
                  {t('stop_repeating', 'Stop repeating')}
                </div>
              </button>
            )}
            {!phoneFlow && existingData?.integration && (
              <button
                onClick={deletePost}
                className={clsx(
                  'cursor-pointer flex text-pqWarn gap-[8px] items-center text-[15px] font-[600]',
                  !compactFooter && 'h-[44px]'
                )}
              >
                <div>
                  <TrashIcon />
                </div>
                <div>
                  {publishedView
                    ? t('delete_from_postqueen', 'Delete from PostQueen')
                    : t('delete_post', 'Delete Post')}
                </div>
              </button>
            )}
            <div
              className={clsx(
                'flex min-w-0 items-center justify-end gap-[8px]',
                compactFooter && 'w-full',
                phoneFlow && 'min-w-0 flex-1'
              )}
            >
            {!addEditSets && !publishedView && (
              <button
                disabled={
                  selectedIntegrations.length === 0 || loading || locked
                }
                onClick={schedule('draft')}
                className={clsx(
                  'relative flex h-[44px] cursor-pointer items-center justify-center gap-[8px] overflow-hidden rounded-[10px] bg-btnSimple text-[15px] font-[600] disabled:cursor-not-allowed',
                  'max-[1179px]:min-w-0 max-[1179px]:flex-1 max-[1179px]:px-[12px]',
                  touch ? 'min-w-0 flex-1 px-[12px]' : 'px-[18px]'
                )}
              >
                {loading && (
                  <div className="absolute left-[50%] top-[50%] -translate-x-[50%] -translate-y-[50%] text-textColor">
                    <Spinner width={20} height={20} />
                  </div>
                )}
                <span
                  className={clsx(
                    'flex min-w-0 items-center gap-[8px]',
                    loading && 'invisible'
                  )}
                >
                  <DraftIcon size={16} className="shrink-0" />
                  <span className="min-w-0 truncate whitespace-nowrap">
                    {t('save_as_draft', 'Save as Draft')}
                  </span>
                </span>
              </button>
            )}
            {addEditSets && (
              <button
                className={clsx(
                  'btnSub flex h-[44px] items-center justify-center gap-[8px] rounded-[10px] bg-pqBrand text-[15px] font-[600] text-white outline-none disabled:cursor-not-allowed disabled:opacity-80',
                  touch
                    ? 'min-w-0 flex-1 px-[12px]'
                    : 'min-w-[168px] px-[18px]'
                )}
                disabled={
                  selectedIntegrations.length === 0 || loading || locked
                }
                onClick={schedule('draft')}
              >
                Save Set
              </button>
            )}
            {!phoneFlow &&
              publishedView &&
              !!existingData?.posts?.[0]?.releaseURL && (
              <a
                href={existingData.posts[0].releaseURL}
                target="_blank"
                rel="noopener noreferrer"
                className={clsx(
                  'flex h-[44px] items-center justify-center gap-[8px] rounded-[10px] text-[15px] font-[600] text-pqText transition-colors hover:bg-pqHover',
                  touch ? 'min-w-0 flex-1 px-[12px]' : 'px-[14px]'
                )}
              >
                <span className="min-w-0 truncate whitespace-nowrap">
                  {t('go_to_post', 'Go to post')}
                </span>
              </a>
            )}
            {publishedView && (
              <button
                type="button"
                onClick={openDuplicate}
                className={clsx(
                  'flex h-[44px] items-center justify-center gap-[8px] rounded-[10px] bg-btnSimple text-[15px] font-[600] outline-none',
                  'max-[1179px]:flex-1 max-[1179px]:px-[12px] max-[1179px]:min-w-0',
                  touch ? 'min-w-0 flex-1 px-[12px]' : 'px-[18px]'
                )}
              >
                <DuplicateIcon size={16} className="shrink-0" />
                <span className="min-w-0 truncate whitespace-nowrap">
                  {t('duplicate_post', 'Duplicate Post')}
                </span>
              </button>
            )}
            {publishedView && !repeating && (
              <button
                type="button"
                data-pq="composer-post-again"
                onClick={postAgain}
                className={clsx(
                  'btnSub flex h-[44px] items-center justify-center gap-[8px] rounded-[10px] bg-pqBrand text-[15px] font-[600] text-white outline-none',
                  'max-[1179px]:flex-1 max-[1179px]:px-[12px] max-[1179px]:min-w-0',
                  touch ? 'min-w-0 flex-1 px-[12px]' : 'min-w-[168px] px-[18px]'
                )}
              >
                <RepeatIcon />
                <span className="min-w-0 truncate whitespace-nowrap">
                  {t('post_again', 'Post again')}
                </span>
              </button>
            )}
            {!addEditSets && !publishedView && (
              <div className={clsx('relative', touch && 'flex min-w-0 flex-1')} ref={postNowClickRef}>
                <div className={clsx('flex min-w-0', touch && 'w-full')} ref={postNowRef}>
                  <button
                    type="button"
                    disabled={
                      selectedIntegrations.length === 0 || loading || locked
                    }
                    onClick={schedule('schedule')}
                    className={clsx(
                      'btnSub relative flex h-[44px] min-w-0 items-center justify-center gap-[8px] overflow-hidden bg-pqBrand text-[15px] font-[600] text-white outline-none disabled:cursor-not-allowed disabled:opacity-40',
                      dummy || !hasChannels
                        ? 'rounded-[10px]'
                        : 'rounded-s-[10px]',
                      'max-[1179px]:flex-1 max-[1179px]:px-[12px] max-[1179px]:min-w-0',
                      touch
                        ? 'min-w-0 flex-1 px-[12px]'
                        : 'min-w-[168px] px-[18px]'
                    )}
                  >
                    {loading && (
                      <div className="absolute left-[50%] top-[50%] -translate-x-[50%] -translate-y-[50%] text-white">
                        <Spinner width={20} height={20} />
                      </div>
                    )}
                    <span
                      className={clsx(
                        'flex min-w-0 items-center gap-[8px]',
                        loading && 'invisible'
                      )}
                    >
                      {hasChannels && !dummy && (
                        <ScheduleIcon size={16} className="shrink-0" />
                      )}
                      <span className="min-w-0 truncate whitespace-nowrap">
                        {selectedIntegrations.length === 0
                          ? t('select_channels', 'Select channels')
                          : dummy
                          ? t('create_output', 'Create output')
                          : existingData?.posts?.[0]?.state &&
                            existingData.posts[0].state !== 'DRAFT'
                          ? t('update', 'Update')
                          : t('schedule', 'Schedule')}
                      </span>
                    </span>
                  </button>
                  {!dummy && hasChannels && (
                    <button
                      type="button"
                      disabled={
                        selectedIntegrations.length === 0 || loading || locked
                      }
                      onClick={() => setPostNowOpen((v) => !v)}
                      aria-haspopup="menu"
                      aria-expanded={postNowOpen}
                      aria-label={t('post_now', 'Post Now')}
                      className="grid h-[44px] w-[38px] shrink-0 place-items-center rounded-e-[10px] bg-pqBrand text-white shadow-[inset_1px_0_0_rgba(255,255,255,.24)] outline-none disabled:cursor-not-allowed disabled:opacity-80"
                    >
                      <ChevronDownIcon
                        size={16}
                        rotated={postNowOpen}
                        className="opacity-70"
                      />
                    </button>
                  )}
                </div>
                {!dummy && hasChannels && postNowOpen && (
                  <div
                    ref={postNowMenuRef}
                    data-pq="composer-post-now-menu"
                    role="menu"
                    className="z-[300] rounded-[10px] bg-pqPop p-[4px] shadow-[var(--e3),inset_0_0_0_1px_var(--border)]"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={schedule('now')}
                      disabled={
                        selectedIntegrations.length === 0 || loading || locked
                      }
                      className="post-now flex h-[40px] w-full items-center justify-center gap-[8px] rounded-[8px] bg-pqPink text-[14px] font-[600] text-white disabled:cursor-not-allowed disabled:opacity-80"
                    >
                      <SendIcon size={16} className="shrink-0" />
                      {t('post_now', 'Post Now')}
                    </button>
                  </div>
                )}
              </div>
            )}
            </div>
          </div>
        </div>
      </div>
    </div>
    </StudioRailProvider>
  );
};

const Scrollable: FC<{
  className: string;
  scrollClasses: string;
  children: ReactNode;
}> = ({ className, scrollClasses, children }) => {
  const ref = useRef(undefined);
  const hasScroll = useHasScroll(ref);
  return (
    <div className={clsx(className, hasScroll && scrollClasses)} ref={ref}>
      {children}
    </div>
  );
};

// The channels of a post saved with other channels, one row each: its status,
// what the save does to it, and a tick when the save can change it. A locked
// row is one the save leaves as it is, so it has nothing to choose.
const ChannelsChecklist: FC<{
  description: ReactNode;
  channels: {
    id: string;
    name?: string;
    picture?: string;
    identifier?: string;
    status: string;
    effect?: { ticked: string; unticked: string };
    checked: boolean;
    locked?: boolean;
  }[];
  needsChannel?: boolean;
  danger?: boolean;
  confirmLabel: (ids: string[]) => string;
  onConfirm: (ids: string[]) => void;
  onCancel: () => void;
}> = ({
  description,
  channels,
  needsChannel,
  danger,
  confirmLabel,
  onConfirm,
  onCancel,
}) => {
  const t = useT();
  const [ids, setIds] = useState(() =>
    channels.filter((p) => p.checked).map((p) => p.id)
  );
  const selectable = channels.filter((p) => !p.locked);
  const allSelected = selectable.every((p) => ids.includes(p.id));
  const toggle = (id: string) =>
    setIds((ticked) =>
      ticked.includes(id)
        ? ticked.filter((one) => one !== id)
        : [...ticked, id]
    );

  return (
    <div className="flex flex-col gap-[16px]">
      <p className="text-[14px] leading-[1.6] text-pqMuted">{description}</p>
      <div
        role="group"
        aria-label={t('channels', 'Channels')}
        className="flex max-h-[320px] flex-col gap-[6px] overflow-y-auto"
      >
        {channels.map((p) => {
          const on = ids.includes(p.id);
          const note = [p.status, p.effect?.[on ? 'ticked' : 'unticked']]
            .filter(Boolean)
            .join(' · ');
          // A locked row is faded as a whole. A brand mark can't be: only
          // its avatar, text and border are (see channelBrandMark).
          const brand = isBrandMark(p.identifier);
          const face = (
            <>
              <ChannelAvatar
                integration={{
                  picture: p.picture,
                  identifier: p.identifier || '',
                  name: p.name,
                }}
                size={32}
                rounded="full"
                dimClassName={brand && p.locked ? 'opacity-60' : undefined}
              />
              <span
                className={clsx(
                  'flex min-w-0 flex-1 flex-col',
                  brand && p.locked && 'opacity-60'
                )}
              >
                <span className="truncate text-[14px] font-[600] text-pqText">
                  {p.name}
                </span>
                <span className="text-[12.5px] text-pqMuted">{note}</span>
              </span>
            </>
          );

          if (p.locked) {
            return (
              <div
                key={p.id}
                data-pq="channels-checklist-locked"
                className={clsx(
                  'flex w-full items-center gap-[12px] rounded-pqMd px-[14px] py-[10px]',
                  brand
                    ? 'shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--border)_60%,transparent)]'
                    : 'opacity-60 shadow-[inset_0_0_0_1px_var(--border)]'
                )}
              >
                {face}
              </div>
            );
          }

          return (
            <button
              key={p.id}
              type="button"
              role="checkbox"
              aria-checked={on}
              onClick={() => toggle(p.id)}
              className={clsx(
                'flex w-full cursor-pointer items-center gap-[12px] rounded-pqMd px-[14px] py-[10px] text-start transition-colors',
                on
                  ? 'bg-pqNavActive shadow-[inset_0_0_0_1.5px_var(--brand)]'
                  : 'shadow-[inset_0_0_0_1px_var(--border)] hover:bg-pqHover'
              )}
            >
              {face}
              <span
                aria-hidden="true"
                className={clsx(
                  'grid size-[20px] shrink-0 place-items-center rounded-full',
                  on
                    ? 'bg-pqBrand text-pqOnBrand'
                    : 'shadow-[inset_0_0_0_1.5px_var(--border)]'
                )}
              >
                {on && (
                  <svg viewBox="0 0 24 24" width="12" height="12" fill="none">
                    <path
                      d="M5 12.5l4.5 4.5L19 7.5"
                      stroke="currentColor"
                      strokeWidth="3"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </span>
            </button>
          );
        })}
      </div>
      {selectable.length > 5 && (
        <button
          type="button"
          onClick={() =>
            setIds((ticked) => [
              ...ticked.filter((id) => !selectable.some((p) => p.id === id)),
              ...(allSelected ? [] : selectable.map((p) => p.id)),
            ])
          }
          className="self-start cursor-pointer text-[13.5px] font-[600] text-pqFocused hover:underline"
        >
          {allSelected ? t('clear', 'Clear') : t('select_all', 'Select all')}
        </button>
      )}
      <ModalFormActions onCancel={onCancel}>
        <Button
          type="button"
          variant={danger ? 'danger' : 'primary'}
          disabled={needsChannel && !ids.length}
          onClick={() => onConfirm(ids)}
          className="h-[40px] shrink-0 rounded-[10px] px-[18px] text-[13.5px] font-[600]"
        >
          {confirmLabel(ids)}
        </Button>
      </ModalFormActions>
    </div>
  );
};
