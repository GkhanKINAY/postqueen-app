'use client';

import { FC, ReactNode, useRef, useState } from 'react';
import clsx from 'clsx';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';
import { useShallow } from 'zustand/react/shallow';
import { useExistingData } from '@gitroom/frontend/components/launches/helpers/use.existing.data';
import {
  ChannelAvatar,
  isBrandMark,
} from '@gitroom/frontend/components/new-launch/channel.avatar';
import { channelNameWithHandle } from '@gitroom/frontend/components/channels/channel-handle';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useAnchoredPopover } from '@gitroom/frontend/components/layout/use.anchored.popover';
import { channelFocusPath } from '@gitroom/frontend/components/launches/oauth-return';
import { Integrations } from '@gitroom/frontend/components/launches/calendar.context';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';
import { useClickOutside } from '@mantine/hooks';

/**
 * A channel that needs reconnecting stays in the picker, as upstream's does,
 * and can be picked: its post fails at its time, with the reconnect notice,
 * unless the channel is reconnected before then. The red badge says so. A
 * mouse opens the card by hovering, as the cards' hover bars do; a touch
 * screen by tapping the badge, and a tap anywhere else closes it; the
 * keyboard by focusing the chip. The link opens Channels in a new tab, so the
 * post being written is not lost.
 */
const ReconnectHint: FC<{ integration: Integrations; children: ReactNode }> = ({
  integration,
  children,
}) => {
  const t = useT();
  const { canHover, touch } = useViewport();
  const hoverCard = canHover && !touch;
  const [open, setOpen] = useState(false);
  const closing = useRef<ReturnType<typeof setTimeout>>(undefined);
  const outsideRef = useClickOutside<HTMLDivElement>(() => setOpen(false));
  const { referenceRef, floatingRef } = useAnchoredPopover<
    HTMLDivElement,
    HTMLDivElement
  >(open, 'start', { offsetPx: 8 });
  // A short grace, so the pointer can cross from the chip to the card.
  const show = () => {
    clearTimeout(closing.current);
    setOpen(true);
  };
  const hide = () => {
    clearTimeout(closing.current);
    closing.current = setTimeout(() => setOpen(false), 150);
  };
  return (
    <div
      ref={outsideRef}
      data-pq="composer-channel-reconnect"
      {...(hoverCard && { onMouseEnter: show, onMouseLeave: hide })}
      // Keyboard focus only: a tap focuses the chip on some phones, and the
      // card would then open on every pick.
      onFocus={(e) => {
        if (e.target.matches(':focus-visible')) {
          show();
        }
      }}
      // Focus moving into the card (its link) is not leaving it.
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          hide();
        }
      }}
    >
      <div ref={referenceRef} className="relative">
      {children}
      <button
        type="button"
        aria-label={t('channel_needs_reconnect', 'Needs to be reconnected')}
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          show();
        }}
        className="absolute -end-[4px] -top-[4px] z-[3] grid size-[16px] place-items-center rounded-full bg-pqDanger text-[10px] font-bold leading-none text-pqOnBrand shadow-[0_0_0_2px_var(--inner)] before:absolute before:-inset-[8px] before:content-['']"
      >
        <span aria-hidden="true">!</span>
      </button>
      </div>
      {open && (
        <div
          ref={floatingRef}
          className="z-[300] flex w-[248px] flex-col gap-[6px] rounded-[10px] bg-pqPop px-[12px] py-[10px] text-start text-[12.5px] leading-[1.45] text-pqText shadow-[var(--e3),inset_0_0_0_1px_var(--border)]"
        >
          <span className="truncate font-[600]">
            {channelNameWithHandle(integration)}
          </span>
          <span className="text-pqMuted">
            {t(
              'channel_reconnect_in_channels',
              'This channel needs to be reconnected. Reconnect it on the Channels page, or its posts will fail.'
            )}
          </span>
          <a
            href={channelFocusPath({ focus: integration.id })}
            target="_blank"
            rel="noopener noreferrer"
            className="self-start font-[600] text-pqDanger hover:underline"
          >
            {t('go_to_channels', 'Go to Channels')}
          </a>
        </div>
      )}
    </div>
  );
};

