'use client';

import {
  FC,
  KeyboardEvent,
  ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from 'react';
import useSWR from 'swr';
import clsx from 'clsx';
import { Button } from '@gitroom/react/form/button';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import {
  continuePickerDensity,
  filterContinuePickerItems,
} from './continue-picker.density';
import {
  asContinueSelectionList,
  continuePickerCap,
  itemIsContinueSelected,
  selectAllWithinRoom,
  toggleContinueSelection,
} from './continue-picker-selection';

const SWR_OPTIONS = {
  refreshWhenHidden: false,
  refreshWhenOffline: false,
  revalidateOnFocus: false,
  revalidateIfStale: false,
  revalidateOnMount: true,
  revalidateOnReconnect: false,
  refreshInterval: 0,
};

export interface ContinueProviderProps {
  onSave: (data: any) => Promise<void>;
  existingId: string[];
  initialData?: any[];
  isSaving?: boolean;
  // A "Back to PostQueen" button for the full-page connect landing, which has
  // no dialog to close: on the empty state, and beside Save when some option
  // cannot be picked.
  onBack?: () => void;
  // Pages that are channels of the workspace already: picking one reconnects
  // it and takes no room on the plan, so it is marked and never capped.
  connectedIds?: string[];
  // How many pages that are not channels yet one save takes, as the server
  // counts the plan; no cap when undefined (billing off).
  maxNew?: number;
  // One page only: a connect link made without allowMultiple. A provider
  // without `multiple` picks one page anyway.
  single?: boolean;
}

export interface EmptyStateMessage {
  key: string;
  text: string;
}

export interface DisabledItemMessage {
  caption: EmptyStateMessage;
  tooltip: EmptyStateMessage;
}

export interface ContinueProviderConfig<TItem, TSelection> {
  endpoint: string;
  swrKey: string;
  titleKey: string;
  titleDefault: string;
  emptyStateMessages: EmptyStateMessage[];
  // Why an option cannot be picked (shown muted, with a caption and a hint),
  // or undefined when it can.
  getDisabledMessage?: (item: TItem) => DisabledItemMessage | undefined;
  getSelectionValue: (item: TItem) => TSelection;
  transformSaveData: (selection: TSelection | TSelection[]) => any;
  renderItem: (item: TItem, isSelected: boolean) => ReactNode;
  isSelected: (item: TItem, selection: TSelection | null) => boolean;
  getItemId: (item: TItem) => string;
  // Several pages in one save, on the providers whose server side takes
  // them (multiAdd), as upstream's picker offers it. Without it one page.
  multiple?: boolean;
}

function SelectedMark({ className }: { className?: string }) {
  return (
    <span
      className={clsx(
        'grid place-items-center rounded-full bg-pqBrand text-pqOnBrand',
        className
      )}
      aria-hidden="true"
    >
      <svg viewBox="0 0 24 24" width="12" height="12" fill="none">
        <path
          d="M5 12.5l4.5 4.5L19 7.5"
          stroke="currentColor"
          strokeWidth="3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </span>
  );
}

// The radio group pattern for a one-page picker: Tab reaches the group once,
// and the arrow keys move to the next or previous option that can be picked,
// and pick it. Left and right follow the reading direction.
function moveInRadioGroup(event: KeyboardEvent<HTMLElement>) {
  const rtl = getComputedStyle(event.currentTarget).direction === 'rtl';
  const step = {
    ArrowDown: 1,
    ArrowUp: -1,
    ArrowRight: rtl ? -1 : 1,
    ArrowLeft: rtl ? 1 : -1,
  }[event.key];
  if (!step) {
    return;
  }
  const radios = Array.from(
    event.currentTarget
      .closest('[role="radiogroup"]')
      ?.querySelectorAll<HTMLElement>(
        'button[role="radio"]:not([aria-disabled="true"])'
      ) || []
  );
  const at = radios.indexOf(event.currentTarget);
  if (at < 0 || radios.length < 2) {
    return;
  }
  event.preventDefault();
  const next = radios[(at + step + radios.length) % radios.length];
  next.focus();
  next.click();
}

const gridAvatarClass =
  '[&_img]:mx-auto [&_img]:!size-[56px] [&_img]:!max-w-none [&_img]:!rounded-[12px] [&_img]:object-cover';
const gridAvatarBoxClass =
  '[&_[data-avatar]]:!size-[56px] [&_[data-avatar]]:!overflow-hidden [&_[data-avatar]]:!rounded-[12px]';
const listAvatarClass =
  '[&_img]:!size-[40px] [&_img]:!max-w-none [&_img]:!shrink-0 [&_img]:!rounded-[12px] [&_img]:object-cover';
const listAvatarBoxClass =
  '[&_[data-avatar]]:!size-[40px] [&_[data-avatar]]:!overflow-hidden [&_[data-avatar]]:!rounded-[12px] [&>span]:min-w-0 [&>span]:flex-1';
const confirmAvatarClass =
  '[&_img]:mx-auto [&_img]:!size-[88px] [&_img]:!max-w-none [&_img]:!rounded-[12px] [&_img]:object-cover';
const confirmAvatarBoxClass =
  '[&_[data-avatar]]:!size-[88px] [&_[data-avatar]]:!overflow-hidden [&_[data-avatar]]:!rounded-[12px]';

export function withContinueProvider<TItem, TSelection>(
  config: ContinueProviderConfig<TItem, TSelection>
): FC<ContinueProviderProps> & { multiple: boolean } {
  const {
    endpoint,
    swrKey,
    titleKey,
    titleDefault,
    emptyStateMessages,
    getDisabledMessage,
    getSelectionValue,
    transformSaveData,
    renderItem,
    isSelected,
    getItemId,
    multiple,
  } = config;

  const ContinueProviderComponent = (props: ContinueProviderProps) => {
    const {
      onSave,
      existingId,
      initialData,
      isSaving,
      onBack,
      connectedIds,
      maxNew,
      single,
    } = props;
    const call = useCustomProviderFunction();
    const t = useT();
    const [selection, setSelection] = useState<TSelection | TSelection[] | null>(
      null
    );
    const [search, setSearch] = useState('');

    const loadData = useCallback(async () => {
      // Skip fetch if initial data was provided
      if (initialData) {
        return initialData;
      }
      // Deliberately not caught. Swallowing the error resolved the fetcher to
      // `undefined`, which SWR reports as a *successful* empty result — so a
      // provider that failed to load its options looked exactly like a provider
      // with no options to offer, and `isLoading` went false either way. Letting
      // it throw is what gives SWR an `error` to distinguish the two, the same
      // rule CLAUDE.md sets out under "Loading and empty states".
      const answer = await call.get(endpoint);
      // The function endpoint answers `false` when the provider call failed
      // (a listing that rethrows its error, a token that could not be
      // refreshed): that is a failed load too, not a list.
      if (!Array.isArray(answer)) {
        throw new Error('The options could not be loaded');
      }
      return answer;
    }, [initialData]);

    const { data, isLoading, error, mutate } = useSWR(
      initialData ? null : swrKey,
      loadData,
      SWR_OPTIONS
    );

    const resolvedData = initialData || data;

    const filteredData = useMemo(() => {
      return (
        (resolvedData as TItem[])?.filter(
          (item) => !existingId.includes(getItemId(item))
        ) || []
      );
    }, [resolvedData, existingId]);

    // The options that can be picked: selecting, Select all and Save work on
    // these, while every option is still shown.
    const selectableData = useMemo(
      () => filteredData.filter((item) => !getDisabledMessage?.(item)),
      [filteredData]
    );
    const hasDisabled = selectableData.length < filteredData.length;

    const isConnected = useCallback(
      (item: TItem) => !!connectedIds?.includes(getItemId(item)),
      [connectedIds]
    );

    const density = continuePickerDensity(filteredData.length);
    const multi = density !== 'confirm' && !single && !!multiple;

    const visibleData = useMemo(() => {
      if (density !== 'list') {
        return filteredData;
      }
      return filterContinuePickerItems(filteredData, search);
    }, [density, filteredData, search]);

    const chosen = asContinueSelectionList(selection);

    // The plan's room for pages that are not channels yet
    const { newPicked, room, showRoom, isCapped, fitsAlone, nothingFits } =
      useMemo(
        () =>
          continuePickerCap({
            options: selectableData,
            isConnected,
            isPicked: (item: TItem) =>
              itemIsContinueSelected(item, selection, isSelected),
            maxNew,
            multi,
          }),
        [selectableData, isConnected, selection, maxNew, multi]
      );
    // "Unselect one" only once a new page is picked
    const roomHint =
      newPicked > 0 && multi
        ? t(
            'no_channels_left_for_page',
            'No channels left on the plan for another page. Unselect one to pick a different page.'
          )
        : t(
            'no_channels_left_on_plan',
            'No channels left on the plan for a new page.'
          );
    // Nothing that can be picked fits the plan: the landing offers its way
    // back, as it does when some option cannot be picked.
    const showBack = hasDisabled || nothingFits;

    // The only option, when it can be picked.
    const onlyOption =
      filteredData.length === 1 &&
      selectableData.length === 1 &&
      fitsAlone(selectableData[0])
        ? selectableData[0]
        : undefined;

    // One channel and a disabled Save looks like a selected card that does
    // nothing. Pre-select the only option so Save is actually armed.
    useEffect(() => {
      if (selection || !onlyOption) {
        return;
      }
      setSelection(getSelectionValue(onlyOption));
    }, [onlyOption, selection]);

    const handleSelect = useCallback(
      (item: TItem) => () => {
        if (getDisabledMessage?.(item) || isCapped(item)) {
          return;
        }
        if (multi) {
          setSelection((current) =>
            toggleContinueSelection(current, item, getSelectionValue, isSelected)
          );
          return;
        }
        setSelection(getSelectionValue(item));
      },
      [multi, isCapped]
    );

    // Everything that can be picked is: the plan's room is used, or there
    // is none.
    const allVisibleSelected =
      filteredData.length > 1 &&
      chosen.length > 0 &&
      selectableData.every(
        (item) =>
          itemIsContinueSelected(item, selection, isSelected) || isCapped(item)
      );

    const handleToggleAll = useCallback(() => {
      if (allVisibleSelected) {
        setSelection([]);
        return;
      }
      setSelection(
        selectAllWithinRoom(
          selectableData,
          (item) => !isConnected(item),
          (item) => itemIsContinueSelected(item, selection, isSelected),
          maxNew
        ).map((item) => getSelectionValue(item))
      );
    }, [allVisibleSelected, selectableData, selection, isConnected, maxNew]);

    const handleSave = useCallback(async () => {
      const picked =
        chosen.length > 0
          ? chosen
          : onlyOption
            ? [getSelectionValue(onlyOption)]
            : [];
      if (!picked.length) {
        return;
      }
      await onSave(
        transformSaveData(picked.length === 1 ? picked[0] : picked)
      );
    }, [onSave, chosen, onlyOption]);

    const saveEnabled = !isSaving && (chosen.length > 0 || !!onlyOption);

    const backButton = onBack ? (
      <Button type="button" variant="outline" onClick={onBack}>
        {t('back_to_postqueen', 'Back to PostQueen')}
      </Button>
    ) : null;

    // Why an option cannot be picked: a caption, and how to fix it on hover.
    const disabledNote = (item: TItem) => {
      const disabled = getDisabledMessage?.(item);
      if (!disabled) {
        return null;
      }
      return (
        <span className="flex items-center justify-center gap-[6px] text-[12px] text-pqMuted">
          <span>{t(disabled.caption.key, disabled.caption.text)}</span>
          <button
            type="button"
            aria-label={t(disabled.tooltip.key, disabled.tooltip.text)}
            data-tooltip-id="tooltip"
            data-tooltip-place="bottom"
            data-tooltip-class-name="!max-w-[360px] whitespace-pre-line break-words"
            data-tooltip-content={t(disabled.tooltip.key, disabled.tooltip.text)}
            className="inline-flex shrink-0 cursor-help rounded-full text-pqSoft outline-none focus-visible:ring-2 focus-visible:ring-pqBrand"
          >
            <svg
              xmlns="http://www.w3.org/2000/svg"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="12" cy="12" r="10" />
              <path d="M12 16v-4" />
              <path d="M12 8h.01" />
            </svg>
          </button>
        </span>
      );
    };

    // A failed load is not an empty account. Both used to render the same
    // "nothing here" copy, which told someone whose options exist that they
    // have none — and offered no way to find out otherwise.
    if (!isLoading && error) {
      return (
        <div className="flex h-[240px] flex-col items-center justify-center gap-[12px] text-center text-[15px] leading-[24px] text-pqMuted">
          <span>
            {t(
              'provider_options_failed',
              'We could not load the options for this channel.'
            )}
          </span>
          <button
            type="button"
            onClick={() => mutate()}
            className="cursor-pointer text-[13.5px] font-[600] text-pqFocused underline hover:no-underline"
          >
            {t('try_again', 'Try again')}
          </button>
        </div>
      );
    }

    if (!isLoading && !resolvedData?.length) {
      return (
        <div className="flex h-[240px] flex-col items-center justify-center text-center text-[15px] leading-[24px] text-pqMuted">
          {emptyStateMessages.map((msg, index) => (
            <span key={msg.key}>
              {t(msg.key, msg.text)}
              {index < emptyStateMessages.length - 1 && (
                <>
                  <br />
                  <br />
                </>
              )}
            </span>
          ))}
          {backButton && <div className="mt-[24px]">{backButton}</div>}
        </div>
      );
    }

    // A page that is a channel of the workspace already
    const connectedMark = (item: TItem) =>
      isConnected(item) ? (
        <span className="!flex-none rounded-full bg-pqOkSoft px-[8px] py-[2px] text-[11px] font-[600] text-pqOk">
          {t('page_already_connected', 'Already connected')}
        </span>
      ) : null;

    // A one-page picker is a radio group, any other a group of checkboxes.
    // The radio group has one tab stop: the picked option, or the first that
    // can be picked.
    const itemRole = multi ? 'checkbox' : 'radio';
    const pickable = (item: TItem) =>
      !getDisabledMessage?.(item) && !isCapped(item);
    const radioTabStop = multi
      ? undefined
      : visibleData.find(
          (item) =>
            pickable(item) &&
            itemIsContinueSelected(item, selection, isSelected)
        ) || visibleData.find(pickable);
    const radioKeys = (item: TItem) =>
      multi
        ? {}
        : {
            tabIndex: item === radioTabStop ? 0 : -1,
            onKeyDown: moveInRadioGroup,
          };

    const saveButton = (
      <Button
        disabled={!saveEnabled}
        loading={isSaving}
        onClick={handleSave}
        size={density === 'confirm' ? 'lg' : 'md'}
        className={density === 'confirm' ? 'w-full max-w-[320px]' : undefined}
      >
        {density === 'confirm'
          ? t('connect_this_channel', 'Connect this channel')
          : t('save', 'Save')}
      </Button>
    );

    return (
      <div
        className="flex flex-col gap-[16px]"
        data-pq="continue-picker"
        data-pq-density={density}
        data-pq-multi={multi ? 'true' : 'false'}
      >
        <div className="flex items-end justify-between gap-[12px]">
          <div className="text-[12px] font-[600] uppercase tracking-[0.06em] text-pqMuted">
            {density === 'confirm'
              ? t('confirm_channel', 'Confirm channel')
              : t(titleKey, titleDefault)}
          </div>
          {density !== 'confirm' && (
            <div className="flex items-center gap-[10px] text-[11.5px] text-pqSoft">
              {chosen.length > 0 && (
                <span>
                  {t('n_selected', '{{count}} selected', {
                    count: chosen.length,
                  })}
                </span>
              )}
              <span>
                {t('n_channels', '{count} channels').replace(
                  '{count}',
                  String(filteredData.length)
                )}
              </span>
            </div>
          )}
        </div>

        {showRoom && (
          <div aria-live="polite">
            {room > 0 ? (
              <div className="text-[12.5px] text-pqMuted">
                {t('channels_left_on_plan', 'Channels left on the plan: {{count}}', {
                  count: room,
                })}
              </div>
            ) : (
              <div className="flex items-start gap-[9px] rounded-pqMd bg-pqAmberSoft px-[12px] py-[10px] text-[13px] leading-[19px] text-pqText shadow-[inset_0_0_0_1px_var(--amberLine)]">
                <svg
                  viewBox="0 0 24 24"
                  width="16"
                  height="16"
                  fill="none"
                  aria-hidden="true"
                  className="mt-[1.5px] shrink-0 text-pqAmber"
                >
                  <path
                    d="M12 9v4M12 16.5h.01M10.3 3.9 2.6 17.2A1.9 1.9 0 0 0 4.3 20h15.4a1.9 1.9 0 0 0 1.7-2.8L13.7 3.9a1.9 1.9 0 0 0-3.4 0Z"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
                <span>{roomHint}</span>
              </div>
            )}
          </div>
        )}

        {density === 'confirm' && filteredData[0] && (
          <div className="flex flex-col items-center gap-[18px] rounded-pqLg bg-pqPop px-[24px] py-[28px] text-center shadow-[inset_0_0_0_1px_var(--border)]">
            {onlyOption &&
              (isConnected(onlyOption) ? (
                connectedMark(onlyOption)
              ) : (
                <span className="rounded-full bg-pqBrandSoft px-[10px] py-[3px] text-[11.5px] font-[600] text-pqFocused">
                  {t('ready_to_connect', 'Ready to connect')}
                </span>
              ))}
            <div
              className={clsx(
                'flex flex-col items-center gap-[12px]',
                confirmAvatarClass,
                confirmAvatarBoxClass,
                !onlyOption && 'opacity-60'
              )}
            >
              {renderItem(filteredData[0], !!onlyOption)}
            </div>
            {onlyOption ? (
              <p className="max-w-[380px] text-pretty text-[13.5px] leading-[20px] text-pqMuted">
                {t(
                  'only_option_to_connect',
                  'This is the only option on this account. Confirm to connect.'
                )}
              </p>
            ) : getDisabledMessage?.(filteredData[0]) ? (
              disabledNote(filteredData[0])
            ) : (
              <p className="max-w-[380px] text-pretty text-[13.5px] leading-[20px] text-pqMuted">
                {roomHint}
              </p>
            )}
            {saveButton}
            {showBack && backButton}
          </div>
        )}

        {density === 'grid' && (
          <>
            <div
              role={multi ? 'group' : 'radiogroup'}
              aria-label={t(titleKey, titleDefault)}
              className="grid grid-cols-[repeat(auto-fill,minmax(168px,1fr))] gap-[10px]"
            >
              {visibleData.map((item) => {
                const selected = itemIsContinueSelected(
                  item,
                  selection,
                  isSelected
                );
                if (getDisabledMessage?.(item)) {
                  return (
                    <div
                      key={getItemId(item)}
                      role={itemRole}
                      aria-checked="false"
                      aria-disabled="true"
                      className={clsx(
                        'relative flex min-h-[156px] cursor-not-allowed flex-col items-center justify-center gap-[10px] rounded-pqMd px-[14px] py-[18px] text-center shadow-[inset_0_0_0_1px_var(--border)]',
                        gridAvatarClass,
                        gridAvatarBoxClass
                      )}
                    >
                      <span className="flex flex-col items-center gap-[10px] opacity-60">
                        {renderItem(item, false)}
                      </span>
                      {disabledNote(item)}
                    </div>
                  );
                }
                const capped = isCapped(item);
                return (
                  <button
                    type="button"
                    role={itemRole}
                    aria-checked={selected}
                    aria-disabled={capped || undefined}
                    {...radioKeys(item)}
                    key={getItemId(item)}
                    className={clsx(
                      'relative flex min-h-[156px] flex-col items-center justify-center gap-[10px] rounded-pqMd px-[14px] py-[18px] text-center transition-colors',
                      gridAvatarClass,
                      gridAvatarBoxClass,
                      selected
                        ? 'cursor-pointer bg-pqNavActive shadow-[inset_0_0_0_1.5px_var(--brand)]'
                        : capped
                          ? 'cursor-not-allowed shadow-[inset_0_0_0_1px_var(--border)]'
                          : 'cursor-pointer shadow-[inset_0_0_0_1px_var(--border)] hover:bg-pqHover'
                    )}
                    {...(capped
                      ? {
                          'data-tooltip-id': 'tooltip',
                          'data-tooltip-place': 'bottom',
                          'data-tooltip-class-name':
                            '!max-w-[360px] whitespace-pre-line break-words',
                          'data-tooltip-content': roomHint,
                        }
                      : {})}
                    onClick={handleSelect(item)}
                  >
                    {selected && (
                      <SelectedMark className="absolute end-[10px] top-[10px] size-[22px]" />
                    )}
                    <span
                      className={clsx(
                        'flex max-w-full flex-col items-center gap-[10px]',
                        capped && 'opacity-60'
                      )}
                    >
                      {renderItem(item, selected)}
                      {connectedMark(item)}
                    </span>
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-[12px]">
              {multi && selectableData.length > 0 && (
                <button
                  type="button"
                  onClick={handleToggleAll}
                  className="cursor-pointer text-[13.5px] font-[600] text-pqFocused hover:underline"
                >
                  {allVisibleSelected
                    ? t('clear', 'Clear')
                    : t('select_all', 'Select all')}
                </button>
              )}
              {saveButton}
              {showBack && backButton}
            </div>
          </>
        )}

        {density === 'list' && (
          <>
            <div className="relative">
              <svg
                viewBox="0 0 24 24"
                width="15"
                height="15"
                fill="none"
                aria-hidden="true"
                className="pointer-events-none absolute start-[10px] top-[10px] text-pqSoft"
              >
                <path
                  d="M17 17l4 4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                />
              </svg>
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                  }
                }}
                placeholder={t('search_channels', 'Search channels…')}
                className="h-[34px] w-full rounded-pqSm bg-pqPop pe-[11px] ps-[31px] text-[13px] text-pqText shadow-[inset_0_0_0_1px_var(--border)] outline-none placeholder:text-pqSoft focus-visible:shadow-[inset_0_0_0_1px_var(--brand)]"
              />
            </div>
            <div
              role={multi ? 'group' : 'radiogroup'}
              aria-label={t(titleKey, titleDefault)}
              className="flex max-h-[360px] flex-col gap-[6px] overflow-y-auto"
            >
              {!visibleData.length && (
                <div className="px-[8px] py-[16px] text-[13.5px] text-pqSoft">
                  {t('no_channels_match', 'No channels match that search.')}
                </div>
              )}
              {visibleData.map((item) => {
                const selected = itemIsContinueSelected(
                  item,
                  selection,
                  isSelected
                );
                if (getDisabledMessage?.(item)) {
                  return (
                    <div
                      key={getItemId(item)}
                      role={itemRole}
                      aria-checked="false"
                      aria-disabled="true"
                      className={clsx(
                        'flex w-full cursor-not-allowed flex-wrap items-center gap-x-[12px] gap-y-[6px] rounded-pqMd px-[14px] py-[10px] text-start shadow-[inset_0_0_0_1px_var(--border)]',
                        listAvatarClass,
                        listAvatarBoxClass
                      )}
                    >
                      <span className="flex min-w-0 flex-1 basis-[200px] items-center gap-[12px] opacity-60">
                        {renderItem(item, false)}
                      </span>
                      {/* Beside the name when there is room, under it on a phone. */}
                      <span className="ms-auto min-w-0 text-start">
                        {disabledNote(item)}
                      </span>
                    </div>
                  );
                }
                const capped = isCapped(item);
                return (
                  <button
                    type="button"
                    role={itemRole}
                    aria-checked={selected}
                    aria-disabled={capped || undefined}
                    {...radioKeys(item)}
                    key={getItemId(item)}
                    className={clsx(
                      'flex w-full items-center gap-[12px] rounded-pqMd px-[14px] py-[10px] text-start transition-colors',
                      listAvatarClass,
                      listAvatarBoxClass,
                      selected
                        ? 'cursor-pointer bg-pqNavActive shadow-[inset_0_0_0_1.5px_var(--brand)]'
                        : capped
                          ? 'cursor-not-allowed shadow-[inset_0_0_0_1px_var(--border)]'
                          : 'cursor-pointer shadow-[inset_0_0_0_1px_var(--border)] hover:bg-pqHover'
                    )}
                    {...(capped
                      ? {
                          'data-tooltip-id': 'tooltip',
                          'data-tooltip-place': 'bottom',
                          'data-tooltip-class-name':
                            '!max-w-[360px] whitespace-pre-line break-words',
                          'data-tooltip-content': roomHint,
                        }
                      : {})}
                    onClick={handleSelect(item)}
                  >
                    <span
                      className={clsx(
                        'flex min-w-0 flex-1 items-center gap-[12px]',
                        capped && 'opacity-60'
                      )}
                    >
                      {renderItem(item, selected)}
                    </span>
                    {(selected || isConnected(item)) && (
                      <span className="ms-auto flex !flex-none items-center gap-[8px]">
                        {connectedMark(item)}
                        {selected && (
                          <SelectedMark className="size-[20px] shrink-0" />
                        )}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-[12px]">
              {multi && selectableData.length > 0 && (
                <button
                  type="button"
                  onClick={handleToggleAll}
                  className="cursor-pointer text-[13.5px] font-[600] text-pqFocused hover:underline"
                >
                  {allVisibleSelected
                    ? t('clear', 'Clear')
                    : t('select_all', 'Select all')}
                </button>
              )}
              {saveButton}
              {showBack && backButton}
            </div>
          </>
        )}
      </div>
    );
  };

  // The connect page reads it for its heading
  return Object.assign(ContinueProviderComponent, { multiple: !!multiple });
}
