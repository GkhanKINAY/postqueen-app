'use client';

import React, {
  FC,
  KeyboardEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import { minLength } from 'class-validator';
import { useDebounce } from 'use-debounce';
import { useClickOutside } from '@mantine/hooks';
// Mantine 9's `DatePicker` is the controlled picker; the toolbar imports it
// under the same name (filters.tsx).
import { DatePicker as Calendar } from '@mantine/dates';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import { EmptyState } from '@gitroom/react/ui/empty-state';
import {
  CalendarContext,
  useCalendar,
} from '@gitroom/frontend/components/launches/calendar.context';
import {
  ListItem,
  usePostActions,
} from '@gitroom/frontend/components/launches/calendar';
import { SelectCustomer } from '@gitroom/frontend/components/launches/select.customer';
import { ChannelFilter } from '@gitroom/frontend/components/launches/channel.filter';
import { useUser } from '@gitroom/frontend/components/layout/user.context';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import { newDayjs } from '@gitroom/frontend/components/layout/set.timezone';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';
import { useAnchoredPopover } from '@gitroom/frontend/components/layout/use.anchored.popover';
import { MobileSheet } from '@gitroom/frontend/components/layout/mobile-sheet';
import { useDateFormat } from '@gitroom/frontend/components/launches/helpers/date.format';

/** The server refuses fewer (SearchPostsDto's @MinLength). */
const MIN_KEYWORDS = 2;

/** Same day states as the toolbar's pickers (filters.tsx), plus the range. */
const RANGE_DAY_CLASSNAMES = [
  'text-pqText hover:bg-pqHover',
  'data-[weekend]:!text-pqSoft',
  'data-[outside]:!text-pqSoft data-[outside]:opacity-50',
  'data-[in-range]:bg-pqBrandSoft',
  'data-[selected]:!text-pqOnBrand',
].join(' ');

type DateRange = [string | null, string | null];

type SearchPage = {
  posts: any[];
  hasMore: boolean;
  cursor: number;
  /** The query this page answers (added here, not by the server). */
  query: string;
};

const SearchGlyph: FC<{ size?: number; className?: string }> = ({
  size = 15,
  className,
}) => (
  <svg
    viewBox="0 0 24 24"
    width={size}
    height={size}
    fill="none"
    aria-hidden="true"
    className={className}
  >
    <path
      d="M17 17l4 4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
  </svg>
);

// The key starts `/posts-`, so the calendar's reload and its drop of a deleted
// post (isPostsSwrKey) reach the search results too. customFetch resolves on
// 4xx/5xx, and an error body read as a page would say "no posts found" for a
// failed search, so a refused request throws instead.
const useSearchPosts = (query: string) => {
  const fetch = useFetch();
  const load = useCallback(async (): Promise<SearchPage> => {
    const response = await fetch(`/posts/search?${query}`);
    if (!response.ok) {
      throw new Error(`post search answered ${response.status}`);
    }
    return { ...(await response.json()), query };
  }, [fetch, query]);
  return useSWR<SearchPage>(`/posts-search-${query}`, load, {
    revalidateOnFocus: false,
    // The key carries the keywords: keep the last results on screen while the
    // next ones load, instead of a ghost on every keystroke. The page they
    // answer is checked against `query` before they are read as current, and
    // is never shown for another customer or channel (`sameEntities`).
    keepPreviousData: true,
  });
};

// The customer and the channels a search is limited to. The last page is
// kept on screen only while these stay the same: another customer's posts
// under the new customer's name are wrong results, not stale ones.
const sameEntities = (a: string, b: string) => {
  const [first, second] = [a, b].map((query) => new URLSearchParams(query));
  return ['customer', 'integrations'].every(
    (name) => first.get(name) === second.get(name)
  );
};

const SearchResultsPage: FC<{
  params: string;
  cursor: number;
  isLast: boolean;
  onMutate: () => void;
  onCloseComposer: () => void;
  loadMore: (cursor: number) => void;
}> = ({ params, cursor, isLast, onMutate, onCloseComposer, loadMore }) => {
  const t = useT();
  const user = useUser();
  const { touch, mobile } = useViewport();
  const query = `${params}&cursor=${cursor}`;
  const { data: answer, error, mutate } = useSearchPosts(query);
  // keepPreviousData hands back the last query's page while this one loads
  // and after it fails: it is shown dimmed, never as this query's answer,
  // and not at all when the customer or the channels changed.
  const data =
    answer && sameEntities(answer.query, query) ? answer : undefined;
  const stale = !!data && data.query !== query;
  const {
    editPost,
    deletePost,
    copyDebugJson,
    openStatistics,
    openMissingRelease,
  } = usePostActions(onMutate, { onClose: onCloseComposer });

  const openOnKey = useCallback(
    (post: any) => (e: KeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        editPost(post, false)();
      }
    },
    [editPost]
  );

  if (error && (!data || stale)) {
    return (
      <div role="status">
        <EmptyState
          title={t(
            'search_posts_failed',
            'Could not search your posts, please try again'
          )}
          action={
            <button
              type="button"
              onClick={() => mutate()}
              className={clsx(
                'rounded-pqSm px-[14px] text-[13px] font-[500] text-pqText shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover',
                touch ? 'h-[44px]' : 'h-[34px]'
              )}
            >
              {t('try_again', 'Try again')}
            </button>
          }
        />
      </div>
    );
  }

  // Nothing yet, or the last query's empty answer: an empty state for the
  // wrong words would read as this search finding nothing.
  if (!data || (stale && !data.posts.length)) {
    // As tall as a result row whose text fills its two lines: on a phone the
    // date pushes the chips under it (ListItem withDate), a row more.
    return (
      <div
        role="status"
        aria-busy="true"
        aria-label={t('loading', 'Loading')}
        className="flex flex-col gap-[6px]"
      >
        {Array.from({ length: cursor ? 2 : 5 }).map((_, i) => (
          <Skeleton
            key={i}
            className={clsx(
              'w-full rounded-pqMd',
              mobile ? 'h-[125px]' : 'h-[99px]'
            )}
          />
        ))}
      </div>
    );
  }

  const posts = data.posts;
  const hasMore = data.hasMore;

  const loadMoreButton =
    isLast && hasMore && !stale ? (
      <button
        type="button"
        onClick={() => loadMore(data.cursor)}
        className={clsx(
          'self-center rounded-pqSm px-[16px] text-[13px] font-[500] text-pqText shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover',
          touch ? 'h-[44px]' : 'h-[34px]'
        )}
      >
        {t('load_more', 'Load more')}
      </button>
    ) : null;

  if (!posts.length) {
    if (hasMore) {
      // One request reads a bounded number of rows; none of them matched,
      // and older posts are still to be read.
      return (
        <div className="flex flex-col items-center gap-[10px] py-[20px] text-center">
          <div role="status" className="text-[13px] text-pqMuted">
            {t(
              'search_posts_keep_looking',
              'No matches yet. Older posts are left to search.'
            )}
          </div>
          {loadMoreButton}
        </div>
      );
    }
    if (cursor) {
      return (
        <div
          role="status"
          className="py-[14px] text-center text-[13px] text-pqSoft"
        >
          {t('no_more_posts_found', 'No more posts found')}
        </div>
      );
    }
    return (
      <div role="status">
        <EmptyState
          icon={<SearchGlyph size={28} />}
          title={t('no_posts_found', 'No posts found')}
          description={t(
            'search_posts_no_results_hint',
            'Try other words, or clear the filters.'
          )}
        />
      </div>
    );
  }

  return (
    <>
      <div
        className={clsx(
          'flex flex-col gap-[6px] transition-opacity',
          stale && 'opacity-60'
        )}
      >
        {posts.map((post) => (
          <div
            key={post.id}
            data-search-result="1"
            tabIndex={0}
            onKeyDown={openOnKey(post)}
            // Inset: the scrolling list would clip the global ring's offset.
            className="rounded-pqMd focus-visible:!outline-offset-[-2px]"
          >
            <ListItem
              withDate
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
          </div>
        ))}
      </div>
      {loadMoreButton}
    </>
  );
};

