'use client';

import React, {
  FC,
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  Integrations,
  postStatesOnDay,
  useCalendar,
} from '@gitroom/frontend/components/launches/calendar.context';
import dayjs from 'dayjs';
import 'dayjs/locale/en';
import 'dayjs/locale/he';
import 'dayjs/locale/ru';
import 'dayjs/locale/zh';
import 'dayjs/locale/fr';
import 'dayjs/locale/es';
import 'dayjs/locale/pt';
import 'dayjs/locale/de';
import 'dayjs/locale/it';
import 'dayjs/locale/ja';
import 'dayjs/locale/ko';
import 'dayjs/locale/ar';
import 'dayjs/locale/tr';
import 'dayjs/locale/vi';
import localizedFormat from 'dayjs/plugin/localizedFormat';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import clsx from 'clsx';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { ExistingDataContextProvider } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import { useDrag, useDrop } from 'react-dnd';
import type { Integration, Post, State, Tags } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { useAddProvider } from '@gitroom/frontend/components/launches/helpers/use.add.provider';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { timer } from '@gitroom/helpers/utils/timer';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import isSameOrAfter from 'dayjs/plugin/isSameOrAfter';
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore';
import { extend } from 'dayjs';
import {
  timePattern,
  is12HourClock,
  useDateFormat,
} from './helpers/date.format';
import { StatisticsModal } from '@gitroom/frontend/components/launches/statistics';
import { MissingReleaseModal } from '@gitroom/frontend/components/launches/missing-release.modal';
import {
  canJustUpdateDate,
  dateChangeActionForDrop,
  hourDropAt,
  isPastSlot,
  monthDropAt,
} from '@gitroom/frontend/components/launches/calendar.drop';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import i18next from 'i18next';
import { AddEditModal } from '@gitroom/frontend/components/new-launch/add.edit.modal';
import { CreationMethodBadge } from '@gitroom/frontend/components/launches/creation.method.badge';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import copy from 'copy-to-clipboard';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import { usePostErrorText } from '@gitroom/frontend/components/launches/helpers/use.post.error.text';
import {
  fromUtc,
  newDayjs,
} from '@gitroom/frontend/components/layout/set.timezone';
import { Button } from '@gitroom/react/form/button';
import { PostQueenLogo } from '@gitroom/frontend/components/ui/logo.component';
import { NoChannelsArt } from '@gitroom/frontend/components/ui/no-channels-art';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';
import { Pagination } from '@gitroom/frontend/components/media/media.pagination';
import { useRouter } from 'next/navigation';
import { useTour } from '@gitroom/frontend/components/onboarding/tour';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import { formatChannelHandle } from '@gitroom/frontend/components/channels/channel-handle';
import { CalendarMoveButton } from '@gitroom/frontend/components/layout/move-post-sheet';
import {
  PostActionRow,
  PostCardActions,
  postActionRowClass,
} from '@gitroom/frontend/components/launches/post.card.actions';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import ImageWithFallback from '@gitroom/react/helpers/image.with.fallback';
import {
  BrandMarkLead,
  isBrandMark,
} from '@gitroom/frontend/components/new-launch/channel.avatar';

// Extend dayjs with necessary plugins
extend(isSameOrAfter);
extend(isSameOrBefore);
extend(localizedFormat);

// Initialize language
const updateDayjsLocale = () => {
  const currentLanguage = i18next.resolvedLanguage || 'en';
  dayjs.locale(currentLanguage);
};

// Set dayjs locale whenever i18next language changes
i18next.on('languageChanged', () => {
  updateDayjsLocale();
});

// Initial setup
updateDayjsLocale();

const convertTimeFormatBasedOnLocality = (time: number) => {
  if (is12HourClock()) {
    return `${time === 12 ? 12 : time % 12}:00 ${time >= 12 ? 'PM' : 'AM'}`;
  } else {
    return `${time}:00`;
  }
};

export const hours = Array.from(
  {
    length: 24,
  },
  (_, i) => i
);

/**
 * Card chrome only: a QUEUE slot whose publish time has passed is on its way
 * out, but nothing has confirmed it landed - the row only becomes PUBLISHED
 * once the workflow's `updatePost` runs, and for providers that publish
 * asynchronously (TikTok returns `pending` and is polled by
 * `checkPostStatus`) that is seconds to minutes later, or never if the
 * platform rejects it. So it reads as Publishing, not Published: the card used
 * to claim a post was live while it was still QUEUE and about to go to ERROR.
 * PUBLISHING is display-only - it is not a `State` the API or the drag payload
 * ever sees, and the drag dialog still treats past QUEUE as "already
 * published" because republishing it is the same decision either way.
 */
export type DisplayState = State | 'PUBLISHING';

export function displayPostState(
  state: State,
  publishDate: string | Date
): DisplayState {
  if (state === 'QUEUE' && dayjs().isAfter(dayjs.utc(publishDate))) {
    return 'PUBLISHING';
  }
  return state;
}

/**
 * How many week-hour previews fit in the cell without clipping See all.
 *
 * Compact 1-line cards are ~38px; the chip is 19px; cell chrome is 6px pad
 * + 3px gaps. A 108px hour therefore holds two previews, and a shorter
 * (phone/tablet) hour holds one. Month stays on its own 3-chip cap.
 */
const WEEK_PREVIEW_H = 38;
const WEEK_CHIP_H = 19;
const WEEK_SLOT_GAP = 3;
const WEEK_SLOT_PAD = 6;
const WEEK_SLOT_MAX = 2;

export function weekSlotPreviewCount(slotHeight: number, total: number): number {
  if (total <= 0) return 0;
  if (total === 1) return 1;
  const inner = Math.max(0, slotHeight - WEEK_SLOT_PAD);
  const chip = total > WEEK_SLOT_MAX ? WEEK_CHIP_H + WEEK_SLOT_GAP : 0;
  const budget = inner - chip;
  const fit = Math.floor(
    (budget + WEEK_SLOT_GAP) / (WEEK_PREVIEW_H + WEEK_SLOT_GAP)
  );
  return Math.max(1, Math.min(WEEK_SLOT_MAX, total, fit || 1));
}

const isVideoPath = (path: string) =>
  hasExtension(path, 'mp4') || /\.webm$/i.test(path);

/**
 * First image/video on a calendar post. `Post.image` is a JSON string on the
 * list/calendar payload and an array after `/posts/group/:id`. No media →
 * null, so the card keeps today's layout (no empty hole).
 */
export function firstCalendarMedia(image: unknown): {
  src: string;
  video: boolean;
} | null {
  let list: unknown = image;
  if (typeof image === 'string') {
    const trimmed = image.trim();
    if (!trimmed || trimmed === '[]' || trimmed === 'null') return null;
    try {
      list = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list) || list.length === 0) return null;
  const first = list.find(
    (item): item is { path?: string; thumbnail?: string } =>
      !!item && typeof item === 'object'
  );
  const path = typeof first?.path === 'string' ? first.path : '';
  if (!path) return null;
  const video = isVideoPath(path);
  const thumb =
    typeof first.thumbnail === 'string' && first.thumbnail
      ? first.thumbnail
      : '';
  return { src: video && thumb ? thumb : path, video };
}

function CalendarMediaThumb({
  image,
  size,
  className,
}: {
  image: unknown;
  size: 'week' | 'month' | 'day';
  className?: string;
}) {
  const media = firstCalendarMedia(image);
  if (!media) return null;
  const videoEl = media.video && isVideoPath(media.src);
  return (
    <span
      data-ci-media={size}
      className={clsx(
        'relative shrink-0 overflow-hidden bg-pqSettings',
        className
      )}
    >
      {videoEl ? (
        <video
          className="h-full w-full object-cover"
          src={`${media.src}#t=0.1`}
          preload="metadata"
          muted
          playsInline
          aria-hidden
        />
      ) : (
        <img
          className="h-full w-full object-cover"
          src={media.src}
          alt=""
          decoding="async"
        />
      )}
      {media.video && (
        <span
          className="pointer-events-none absolute inset-0 grid place-items-center"
          aria-hidden
        >
          <span
            data-ci-media-play="1"
            className="grid place-items-center rounded-full bg-pqMediaScrim text-pqOnBrand"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden>
              <path d="M9 6.8v10.4L18 12 9 6.8Z" />
            </svg>
          </span>
        </span>
      )}
    </span>
  );
}

const HEADER_BADGE_GAP = 5;

/**
 * Put Published on the header end when the card is wide enough that the chip
 * would not collide with icons/time; otherwise keep it under the title at
 * start (the previous layout). Measures this card, not the viewport — week
 * columns, day cards, and RTL all share it. `ms-auto` mirrors in RTL.
 */
function usePublishedOnHeader(enabled: boolean) {
  const headerRef = useRef<HTMLDivElement>(null);
  const leadRef = useRef<HTMLDivElement>(null);
  const badgeRef = useRef<HTMLSpanElement>(null);
  const [onHeader, setOnHeader] = useState(false);

  useLayoutEffect(() => {
    if (!enabled) {
      setOnHeader(false);
      return;
    }
    const header = headerRef.current;
    const lead = leadRef.current;
    const badge = badgeRef.current;
    if (!header || !lead || !badge) return;
    const measure = () => {
      setOnHeader(
        header.clientWidth - lead.offsetWidth - HEADER_BADGE_GAP >=
          badge.offsetWidth
      );
    };
    const ro = new ResizeObserver(measure);
    ro.observe(header);
    ro.observe(lead);
    ro.observe(badge);
    measure();
    return () => ro.disconnect();
  }, [enabled]);

  return { headerRef, leadRef, badgeRef, onHeader };
}

function postChannelHandle(
  post: { integration: { id: string } },
  integrations: Integrations[]
) {
  return formatChannelHandle(
    integrations.find((item) => item.id === post.integration.id)?.display
  );
}

/**
 * Tour seed posts look real but have no API backing. Match media's
 * read-only toast so actions don't silently no-op and look broken.
 */
export function isClientDemoPost(id: string) {
  return id.startsWith('pq-tour-demo-');
}

export const useDemoPostAction = () => {
  const t = useT();
  const toaster = useToaster();
  const message = t(
    'ui_demo_post_readonly',
    'Sample posts are for layout only. Create a real post to edit, duplicate, preview, or delete.'
  );
  const explain = useCallback(() => {
    toaster.show(message, 'warning');
  }, [toaster, message]);
  return { explain, demoTooltip: message };
};

/** Shared by calendar cells, list rows, the Posts queue panel, and Analytics. */
export const usePostActions = (
  onMutate?: () => void,
  options?: {
    integrations?: Integrations[];
    /** Handed to the composer: what closes it (see AddEditModalProps). */
    onClose?: () => void;
  },
) => {
  const t = useT();
  const fetch = useFetch();
  const modal = useModals();
  const toaster = useToaster();
  const calendar = useCalendar();
  const integrations = options?.integrations ?? calendar.integrations;
  const onClose = options?.onClose;
  const { reloadCalendarView, dropPostGroupFromView } = calendar;

  const mutate = useCallback(() => {
    reloadCalendarView();
    onMutate?.();
  }, [reloadCalendarView, onMutate]);

  const editPost = useCallback(
    (loadPost: any, isDuplicate?: boolean) => async () => {
      const post = {
        ...loadPost,
        publishDate: loadPost.actualDate || loadPost.publishDate,
      };

      // customFetch resolves on 4xx/5xx, so `data.posts[0]` threw out of this
      // click handler as an unhandled rejection — clicking a post on the
      // calendar simply did nothing, with no error anywhere.
      const groupResponse = await fetch(`/posts/group/${post.group}`);
      const data = groupResponse.ok
        ? await groupResponse.json().catch((): null => null)
        : null;

      // A group deleted since the calendar loaded (from another tab, by a
      // teammate, on a cancelled subscription) answers 404: say so and take
      // the stale tile off the calendar.
      if (groupResponse.status === 404) {
        toaster.show(t('post_not_found', 'Post not found'), 'warning');
        dropPostGroupFromView(post.group);
        mutate();
        return;
      }

      if (!data?.posts?.length) {
        toaster.show(
          t('post_open_failed', 'Could not open this post, please try again'),
          'warning'
        );
        return;
      }

      // find-slot is a convenience: it picks the next free slot for a duplicate.
      // If it fails, fall through to the source post's own publish date via the
      // `||` below — that is what the original code did, and refusing to open
      // Duplicate over a failed slot lookup would be a step backwards.
      let date: string | null = null;
      if (isDuplicate) {
        const slotResponse = await fetch('/posts/find-slot');
        const slot = slotResponse.ok
          ? await slotResponse.json().catch((): null => null)
          : null;
        date = slot?.date ?? null;
      }

      const publishDate = fromUtc(date || data.posts[0].publishDate);
      const ExistingData = !isDuplicate
        ? ExistingDataContextProvider
        : Fragment;
      modal.openModal({
        id: 'add-edit-modal',
        closeOnClickOutside: false,
        removeLayout: true,
        closeOnEscape: false,
        withCloseButton: false,
        askClose: true,
        fullScreen: true,
        classNames: {
          modal: 'w-[100%] max-w-[1400px] text-textColor',
        },
        children: (
          <ExistingData value={data}>
            <AddEditModal
              {...(isDuplicate
                ? {
                    onlyValues: data.posts.map(
                      ({ image, settings, content }: any) => ({
                        image,
                        settings,
                        content,
                      })
                    ),
                  }
                : {})}
              allIntegrations={integrations.map((p) => ({ ...p }))}
              reopenModal={editPost(post)}
              mutate={mutate}
              onClose={onClose}
              integrations={
                isDuplicate
                  ? integrations
                  : integrations
                      .slice(0)
                      .filter((f) => f.id === data.integration)
                      .map((p) => ({
                        ...p,
                        picture: data.integrationPicture,
                      }))
              }
              date={publishDate}
            />
          </ExistingData>
        ),
        size: '80%',
        title: ``,
      });
    },
    [
      integrations,
      fetch,
      modal,
      mutate,
      toaster,
      t,
      dropPostGroupFromView,
      onClose,
    ]
  );

  const copyDebugJson = useCallback(
    (post: any) => () => {
      modal.openModal({
        title: t('copy_debug_json', 'Copy Debug JSON'),
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: true,
        classNames: {
          modal: 'w-[100%] max-w-[500px]',
        },
        children: <DebugJsonModal post={post} />,
      });
    },
    [modal, t]
  );

  const deletePost = useCallback(
    (post: any) => async () => {
      if (
        !(await deleteDialog(
          t(
            'are_you_sure_you_want_to_delete_post',
            'Are you sure you want to delete post?'
          )
        ))
      ) {
        return;
      }

      // customFetch resolves on 4xx/5xx — unchecked, a failed delete still
      // showed the green "deleted successfully" and the row came back on the
      // next revalidate.
      const response = await fetch(`/posts/${post.group}`, {
        method: 'DELETE',
      });

      if (!response?.ok) {
        toaster.show(
          t('post_delete_failed', 'Could not delete this post, please try again'),
          'warning'
        );
        return;
      }

      toaster.show(
        t('post_deleted_successfully', 'Post deleted successfully'),
        'success'
      );

      dropPostGroupFromView(post.group || post.id);
      mutate();
    },
    [toaster, t, fetch, dropPostGroupFromView, mutate]
  );

  const openStatistics = useCallback(
    (id: string) => () => {
      modal.openModal({
        title: t('statistics', 'Statistics'),
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: true,
        classNames: {
          modal: 'w-[100%] max-w-[1400px]',
        },
        children: <StatisticsModal postId={id} />,
        size: '80%',
      });
    },
    [modal, t]
  );

  const openMissingRelease = useCallback(
    (id: string) => () => {
      modal.openModal({
        title: t('connect_post', 'Connect Post'),
        closeOnClickOutside: true,
        closeOnEscape: true,
        withCloseButton: true,
        classNames: {
          modal: 'w-[100%] max-w-[800px]',
        },
        children: <MissingReleaseModal postId={id} onSuccess={mutate} />,
        size: '60%',
      });
    },
    [modal, t, mutate]
  );

  return {
    editPost,
    deletePost,
    copyDebugJson,
    openStatistics,
    openMissingRelease,
  };
};

/**
 * The row to put at the top of the viewport when centring on now.
 *
 * One hour *before* the current one, so the marker lands on the second visible
 * row: you can see what just went out as well as what is coming, instead of the
 * current hour sitting flush against the sticky header.
 */
const nowScrollHour = () => Math.max(0, newDayjs().hour() - 1);

/** 07:00 — the design's opening row for a week that does not contain today. */
const MORNING_HOUR = 7;