export const PicksSocialsComponent: FC<{ toolTip?: boolean }> = ({
  toolTip,
}) => {
  const exising = useExistingData();
  const t = useT();

  const {
    locked,
    addOrRemoveSelectedIntegration,
    integrations,
    selectedIntegrations,
  } = useLaunchStore(
    useShallow((state) => ({
      integrations: state.integrations,
      selectedIntegrations: state.selectedIntegrations,
      addOrRemoveSelectedIntegration: state.addOrRemoveSelectedIntegration,
      locked: state.locked,
    }))
  );

  // The composer's own gate counts the RAW list, but this row hides disabled
  // and half-connected channels. Downgrading to FREE (`channel: 0`) disables
  // every channel at once, so the account passes that gate and lands here with
  // nothing to tick and no explanation. Say what happened instead.
  const pickable = integrations.filter((f) => {
    if (exising.integration) {
      // A post being edited keeps its channels: the one opened and the
      // others it was saved with.
      return (
        f.id === exising.integration ||
        !!exising.siblings?.some((sibling) => sibling.integration === f.id)
      );
    }
    // Already selected stays on screen even if it is no longer healthy. Sets
    // and the calendar's preselection seed selectedIntegrations without any
    // health filter, so hiding the avatar left the channel selected, tabbed and
    // scheduled with no way to remove it.
    // `{ integration, settings }`, not a bare integration — the isSelected
    // check further down reads the same shape.
    if (selectedIntegrations.some((s: any) => s.integration?.id === f.id)) {
      return true;
    }
    // A channel that needs reconnecting is listed, with ReconnectHint.
    return !f.inBetweenSteps && !f.disabled;
  });

  if (!pickable.length) {
    return (
      <div className="flex flex-1 rounded-[8px] bg-pqInner px-[14px] py-[12px] text-[13px] leading-[1.5] text-pqMuted">
        {t(
          'no_pickable_channels',
          'None of your channels can be posted to right now. They are disconnected, disabled, or still finishing setup. Check Channels, or your plan, to continue.'
        )}
      </div>
    );
  }

  return (
    <div className={clsx('flex', locked && 'pointer-events-none')}>
      <div className="flex flex-1">
        <div className="innerComponent flex-1 flex">
          <div className="flex flex-wrap gap-[12px] flex-1">
            {pickable
              .map((integration) => {
                const isSelected =
                  selectedIntegrations.findIndex(
                    (p) => p.integration.id === integration.id
                  ) !== -1;
                // An unselected chip is greyed and a locked one faded, as a
                // whole. A brand mark can't be: only its avatar, tick and
                // ring are (see channelBrandMark).
                const brand = isBrandMark(integration.identifier);
                const reconnect = !!integration.refreshNeeded;
                const chip = (
                <div
                  key={integration.id}
                  className={clsx(
                    'flex gap-[8px] items-center',
                    locked && !brand && 'opacity-50'
                  )}
                  {...(toolTip &&
                    !reconnect && {
                      'data-tooltip-id': 'tooltip',
                      'data-tooltip-content': channelNameWithHandle(integration),
                    })}
                >
                  <button
                    type="button"
                    aria-pressed={isSelected}
                    aria-label={channelNameWithHandle(integration)}
                    onClick={() => {
                      if (exising.integration) {
                        return;
                      }
                      addOrRemoveSelectedIntegration(integration, {});
                    }}
                    className={clsx(
                      'relative flex cursor-pointer items-center justify-center rounded-full bg-pqSettings',
                      isSelected
                        ? brand && locked
                          ? 'ring-2 ring-pqBrand/50'
                          : 'ring-2 ring-pqBrand'
                        : !brand && 'grayscale'
                    )}
                  >
                    {isSelected && (
                      <span
                        className={clsx(
                          'absolute -start-[4px] -top-[4px] z-[2] flex h-[16px] w-[16px] items-center justify-center rounded-full bg-pqBrand text-pqOnBrand',
                          brand && locked && 'opacity-50'
                        )}
                      >
                        <svg
                          viewBox="0 0 24 24"
                          width="10"
                          height="10"
                          fill="none"
                          aria-hidden="true"
                        >
                          <path
                            d="M5 12.5l4.5 4.5L19 7.5"
                            stroke="currentColor"
                            strokeWidth="3"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </span>
                    )}
                    <ChannelAvatar
                      integration={integration}
                      size={42}
                      rounded="full"
                      badgeSize={16}
                      className="min-h-[42px] min-w-[42px]"
                      dimClassName={
                        brand
                          ? clsx(
                              !isSelected && 'grayscale',
                              locked && 'opacity-50'
                            )
                          : undefined
                      }
                    />
                  </button>
                </div>
                );
                return reconnect ? (
                  <ReconnectHint key={integration.id} integration={integration}>
                    {chip}
                  </ReconnectHint>
                ) : (
                  chip
                );
              })}
          </div>
        </div>
      </div>
    </div>
  );
};