const SearchDateRange: FC<{
  value: DateRange;
  onChange: (value: DateRange) => void;
}> = ({ value, onChange }) => {
  const t = useT();
  const { touch } = useViewport();
  const { shortDatePattern } = useDateFormat();
  const [open, setOpen] = useState(false);
  const ref = useClickOutside(() => {
    if (!touch) setOpen(false);
  });
  const { referenceRef, floatingRef } = useAnchoredPopover<
    HTMLButtonElement,
    HTMLDivElement
  >(open && !touch, 'start');

  const [start, end] = value;
  const label = start
    ? end && end !== start
      ? `${newDayjs(start).format(shortDatePattern())} - ${newDayjs(end).format(
          shortDatePattern()
        )}`
      : newDayjs(start).format(shortDatePattern())
    : t('all_dates', 'All dates');

  const picker = (
    <div className="flex flex-col gap-[8px]">
      <Calendar
        type="range"
        allowSingleDateInRange
        value={value}
        onChange={(next) => onChange(next as DateRange)}
        classNames={{
          day: RANGE_DAY_CLASSNAMES,
          calendarHeaderControl: 'text-pqText hover:bg-pqHover',
          calendarHeaderLevel: 'text-pqText hover:bg-pqHover',
        }}
      />
      {!!start && (
        <button
          type="button"
          onClick={() => {
            onChange([null, null]);
            setOpen(false);
          }}
          className={clsx(
            'self-end rounded-pqSm px-[10px] text-[12.5px] font-[600] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText',
            touch ? 'h-[44px]' : 'h-[30px]'
          )}
        >
          {t('clear', 'Clear')}
        </button>
      )}
    </div>
  );

  return (
    <div ref={ref} className="relative shrink-0">
      <button
        type="button"
        ref={referenceRef}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={clsx(
          'flex items-center gap-[7px] rounded-pqSm border pe-[10px] ps-[10px] text-[13px] font-[500] transition-colors',
          touch ? 'h-[44px]' : 'h-[32px]',
          start || open
            ? 'border-pqBrand bg-pqBrandSoft text-pqFocused'
            : 'border-pqBorder bg-transparent text-pqMuted hover:border-pqBrand'
        )}
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true">
          <path
            d="M7 3.5v3M17 3.5v3M4.5 9h15M6 5.5h12a2 2 0 0 1 2 2V18a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V7.5a2 2 0 0 1 2-2Z"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
        </svg>
        {/* A date range reads left to right, as in the toolbar (filters.tsx). */}
        <span dir={start ? 'ltr' : undefined}>{label}</span>
        <svg
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          aria-hidden="true"
          className={clsx(
            'shrink-0 text-pqSoft transition-transform',
            open && 'rotate-180'
          )}
        >
          <path
            d="m6 9 6 6 6-6"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>
      {open && !touch && (
        <div
          ref={floatingRef}
          className="z-[300] rounded-pqMd border border-pqBorder bg-pqPop p-[12px] text-pqText shadow-menu"
        >
          <div className="mb-[8px] text-[12px] font-[500] text-pqMuted">
            {t('pick_a_date', 'Pick a date…')}
          </div>
          {picker}
        </div>
      )}
      {touch && (
        <MobileSheet
          open={open}
          onClose={() => setOpen(false)}
          title={t('pick_a_date', 'Pick a date…')}
        >
          {picker}
        </MobileSheet>
      )}
    </div>
  );
};