/**
 * Opens week/day grids on `hour` instead of midnight.
 *
 * Callers pass the current hour when today is on screen and `MORNING_HOUR`
 * otherwise: a calendar that opens on the small hours shows an empty night, and
 * one that opens on "now" for a week three months out is just as disorienting.
 *
 * Day rows are variable height — prefer `[data-cal-hour]` (same as
 * scroll-to-now). Week falls back to equal-row math when markers are absent.
 */
const openInitialHour = (el: HTMLDivElement | null, hour: number) => {
  if (!el || el.dataset.scrolled === '1') return;
  const clamped = Math.max(0, Math.min(23, hour));
  const apply = () => {
    if (el.scrollHeight <= el.clientHeight) return false;
    const target = el.querySelector(
      `[data-cal-hour="${clamped}"]`
    ) as HTMLElement | null;
    if (target) {
      const sticky = el.querySelector(
        '[data-cal-sticky-head]'
      ) as HTMLElement | null;
      const top =
        target.offsetTop - (sticky ? sticky.getBoundingClientRect().height : 0);
      el.scrollTop = Math.max(0, top);
    } else {
      el.scrollTop = (el.scrollHeight / 24) * clamped;
    }
    el.dataset.scrolled = '1';
    return true;
  };
  if (!apply()) {
    let tries = 0;
    const tick = () => {
      if (apply() || tries++ > 40) return;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
};

/**
 * Jump a Day/Week scroller to a local hour. Prefers `[data-cal-hour]` markers
 * (Day rows are variable height). Falls back to equal-row math for Week.
 * Ignores `dataset.scrolled` so Today can re-center after the morning open.
 */
const scrollScrollerToHour = (el: HTMLElement | null, hour: number) => {
  if (!el) return;
  const clamped = Math.max(0, Math.min(23, hour));
  const apply = () => {
    if (el.scrollHeight <= el.clientHeight) return false;
    const target = el.querySelector(
      `[data-cal-hour="${clamped}"]`
    ) as HTMLElement | null;
    if (target) {
      const sticky = el.querySelector(
        '[data-cal-sticky-head]'
      ) as HTMLElement | null;
      const stickyH = sticky?.offsetHeight ?? 0;
      const elRect = el.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      el.scrollTop += targetRect.top - elRect.top - stickyH;
      el.dataset.scrolled = '1';
      return true;
    }
    el.scrollTop = (el.scrollHeight / 24) * clamped;
    el.dataset.scrolled = '1';
    return true;
  };
  if (!apply()) {
    let tries = 0;
    const tick = () => {
      if (apply() || tries++ > 40) return;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }
};

/**
 * A 30s clock for the leaves that follow the minute hand, so the now marker is
 * never more than half a minute stale.
 *
 * It deliberately lives in the leaves and nowhere higher. `WeekView` re-renders
 * 168 `CalendarColumn`s and builds their `getDate` prop inline, so `memo`
 * cannot stop that cascade — a ticker up there would rebuild the whole grid
 * twice a minute. Every leaf below renders `null` unless it owns the current
 * hour, which makes the subscription nearly free.
 */
const useMinuteTick = () => {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const id = window.setInterval(() => setTick((n) => n + 1), 30_000);
    return () => window.clearInterval(id);
  }, []);
  return tick;
};

/**
 * The live clock, in the same vocabulary as the header's today pill — the grid
 * already spends `--brand` + `--todayGlow` on "this is now".
 *
 * `dir="ltr"`: a clock reading is a left-to-right token even in an RTL layout,
 * same reason the hour labels carry it.
 */
const NowChip = () => {
  const t = useT();
  // Both subscriptions are the point: the minute hand, and Date Metrics
  // flipping the 12h/24h pattern under it.
  useMinuteTick();
  useDateFormat();
  return (
    <span
      dir="ltr"
      title={t('current_time', 'Current time')}
      className="shrink-0 whitespace-nowrap rounded-[5px] bg-pqBrand px-[5px] py-[1px] text-[11px] font-[700] tabular-nums text-pqOnBrand shadow-pqToday"
    >
      {newDayjs().format(timePattern())}
    </span>
  );
};

/**
 * The minute hand across today's week cell.
 *
 * Week cells are exactly 108px tall (`min-h`/`max-h` below), so a percentage
 * top is minute-accurate without measuring anything. No dot on the leading
 * edge: `[data-cell]` is `overflow: hidden`, so one would lose its top half in
 * the first minutes of every hour. The bar carries the position and the gutter
 * chip carries the reading.
 */
const NowLine: FC<{ hour: number }> = ({ hour }) => {
  useMinuteTick();
  const now = newDayjs();
  if (now.hour() !== hour) return null;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-0 z-[6] h-[2px] rounded-full bg-pqBrand shadow-pqToday"
      style={{ top: `${(now.minute() / 60) * 100}%` }}
    />
  );
};

/**
 * Week hour gutter: the current hour reads as a live clock instead of a static
 * "17:00". `showNow` is false on weeks without today — the gutter is shared by
 * all seven columns, so it must stay quiet when none of them is today.
 */
const WeekHourLabel: FC<{ hour: number; showNow: boolean }> = ({
  hour,
  showNow,
}) => {
  useMinuteTick();
  if (showNow && newDayjs().hour() === hour) return <NowChip />;
  return <>{convertTimeFormatBasedOnLocality(hour)}</>;
};

/**
 * Is today inside the range currently on screen?
 *
 * Drives both the opening scroll position and whether the now marker is drawn
 * at all — a week in September has no "now" to point at.
 */
const useRangeHasToday = (startDate: string, endDate?: string) =>
  useMemo(() => {
    const today = newDayjs();
    return (
      !today.isBefore(newDayjs(startDate), 'day') &&
      !today.isAfter(newDayjs(endDate || startDate), 'day')
    );
  }, [startDate, endDate]);

/**
 * The hour a freshly mounted scroller should open on: the current one when
 * today is on screen, otherwise the design's 07:00.
 *
 * Returned through a ref because `setScrollerRef` must stay dependency-free —
 * giving that `useCallback` deps would detach and reattach the scroller on
 * every re-render, and the ref callback is what fires the opening scroll.
 */
const useInitialHourRef = (hasToday: boolean) => {
  const initialHourRef = useRef(MORNING_HOUR);
  initialHourRef.current = hasToday ? nowScrollHour() : MORNING_HOUR;
  return initialHourRef;
};