const SearchPostsContent: FC = () => {
  const t = useT();
  const calendar = useCalendar();
  const modal = useModals();
  const { touch } = useViewport();
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const [keywords, setKeywords] = useState('');
  const [debouncedKeywords, debounced] = useDebounce(keywords.trim(), 300);
  // The dialog starts from the calendar's own filters and keeps its changes
  // to itself.
  const [customer, setCustomer] = useState<string>(calendar.customer || '');
  const [channelFilter, setChannelFilter] = useState<string[]>(
    calendar.channelFilter
  );
  const [range, setRange] = useState<DateRange>([null, null]);

  const params = useMemo(() => {
    const [start, end] = range;
    return new URLSearchParams({
      keywords: debouncedKeywords,
      ...(customer ? { customer } : {}),
      ...(channelFilter.length
        ? { integrations: channelFilter.join(',') }
        : {}),
      // One day picked so far is a range of that day.
      ...(start
        ? { startDate: newDayjs(start).startOf('day').utc().format() }
        : {}),
      ...(start
        ? { endDate: newDayjs(end || start).endOf('day').utc().format() }
        : {}),
    }).toString();
  }, [debouncedKeywords, customer, channelFilter, range]);

  // "Load more" stacks pages under the same filters; new filters start over.
  const [paging, setPaging] = useState({ params, cursors: [0] });
  const cursors = paging.params === params ? paging.cursors : [0];
  const loadMore = useCallback(
    (next: number) =>
      setPaging((current) => ({
        params,
        cursors: [
          ...(current.params === params ? current.cursors : [0]),
          next,
        ],
      })),
    [params]
  );

  // An edit or a delete moves rows between pages, so the stack starts over.
  // The calendar's reload has already revalidated every `/posts-` key.
  const onMutate = useCallback(() => {
    setPaging({ params, cursors: [0] });
  }, [params]);

  // A post opened from here closes back to the search, not to the calendar.
  const closeComposer = useCallback(() => {
    modal.closeById('add-edit-modal');
  }, [modal]);

  const changeCustomer = useCallback((value: string) => {
    setCustomer(value);
    setChannelFilter([]);
  }, []);

  // ArrowDown from the field walks into the results, ArrowUp walks back.
  const onKeyDown = useCallback((e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = Array.from(
      resultsRef.current?.querySelectorAll<HTMLElement>(
        '[data-search-result]'
      ) || []
    );
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (document.activeElement !== inputRef.current && at === -1) return;
    if (!items.length) return;
    e.preventDefault();
    if (e.key === 'ArrowDown') {
      items[Math.min(at + 1, items.length - 1)].focus();
    } else if (at <= 0) {
      inputRef.current?.focus();
    } else {
      items[at - 1].focus();
    }
  }, []);

  // Counted by the server's own check: an emoji is two UTF-16 units but one
  // character there, and a search it refuses would only show an error.
  const searching = minLength(debouncedKeywords, MIN_KEYWORDS);

  return (
    <CalendarContext.Provider
      value={{ ...calendar, customer, channelFilter, setChannelFilter }}
    >
      {/* w-0 min-w-full: the modal sizes to its content on phones, and a long
          post's one-line preview would otherwise widen it past the screen. */}
      <div
        onKeyDown={onKeyDown}
        className="flex min-h-0 w-0 min-w-full flex-1 flex-col gap-[12px] text-pqText"
      >
        <label className="relative block shrink-0">
          <span className="sr-only">{t('search_posts', 'Search posts')}</span>
          <SearchGlyph className="pointer-events-none absolute start-[13px] top-1/2 -translate-y-1/2 text-pqSoft" />
          <input
            ref={inputRef}
            type="text"
            autoFocus={true}
            value={keywords}
            maxLength={200}
            onChange={(e) => setKeywords(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') debounced.flush();
            }}
            placeholder={t(
              'search_posts_placeholder',
              'Search posts by keywords'
            )}
            className={clsx(
              'w-full rounded-[10px] border-0 bg-pqTableHeader pe-[44px] ps-[36px] text-[14px] text-pqText outline-none shadow-[inset_0_0_0_1px_var(--border)] transition-shadow placeholder:text-pqSoft focus:shadow-[inset_0_0_0_1px_var(--brand)] focus-visible:!outline-none',
              touch ? 'h-[48px] text-[16px]' : 'h-[44px]'
            )}
          />
          {!!keywords && (
            <button
              type="button"
              onClick={() => {
                setKeywords('');
                inputRef.current?.focus();
              }}
              aria-label={t('clear_search', 'Clear search')}
              className={clsx(
                'absolute end-[4px] top-1/2 grid -translate-y-1/2 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText',
                touch ? 'size-[44px]' : 'size-[36px]'
              )}
            >
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" aria-hidden="true">
                <path
                  d="M6 6l12 12M18 6 6 18"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                />
              </svg>
            </button>
          )}
        </label>
        <div className="flex shrink-0 flex-wrap items-center gap-[8px]">
          <SearchDateRange value={range} onChange={setRange} />
          <SelectCustomer
            customer={customer}
            onChange={changeCustomer}
            integrations={calendar.integrations}
          />
          <ChannelFilter />
        </div>
        <div className="h-px shrink-0 bg-pqLine" aria-hidden="true" />
        <div
          ref={resultsRef}
          className="flex min-h-0 flex-1 flex-col gap-[10px] overflow-y-auto pb-[4px] pe-[2px]"
        >
          {!searching ? (
            <div
              role="status"
              className="flex flex-1 flex-col items-center justify-center gap-[10px] py-[40px] text-center text-[13.5px] text-pqMuted"
            >
              <SearchGlyph size={28} className="text-pqSoft" />
              {t(
                'search_posts_hint',
                'Type at least 2 characters to search your posts'
              )}
            </div>
          ) : (
            cursors.map((cursor, index) => (
              <SearchResultsPage
                key={cursor}
                params={params}
                cursor={cursor}
                isLast={index === cursors.length - 1}
                onMutate={onMutate}
                onCloseComposer={closeComposer}
                loadMore={loadMore}
              />
            ))
          )}
        </div>
      </div>
    </CalendarContext.Provider>
  );
};

/**
 * The calendar context is handed in, not read: modals render outside the
 * calendar's provider (new-modal.tsx), so the dialog carries the value it was
 * opened with.
 */
const SearchPostsModal: FC<{ calendar: ReturnType<typeof useCalendar> }> = ({
  calendar,
}) => (
  <CalendarContext.Provider value={calendar}>
    <SearchPostsContent />
  </CalendarContext.Provider>
);

/** The calendar toolbar's entry point (filters.tsx). */
export const SearchPostsButton: FC = () => {
  const t = useT();
  const calendar = useCalendar();
  const modal = useModals();
  const { touch } = useViewport();

  const open = useCallback(() => {
    modal.openModal({
      id: 'search-posts',
      title: t('search_posts', 'Search posts'),
      closeOnClickOutside: true,
      closeOnEscape: true,
      withCloseButton: true,
      size: 'min(760px, calc(100vw - 64px))',
      maxSize: 'min(760px, calc(100vw - 64px))',
      height: touch ? '100%' : 'min(720px, 86vh)',
      children: <SearchPostsModal calendar={calendar} />,
    });
  }, [modal, t, calendar, touch]);

  // Nothing to search without a channel: posts of removed channels are
  // left out, as on the calendar.
  if (!calendar.integrations?.length) {
    return null;
  }

  return (
    <button
      type="button"
      data-pq="search-posts"
      onClick={open}
      aria-label={t('search_posts', 'Search posts')}
      data-tooltip-id="tooltip"
      data-tooltip-content={t('search_posts', 'Search posts')}
      className={clsx(
        'grid shrink-0 place-items-center rounded-pqSm border border-pqBorder bg-transparent text-pqMuted transition-colors hover:border-pqBrand hover:text-pqText',
        touch ? 'size-[44px]' : 'size-[32px]'
      )}
    >
      <SearchGlyph />
    </button>
  );
};