export const DayView = () => {
  const { startDate, scrollToNowToken } = useCalendar();
  const currentDay = newDayjs(startDate).startOf('day');
  const isToday = useRangeHasToday(startDate);
  const initialHourRef = useInitialHourRef(isToday);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const setScrollerRef = useCallback((el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    openInitialHour(el, initialHourRef.current);
  }, []);

  useEffect(() => {
    if (!scrollToNowToken) return;
    scrollScrollerToHour(scrollerRef.current, nowScrollHour());
  }, [scrollToNowToken]);

  // Owner: Day matches Posts list LOOK (860 column, list cards, hour headers).
  return (
    <div className="relative flex flex-1 flex-col text-pqText">
      <div className="relative flex-1">
        <div
          data-tour="cal-day"
          ref={setScrollerRef}
          className="absolute inset-0 overflow-auto bg-pqInner [scrollbar-gutter:stable]"
        >
          <div className="mx-auto flex w-full max-w-[860px] flex-col px-[4px] pb-[40px] pt-[4px]">
            {hours.map((hour) => (
              <DayHourSection
                key={hour}
                hour={hour}
                day={currentDay}
              />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

export const WeekView = () => {
  const { startDate, endDate, openPostsForDay, scrollToNowToken, posts } =
    useCalendar();
  const t = useT();
  const { mobile } = useViewport();
  // Subscribe so hour labels re-render when Date Metrics (12h/24h) changes.
  useDateFormat();
  const weekHasToday = useRangeHasToday(startDate, endDate);
  const initialHourRef = useInitialHourRef(weekHasToday);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [swipeHint, setSwipeHint] = useState(false);
  const setScrollerRef = useCallback((el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    openInitialHour(el, initialHourRef.current);
  }, []);

  useEffect(() => {
    if (!scrollToNowToken) return;
    scrollScrollerToHour(scrollerRef.current, nowScrollHour());
  }, [scrollToNowToken]);

  // Phone week is wider than the viewport — bring today into view and surface
  // a one-time swipe hint so sideways scroll is discoverable (no Day invent).
  useEffect(() => {
    if (!mobile) {
      setSwipeHint(false);
      return;
    }
    const el = scrollerRef.current;
    const todayCol = el?.querySelector<HTMLElement>('[data-cal-today="1"]');
    todayCol?.scrollIntoView({ inline: 'center', block: 'nearest' });
    try {
      if (localStorage.getItem('pq-cal-swipe-hint') === '1') return;
    } catch {
      /* private mode */
    }
    setSwipeHint(true);
  }, [mobile, startDate]);

  const dismissSwipeHint = useCallback(() => {
    setSwipeHint(false);
    try {
      localStorage.setItem('pq-cal-swipe-hint', '1');
    } catch {
      /* private mode */
    }
  }, []);

  // Use dayjs to get localized day names
  const localizedDays = useMemo(() => {
    const currentLanguage = i18next.resolvedLanguage || 'en';
    dayjs.locale(currentLanguage);

    const days = [];
    const weekStart = newDayjs(startDate);
    for (let i = 0; i < 7; i++) {
      const day = weekStart.add(i, 'day');
      days.push({
        name: day.format('dddd'),
        day: day.format('YYYY-MM-DD'),
        date: day,
      });
    }
    return days;
  }, [i18next.resolvedLanguage, startDate]);

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col text-pqText">
      <div className="relative min-h-0 min-w-0 flex-1">
        {/* A floor on the day columns rather than `minmax(0, 1fr)` is what stops
            them collapsing into each other at phone widths — below seven
            readable columns the grid scrolls sideways instead of overlapping its
            own headers, which is what it used to do.
            The floor is 84px, not the design's 132px: the design's calendar has
            no channel column beside it, and at 1440 with ours open seven 132px
            columns no longer fit, so the week silently lost a day off the right
            edge. 84px still fits a card and only bites below ~650px.
            The hour column is 72px, not 62px, because a 12-hour locale writes
            "12:00 AM" there and 62px wrapped it onto two lines.
            Parent flex chain uses min-w-0 so this absolute scroller can overflow-x
            at phone widths instead of clipping the 7th day. */}
        <div
          data-tour="cal-grid"
          ref={setScrollerRef}
          className={clsx(
            'absolute inset-0 grid min-w-0 content-start bg-pqInner [grid-template-columns:72px_repeat(7,_minmax(84px,_1fr))]',
            mobile
              ? 'overflow-x-auto overflow-y-auto overscroll-x-contain'
              : 'overflow-auto'
          )}
        >
          {/* Opaque bg + z above grid hatch: past cells scroll under this row;
              brandFaint/hover are alpha tokens and must layer as images, not
              replace background-color, or the hatch shows through the labels. */}
          <div
            data-cal-sticky-head="1"
            className="sticky top-0 z-[30] h-[54px] border-b border-pqBorder bg-pqInner"
          />
          {localizedDays.map((day) => {
            const today = day.date.isSame(newDayjs(), 'day');
            const past = day.date.endOf('day').isBefore(newDayjs());
            return (
              <button
                type="button"
                key={day.day}
                data-cal-today={today ? '1' : undefined}
                onClick={() =>
                  openPostsForDay(
                    day.date.startOf('day'),
                    postStatesOnDay(posts, day.date)
                  )
                }
                title={t('see_all_posts_on', 'See all posts on {{day}}').replace(
                  '{{day}}',
                  day.date.format('dddd')
                )}
                className={clsx(
                  'sticky top-0 z-[30] flex h-[54px] min-w-0 flex-col items-center justify-center gap-[2px] overflow-hidden border-b border-pqBorder bg-pqInner px-[6px]',
                  today
                    ? '[background-image:linear-gradient(var(--brandFaint),var(--brandFaint))] hover:[background-image:linear-gradient(var(--hover),var(--hover)),linear-gradient(var(--brandFaint),var(--brandFaint))]'
                    : 'hover:[background-image:linear-gradient(var(--hover),var(--hover))]'
                )}
              >
                <div className="flex items-baseline gap-[4px]">
                  <span
                    className={clsx(
                      'text-[12.5px] font-[600] tracking-[0.01em]',
                      today
                        ? 'text-pqFocused'
                        : past
                        ? 'text-pqSoft'
                        : 'text-pqMuted'
                    )}
                  >
                    {day.date.format('ddd')}
                  </span>
                  {(day.date.date() === 1 ||
                    day.date.isSame(newDayjs(startDate), 'day')) && (
                    <span className="rounded-[4px] bg-pqBrandSoft px-[5px] py-[1px] text-[11px] font-[700] uppercase tracking-[0.04em] text-pqBrand">
                      {day.date.format('MMM')}
                    </span>
                  )}
                </div>
                <div
                  className={clsx(
                    'flex h-[27px] min-w-[27px] items-center justify-center rounded-full px-[7px] text-[15px] font-[600]',
                    today
                      ? 'bg-pqBrand text-pqOnBrand shadow-pqToday'
                      : past
                      ? 'text-pqSoft'
                      : 'text-pqText'
                  )}
                >
                  {day.date.date()}
                </div>
              </button>
            );
          })}
          {hours.map((hour) => (
            <Fragment key={hour}>
              {/* `dir="ltr"`: a clock reading is a left-to-right token even in
                  an RTL layout. Without it bidi reorders "0:00 AM" to "AM 0:00". */}
              <div
                data-cal-hour={hour}
                dir="ltr"
                className="flex min-h-[108px] -translate-y-[6px] items-start justify-end whitespace-nowrap border-e border-pqBorder px-[8px] pt-[11px] text-[11.5px] font-[500] text-pqMuted rtl:justify-start"
              >
                <WeekHourLabel hour={hour} showNow={weekHasToday} />
              </div>
              {localizedDays.map((day) => (
                <CalendarColumn
                  key={`${startDate}-${day.date.format('YYYY-MM-DD')}-${hour}`}
                  getDate={day.date.hour(hour).startOf('hour')}
                />
              ))}
            </Fragment>
          ))}
        </div>
        {mobile && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-y-0 end-0 z-[20] w-[28px] bg-gradient-to-l from-pqInner to-transparent"
          />
        )}
        {swipeHint && mobile && (
          <button
            type="button"
            onClick={dismissSwipeHint}
            data-pq="cal-swipe-hint"
            className="absolute bottom-[16px] start-1/2 z-[40] -translate-x-1/2 rounded-full bg-pqPop px-[14px] py-[8px] text-[12.5px] font-[600] text-pqText shadow-pqE2"
          >
            {t('cal_swipe_for_days', 'Swipe sideways for more days')}
          </button>
        )}
      </div>
    </div>
  );
};
export const MonthView = () => {
  const { startDate } = useCalendar();

  // Use dayjs to get localized day names
  const localizedDays = useMemo(() => {
    const currentLanguage = i18next.resolvedLanguage || 'en';
    dayjs.locale(currentLanguage);

    const days = [];
    // Starting from Monday (1) to Sunday (7)
    for (let i = 1; i <= 7; i++) {
      days.push(newDayjs().day(i).format('dddd'));
    }
    return days;
  }, [i18next.resolvedLanguage]);

  const calendarDays = useMemo(() => {
    const monthStart = newDayjs(startDate);
    const currentMonth = monthStart.month();

    const startOfMonth = monthStart.startOf('month');

    // Calculate the day offset for Monday (isoWeekday() returns 1 for Monday)
    const startDayOfWeek = startOfMonth.isoWeekday(); // 1 for Monday, 7 for Sunday
    const daysBeforeMonth = startDayOfWeek - 1; // Days to show from the previous month

    // Get the start date (Monday of the first week that includes this month)
    const calendarStartDate = startOfMonth.subtract(daysBeforeMonth, 'day');

    // Create an array to hold the calendar days (6 weeks * 7 days = 42 days max)
    const calendarDays = [];
    let currentDay = calendarStartDate;
    for (let i = 0; i < 42; i++) {
      let label = 'current-month';
      if (currentDay.month() < currentMonth) label = 'previous-month';
      if (currentDay.month() > currentMonth) label = 'next-month';
      calendarDays.push({
        day: currentDay,
        label,
      });

      // Move to the next day
      currentDay = currentDay.add(1, 'day');
    }
    return calendarDays;
  }, [startDate]);

  return (
    <div className="flex flex-1 flex-col text-pqText">
      <div className="relative flex flex-1">
        {/* Same hairline language as the week grid: no gaps, no rounded tiles —
            the cells draw the lines with their own borders. */}
        <div className="absolute start-0 top-0 grid h-full w-full content-start overflow-auto bg-pqInner [grid-template-columns:repeat(7,_minmax(84px,_1fr))]">
          {localizedDays.map((day) => (
            <div
              key={day}
              className="sticky top-0 z-[30] flex h-[54px] min-w-0 items-center justify-center overflow-hidden border-b border-s border-pqBorder bg-pqInner px-[6px] text-[12.5px] font-[600] tracking-[0.01em] text-pqMuted"
            >
              <span className="truncate">{day}</span>
            </div>
          ))}
          {calendarDays.map((date, index) => (
            <CalendarColumn
              key={index}
              getDate={newDayjs(date.day).endOf('day')}
              randomHour={true}
              outOfMonth={date.label !== 'current-month'}
            />
          ))}
        </div>
      </div>
    </div>
  );
};
export const ListView = () => {
  const t = useT();
  const user = useUser();
  const fetch = useFetch();
  const modal = useModals();
  const router = useRouter();
  const { start: startTour } = useTour();
  const { touch } = useViewport();
  const { longDatePattern } = useDateFormat();
  const {
    loading,
    listPosts,
    listState,
    listPage,
    listTotalPages,
    setListPage,
    listSort,
    listRange,
    setListRange,
    integrations,
    reloadCalendarView,
    sets,
  } = useCalendar();
  const noChannels = !integrations?.length;
  const emptyMessage =
    listState === 'scheduled'
      ? t('no_upcoming_posts', 'No upcoming posts scheduled')
      : listState === 'draft'
      ? t('no_draft_posts', 'No draft posts')
      : listState === 'published'
      ? t('no_published_posts', 'No published posts')
      : t('no_posts', 'No posts');
  const emptySubtitle =
    listState === 'scheduled'
      ? t(
          'list_empty_scheduled_hint',
          'Nothing matches this filter. Try All dates or create a post.'
        )
      : listState === 'draft'
      ? t(
          'list_empty_draft_hint',
          'Save a draft from Create Post, or move a scheduled post to drafts.'
        )
      : listState === 'published'
      ? t(
          'list_empty_published_hint',
          'Published posts will show up here once they go live.'
        )
      : t(
          'list_empty_all_hint',
          'No posts yet. Create one to get started.'
        );

  // Same blank-compose path as header Create Post (NewPost.createAPost).
  const createPost = useCallback(async () => {
    const date = (await (await fetch('/posts/find-slot')).json()).date;

    const set: any = !sets.length
      ? undefined
      : await new Promise((resolve) => {
          modal.openModal({
            title: t('select_set', 'Select a Set'),
            closeOnClickOutside: true,
            closeOnEscape: true,
            withCloseButton: false,
            onClose: () => resolve('exit'),
            classNames: {
              modal: 'text-textColor',
            },
            children: (
              <SetSelectionModal
                sets={sets}
                onSelect={(selectedSet) => {
                  resolve(selectedSet);
                  modal.closeAll();
                }}
                onContinueWithoutSet={() => {
                  resolve(undefined);
                  modal.closeAll();
                }}
              />
            ),
          });
        });

    if (set === 'exit') return;

    modal.openModal({
      id: 'add-edit-modal',
      closeOnClickOutside: false,
      removeLayout: true,
      closeOnEscape: false,
      withCloseButton: false,
      askClose: true,
      fullScreen: true,
      classNames: {
        modal: 'w-[100%] max-w-[1400px] text-textColor',
      },
      children: (
        <AddEditModal
          allIntegrations={integrations.map((p) => ({
            ...p,
          }))}
          {...(set?.content ? { set: JSON.parse(set.content) } : {})}
          reopenModal={createPost}
          mutate={reloadCalendarView}
          integrations={integrations}
          date={fromUtc(date)}
        />
      ),
      size: '80%',
      title: ``,
    });
  }, [fetch, integrations, modal, reloadCalendarView, sets, t]);

  // Use shared post actions hook
  const {
    editPost,
    deletePost,
    copyDebugJson,
    openStatistics,
    openMissingRelease,
  } = usePostActions();

  // Group posts by date; day headers follow listSort (Newest → later days first).
  const groupedPosts = useMemo(() => {
    const groups: { [key: string]: any[] } = {};
    listPosts.forEach((post) => {
      const dateKey = fromUtc(post.publishDate).format('YYYY-MM-DD');
      if (!groups[dateKey]) {
        groups[dateKey] = [];
      }
      groups[dateKey].push(post);
    });
    return Object.entries(groups).sort(([a], [b]) =>
      listSort === 'desc' ? b.localeCompare(a) : a.localeCompare(b)
    );
  }, [listPosts, listSort]);

  if (loading && !listPosts.length) {
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label="Loading"
        className="flex min-h-0 flex-1 flex-col gap-[10px]"
      >
        {Array.from({ length: 6 }).map((_, i) => (
          <Skeleton key={i} className="h-[68px] w-full rounded-[12px]" />
        ))}
      </div>
    );
  }

  if (listPosts.length === 0) {
    if (noChannels) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-[14px] px-[26px] py-[80px] text-center">
          <NoChannelsArt className="h-auto w-[220px]" />
          <div className="flex max-w-[280px] flex-col gap-[6px]">
            <div className="text-[18px] font-[600] text-pqText">
              {t('no_channels', 'No channels yet')}
            </div>
            <div className="text-[13.5px] leading-[1.55] text-pqMuted text-balance">
              {t(
                'connect_an_account_posts_here',
                'Connect an account and your scheduled posts show up\u00a0here.'
              )}
            </div>
          </div>
          <button
            type="button"
            onClick={() => router.push('/channels?add=1')}
            className={clsx(
              'mt-[2px] min-w-[200px] rounded-pqSm bg-pqBrand px-[18px] text-[13.5px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover',
              touch ? 'h-[44px] min-h-[44px]' : 'h-[36px]'
            )}
          >
            {t('add_your_first_channel', 'Add your first channel')}
          </button>
          <button
            type="button"
            onClick={() => startTour()}
            className="text-[13px] font-[500] text-pqMuted transition-colors hover:text-pqText"
          >
            {t('take_a_tour', 'Take a tour')}
          </button>
        </div>
      );
    }

    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-[18px] px-[26px] py-[80px] text-center">
        <span className="grid size-[88px] place-items-center rounded-full bg-[radial-gradient(circle,rgba(124,58,237,0.22)_0%,transparent_70%)]">
          <PostQueenLogo
            tileClassName="size-[56px] rounded-[16px] shadow-[0_14px_30px_-14px_rgba(124,58,237,.95)]"
          />
        </span>
        <div className="flex max-w-[360px] flex-col gap-[6px]">
          <div className="text-[18px] font-[600] text-pqText">{emptyMessage}</div>
          <div className="text-[13.5px] leading-[1.55] text-pqMuted text-pretty">
            {emptySubtitle}
          </div>
        </div>
        <div className="flex flex-col items-center gap-[12px]">
          <button
            type="button"
            onClick={createPost}
            className="h-[36px] min-w-[160px] rounded-pqSm bg-pqBrand px-[18px] text-[13.5px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover"
          >
            {t('create_new_post', 'Create Post')}
          </button>
          {listRange !== 'all' && (
            <button
              type="button"
              onClick={() => setListRange('all')}
              className="text-[12.5px] font-[500] text-pqSoft underline-offset-[3px] transition-colors hover:text-pqMuted hover:underline"
            >
              {t('show_all_dates', 'Show all dates')}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[860px] flex-col px-[4px] pb-[40px] pt-[4px]">
      {groupedPosts.map(([dateKey, datePosts]) => (
        <Fragment key={dateKey}>
          <div className="flex items-center gap-[10px] pb-[9px] pt-[18px]">
            <span className="shrink-0 text-[11.5px] font-[600] uppercase tracking-[0.05em] text-pqSoft">
              {newDayjs(dateKey).format(longDatePattern())}
            </span>
            <span className="h-[1px] flex-1 bg-pqLine" aria-hidden="true" />
            <span className="shrink-0 text-[11.5px] text-pqSoft">
              {datePosts.length}{' '}
              {datePosts.length === 1 ? t('post', 'Post') : t('posts', 'Posts')}
            </span>
          </div>
          <div className="flex flex-col gap-[6px]">
            {datePosts.map((post) => (
              <ListItem
                key={post.id}
                post={post}
                statistics={openStatistics(post.id)}
                missingRelease={openMissingRelease(post.id)}
                editPost={editPost(post, false)}
                duplicatePost={editPost(post, true)}
                copyDebugJson={
                  user?.isSuperAdmin ? copyDebugJson(post) : undefined
                }
                deletePost={deletePost(post)}
              />
            ))}
          </div>
        </Fragment>
      ))}
      {listTotalPages > 1 && (
        <div className="pb-[8px] pt-[16px]">
          <Pagination
            current={listPage}
            totalPages={listTotalPages}
            setPage={setListPage}
          />
        </div>
      )}
    </div>
  );
};

export const Calendar = () => {
  const { display } = useCalendar();
  const { mobile } = useViewport();
  return (
    <>
      {display === 'list' ? (
        <ListView />
      ) : display === 'day' ? (
        <DayView />
      ) : display === 'week' ? (
        mobile ? (
          <MobileWeekAgenda />
        ) : (
          <WeekView />
        )
      ) : mobile ? (
        <MobileMonthAgenda />
      ) : (
        <MonthView />
      )}
    </>
  );
};
export const CalendarColumn: FC<{
  getDate: dayjs.Dayjs;
  randomHour?: boolean;
  /** Month grid: days outside the focused month (prototype soft numColor). */
  outOfMonth?: boolean;
}> = memo((props) => {
  const t = useT();
  const { formatShortWeekdayTime } = useDateFormat();

  const { getDate, randomHour, outOfMonth } = props;
  const user = useUser();
  const {
    integrations,
    posts,
    postDates,
    changeDate,
    display,
    reloadCalendarView,
    sets,
    signature,
    loading,
    openPostsForDay,
    currentHour,
  } = useCalendar();
  const modal = useModals();
  const fetch = useFetch();
  const toaster = useToaster();

  // Use shared post actions hook
  const {
    editPost,
    deletePost,
    copyDebugJson,
    openStatistics,
    openMissingRelease,
  } = usePostActions();
  const postList = useMemo(() => {
    // Day and week both bucket by hour — day used to match exact minute so it
    // could sit on autopost publish times; the design day grid is hourly.
    // Matched on the wall clock of the user's timezone, so the hour a DST
    // change repeats keeps the posts of both of its passes.
    const format =
      display === 'day' || display === 'week' ? 'YYYY-MM-DD HH' : 'YYYY-MM-DD';
    const cell = getDate.format(format);
    return posts.filter(
      (post) =>
        (postDates.get(post) || fromUtc(post.publishDate)).format(format) ===
        cell
    );
  }, [posts, postDates, display, getDate]);
  const showAllFunc = useCallback(() => {
    // Design: overflow opens the Posts list for that day — not in-cell expand.
    openPostsForDay(
      getDate.startOf('day'),
      postList.map((p) => p.state)
    );
  }, [openPostsForDay, getDate, postList]);
  const cellEl = useRef<HTMLDivElement | null>(null);
  const [weekVisible, setWeekVisible] = useState(WEEK_SLOT_MAX);
  // Fit as many week previews as the hour height allows (typically 2 in 108px).
  // A third full card still clips, so overflow is See all, not another card.
  // Month stays dense at 3 chips + +N more.
  const list = useMemo(() => {
    if (display === 'week') {
      return postList.slice(0, weekVisible);
    }
    if (display === 'month') {
      return postList.slice(0, 3);
    }
    return postList;
  }, [postList, display, weekVisible]);
  const showOverflowChip =
    display === 'week'
      ? postList.length > weekVisible
      : display === 'month'
      ? postList.length > 3
      : false;
  const cellClampTwo = display === 'week' && list.length >= 2;

  // `currentHour` is the calendar's one clock (calendar.context.tsx), so an
  // hour that passes while the calendar stays open stops taking drops. Each
  // cell used to run its own timer, which stopped after its first tick: the
  // cell kept accepting drops, and `schedule` at a past hour publishes at once.
  const isBeforeNow = useMemo(
    () => isPastSlot(getDate, currentHour),
    [getDate, currentHour]
  );

  const [{ canDrop, isTarget }, drop] = useDrop(
    () => ({
      accept: 'post',
      drop: async (item: any) => {
        if (isBeforeNow) return;
        // Asked again at the moment of the drop: the shared clock checks once
        // a minute, and a computer waking from sleep can be up to that behind.
        if (isPastSlot(getDate, newDayjs())) {
          toaster.show(t('date_passed', 'Date passed'), 'warning');
          return;
        }

        // Find the post to check its state (list-rail drops carry `item.state`
        // when the card is not in this week's `posts` array).
        const post = posts.find((p) => p.id === item.id);

        // Month cells arrive as endOf('day'); schedule at noon instead of
        // 23:59, and never at a time today that has already passed. An hour
        // cell keeps its time, except the current hour (see hourDropAt).
        const landAt = () =>
          display === 'month'
            ? monthDropAt(
                getDate,
                newDayjs(),
                post ? fromUtc(post.publishDate) : item.date
              )
            : hourDropAt(getDate, newDayjs());
        let dropAt = landAt();
        let action: 'schedule' | 'update' = dateChangeActionForDrop(
          post?.state || item.state
        );

        // Check if post is already published or queued in the past
        if (
          post &&
          (post.state === 'PUBLISHED' ||
            (post.state === 'QUEUE' &&
              dayjs().isAfter(dayjs.utc(post.publishDate))))
        ) {
          const whatToDo = await new Promise<'schedule' | 'update' | 'cancel'>(
            (resolve) => {
              modal.openModal({
                title: t('what_do_you_want_to_do', 'What do you want to do?'),
                children: (
                  <div className="flex flex-col">
                    <div className="text-[20px] mb-[20px]">
                      {t(
                        'post_already_published_republish_warning',
                        'This post was already published. Republishing will publish it again to'
                      )}{' '}
                      {post.integration?.name}{' '}
                      {t('republish_at', 'at')}{' '}
                      {dropAt.format('DD/MM/YYYY HH:mm')}.
                      {(!!item.interval || !!post.intervalInDays) && (
                        <div className="mt-[10px]">
                          {t(
                            'republish_recurring_note',
                            'This is a recurring post: your changes apply to all future recurrences starting now.'
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex w-full gap-[10px]">
                      {/* The server refuses `update` for a scheduled post moved to a
                          time already past, so it is offered only where it works. */}
                      {canJustUpdateDate(post.state, dropAt, newDayjs()) && (
                        <div className="flex-1 flex">
                          <Button
                            type="button"
                            className="flex-1"
                            onClick={() => {
                              modal.closeAll();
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
                            modal.closeAll();
                            resolve('schedule');
                          }}
                        >
                          {t('reschedule_post', 'Reschedule the post')}
                        </Button>
                      </div>
                    </div>
                  </div>
                ),
                onClose: () => resolve('cancel'),
              });
            }
          );

          if (whatToDo === 'cancel') {
            return;
          }
          action = whatToDo;

          // The choice can take a while: the hour may have passed meanwhile,
          // and the time worked out before it may now be behind us.
          if (isPastSlot(getDate, newDayjs())) {
            toaster.show(t('date_passed', 'Date passed'), 'warning');
            return;
          }
          dropAt = landAt();
        }

        if (!item.interval) {
          changeDate(item.id, dropAt);
        }

        // `changeDate` above already moved the card optimistically. Neither a
        // non-2xx nor a network reject had a branch, so a failed reschedule
        // left the post sitting at its new time on screen while the server
        // still had the old one — until the next reload. Snap back instead.
        let status = 0;
        try {
          ({ status } = await fetch(`/posts/${item.id}/date`, {
            method: 'PUT',
            body: JSON.stringify({
              date: dropAt.utc().format('YYYY-MM-DDTHH:mm:ss'),
              action,
              // A published post always confirms through the modal above
              // before reaching here, so the opt-in is already the user's
              // answer. On a QUEUE post the flag is a no-op server-side.
              ...(action === 'schedule' ? { republish: true } : {}),
            }),
          }));
        } catch (e) {
          status = 0;
        }

        if (status < 200 || status >= 300) {
          toaster.show(
            t('post_move_failed', 'Could not move this post, please try again'),
            'warning'
          );
          reloadCalendarView();
          return;
        }

        if (status >= 200 && status < 300) {
          if (action === 'schedule') {
            toaster.show(
              t('scheduled_for_when', 'Scheduled for {when}').replace(
                '{when}',
                formatShortWeekdayTime(dropAt)
              ),
              'success'
            );
          }
          if (item.interval || action === 'schedule') {
            reloadCalendarView();
            return;
          }
          return;
        }
      },
      collect: (monitor) => ({
        canDrop: isBeforeNow
          ? false
          : !!monitor.canDrop() && !!monitor.isOver(),
        // Every legal landing place, not just the one under the cursor: the
        // design marks them all faintly so you can see where a post may go
        // before you get there.
        isTarget: isBeforeNow
          ? false
          : !!monitor.canDrop() && !monitor.isOver(),
      }),
    }),
    [
      posts,
      changeDate,
      fetch,
      getDate,
      display,
      modal,
      reloadCalendarView,
      t,
      toaster,
      isBeforeNow,
    ]
  );

  const setCellRef = useCallback(
    (node: HTMLDivElement | null) => {
      cellEl.current = node;
      drop(node);
    },
    [drop]
  );

  useLayoutEffect(() => {
    if (display !== 'week') return;
    const el = cellEl.current;
    if (!el) return;
    const apply = () => {
      setWeekVisible(weekSlotPreviewCount(el.clientHeight, postList.length));
    };
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    apply();
    return () => ro.disconnect();
  }, [display, postList.length]);

  const addModal = useCallback(async () => {
    const set: any = !sets.length
      ? undefined
      : await new Promise((resolve) => {
          modal.openModal({
            title: t('select_set', 'Select a Set'),
            closeOnClickOutside: true,
            askClose: false,
            closeOnEscape: true,
            withCloseButton: true,
            onClose: () => resolve('exit'),
            children: (
              <SetSelectionModal
                sets={sets}
                onSelect={(selectedSet) => {
                  resolve(selectedSet);
                  modal.closeAll();
                }}
                onContinueWithoutSet={() => {
                  resolve(undefined);
                  modal.closeAll();
                }}
              />
            ),
          });
        });

    if (set === 'exit') return;

    modal.openModal({
      id: 'add-edit-modal',
      closeOnClickOutside: false,
      removeLayout: true,
      closeOnEscape: false,
      withCloseButton: false,
      askClose: true,
      fullScreen: true,
      classNames: {
        modal: 'w-[100%] max-w-[1400px] text-textColor',
      },
      children: (
        <AddEditModal
          allIntegrations={integrations.map((p) => ({
            ...p,
          }))}
          integrations={integrations.slice(0).map((p) => ({
            ...p,
          }))}
          mutate={reloadCalendarView}
          {...(signature?.id && !set
            ? {
                onlyValues: [
                  {
                    content: '\n' + signature.content,
                  },
                ],
              }
            : {})}
          date={
            randomHour
              ? getDate.hour(Math.floor(Math.random() * 24))
              : getDate.format('YYYY-MM-DDTHH:mm:ss') ===
                newDayjs().startOf('hour').format('YYYY-MM-DDTHH:mm:ss')
              ? newDayjs().add(10, 'minute')
              : getDate
          }
          {...(set?.content ? { set: JSON.parse(set.content) } : {})}
          reopenModal={() => ({})}
        />
      ),
      size: '80%',
    });
  }, [integrations, getDate, sets, signature]);

  const addProvider = useAddProvider();
  const isToday = getDate.isSame(newDayjs(), 'day');
  const isDay = display === 'day';
  const emptySlotLabel = isBeforeNow
    ? t('date_passed', 'Date passed')
    : t('add_a_post_at', 'Add a post at {{time}}').replace(
        '{{time}}',
        convertTimeFormatBasedOnLocality(getDate.hour())
      );

  return (
    // Week/month: cell draws its own hairlines. Day: the parent row owns the
    // top/gutter hairlines (`dayRows` template) — no extra borders here, or they
    // read as the white lines on the old autopost bands.
    <div
      ref={setCellRef as any}
      data-cell="1"
      // The slot this cell owns, so anything outside the grid can find a cell
      // by date without knowing the column order (design: `data-slot`).
      data-cal-slot={getDate.format('YYYY-MM-DDTHH')}
      data-dayslot={isDay ? '1' : undefined}
      data-filled={postList.length ? '1' : '0'}
      data-past={isBeforeNow ? '1' : '0'}
      data-slot-previews={list.length}
      // Week never stacks: overflow is See all, not hover-scroll (prototype stackAttr:0).
      // Day grows with its posts (prototype min-height 64, no max).
      data-stack={
        display !== 'week' && display !== 'day' && postList.length > 1
          ? '1'
          : '0'
      }
      className={clsx(
        'relative flex min-w-0 flex-col',
        isDay
          ? 'min-h-[64px] gap-[6px] px-[4px] py-[8px] ps-[12px]'
          : 'gap-[3px] border-b border-s border-pqLine p-[3px]',
        !isDay && display === 'month' && 'min-h-[126px]',
        !isDay && display === 'week' && 'min-h-[108px] max-h-[108px]',
        // Today keeps its wash all day, elapsed hours included. It used to stop
        // at `!isBeforeNow`, so by late afternoon today's column had shed the
        // tint hour by hour and read like any other day — on a Friday or a
        // Saturday, at the far edge of the week, there was nothing left to find
        // it by. `pq-hatch` is a background-image, so the past hours layer
        // their hatch over the wash rather than replacing it.
        !isDay && isToday && 'bg-pqBrandFaint',
        outOfMonth && 'bg-pqTableHeader',
        isBeforeNow
          ? clsx(!isDay && 'pq-hatch', 'cursor-not-allowed')
          : 'cursor-pointer',
        canDrop && 'shadow-[inset_0_0_0_2px_var(--brand)]',
        isTarget && 'shadow-[inset_0_0_0_1px_var(--dropHint)]'
      )}
      onClick={
        isDay && !isBeforeNow
          ? integrations.length
            ? addModal
            : addProvider
          : undefined
      }
    >
      {!isDay && display === 'week' && isToday && (
        <NowLine hour={getDate.hour()} />
      )}
      {display === 'month' && (
        <div className="flex items-center gap-[5px] px-[2px] pb-[1px] pt-[3px]">
          <span
            className={clsx(
              'grid h-[22px] min-w-[22px] place-items-center rounded-full px-[6px] text-[12.5px] font-[600]',
              isToday && !isBeforeNow
                ? 'bg-pqBrand text-white'
                : outOfMonth
                ? 'text-pqSoft'
                : 'text-pqText'
            )}
          >
            {getDate.date()}
          </span>
          {postList.length > 3 && (
            <span className="ms-auto text-[10.5px] font-[700] text-pqSoft">
              {postList.length}
            </span>
          )}
        </div>
      )}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className={clsx(
            'flex w-full shrink-0 flex-col justify-start text-[12px]',
            isDay ? 'gap-[6px]' : 'gap-[3px]',
            !isBeforeNow && 'cursor-pointer'
          )}
        >
          {/* One pulse, not two. The cell itself used to pulse as well, and
              the two opacities multiplied into a much darker flicker that took
              the date number with it. */}
          {loading && (
            <div className="absolute left-0 top-0 z-[50] h-full w-full p-[5px]">
              <Skeleton className="h-full w-full rounded-[10px]" />
            </div>
          )}
          {list.map((post) => (
            <CalendarItem
              key={post.id}
              display={display as 'day' | 'week' | 'month'}
              isBeforeNow={isBeforeNow}
              date={getDate}
              state={post.state}
              statistics={openStatistics(post.id)}
              missingRelease={openMissingRelease(post.id)}
              editPost={editPost(post, false)}
              duplicatePost={editPost(post, true)}
              copyDebugJson={
                user?.isSuperAdmin ? copyDebugJson(post) : undefined
              }
              post={post}
              integrations={integrations}
              deletePost={deletePost(post)}
              lineClamp={cellClampTwo ? 1 : 2}
            />
          ))}
          {showOverflowChip && (
            <button
              type="button"
              className="relative z-[4] flex h-[19px] w-full shrink-0 cursor-pointer items-center justify-center gap-[3px] whitespace-nowrap rounded-[7px] bg-pqBrand px-[5px] text-[10.5px] font-[700] text-pqOnBrand transition-colors hover:bg-pqBrandHover"
              onClick={(e) => {
                e.stopPropagation();
                showAllFunc();
              }}
            >
              {display === 'month'
                ? t('n_more', '+{{count}} more').replace(
                    '{{count}}',
                    String(postList.length - 3)
                  )
                : t('see_all_n_posts', 'See all {{count}} posts').replace(
                    '{{count}}',
                    String(postList.length)
                  )}
            </button>
          )}
        </div>
        {/* Empty past slots only — never paint "Date passed" across cards / See all. */}
        {!isDay && isBeforeNow && postList.length === 0 && (
          <div
            data-cell-past-label="1"
            className="pointer-events-none absolute inset-0 z-[1] flex items-center justify-center text-[14px] text-pqText opacity-0 transition-opacity"
          >
            {t('date_passed', 'Date passed')}
          </div>
        )}
        {/* Day empty slots: always-visible chip (prototype emptyLabel), not the
            week/month hover "+" and not the old greyscale channel icon row. */}
        {isDay && postList.length === 0 && (
          <div
            className={clsx(
              'mt-auto flex h-[34px] max-w-[230px] items-center gap-[7px] rounded-[8px] px-[11px] text-[12px] text-pqSoft shadow-[inset_0_0_0_1px_var(--border)]',
              !isBeforeNow && 'pointer-events-none'
            )}
          >
            {!isBeforeNow && (
              <svg
                viewBox="0 0 24 24"
                width="14"
                height="14"
                fill="none"
                aria-hidden="true"
              >
                <path
                  d="M12 5.5v13M5.5 12h13"
                  stroke="currentColor"
                  strokeWidth="1.9"
                  strokeLinecap="round"
                />
              </svg>
            )}
            {emptySlotLabel}
          </div>
        )}
        {!isDay && !isBeforeNow && (
          <div
            className="pb-[2.5px] px-[5px] flex-1 flex"
            onClick={integrations.length ? addModal : addProvider}
          >
            <div
              className={clsx(
                display === ('month' as any)
                  ? 'flex-1 min-h-[40px] w-full'
                  : !postList.length
                  ? 'min-h-full w-full p-[5px]'
                  : showOverflowChip || list.length >= 2
                  ? 'min-h-0 w-full'
                  : 'min-h-[40px] w-full',
                'flex items-center justify-center cursor-pointer pb-[2.5px]'
              )}
            >
              {/* Shown by the `[data-cell]:hover [data-cell-add]` rule in
                  global.css rather than by React, so moving the pointer
                  across the grid does not re-render it. */}
              <div
                data-cell-add="1"
                className="pointer-events-none absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center justify-center gap-[3px]"
              >
                <svg
                  viewBox="0 0 24 24"
                  width="26"
                  height="26"
                  fill="none"
                  className="text-pqBrand"
                  aria-hidden="true"
                >
                  <path
                    d="M12 5v14M5 12h14"
                    stroke="currentColor"
                    strokeWidth="2.2"
                    strokeLinecap="round"
                  />
                </svg>
                <span className="text-[11.5px] font-[600] -tracking-[0.01em] text-pqFocused">
                  {convertTimeFormatBasedOnLocality(getDate.hour())}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
const CalendarItem: FC<{
  date: dayjs.Dayjs;
  isBeforeNow: boolean;
  editPost: () => void;
  duplicatePost: () => void;
  copyDebugJson?: () => void;
  deletePost: () => void;
  statistics: () => void;
  missingRelease?: () => void;
  integrations: Integrations[];
  state: State;
  display: 'day' | 'week' | 'month';
  showTime?: boolean;
  /** Week packs two 1-line cards (and See all) into the 108px hour. */
  lineClamp?: 1 | 2;
  post: Post & {
    integration: Integration;
    tags: {
      tag: Tags;
    }[];
  };
}> = memo((props) => {
  const t = useT();
  const postErrorTooltip = usePostErrorText();
  const { touch, canHover } = useViewport();
  const { timePattern } = useDateFormat();
  const {
    editPost,
    duplicatePost,
    copyDebugJson,
    post,
    date,
    isBeforeNow,
    integrations,
    state: rawState,
    deletePost,
    statistics,
    missingRelease,
    lineClamp = 2,
  } = props;
  const { disableXAnalytics } = useVariables();
  const state = displayPostState(rawState, post.publishDate);
  const {
    headerRef,
    leadRef,
    badgeRef,
    onHeader: publishedOnHeader,
  } = usePublishedOnHeader(state === 'PUBLISHED');
  const channelHandle = postChannelHandle(post, integrations);
  // A brand mark is wider than the icon it replaces (see BrandMarkLead).
  const brand = isBrandMark(post.integration?.providerIdentifier);
  // Past QUEUE paints as Published, but the API row is still editable QUEUE.
  const canEdit = rawState !== 'PUBLISHED';
  const user = useUser();
  const demo = isClientDemoPost(post.id);
  const { explain: explainDemo, demoTooltip } = useDemoPostAction();
  const showCreationMethodBadge =
    user?.impersonate &&
    post.creationMethod &&
    post.creationMethod !== 'UNKNOWN';
  // On week and month cards too, as upstream's calendar has it.
  const onStatistics = postStatisticsAction(post, {
    demo,
    disableXAnalytics,
    statistics,
    missingRelease,
  });
  const preview = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    window.open(`/p/` + post.id + '?share=true', '_blank');
  }, [post, demo, explainDemo]);
  const onEdit = useCallback(
    (e?: React.MouseEvent) => {
      // Day slots put compose on the cell; card click must not bubble into it.
      e?.stopPropagation();
      if (demo) {
        explainDemo();
        return;
      }
      editPost();
    },
    [demo, editPost, explainDemo]
  );
  const onDuplicate = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    duplicatePost();
  }, [demo, duplicatePost, explainDemo]);
  const onDelete = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    deletePost();
  }, [demo, deletePost, explainDemo]);
  const noHoverSheet = (api: { close: () => void; openMove: () => void }) => (
    <>
      {copyDebugJson && !demo && (
        <PostActionRow
          onClick={() => {
            api.close();
            copyDebugJson();
          }}
        >
          {t('copy_debug_json_admin', 'Copy debug JSON (admin)')}
        </PostActionRow>
      )}
      {canEdit && (
        <PostActionRow
          onClick={() => {
            api.close();
            onEdit();
          }}
        >
          {t('edit_post', 'Edit')}
        </PostActionRow>
      )}
      {canEdit && !demo && (
        <PostActionRow
          onClick={() => {
            api.close();
            api.openMove();
          }}
        >
          {t('move', 'Move')}
        </PostActionRow>
      )}
      <PostActionRow
        onClick={() => {
          api.close();
          onDuplicate();
        }}
      >
        {t('duplicate_post', 'Duplicate Post')}
      </PostActionRow>
      {!!goToPostURL(post) && (
        <div onClick={api.close}>
          <GoToLivePostButton
            postId={post.id}
            releaseURL={goToPostURL(post)}
            className={clsx(postActionRowClass, 'text-pqText')}
            label={t('go_to_post', 'Go to post')}
            demo={demo}
            demoTooltip={demoTooltip}
            onDemo={explainDemo}
          />
        </div>
      )}
      <PostActionRow
        onClick={() => {
          api.close();
          preview();
        }}
      >
        {t('preview_post', 'Preview Post')}
      </PostActionRow>
      {onStatistics && (
        <PostActionRow
          onClick={() => {
            api.close();
            onStatistics();
          }}
        >
          {t('post_statistics', 'Post Statistics')}
        </PostActionRow>
      )}
      <PostActionRow
        danger
        onClick={() => {
          api.close();
          onDelete();
        }}
      >
        {t('delete_post', 'Delete Post')}
      </PostActionRow>
    </>
  );
  const [{ opacity }, dragRef] = useDrag(
    () => ({
      type: 'post',
      item: {
        id: post.id,
        interval: !!post.intervalInDays,
        date,
        state: post.state,
        // Distinguishes calendar→Posts-panel (convert to draft on any tab)
        // from list→Scheduled (put-back / cancel reschedule, leave QUEUE).
        source: 'calendar' as const,
      },
      canDrag: !demo && !touch,
      collect: (monitor) => ({
        // 40%, not invisible: the design keeps the card faintly in place so you
        // can still see where it came from. (Doc 02 says "fully transparent" —
        // that describes this repo before the redesign, not the prototype.)
        opacity: monitor.isDragging() ? 0.4 : 1,
      }),
    }),
    [demo, post.id, post.intervalInDays, post.state, date, touch]
  );
  // The accent stripe: tag colour when tagged; else published → ok, draft →
  // soft brand stripe (day view), otherwise brand for scheduled.
  const accent = post?.tags?.[0]?.tag?.color
    ? post.tags[0].tag.color
    : state === 'PUBLISHED'
    ? 'var(--ok)'
    : state === 'DRAFT'
    ? 'var(--soft)'
    : state === 'ERROR'
    ? 'var(--warn)'
    : 'var(--brand)';
  const tagNames = post.tags.map((p) => p.tag.name).join(', ');
  const actionButton =
    'grid h-[18px] w-[20px] place-items-center rounded-[4px] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText disabled:opacity-40';
  // Paragraphs come apart (the card shows their line breaks as spaces), and a
  // post of empty paragraphs still reads "no content".
  const contentPreview =
    stripHtmlValidation('none', post.content, false, true, false).trim() ||
    t('no_content', 'no content');
  const timeLabel = fromUtc(post.publishDate).format(timePattern());

  // Month view: compact 24px chips (prototype data-mpost), not full week cards.
  if (props.display === 'month') {
    // On touch a published chip carries an actions button in its row, after
    // the state label. A tablet's month cell is about 100 px, so the chip
    // makes room: tighter gaps, the avatar alone (its fallback is the
    // network icon), and no preview text or picture, while the time gives
    // way first and "Published" stays whole.
    const touchActions = !!onStatistics && (!canHover || touch);
    return (
      <div
        // @ts-ignore
        ref={dragRef}
        data-ci="1"
        data-post-id={post.id}
        data-mpost="1"
        onClick={onEdit}
        className={clsx(
          'group relative z-[2] flex h-[24px] w-full min-w-0 shrink-0 cursor-pointer items-center overflow-hidden rounded-[6px] bg-pqPop ps-[4px] text-start shadow-[inset_0_0_0_1px_var(--border)] transition-shadow hover:shadow-[inset_0_0_0_1px_var(--brand)]',
          brand && '@container',
          touchActions ? 'gap-[3px] pe-[1px]' : 'gap-[5px] pe-[6px]',
          state === 'ERROR' && 'ring-1 ring-pqDanger',
          state === 'PUBLISHED' &&
            'shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--ok)_35%,var(--border))]'
        )}
        style={{ opacity }}
      >
        <span
          className="h-[14px] w-[3px] shrink-0 rounded-[2px]"
          style={{ background: accent }}
          aria-hidden="true"
        />
        {brand ? (
          // Accent 3, mark 30.5, photo 13, an English 12-hour time 47 and
          // their gaps: the photo goes under 116 px. The mark stays, so the
          // network can always be told; below that the time cuts, as the
          // other networks' does.
          <BrandMarkLead
            integration={{
              picture: post.integration.picture,
              identifier: post.integration.providerIdentifier,
              name: post.integration.name,
            }}
            size={13}
            avatarClassName="@max-[116px]:hidden"
          />
        ) : (
          <>
            <img
              className={clsx(
                'size-[13px] shrink-0 rounded-[4px] object-cover',
                touchActions && 'hidden'
              )}
              src={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
              alt=""
            />
            <span className="relative size-[13px] shrink-0">
              <ImageWithFallback
                className="size-[13px] rounded-full object-cover"
                src={post.integration.picture || ''}
                fallbackSrc={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                alt=""
                width={13}
                height={13}
              />
            </span>
          </>
        )}
        <span className="min-w-0 truncate text-[10px] font-[700] text-pqMuted">
          {timeLabel}
        </span>
        <CalendarMediaThumb
          image={post.image}
          size="month"
          className={touchActions ? 'hidden' : undefined}
        />
        <span
          className={clsx(
            'min-w-0 flex-1 truncate text-[10.5px] text-pqText',
            touchActions && 'hidden'
          )}
        >
          {contentPreview}
        </span>
        {state === 'PUBLISHED' && (
          <span className="ms-auto shrink-0 whitespace-nowrap text-[8px] font-[800] uppercase tracking-[0.04em] text-pqOk">
            {t('published', 'Published')}
          </span>
        )}
        {state === 'PUBLISHING' && (
          <span className="ms-auto shrink-0 whitespace-nowrap text-[8px] font-[800] uppercase tracking-[0.04em] text-pqFocused">
            {t('publishing', 'Publishing')}
          </span>
        )}
        {state === 'DRAFT' && (
          <span className="ms-auto shrink-0 whitespace-nowrap text-[8px] font-[800] uppercase tracking-[0.04em] text-pqSoft">
            {t('draft', 'Draft')}
          </span>
        )}
        {/* The chip has no room for the week card's actions; Statistics is
            the one a published post gets, as on upstream's month cards. */}
        {onStatistics && (
          <PostCardActions
            clusterClassName="absolute end-[2px] top-1/2 z-[5] flex -translate-y-1/2 rounded-[5px] bg-pqSettings p-[1px] opacity-0 shadow-[inset_0_0_0_1px_var(--border)] transition-opacity focus-within:opacity-100 group-hover:opacity-100"
            triggerClassName="relative z-[5] shrink-0"
            triggerButtonClassName="h-[22px] w-[20px] rounded-[5px]"
            sheet={(api) => (
              <PostActionRow
                onClick={() => {
                  api.close();
                  onStatistics();
                }}
              >
                {t('post_statistics', 'Post Statistics')}
              </PostActionRow>
            )}
          >
            <button
              type="button"
              className={actionButton}
              onClick={onStatistics}
            >
              <Statistics />
            </button>
          </PostCardActions>
        )}
      </div>
    );
  }

  // Day view: list-adjacent card (prototype showDay) — content first, channel
  // row under, max 560px, actions top-end. Wider than week cells.
  if (props.display === 'day') {
    const dayAccent =
      state === 'PUBLISHED'
        ? 'var(--ok)'
        : state === 'DRAFT'
        ? 'var(--soft)'
        : state === 'ERROR'
        ? 'var(--warn)'
        : 'var(--brand)';
    const dayAction =
      'grid h-[22px] w-[24px] place-items-center rounded-[5px] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText disabled:opacity-40';
    return (
      <div
        // @ts-ignore
        ref={dragRef}
        data-ci="1"
        data-post-id={post.id}
        onClick={onEdit}
        className={clsx(
          'group isolate relative z-[2] flex w-full max-w-[560px] min-w-0 shrink-0 cursor-pointer overflow-hidden rounded-[9px] bg-pqPop text-start shadow-[inset_0_0_0_1px_var(--border),var(--e1)] transition-shadow hover:shadow-[inset_0_0_0_1px_var(--brand),var(--e2)]',
          state === 'ERROR' && 'ring-2 ring-pqDanger',
          state === 'PUBLISHED' &&
            'shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--ok)_40%,var(--border)),var(--e1)]'
        )}
        style={{ opacity }}
      >
        {state === 'PUBLISHED' && (
          <span
            ref={badgeRef}
            aria-hidden
            className="pointer-events-none invisible absolute flex h-[16px] shrink-0 items-center gap-[4px] whitespace-nowrap rounded-full bg-pqOkSoft px-[6px] text-[9.5px] font-[800] uppercase tracking-[0.03em] text-pqOk"
          >
            <span className="size-[5px] rounded-full bg-pqOk" />
            {t('published', 'Published')}
          </span>
        )}
        <span
          className="w-[3px] shrink-0"
          style={{
            background: dayAccent,
            backgroundImage:
              state === 'DRAFT'
                ? 'repeating-linear-gradient(180deg, var(--soft) 0 3px, transparent 3px 6px)'
                : undefined,
          }}
          aria-hidden="true"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-[6px] p-[9px_11px]">
          <div className="break-words text-start text-[13px] leading-[1.45] text-pqText">
            {contentPreview}
          </div>
          {state === 'PUBLISHED' && !publishedOnHeader && (
            <span
              data-published-at="title"
              className="flex h-[16px] w-fit shrink-0 items-center gap-[4px] self-start whitespace-nowrap rounded-full bg-pqOkSoft px-[6px] text-[9.5px] font-[800] uppercase tracking-[0.04em] text-pqOk"
            >
              <span className="size-[5px] rounded-full bg-pqOk" aria-hidden />
              {t('published', 'Published')}
            </span>
          )}
          <div
            ref={headerRef}
            className="flex min-w-0 items-center gap-[7px]"
          >
            <div
              ref={leadRef}
              className="flex min-w-0 items-center gap-[7px]"
            >
              {brand ? (
                <BrandMarkLead
                  integration={{
                    picture: post.integration.picture,
                    identifier: post.integration.providerIdentifier,
                    name: post.integration.name,
                  }}
                  size={16}
                />
              ) : (
                <>
                  <img
                    className="size-[16px] shrink-0 rounded-[4px] object-cover"
                    src={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                    alt=""
                  />
                  <ImageWithFallback
                    className="size-[16px] shrink-0 rounded-full object-cover"
                    src={post.integration.picture || ''}
                    fallbackSrc={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                    alt=""
                    width={16}
                    height={16}
                  />
                </>
              )}
              <span className="min-w-0 truncate text-[11.5px] text-pqSoft">
                {post.integration.name}
                {channelHandle ? ` · ${channelHandle}` : ''}
              </span>
              <span className="shrink-0 text-[11.5px] font-[600] text-pqMuted">
                {timeLabel}
              </span>
            </div>
            <span className="min-w-0 flex-1" />
            {/* Status chip: design only shows Draft; owner wants Scheduled too
                (Posts panel colours). Sits before time — actions are top-end. */}
            {(state === 'QUEUE' || state === 'PUBLISHING') && (
              <span className="flex shrink-0 items-center gap-[4px] text-[9.5px] font-[700] uppercase tracking-[0.04em] text-pqFocused">
                <span
                  className="size-[5px] rounded-full bg-pqFocused"
                  aria-hidden
                />
                {state === 'PUBLISHING'
                  ? t('publishing', 'Publishing')
                  : t('scheduled', 'Scheduled')}
              </span>
            )}
            {state === 'DRAFT' && (
              <span className="shrink-0 text-[9.5px] font-[700] uppercase tracking-[0.04em] text-pqSoft">
                {t('draft', 'Draft')}
              </span>
            )}
            {state === 'PUBLISHED' && publishedOnHeader && (
              <span
                data-published-at="header"
                className="ms-auto flex h-[16px] shrink-0 items-center gap-[4px] whitespace-nowrap rounded-full bg-pqOkSoft px-[6px] text-[9.5px] font-[800] uppercase tracking-[0.04em] text-pqOk"
              >
                <span className="size-[5px] rounded-full bg-pqOk" aria-hidden />
                {t('published', 'Published')}
              </span>
            )}
            {state === 'ERROR' && (
              <span
                className="grid size-[14px] shrink-0 place-items-center rounded-full bg-pqDanger text-[10px] font-bold text-pqOnBrand"
                data-tooltip-id="tooltip"
                data-tooltip-content={postErrorTooltip(post.error)}
              >
                !
              </span>
            )}
          </div>
        </div>
        <CalendarMediaThumb image={post.image} size="day" />
        <PostCardActions
          clusterClassName="absolute end-[7px] top-[7px] z-[5] flex gap-[1px] rounded-[7px] bg-pqSettings p-[2px] opacity-0 shadow-[inset_0_0_0_1px_var(--border)] transition-opacity focus-within:opacity-100 group-hover:opacity-100"
          triggerClassName="absolute end-[7px] top-[7px] z-[5]"
          movePost={canEdit && !demo ? post : undefined}
          sheet={noHoverSheet}
        >
          {copyDebugJson && !demo && (
            <button
              type="button"
              className={dayAction}
              onClick={copyDebugJson}
            >
              <CopyDebug />
            </button>
          )}
          {canEdit && (
            <button type="button" className={dayAction} onClick={onEdit}>
              <EditPost tooltip={demo ? demoTooltip : undefined} />
            </button>
          )}
          {canEdit && !demo && (
            <CalendarMoveButton post={post} className={dayAction} />
          )}
          <button type="button" className={dayAction} onClick={onDuplicate}>
            <Duplicate tooltip={demo ? demoTooltip : undefined} />
          </button>
          <GoToLivePostButton
            postId={post.id}
            releaseURL={goToPostURL(post)}
            className={dayAction}
            demo={demo}
            demoTooltip={demoTooltip}
            onDemo={explainDemo}
          />
          <button type="button" className={dayAction} onClick={preview}>
            <Preview tooltip={demo ? demoTooltip : undefined} />
          </button>
          {onStatistics && (
            <button type="button" className={dayAction} onClick={onStatistics}>
              <Statistics />
            </button>
          )}
          <button
            type="button"
            className={clsx(dayAction, 'hover:text-pqWarn')}
            onClick={onDelete}
          >
            <DeletePost tooltip={demo ? demoTooltip : undefined} />
          </button>
        </PostCardActions>
      </div>
    );
  }

  return (
    <div
      // @ts-ignore
      ref={dragRef}
      data-ci="1"
      data-post-id={post.id}
      onClick={onEdit}
      className={clsx(
        // z-[2]: stay above empty-slot past label / hatch stacking if both ever coexist.
        'group isolate relative z-[2] flex w-full min-w-0 shrink-0 cursor-pointer overflow-hidden rounded-[7px] bg-pqPop text-start shadow-[inset_0_0_0_1px_var(--border)] transition-shadow hover:z-[3] hover:shadow-[inset_0_0_0_1px_var(--brand),var(--e2)]',
        (!canHover || touch) && 'min-h-[52px]',
        state === 'ERROR' && 'ring-2 ring-red-500',
        state === 'PUBLISHED' &&
          'shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--ok)_40%,var(--border))]'
      )}
      style={{
        opacity,
      }}
    >
      {state === 'PUBLISHED' && (
        <span
          ref={badgeRef}
          aria-hidden
          className="pointer-events-none invisible absolute flex h-[14px] shrink-0 items-center gap-[3px] whitespace-nowrap rounded-full bg-pqOkSoft px-[5px] text-[8.5px] font-[800] uppercase tracking-[0.03em] text-pqOk"
        >
          <span className="size-[5px] rounded-full bg-pqOk" />
          {t('published', 'Published')}
        </span>
      )}
      {/* The error marker moved into the card's own top row, next to the
          status dot, because the card no longer overflows its cell. */}
      {showCreationMethodBadge && (
        <div className="absolute bottom-[3px] start-[5px] z-[4]">
          <CreationMethodBadge
            creationMethod={post.creationMethod}
            ringColor="var(--pop)"
          />
        </div>
      )}
      <span
        className="w-[3px] shrink-0"
        style={{ background: accent }}
        aria-hidden="true"
      />
      <div
        className={clsx(
          'flex min-w-0 flex-1 flex-col pe-[6px] ps-[7px]',
          lineClamp === 1 ? 'gap-[2px] py-[3px]' : 'gap-[3px] py-[5px]'
        )}
      >
        <div
          ref={headerRef}
          className={clsx(
            'flex min-w-0 items-center gap-[5px]',
            (!canHover || touch) && 'pe-[30px]',
            brand && '@container min-h-[16px]',
          )}
        >
          <div
            ref={leadRef}
            className="flex min-w-0 items-center gap-[5px]"
          >
            {brand ? (
              // Mark 30.5, photo 16, an English 12-hour time 47 and their
              // gaps: the photo goes under 106 px. The mark stays, so the
              // network can always be told; below that the time cuts, as the
              // other networks' does.
              <BrandMarkLead
                integration={{
                  picture: post.integration.picture,
                  identifier: post.integration.providerIdentifier,
                  name: post.integration.name,
                }}
                size={16}
                avatarClassName="@max-[106px]:hidden"
              />
            ) : (
              <>
                <img
                  className="size-[16px] shrink-0 rounded-[4px] object-cover"
                  src={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                  alt=""
                />
                <ImageWithFallback
                  className="size-[16px] shrink-0 rounded-full object-cover"
                  src={post.integration.picture || ''}
                  fallbackSrc={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                  alt=""
                  width={16}
                  height={16}
                />
              </>
            )}
            <span className="min-w-0 truncate text-[10px] font-[700] -tracking-[0.1px] text-pqMuted">
              {/* `fromUtc(...)`, the same reading the cell above uses to
                  decide which hour row this card belongs in. `newDayjs(x)` parses
                  the stored UTC string as local, so the card printed the UTC hour
                  while sitting in the local one — a post scheduled for 07:00 read
                  "04:00" to anyone three hours off UTC. */}
              {timeLabel}
            </span>
            {state === 'ERROR' && (
              <span
                className="grid size-[14px] shrink-0 place-items-center rounded-full bg-pqDanger text-[10px] font-bold text-pqOnBrand"
                data-tooltip-id="tooltip"
                data-tooltip-content={postErrorTooltip(post.error)}
              >
                !
              </span>
            )}
            {!!tagNames && (
              <span className="grid h-[14px] min-w-0 max-w-[72px] shrink place-items-center truncate rounded-[4px] bg-pqSettings px-[4px] text-[9px] font-[700] text-pqMuted">
                {tagNames}
              </span>
            )}
          </div>
          {state === 'PUBLISHED' && publishedOnHeader && (
            <span
              data-published-at="header"
              className="ms-auto flex h-[14px] shrink-0 items-center gap-[3px] whitespace-nowrap rounded-full bg-pqOkSoft px-[5px] text-[8.5px] font-[800] uppercase tracking-[0.03em] text-pqOk"
            >
              <span className="size-[5px] rounded-full bg-pqOk" aria-hidden />
              {t('published', 'Published')}
            </span>
          )}
          <CalendarMediaThumb
            image={post.image}
            size="week"
            className={!publishedOnHeader ? 'ms-auto' : undefined}
          />
        </div>
        <div className="flex min-w-0 flex-col items-start gap-[2px]">
          {state === 'PUBLISHED' && !publishedOnHeader && (
            <span
              data-published-at="title"
              className="mt-[1px] flex h-[14px] shrink-0 items-center gap-[3px] whitespace-nowrap rounded-full bg-pqOkSoft px-[5px] text-[8.5px] font-[800] uppercase tracking-[0.03em] text-pqOk"
            >
              <span className="size-[5px] rounded-full bg-pqOk" aria-hidden />
              {t('published', 'Published')}
            </span>
          )}
          {(state === 'QUEUE' || state === 'PUBLISHING') && (
            <span className="mt-[1px] flex shrink-0 items-center gap-[4px] whitespace-nowrap text-[8.5px] font-[700] uppercase tracking-[0.03em] text-pqFocused">
              <span
                className="size-[5px] rounded-full bg-pqFocused"
                aria-hidden
              />
              {state === 'PUBLISHING'
                ? t('publishing', 'Publishing')
                : t('scheduled', 'Scheduled')}
            </span>
          )}
          {state === 'DRAFT' && (
            <span className="mt-[1px] shrink-0 whitespace-nowrap text-[8.5px] font-[700] uppercase tracking-[0.03em] text-pqSoft">
              {t('draft', 'Draft')}
            </span>
          )}
          <div
            className={clsx(
              'w-full min-w-0 break-words text-start text-[11px] leading-[1.3] text-pqText',
              lineClamp === 1 ? 'line-clamp-1' : 'line-clamp-2',
            )}
          >
            {contentPreview}
          </div>
        </div>
      </div>
      {/* Edit / Duplicate / Go to post / Preview / Statistics / Delete.
          Controls appear over the card on hover. */}
      <PostCardActions
        clusterClassName="absolute bottom-[3px] end-[3px] z-[5] flex gap-[1px] rounded-[6px] bg-pqSettings p-[2px] opacity-0 shadow-[inset_0_0_0_1px_var(--border)] transition-opacity focus-within:opacity-100 group-hover:opacity-100"
        triggerClassName="absolute top-[2px] end-[2px] z-[5]"
        triggerButtonClassName={
          !canHover || touch ? 'size-[28px] rounded-[8px]' : undefined
        }
        movePost={canEdit && !demo ? post : undefined}
        sheet={noHoverSheet}
      >
        {copyDebugJson && !demo && (
          <button
            type="button"
            className={actionButton}
            onClick={copyDebugJson}
          >
            <CopyDebug />
          </button>
        )}
        {canEdit && (
          <button type="button" className={actionButton} onClick={onEdit}>
            <EditPost tooltip={demo ? demoTooltip : undefined} />
          </button>
        )}
        {canEdit && !demo && (
          <CalendarMoveButton post={post} className={actionButton} />
        )}
        <button type="button" className={actionButton} onClick={onDuplicate}>
          <Duplicate tooltip={demo ? demoTooltip : undefined} />
        </button>
        <GoToLivePostButton
          postId={post.id}
          releaseURL={goToPostURL(post)}
          className={actionButton}
          demo={demo}
          demoTooltip={demoTooltip}
          onDemo={explainDemo}
        />
        <button type="button" className={actionButton} onClick={preview}>
          <Preview tooltip={demo ? demoTooltip : undefined} />
        </button>
        {onStatistics && (
          <button type="button" className={actionButton} onClick={onStatistics}>
            <Statistics />
          </button>
        )}
        <button
          type="button"
          className={clsx(actionButton, 'hover:text-pqWarn')}
          onClick={onDelete}
        >
          <DeletePost tooltip={demo ? demoTooltip : undefined} />
        </button>
      </PostCardActions>
    </div>
  );
});
/**
 * The list view's row — the design gives the Posts page a wider card than the
 * calendar cell: channel name, time and a status pill share the top line, the
 * tag chips get a row of their own, and the same floating action cluster the
 * calendar card uses appears on hover.
 */
export const ListItem: FC<{
  editPost: () => void;
  duplicatePost: () => void;
  copyDebugJson?: () => void;
  deletePost: () => void;
  statistics: () => void;
  missingRelease?: () => void;
  /** Show the date beside the time, for rows not grouped under a day header. */
  withDate?: boolean;
  post: Post & {
    integration: Integration;
    tags: {
      tag: Tags;
    }[];
  };
}> = memo((props) => {
  const t = useT();
  const postErrorTooltip = usePostErrorText();
  const { timePattern, mediumDateTimePattern } = useDateFormat();
  const {
    editPost,
    duplicatePost,
    copyDebugJson,
    deletePost,
    statistics,
    missingRelease,
    withDate,
    post,
  } = props;
  const { disableXAnalytics } = useVariables();
  const { integrations } = useCalendar();
  const state = displayPostState(post.state, post.publishDate);
  const {
    headerRef,
    leadRef,
    badgeRef,
    onHeader: publishedOnHeader,
  } = usePublishedOnHeader(state === 'PUBLISHED');
  const channelHandle = postChannelHandle(post, integrations);
  // Same as calendar cells: display may say Published for past QUEUE.
  const canEdit = post.state !== 'PUBLISHED';
  const demo = isClientDemoPost(post.id);
  const { explain: explainDemo, demoTooltip } = useDemoPostAction();
  const { canHover, touch } = useViewport();
  // The sheet button sits on the caption. Leave it a clear strip.
  const sheetTrigger = !canHover || touch;
  // Design list cards always show the soft method pill (WEB/API/CLI/MCP).
  const showCreationMethodBadge =
    !!post.creationMethod && post.creationMethod !== 'UNKNOWN';
  const preview = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    window.open(`/p/` + post.id + '?share=true', '_blank');
  }, [post, demo, explainDemo]);
  const onEdit = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    editPost();
  }, [demo, editPost, explainDemo]);
  const onDuplicate = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    duplicatePost();
  }, [demo, duplicatePost, explainDemo]);
  const onDelete = useCallback(() => {
    if (demo) {
      explainDemo();
      return;
    }
    deletePost();
  }, [demo, deletePost, explainDemo]);
  const onStatistics = postStatisticsAction(post, {
    demo,
    disableXAnalytics,
    statistics,
    missingRelease,
  });
  const listSheet = (api: { close: () => void; openMove: () => void }) => (
    <>
      {copyDebugJson && !demo && (
        <PostActionRow
          onClick={() => {
            api.close();
            copyDebugJson();
          }}
        >
          {t('copy_debug_json_admin', 'Copy debug JSON (admin)')}
        </PostActionRow>
      )}
      {canEdit && (
        <PostActionRow
          onClick={() => {
            api.close();
            onEdit();
          }}
        >
          {t('edit_post', 'Edit')}
        </PostActionRow>
      )}
      {canEdit && !demo && (
        <PostActionRow
          onClick={() => {
            api.close();
            api.openMove();
          }}
        >
          {t('move', 'Move')}
        </PostActionRow>
      )}
      <PostActionRow
        onClick={() => {
          api.close();
          onDuplicate();
        }}
      >
        {t('duplicate_post', 'Duplicate Post')}
      </PostActionRow>
      {!!goToPostURL(post) && (
        <div onClick={api.close}>
          <GoToLivePostButton
            postId={post.id}
            releaseURL={goToPostURL(post)}
            className={clsx(postActionRowClass, 'text-pqText')}
            label={t('go_to_post', 'Go to post')}
            demo={demo}
            demoTooltip={demoTooltip}
            onDemo={explainDemo}
          />
        </div>
      )}
      <PostActionRow
        onClick={() => {
          api.close();
          preview();
        }}
      >
        {t('preview_post', 'Preview Post')}
      </PostActionRow>
      {onStatistics && (
        <PostActionRow
          onClick={() => {
            api.close();
            onStatistics?.();
          }}
        >
          {t('post_statistics', 'Post Statistics')}
        </PostActionRow>
      )}
      <PostActionRow
        danger
        onClick={() => {
          api.close();
          onDelete();
        }}
      >
        {t('delete_post', 'Delete Post')}
      </PostActionRow>
    </>
  );
  // Status, not tag: the list row shows its tags as chips below the content,
  // so the stripe is free to say published / draft / scheduled.
  const accent =
    state === 'PUBLISHED'
      ? 'var(--ok)'
      : state === 'DRAFT'
      ? 'var(--soft)'
      : state === 'ERROR'
      ? 'var(--warn)'
      : 'var(--brand)';
  const actionButton =
    'grid size-[26px] place-items-center rounded-[6px] text-pqMuted transition-colors hover:bg-pqSettings hover:text-pqText disabled:opacity-40';
  return (
    <div
      data-ci="1"
      onClick={onEdit}
      className="group isolate relative flex w-full min-w-0 cursor-pointer overflow-hidden rounded-pqMd bg-pqPop text-start shadow-[inset_0_0_0_1px_var(--border)] transition-shadow hover:shadow-[inset_0_0_0_1px_var(--brand),var(--e2)]"
    >
      {state === 'PUBLISHED' && (
        <span
          ref={badgeRef}
          aria-hidden
          className="pointer-events-none invisible absolute flex h-[20px] shrink-0 items-center gap-[5px] whitespace-nowrap rounded-full pe-[8px] ps-[7px] text-[11px] font-[600] bg-pqOkSoft text-pqOk"
        >
          <span className="size-[5px] rounded-full bg-current" />
          {t('published', 'Published')}
        </span>
      )}
      <span
        className="w-[3px] shrink-0"
        style={{
          background: accent,
          backgroundImage:
            state === 'DRAFT'
              ? 'repeating-linear-gradient(180deg, var(--soft) 0 3px, transparent 3px 6px)'
              : undefined,
        }}
        aria-hidden="true"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-[9px] pb-[11px] pe-[13px] ps-[14px] pt-[12px]">
        <div
          ref={headerRef}
          className={clsx(
            'flex min-w-0 items-center gap-[9px]',
            // A full date is wider than a time: on a narrow row the chips
            // move under it rather than running into it.
            withDate && 'flex-wrap gap-y-[6px]'
          )}
        >
          <div
            ref={leadRef}
            className="flex min-w-0 items-center gap-[9px]"
          >
            {isBrandMark(post.integration?.providerIdentifier) ? (
              <BrandMarkLead
                integration={{
                  picture: post.integration.picture,
                  identifier: post.integration.providerIdentifier,
                  name: post.integration.name,
                }}
                size={26}
                rounded="lg"
              />
            ) : (
              <>
                <img
                  className="size-[26px] shrink-0 rounded-[8px] object-cover"
                  src={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                  alt=""
                />
                <ImageWithFallback
                  className="size-[26px] shrink-0 rounded-[8px] object-cover"
                  src={post.integration.picture || ''}
                  fallbackSrc={`/icons/platforms/${post.integration?.providerIdentifier}.png`}
                  alt=""
                  width={26}
                  height={26}
                />
              </>
            )}
            <span className="min-w-0 truncate text-[13px] font-[600] text-pqText">
              {post.integration.name}
            </span>
            {!!channelHandle && (
              <span className="min-w-0 truncate text-[12px] font-[500] text-pqMuted">
                {channelHandle}
              </span>
            )}
            <span className="shrink-0 text-[12.5px] font-[600] text-pqSoft">
              {fromUtc(post.publishDate).format(
                withDate ? mediumDateTimePattern() : timePattern()
              )}
            </span>
          </div>
          <span className="min-w-0 flex-1" />
          {state === 'ERROR' && (
            <span
              className="grid size-[14px] shrink-0 place-items-center rounded-full bg-pqDanger text-[10px] font-bold text-pqOnBrand"
              data-tooltip-id="tooltip"
              data-tooltip-content={postErrorTooltip(post.error)}
            >
              !
            </span>
          )}
          {showCreationMethodBadge && (
            <span className="flex h-[17px] shrink-0 items-center rounded-[5px] bg-pqSettings px-[6px] text-[9px] font-[700] uppercase tracking-[0.04em] text-pqSoft">
              {post.creationMethod}
            </span>
          )}
          {(state !== 'PUBLISHED' || publishedOnHeader) && (
            <span
              data-published-at={
                state === 'PUBLISHED' ? 'header' : undefined
              }
              className={clsx(
                'ms-auto flex h-[20px] shrink-0 items-center gap-[5px] whitespace-nowrap rounded-full pe-[8px] ps-[7px] text-[11px] font-[600]',
                state === 'PUBLISHED'
                  ? 'bg-pqOkSoft text-pqOk'
                  : state === 'DRAFT'
                  ? 'bg-pqSettings text-pqSoft'
                  : state === 'ERROR'
                  ? 'bg-pqWarnSoft text-pqWarn'
                  : 'bg-pqBrandSoft text-pqBrand'
              )}
            >
              <span
                className="size-[5px] rounded-full bg-current"
                aria-hidden="true"
              />
              {state === 'PUBLISHED'
                ? t('published', 'Published')
                : state === 'DRAFT'
                ? t('draft', 'Draft')
                : state === 'ERROR'
                ? t('error', 'Error')
                : state === 'PUBLISHING'
                ? t('publishing', 'Publishing')
                : t('scheduled', 'Scheduled')}
            </span>
          )}
        </div>
        <div className="flex min-w-0 items-start gap-[6px]">
          {state === 'PUBLISHED' && !publishedOnHeader && (
            <span
              data-published-at="title"
              className="mt-[2px] flex h-[20px] w-fit shrink-0 items-center gap-[5px] self-start whitespace-nowrap rounded-full bg-pqOkSoft pe-[8px] ps-[7px] text-[11px] font-[600] text-pqOk"
            >
              <span
                className="size-[5px] rounded-full bg-current"
                aria-hidden="true"
              />
              {t('published', 'Published')}
            </span>
          )}
          <div className="min-w-0 flex-1 line-clamp-2 break-words text-start text-[13.5px] leading-[1.5] text-pqText">
            {stripHtmlValidation(
              'none',
              post.content,
              false,
              true,
              false
            ).trim() || t('no_content', 'no content')}
          </div>
        </div>
        {!!post.tags?.length && (
          <div className="flex flex-wrap items-center gap-[5px]">
            {post.tags.map(({ tag }) => (
              <span
                key={tag.id || tag.name}
                className="flex h-[20px] items-center gap-[5px] rounded-[6px] bg-pqSettings pe-[8px] ps-[6px] text-[11px] font-[600] text-pqMuted"
              >
                <span
                  className="size-[6px] rounded-[2px]"
                  style={{ background: tag.color }}
                  aria-hidden="true"
                />
                {tag.name}
              </span>
            ))}
          </div>
        )}
      </div>
      <CalendarMediaThumb image={post.image} size="day" />
      <PostCardActions
        clusterClassName="absolute bottom-[9px] end-[9px] z-[5] flex gap-[1px] rounded-[8px] bg-pqInner p-[2px] opacity-0 shadow-[var(--e2),inset_0_0_0_1px_var(--border)] transition-opacity focus-within:opacity-100 group-hover:opacity-100"
        triggerClassName={
          sheetTrigger
            ? 'relative z-[5] me-[8px] mt-[8px] shrink-0 self-start'
            : 'absolute bottom-[9px] end-[9px] z-[5]'
        }
        movePost={canEdit && !demo ? post : undefined}
        sheet={listSheet}
      >
        {copyDebugJson && !demo && (
          <button
            type="button"
            className={actionButton}
            onClick={copyDebugJson}
          >
            <CopyDebug />
          </button>
        )}
        {canEdit && (
          <button type="button" className={actionButton} onClick={onEdit}>
            <EditPost tooltip={demo ? demoTooltip : undefined} />
          </button>
        )}
        {canEdit && !demo && (
          <CalendarMoveButton post={post} className={actionButton} />
        )}
        <button type="button" className={actionButton} onClick={onDuplicate}>
          <Duplicate tooltip={demo ? demoTooltip : undefined} />
        </button>
        <GoToLivePostButton
          postId={post.id}
          releaseURL={goToPostURL(post)}
          className={actionButton}
          demo={demo}
          demoTooltip={demoTooltip}
          onDemo={explainDemo}
        />
        <button type="button" className={actionButton} onClick={preview}>
          <Preview tooltip={demo ? demoTooltip : undefined} />
        </button>
        {onStatistics && (
          <button type="button" className={actionButton} onClick={onStatistics}>
            <Statistics />
          </button>
        )}
        <button
          type="button"
          className={clsx(actionButton, 'hover:text-pqWarn')}
          onClick={onDelete}
        >
          <DeletePost tooltip={demo ? demoTooltip : undefined} />
        </button>
      </PostCardActions>
    </div>
  );
});

/**
 * One hour in Day's Posts-like list: date-header style time row, ListItem cards,
 * full-width Add row when empty. Drop → PUT /posts/:id/date; click Add → compose
 * (same WORK as the old day CalendarColumn slot).
 */
const DayHourSection: FC<{ hour: number; day: dayjs.Dayjs }> = memo(
  ({ hour, day }) => {
    const t = useT();
    const user = useUser();
    const { formatShortWeekdayTime } = useDateFormat();
    const getDate = useMemo(
      () => day.hour(hour).startOf('hour'),
      [day, hour]
    );
    const {
      integrations,
      posts,
      postDates,
      changeDate,
      reloadCalendarView,
      sets,
      signature,
      loading,
      currentHour,
    } = useCalendar();
    const modal = useModals();
    const fetch = useFetch();
    const toaster = useToaster();
    const {
      editPost,
      deletePost,
      copyDebugJson,
      openStatistics,
      openMissingRelease,
    } = usePostActions();
    const addProvider = useAddProvider();

    // On the wall clock, like the week cells: see CalendarColumn
    const postList = useMemo(() => {
      const cell = getDate.format('YYYY-MM-DD HH');
      return posts.filter(
        (post) =>
          (postDates.get(post) || fromUtc(post.publishDate)).format(
            'YYYY-MM-DD HH'
          ) === cell
      );
    }, [posts, postDates, getDate]);

    // The past/future split reads the calendar's hour clock, as the week
    // cells do; the minute tick moves the now marker below.
    const hourTick = useMinuteTick();
    const isBeforeNow = useMemo(
      () => isPastSlot(getDate, currentHour),
      [getDate, currentHour]
    );

    const isNowHour = useMemo(() => {
      const now = newDayjs();
      return getDate.isSame(now, 'day') && getDate.hour() === now.hour();
    }, [getDate, hourTick]);

    const [{ canDrop, isTarget }, drop] = useDrop(
      () => ({
        accept: 'post',
        drop: async (item: any) => {
          if (isBeforeNow) return;
          // As in the week drop: the clock at the moment of the drop decides.
          if (isPastSlot(getDate, newDayjs())) {
            toaster.show(t('date_passed', 'Date passed'), 'warning');
            return;
          }

          const post = posts.find((p) => p.id === item.id);
          // The hour's own time, except the current hour (see hourDropAt).
          let dropAt = hourDropAt(getDate, newDayjs());
          let action: 'schedule' | 'update' = dateChangeActionForDrop(
            post?.state || item.state
          );

          if (
            post &&
            (post.state === 'PUBLISHED' ||
              (post.state === 'QUEUE' &&
                dayjs().isAfter(dayjs.utc(post.publishDate))))
          ) {
            const whatToDo = await new Promise<
              'schedule' | 'update' | 'cancel'
            >((resolve) => {
              modal.openModal({
                title: t('what_do_you_want_to_do', 'What do you want to do?'),
                children: (
                  <div className="flex flex-col">
                    <div className="text-[20px] mb-[20px]">
                      {t(
                        'post_already_published_drag',
                        'This post was already published, what do you want to do?'
                      )}
                    </div>
                    <div className="flex w-full gap-[10px]">
                      {/* As in the week drop: no `update` to a time already past. */}
                      {canJustUpdateDate(post.state, dropAt, newDayjs()) && (
                        <div className="flex-1 flex">
                          <Button
                            type="button"
                            className="flex-1"
                            onClick={() => {
                              modal.closeAll();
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
                            modal.closeAll();
                            resolve('schedule');
                          }}
                        >
                          {t('reschedule_post', 'Reschedule the post')}
                        </Button>
                      </div>
                    </div>
                  </div>
                ),
                onClose: () => resolve('cancel'),
              });
            });

            if (whatToDo === 'cancel') {
              return;
            }
            action = whatToDo;

            // As in the week drop: asked again once the choice is made.
            if (isPastSlot(getDate, newDayjs())) {
              toaster.show(t('date_passed', 'Date passed'), 'warning');
              return;
            }
            dropAt = hourDropAt(getDate, newDayjs());
          }

          if (!item.interval) {
            changeDate(item.id, dropAt);
          }

          // Same optimistic move / no failure branch as the month-week cell
          // above — see the comment there.
          let status = 0;
          try {
            ({ status } = await fetch(`/posts/${item.id}/date`, {
              method: 'PUT',
              body: JSON.stringify({
                date: dropAt.utc().format('YYYY-MM-DDTHH:mm:ss'),
                action,
                // Same opt-in as the week drop: a published post only gets
                // here after "Reschedule the post" in the modal above, and
                // without the flag the server refuses the republish.
                ...(action === 'schedule' ? { republish: true } : {}),
              }),
            }));
          } catch (e) {
            status = 0;
          }

          if (status < 200 || status >= 300) {
            toaster.show(
              t('post_move_failed', 'Could not move this post, please try again'),
              'warning'
            );
            reloadCalendarView();
            return;
          }

          if (status >= 200 && status < 300) {
            if (action === 'schedule') {
              toaster.show(
                t('scheduled_for_when', 'Scheduled for {when}').replace(
                  '{when}',
                  formatShortWeekdayTime(dropAt)
                ),
                'success'
              );
            }
            if (item.interval || action === 'schedule') {
              reloadCalendarView();
            }
          }
        },
        collect: (monitor) => ({
          canDrop: isBeforeNow
            ? false
            : !!monitor.canDrop() && !!monitor.isOver(),
          isTarget: isBeforeNow
            ? false
            : !!monitor.canDrop() && !monitor.isOver(),
        }),
      }),
      [posts, changeDate, fetch, getDate, modal, reloadCalendarView, t, toaster, isBeforeNow]
    );

    const addModal = useCallback(async () => {
      if (isBeforeNow) return;
      const set: any = !sets.length
        ? undefined
        : await new Promise((resolve) => {
            modal.openModal({
              title: t('select_set', 'Select a Set'),
              closeOnClickOutside: true,
              askClose: false,
              closeOnEscape: true,
              withCloseButton: true,
              onClose: () => resolve('exit'),
              children: (
                <SetSelectionModal
                  sets={sets}
                  onSelect={(selectedSet) => {
                    resolve(selectedSet);
                    modal.closeAll();
                  }}
                  onContinueWithoutSet={() => {
                    resolve(undefined);
                    modal.closeAll();
                  }}
                />
              ),
            });
          });

      if (set === 'exit') return;

      modal.openModal({
        id: 'add-edit-modal',
        closeOnClickOutside: false,
        removeLayout: true,
        closeOnEscape: false,
        withCloseButton: false,
        askClose: true,
        fullScreen: true,
        classNames: {
          modal: 'w-[100%] max-w-[1400px] text-textColor',
        },
        children: (
          <AddEditModal
            allIntegrations={integrations.map((p) => ({
              ...p,
            }))}
            integrations={integrations.slice(0).map((p) => ({
              ...p,
            }))}
            mutate={reloadCalendarView}
            {...(signature?.id && !set
              ? {
                  onlyValues: [
                    {
                      content: '\n' + signature.content,
                    },
                  ],
                }
              : {})}
            date={
              getDate.format('YYYY-MM-DDTHH:mm:ss') ===
              newDayjs().startOf('hour').format('YYYY-MM-DDTHH:mm:ss')
                ? newDayjs().add(10, 'minute')
                : getDate
            }
            {...(set?.content ? { set: JSON.parse(set.content) } : {})}
            reopenModal={() => ({})}
          />
        ),
        size: '80%',
      });
    }, [
      isBeforeNow,
      sets,
      modal,
      t,
      integrations,
      reloadCalendarView,
      signature,
      getDate,
    ]);

    const onAdd = useCallback(() => {
      if (isBeforeNow) return;
      if (integrations.length) {
        void addModal();
      } else {
        addProvider();
      }
    }, [isBeforeNow, integrations.length, addModal, addProvider]);

    const emptyLabel = isBeforeNow
      ? t('date_passed', 'Date passed')
      : t('add_a_post_at', 'Add a post at {{time}}').replace(
          '{{time}}',
          convertTimeFormatBasedOnLocality(hour)
        );

    return (
      <div
        ref={drop as any}
        data-dayslot="1"
        data-cal-hour={hour}
        data-filled={postList.length ? '1' : '0'}
        data-past={isBeforeNow ? '1' : '0'}
        className={clsx(
          'min-w-0',
          canDrop && 'rounded-pqMd shadow-[inset_0_0_0_2px_var(--brand)]',
          isTarget && 'rounded-pqMd shadow-[inset_0_0_0_1px_var(--dropHint)]'
        )}
      >
        {/* Day has no grid rows to hang a marker in, but it already draws a
            rule beside every hour label — so the current hour promotes that
            rule to brand and swaps its static label for the live clock. Same
            marker as the week grid, no extra layout. */}
        <div className="flex items-center gap-[10px] px-[2px] pb-[9px] pt-[18px]">
          {isNowHour ? (
            <NowChip />
          ) : (
            <span
              dir="ltr"
              className="shrink-0 text-[11.5px] font-[600] uppercase tracking-[0.05em] text-pqSoft"
            >
              {convertTimeFormatBasedOnLocality(hour)}
            </span>
          )}
          <span
            className={clsx(
              'flex-1',
              isNowHour ? 'h-[2px] rounded-full bg-pqBrand' : 'h-[1px] bg-pqLine'
            )}
            aria-hidden="true"
          />
          {postList.length > 0 && (
            <span className="shrink-0 text-[11.5px] text-pqSoft">
              {postList.length}{' '}
              {postList.length === 1
                ? t('post', 'Post')
                : t('posts', 'Posts')}
            </span>
          )}
        </div>
        <div className="flex flex-col gap-[6px]">
          {/* A ghost row, not a pulsing slot: the posts are blanked while the
              range loads, so the slot would otherwise pulse an "Add post"
              button — and the hour label with it — for every hour of the day. */}
          {loading && <Skeleton className="h-[44px] w-full rounded-pqMd" />}
          {!loading && postList.map((post) => (
            <DayDraggableListItem
              key={post.id}
              post={post}
              statistics={openStatistics(post.id)}
              missingRelease={openMissingRelease(post.id)}
              editPost={editPost(post, false)}
              duplicatePost={editPost(post, true)}
              copyDebugJson={
                user?.isSuperAdmin ? copyDebugJson(post) : undefined
              }
              deletePost={deletePost(post)}
            />
          ))}
          {!loading && postList.length === 0 && (
            <button
              type="button"
              disabled={isBeforeNow}
              onClick={onAdd}
              className={clsx(
                'flex h-[44px] w-full items-center gap-[8px] rounded-pqMd px-[14px] text-start text-[13px] font-[500] shadow-[inset_0_0_0_1px_var(--border)] transition-colors',
                isBeforeNow
                  ? 'cursor-not-allowed text-pqSoft'
                  : 'cursor-pointer text-pqMuted hover:bg-pqHover hover:text-pqText hover:shadow-[inset_0_0_0_1px_var(--brand)]'
              )}
            >
              {/* Plus sits on the empty-hour control next to the i18n label. */}
              {!isBeforeNow && (
                <svg
                  viewBox="0 0 24 24"
                  width="15"
                  height="15"
                  fill="none"
                  aria-hidden="true"
                  data-empty-add="1"
                  className="shrink-0"
                >
                  <path
                    d="M12 5.5v13M5.5 12h13"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                  />
                </svg>
              )}
              {emptyLabel}
            </button>
          )}
        </div>
      </div>
    );
  }
);

/**
 * Phone week: horizontal day chips + the Day agenda for the selected day.
 * Keeps `display=week` in the URL for the tour and logo.
 */
const MobileWeekAgenda = () => {
  const { startDate } = useCalendar();
  const days = useMemo(() => {
    const weekStart = newDayjs(startDate).startOf('day');
    return Array.from({ length: 7 }, (_, i) => weekStart.add(i, 'day'));
  }, [startDate]);
  const today = newDayjs();
  const defaultDay = days.find((d) => d.isSame(today, 'day')) ?? days[0];
  const [selectedKey, setSelectedKey] = useState(defaultDay.format('YYYY-MM-DD'));
  useEffect(() => {
    setSelectedKey(defaultDay.format('YYYY-MM-DD'));
  }, [startDate]);
  const selected =
    days.find((d) => d.format('YYYY-MM-DD') === selectedKey) ?? defaultDay;
  const isToday = useRangeHasToday(selected.format('YYYY-MM-DD'));
  const initialHourRef = useInitialHourRef(isToday);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const { scrollToNowToken } = useCalendar();
  const setScrollerRef = useCallback((el: HTMLDivElement | null) => {
    scrollerRef.current = el;
    openInitialHour(el, initialHourRef.current);
  }, []);
  useEffect(() => {
    if (!scrollToNowToken) return;
    scrollScrollerToHour(scrollerRef.current, nowScrollHour());
  }, [scrollToNowToken]);

  return (
    <div
      data-tour="cal-grid"
      className="relative flex min-h-0 min-w-0 flex-1 flex-col text-pqText"
    >
      <div
        data-tour="cal-day"
        ref={setScrollerRef}
        className="absolute inset-0 overflow-auto bg-pqInner"
      >
        <div
          data-cal-sticky-head="1"
          className="sticky top-0 z-[20] flex gap-[4px] border-b border-pqLine bg-pqInner px-[4px] pb-[10px] pt-[2px] shadow-[0_10px_0_0_var(--inner)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        >
          {days.map((day) => {
            const key = day.format('YYYY-MM-DD');
            const on = key === selected.format('YYYY-MM-DD');
            const todayChip = day.isSame(today, 'day');
            return (
              <button
                key={key}
                type="button"
                data-cal-today={todayChip ? '1' : undefined}
                onClick={() => setSelectedKey(key)}
                className={clsx(
                  'flex min-h-[44px] min-w-0 flex-1 flex-col items-center justify-center rounded-[12px] px-[2px] py-[8px]',
                  on ? 'bg-pqBrand text-pqOnBrand' : 'bg-pqSettings text-pqText'
                )}
              >
                <span className="text-[11px] font-[600] uppercase tracking-[0.04em] opacity-80">
                  {day.format('dd')}
                </span>
                <span className="text-[16px] font-[700]">{day.format('D')}</span>
              </button>
            );
          })}
        </div>
        <div className="mx-auto flex w-full max-w-[860px] flex-col px-[4px] pb-[40px]">
          {hours.map((hour) => (
            <DayHourSection key={`${selectedKey}-${hour}`} hour={hour} day={selected} />
          ))}
        </div>
      </div>
    </div>
  );
};

/**
 * Phone month: compact 7-column date picker. Tap a day to open that day's posts.
 */
const MobileMonthAgenda = () => {
  const { startDate, posts, postDates, openPostsForDay } = useCalendar();
  const localizedDays = useMemo(() => {
    const currentLanguage = i18next.resolvedLanguage || 'en';
    dayjs.locale(currentLanguage);
    const days = [];
    for (let i = 1; i <= 7; i++) {
      days.push(newDayjs().day(i).format('dd'));
    }
    return days;
  }, [i18next.resolvedLanguage]);

  const calendarDays = useMemo(() => {
    const monthStart = newDayjs(startDate);
    const startOfMonth = monthStart.startOf('month');
    const daysBeforeMonth = startOfMonth.isoWeekday() - 1;
    const calendarStartDate = startOfMonth.subtract(daysBeforeMonth, 'day');
    const days = [];
    let currentDay = calendarStartDate;
    for (let i = 0; i < 42; i++) {
      days.push({
        day: currentDay,
        out: currentDay.month() !== monthStart.month(),
      });
      currentDay = currentDay.add(1, 'day');
    }
    return days;
  }, [startDate]);

  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const post of posts) {
      const key = (postDates.get(post) || fromUtc(post.publishDate)).format(
        'YYYY-MM-DD'
      );
      map.set(key, (map.get(key) || 0) + 1);
    }
    return map;
  }, [posts, postDates]);

  const today = newDayjs();

  return (
    <div className="flex min-h-0 flex-1 flex-col px-[4px] text-pqText">
      <div className="grid grid-cols-7 gap-[4px] pb-[8px]">
        {localizedDays.map((d) => (
          <div
            key={d}
            className="text-center text-[11px] font-[600] uppercase tracking-[0.04em] text-pqMuted"
          >
            {d}
          </div>
        ))}
        {calendarDays.map(({ day, out }) => {
          const key = day.format('YYYY-MM-DD');
          const count = counts.get(key) || 0;
          const isToday = day.isSame(today, 'day');
          return (
            <button
              key={key}
              type="button"
              disabled={out}
              onClick={() =>
                openPostsForDay(day.startOf('day'), postStatesOnDay(posts, day))
              }
              className={clsx(
                'flex min-h-[48px] flex-col items-center justify-center rounded-[10px]',
                out && 'opacity-30',
                isToday && 'bg-pqBrand text-pqOnBrand',
                !isToday && !out && 'bg-pqSettings text-pqText'
              )}
            >
              <span className="text-[14px] font-[600]">{day.format('D')}</span>
              {count > 0 && (
                <span
                  className={clsx(
                    'mt-[2px] size-[5px] rounded-full',
                    isToday ? 'bg-pqOnBrand' : 'bg-pqBrand'
                  )}
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

/** ListItem + drag source so Day hour drops still receive posts. */
const DayDraggableListItem: FC<{
  editPost: () => void;
  duplicatePost: () => void;
  copyDebugJson?: () => void;
  deletePost: () => void;
  statistics: () => void;
  missingRelease?: () => void;
  post: Post & {
    integration: Integration;
    tags: {
      tag: Tags;
    }[];
  };
}> = memo((props) => {
  const { post, ...rest } = props;
  const demo = isClientDemoPost(post.id);
  const { touch } = useViewport();
  const [{ opacity }, dragRef] = useDrag(
    () => ({
      type: 'post',
      item: {
        id: post.id,
        interval: !!post.intervalInDays,
        state: post.state,
        source: 'calendar' as const,
      },
      canDrag: !demo && !touch,
      collect: (monitor) => ({
        opacity: monitor.isDragging() ? 0.4 : 1,
      }),
    }),
    [demo, post.id, post.intervalInDays, post.state, touch]
  );
  return (
    <div ref={dragRef as any} style={{ opacity }} className="min-w-0">
      <ListItem post={post} {...rest} />
    </div>
  );
});

const DebugJsonModal: FC<{ post: any }> = ({ post }) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const { closeCurrent } = useModals();

  const copyPostId = useCallback(() => {
    copy(post.id);
    toaster.show(t('post_id_copied', 'Post ID copied to clipboard'), 'success');
    closeCurrent();
  }, [post, toaster, t, closeCurrent]);

  const copyJson = useCallback(async () => {
    try {
      const data = await (
        await fetch(`/posts/group/${post.group}/debug-export`)
      ).json();
      copy(JSON.stringify(data, null, 2));
      toaster.show(
        t('debug_json_copied', 'Debug JSON copied to clipboard'),
        'success'
      );
      closeCurrent();
    } catch {
      toaster.show(
        t('debug_json_copy_failed', 'Failed to copy debug data'),
        'warning'
      );
    }
  }, [fetch, post, toaster, t, closeCurrent]);

  return (
    <div className="flex flex-col gap-[16px] p-[16px]">
      <div className="text-textColor text-[14px]">
        {t('debug_choose_copy', 'Choose what you want to copy')}
      </div>
      <div className="flex gap-[10px]">
        <Button onClick={copyPostId}>
          {t('copy_post_id', 'Copy post id')}
        </Button>
        <Button secondary onClick={copyJson}>
          {t('copy_debug_json', 'Copy Debug JSON')}
        </Button>
      </div>
    </div>
  );
};
const CopyDebug = () => {
  const t = useT();
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      data-tooltip-id="tooltip"
      data-tooltip-content={t(
        'copy_debug_json_admin',
        'Copy debug JSON (admin)'
      )}
    >
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
};
type ActionIconProps = { tooltip?: string };

export const EditPost = ({ tooltip }: ActionIconProps = {}) => {
  const t = useT();
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      fill="none"
      data-tooltip-id="tooltip"
      data-tooltip-content={tooltip ?? t('edit_post', 'Edit')}
    >
      <path
        d="M4 20h4L19.5 8.5a2.1 2.1 0 0 0-3-3L5 17v3Z"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};
export const Duplicate = ({ tooltip }: ActionIconProps = {}) => {
  const t = useT();
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="15"
      height="15"
      viewBox="0 0 32 32"
      fill="none"
      data-tooltip-id="tooltip"
      data-tooltip-content={tooltip ?? t('duplicate_post', 'Duplicate Post')}
    >
      <path
        d="M27 5H9C8.46957 5 7.96086 5.21071 7.58579 5.58579C7.21071 5.96086 7 6.46957 7 7V9H5C4.46957 9 3.96086 9.21071 3.58579 9.58579C3.21071 9.96086 3 10.4696 3 11V25C3 25.5304 3.21071 26.0391 3.58579 26.4142C3.96086 26.7893 4.46957 27 5 27H23C23.5304 27 24.0391 26.7893 24.4142 26.4142C24.7893 26.0391 25 25.5304 25 25V23H27C27.5304 23 28.0391 22.7893 28.4142 22.4142C28.7893 22.0391 29 21.5304 29 21V7C29 6.46957 28.7893 5.96086 28.4142 5.58579C28.0391 5.21071 27.5304 5 27 5ZM23 11V13H5V11H23ZM23 25H5V15H23V25ZM27 21H25V11C25 10.4696 24.7893 9.96086 24.4142 9.58579C24.0391 9.21071 23.5304 9 23 9H9V7H27V21Z"
        fill="currentColor"
      />
    </svg>
  );
};
export const GoToPost = ({ tooltip }: ActionIconProps = {}) => {
  const t = useT();
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      data-tooltip-id="tooltip"
      data-tooltip-content={tooltip ?? t('go_to_post', 'Go to post')}
    >
      <path
        d="M14 5h5v5M19 5l-9 9M10 6H6.5A1.5 1.5 0 0 0 5 7.5v10A1.5 1.5 0 0 0 6.5 19h10a1.5 1.5 0 0 0 1.5-1.5V14"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};

/**
 * The address Go to post opens, offered as upstream offers it: on a post that
 * went out, or failed after going out, and does not repeat. A repeating
 * post's link is only one of its runs.
 */
export const goToPostURL = (post: {
  state?: string | null;
  intervalInDays?: number | null;
  releaseURL?: string | null;
}) =>
  (post.state === 'PUBLISHED' || post.state === 'ERROR') && !post.intervalInDays
    ? post.releaseURL
    : null;

/**
 * Statistics, offered as upstream offers it: on a post that went out (or
 * failed after going out) and has the network's id, or the "missing"
 * placeholder, which asks for that id first. Shown even when the window has
 * nothing to show yet. X only while its analytics are on.
 */
export const postStatisticsAction = (
  post: {
    state?: string | null;
    releaseId?: string | null;
    integration: { providerIdentifier: string };
  },
  options: {
    demo?: boolean;
    disableXAnalytics?: boolean;
    statistics: () => void;
    missingRelease?: () => void;
  }
) => {
  if (
    options.demo ||
    !post.releaseId ||
    (post.state !== 'PUBLISHED' && post.state !== 'ERROR') ||
    (post.integration.providerIdentifier === 'x' && options.disableXAnalytics)
  ) {
    return undefined;
  }
  return post.releaseId === 'missing'
    ? options.missingRelease
    : options.statistics;
};

export const GoToLivePostButton: FC<{
  postId: string;
  releaseURL?: string | null;
  className: string;
  /** Sheet row text. The hover bar keeps the icon. */
  label?: string;
  demo?: boolean;
  demoTooltip?: string;
  onDemo?: () => void;
}> = ({ postId, releaseURL, className, label, demo, demoTooltip, onDemo }) => {
  const fetch = useFetch();
  const toaster = useToaster();
  const t = useT();
  const go = useCallback(async () => {
    if (demo) {
      onDemo?.();
      return;
    }
    if (!releaseURL) {
      return;
    }
    // Opened before the request so popup blockers still see the click, and
    // severed from this tab the way noopener would. Closed again when there
    // is nothing to open.
    const tab = window.open('', '_blank');
    if (!tab) {
      return;
    }
    tab.opener = null;
    // Some platforms only expose the real post link a while after publishing,
    // so ask the backend for the current one instead of the stored one.
    let release = {
      releaseURL: '',
      pending: true,
      unavailable: false,
    };
    try {
      release = await Promise.race([
        // an error status resolves too, and reads as not ready, like a
        // request that failed outright
        fetch(`/posts/${postId}/release-url`).then((r) =>
          r.ok ? r.json() : release
        ),
        timer(5000).then(() => release),
      ]);
    } catch (e) {}
    if (release.unavailable) {
      tab.close();
      toaster.show(
        t('post_has_no_public_link', 'This post has no public link'),
        'warning'
      );
      return;
    }
    // the platform has not released the post link yet, or the request failed
    // or took too long
    if (release.pending) {
      tab.close();
      toaster.show(
        t(
          'post_link_not_ready',
          'The post link is not available yet, please try again in a minute'
        ),
        'warning'
      );
      return;
    }
    // multi-target posts (several communities / channels) join
    // their URLs with commas: open the first one
    const url = (release.releaseURL || releaseURL).split(',')[0];
    if (!/^https?:\/\//i.test(url)) {
      tab.close();
      toaster.show(
        t('post_has_no_public_link', 'This post has no public link'),
        'warning'
      );
      return;
    }
    // Navigated by a noreferrer link inside the new tab, so the platform is
    // not sent this page's address (window.open's noreferrer would also
    // return no tab to navigate after the request).
    const link = tab.document.createElement('a');
    link.href = url;
    link.rel = 'noreferrer noopener';
    tab.document.body.appendChild(link);
    link.click();
  }, [demo, onDemo, releaseURL, postId, fetch, toaster, t]);
  if (!releaseURL) return null;
  return (
    <button
      type="button"
      data-pq="go-to-post"
      className={className}
      onClick={go}
    >
      {label ?? <GoToPost tooltip={demo ? demoTooltip : undefined} />}
    </button>
  );
};

export const Preview = ({ tooltip }: ActionIconProps = {}) => {
  const t = useT();
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="15"
      height="15"
      viewBox="0 0 32 32"
      fill="none"
      data-tooltip-id="tooltip"
      data-tooltip-content={tooltip ?? t('preview_post', 'Preview Post')}
    >
      <path
        d="M30.9137 15.595C30.87 15.4963 29.8112 13.1475 27.4575 10.7937C24.3212 7.6575 20.36 6 16 6C11.64 6 7.67874 7.6575 4.54249 10.7937C2.18874 13.1475 1.12499 15.5 1.08624 15.595C1.02938 15.7229 1 15.8613 1 16.0012C1 16.1412 1.02938 16.2796 1.08624 16.4075C1.12999 16.5062 2.18874 18.8538 4.54249 21.2075C7.67874 24.3425 11.64 26 16 26C20.36 26 24.3212 24.3425 27.4575 21.2075C29.8112 18.8538 30.87 16.5062 30.9137 16.4075C30.9706 16.2796 31 16.1412 31 16.0012C31 15.8613 30.9706 15.7229 30.9137 15.595ZM16 24C12.1525 24 8.79124 22.6012 6.00874 19.8438C4.86704 18.7084 3.89572 17.4137 3.12499 16C3.89551 14.5862 4.86686 13.2915 6.00874 12.1562C8.79124 9.39875 12.1525 8 16 8C19.8475 8 23.2087 9.39875 25.9912 12.1562C27.1352 13.2912 28.1086 14.5859 28.8812 16C27.98 17.6825 24.0537 24 16 24ZM16 10C14.8133 10 13.6533 10.3519 12.6666 11.0112C11.6799 11.6705 10.9108 12.6075 10.4567 13.7039C10.0026 14.8003 9.88377 16.0067 10.1153 17.1705C10.3468 18.3344 10.9182 19.4035 11.7573 20.2426C12.5965 21.0818 13.6656 21.6532 14.8294 21.8847C15.9933 22.1162 17.1997 21.9974 18.2961 21.5433C19.3924 21.0892 20.3295 20.3201 20.9888 19.3334C21.6481 18.3467 22 17.1867 22 16C21.9983 14.4092 21.3657 12.884 20.2408 11.7592C19.1159 10.6343 17.5908 10.0017 16 10ZM16 20C15.2089 20 14.4355 19.7654 13.7777 19.3259C13.1199 18.8864 12.6072 18.2616 12.3045 17.5307C12.0017 16.7998 11.9225 15.9956 12.0768 15.2196C12.2312 14.4437 12.6122 13.731 13.1716 13.1716C13.731 12.6122 14.4437 12.2312 15.2196 12.0769C15.9956 11.9225 16.7998 12.0017 17.5307 12.3045C18.2616 12.6072 18.8863 13.1199 19.3259 13.7777C19.7654 14.4355 20 15.2089 20 16C20 17.0609 19.5786 18.0783 18.8284 18.8284C18.0783 19.5786 17.0609 20 16 20Z"
        fill="currentColor"
      />
    </svg>
  );
};
export const Statistics = () => {
  const t = useT();
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="15"
      height="15"
      viewBox="0 0 32 32"
      fill="none"
      data-tooltip-id="tooltip"
      data-tooltip-content={t('post_statistics', 'Post Statistics')}
    >
      <path
        d="M28 25H27V5C27 4.73478 26.8946 4.48043 26.7071 4.29289C26.5196 4.10536 26.2652 4 26 4H19C18.7348 4 18.4804 4.10536 18.2929 4.29289C18.1054 4.48043 18 4.73478 18 5V10H12C11.7348 10 11.4804 10.1054 11.2929 10.2929C11.1054 10.4804 11 10.7348 11 11V16H6C5.73478 16 5.48043 16.1054 5.29289 16.2929C5.10536 16.4804 5 16.7348 5 17V25H4C3.73478 25 3.48043 25.1054 3.29289 25.2929C3.10536 25.4804 3 25.7348 3 26C3 26.2652 3.10536 26.5196 3.29289 26.7071C3.48043 26.8946 3.73478 27 4 27H28C28.2652 27 28.5196 26.8946 28.7071 26.7071C28.8946 26.5196 29 26.2652 29 26C29 25.7348 28.8946 25.4804 28.7071 25.2929C28.5196 25.1054 28.2652 25 28 25ZM20 6H25V25H20V6ZM13 12H18V25H13V12ZM7 18H11V25H7V18Z"
        fill="currentColor"
      />
    </svg>
  );
};

export const DeletePost = ({ tooltip }: ActionIconProps = {}) => {
  const t = useT();
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      data-tooltip-id="tooltip"
      data-tooltip-content={tooltip ?? t('delete_post', 'Delete Post')}
    >
      <path
        d="M15 10V18H9V10H15ZM14 4H9.9L8.9 5H6V7H18V5H15L14 4ZM17 8H7V18C7 19.1 7.9 20 9 20H15C16.1 20 17 19.1 17 18V8Z"
        fill="currentColor"
      />
    </svg>
  );
};

export const SetSelectionModal: FC<{
  sets: any[];
  onSelect: (set: any) => void;
  onContinueWithoutSet: () => void;
}> = ({ sets, onSelect, onContinueWithoutSet }) => {
  const t = useT();

  return (
    <div className="flex flex-col gap-[14px]">
      <div className="flex max-h-[240px] flex-col gap-[6px] overflow-y-auto">
        {sets.map((set) => (
          <button
            key={set.id}
            type="button"
            onClick={() => onSelect(set)}
            className="w-full rounded-pqMd bg-pqPop px-[15px] py-[13px] text-start shadow-[inset_0_0_0_1px_var(--border)] transition-shadow hover:bg-pqHover hover:shadow-[inset_0_0_0_1px_var(--brand)]"
          >
            <div className="text-[13.5px] font-[600] text-pqText">{set.name}</div>
            {set.description && (
              <div className="mt-[3px] text-[12.5px] text-pqMuted">
                {set.description}
              </div>
            )}
          </button>
        ))}
      </div>

      <div className="flex justify-center border-t border-pqLine pt-[12px]">
        <button
          type="button"
          data-pq="continue-without-set"
          onClick={onContinueWithoutSet}
          className="flex h-[36px] items-center justify-center rounded-pqSm px-[16px] text-[13px] font-[500] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText"
        >
          {t('continue_without_set', 'Continue without set')}
        </button>
      </div>
    </div>
  );
};
