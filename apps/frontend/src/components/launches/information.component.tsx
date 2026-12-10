'use client';

import React, { FC, Fragment, useCallback, useMemo, useState } from 'react';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';
import { useShallow } from 'zustand/react/shallow';
import clsx from 'clsx';
import SafeImage from '@gitroom/react/helpers/safe.image';
import {
  isBrandMark,
  PlatformMark,
} from '@gitroom/frontend/components/new-launch/channel.avatar';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { channelListSubtitle } from '@gitroom/frontend/components/channels/channel-handle';
import { hasLinks } from '@gitroom/helpers/utils/strip.links';
import { countLength } from '@gitroom/helpers/utils/count.length';

const Valid: FC = () => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
    >
      <path
        d="M6 7.33333L8 9.33333L14.6667 2.66667M10.6667 2H5.2C4.0799 2 3.51984 2 3.09202 2.21799C2.71569 2.40973 2.40973 2.71569 2.21799 3.09202C2 3.51984 2 4.07989 2 5.2V10.8C2 11.9201 2 12.4802 2.21799 12.908C2.40973 13.2843 2.71569 13.5903 3.09202 13.782C3.51984 14 4.07989 14 5.2 14H10.8C11.9201 14 12.4802 14 12.908 13.782C13.2843 13.5903 13.5903 13.2843 13.782 12.908C14 12.4802 14 11.9201 14 10.8V8"
        stroke="#00EB75"
        strokeWidth="1.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};

const Invalid: FC = () => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
    >
      <g clipPath="url(#clip0_2482_97670)">
        <path
          d="M8.00049 6.00015V8.66682M8.00049 11.3335H8.00715M7.07737 2.59464L1.59411 12.0657C1.28997 12.591 1.1379 12.8537 1.16038 13.0693C1.17998 13.2573 1.2785 13.4282 1.4314 13.5394C1.60671 13.6668 1.91022 13.6668 2.51723 13.6668H13.4837C14.0908 13.6668 14.3943 13.6668 14.5696 13.5394C14.7225 13.4282 14.821 13.2573 14.8406 13.0693C14.8631 12.8537 14.711 12.591 14.4069 12.0657L8.92361 2.59463C8.62056 2.07119 8.46904 1.80947 8.27135 1.72157C8.09892 1.64489 7.90206 1.64489 7.72962 1.72157C7.53193 1.80947 7.38041 2.07119 7.07737 2.59464Z"
          stroke="white"
          strokeWidth="1.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
      <defs>
        <clipPath id="clip0_2482_97670">
          <rect width="16" height="16" fill="white" />
        </clipPath>
      </defs>
    </svg>
  );
};
export const InformationComponent: FC<{
  chars: Record<string, number>;
  totalChars: number;
  totalAllowedChars: number;
  isPicture: boolean;
  text?: string;
  /**
   * Post body must have text or media. An open comment field is the same:
   * empty is invalid (fill it or delete it). Collapsed "Add comment" is not
   * this counter.
   */
  requireContent?: boolean;
  variant?: 'post' | 'comment';
}> = ({
  totalChars,
  totalAllowedChars,
  chars,
  isPicture,
  text,
  requireContent = true,
  variant = 'post',
}) => {
  const t = useT();
  // `detailsOpen` pins the panel (click, for touch / keyboard); `hovered` is the
  // design's `charPanel` flag, which is the only thing that opens it there.
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const {
    isGlobal,
    selectedIntegrations,
    internal,
    currentIntegration,
    stripLinks,
  } = useLaunchStore(
    useShallow((state) => ({
      isGlobal: state.current === 'global',
      selectedIntegrations: state.selectedIntegrations,
      internal: state.internal,
      currentIntegration: state.integrations.find(
        (p) => p.id === state.current
      ),
      stripLinks: state.stripLinks,
    }))
  );

  const stripLinkNames = useMemo(() => {
    if (!hasLinks(text)) {
      return [] as string[];
    }

    // the post settings of a channel can keep its links, like an X article
    if (!isGlobal) {
      return currentIntegration &&
        (stripLinks[currentIntegration.id] ?? currentIntegration.stripLinks)
        ? [currentIntegration.name]
        : [];
    }

    return selectedIntegrations
      .filter((p) => stripLinks[p.integration.id] ?? p.integration.stripLinks)
      .map((p) => p.integration.name);
  }, [text, isGlobal, currentIntegration, selectedIntegrations, stripLinks]);

  const showStripLinkWarning = stripLinkNames.length > 0;

  // Channels that cannot publish this comment at all. `variant` is what makes
  // this cheap: the comment's own counter knows it is a comment, so there is no
  // need to count parts. In global mode the comment goes to every selected
  // channel, and the ones without a `comment()` implementation drop it - the
  // post workflow marks those rows ERROR, but by then the post is out and the
  // user never asked for that.
  //
  // Warned rather than blocked: the same comment is going to the channels that
  // *can* take it, and cutting them off because one channel cannot is the
  // opposite of what this panel is for.
  const cannotCommentNames = useMemo(() => {
    if (variant !== 'comment') {
      return [] as string[];
    }

    if (!isGlobal) {
      return currentIntegration && currentIntegration.canComment === false
        ? [currentIntegration.name]
        : [];
    }

    return selectedIntegrations
      .filter((p) => p.integration.canComment === false)
      .map((p) => p.integration.name);
  }, [variant, isGlobal, currentIntegration, selectedIntegrations]);

  const showCannotCommentWarning = cannotCommentNames.length > 0;

  const countFor = useCallback(
    (identifier?: string) => countLength(identifier || '', text || ''),
    [text]
  );

  const currentChars = countFor(currentIntegration?.identifier);

  const isInternal = useMemo(() => {
    if (!isGlobal) {
      return [];
    }
    return selectedIntegrations.map((p) => {
      const findIt = internal.find(
        (a) => a.integration.id === p.integration.id
      );

      return !!findIt;
    });
  }, [isGlobal, internal, selectedIntegrations]);

  const status: 'idle' | 'valid' | 'invalid' = useMemo(() => {
    if (showStripLinkWarning || showCannotCommentWarning) {
      return 'invalid';
    }

    if (requireContent && !isPicture && !totalChars) {
      return 'invalid';
    }

    // An unused comment is optional. Don't paint the green check at 0/N.
    if (variant === 'comment' && !isPicture && !totalChars) {
      return 'idle';
    }

    if (currentChars > totalAllowedChars && !isGlobal) {
      return 'invalid';
    }

    if (currentChars <= totalAllowedChars && !isGlobal) {
      return 'valid';
    }

    if (
      selectedIntegrations.some((p, index) => {
        if (isInternal[index]) {
          return false;
        }

        return (
          countFor(p.integration.identifier) >
          (chars?.[p.integration.id] || 0)
        );
      })
    ) {
      return 'invalid';
    }

    return 'valid';
  }, [
    totalAllowedChars,
    totalChars,
    currentChars,
    countFor,
    isInternal,
    isPicture,
    requireContent,
    variant,
    chars,
    showStripLinkWarning,
    showCannotCommentWarning,
    // Read above, and listed here on purpose. Today they are covered by
    // accident: `isInternal` depends on both and returns a fresh array every
    // time, so it re-triggers this. The first person to memoize that empty
    // array — an obvious-looking optimisation — would otherwise leave the
    // validity pill a tab behind, with nothing to point at.
    isGlobal,
    selectedIntegrations,
  ]);
  const isValid = status === 'valid';

  const globalDisplayLimit = useMemo(() => {
    if (!isGlobal || !selectedIntegrations.length) {
      return null;
    }

    // Get all limits from non-internal integrations, sorted ascending
    const limits = selectedIntegrations
      .map((p, index) => ({
        limit: chars?.[p.integration.id] || 0,
        count: countFor(p.integration.identifier),
        isInternal: isInternal[index],
      }))
      .filter((item) => !item.isInternal && item.limit > 0)
      .sort((a, b) => a.limit - b.limit);

    if (!limits.length) {
      return null;
    }

    // Find the smallest limit that hasn't been exceeded yet
    // If all are exceeded, show the smallest one
    const validLimit = limits.find((item) => item.count <= item.limit);
    return validLimit ?? limits[0];
  }, [isGlobal, selectedIntegrations, chars, isInternal, countFor]);

  const hasDetails =
    (isGlobal && selectedIntegrations.length > 0) || status === 'invalid';
  /**
   * Design `charPanelDisplay`: `charPanel && ((isGlobalTab && sel.length) || !charValid)`.
   * It is hover-gated, with no bypass for the invalid case — an empty editor is
   * invalid by definition, so keying visibility off `!isValid` pinned this panel
   * open the moment the composer was opened and again on every channel select.
   * The click toggle stays on top of hover so the panel is still reachable
   * without a pointer.
   */
  const showDetails = hasDetails && (hovered || detailsOpen);

  return (
    <div
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      className={clsx(
        'relative flex h-[30px] items-center justify-center gap-[4px] rounded-[6px] px-[6px]',
        status === 'valid' && 'border border-newColColor',
        status === 'invalid' && 'bg-pqWarn',
        status === 'idle' && 'text-pqMuted'
      )}
    >
      {status === 'valid' ? <Valid /> : status === 'invalid' ? <Invalid /> : null}

      {!isGlobal && (
        <div
          className={clsx(
            'flex items-center justify-center text-[10px] font-[600]',
            status === 'invalid' && 'text-pqOnBrand'
          )}
        >
          {currentChars}/{totalAllowedChars}
        </div>
      )}
      {isGlobal && globalDisplayLimit !== null && (
        <div
          className={clsx(
            'flex items-center justify-center text-[10px] font-[600]',
            status === 'invalid' && 'text-pqOnBrand'
          )}
        >
          {globalDisplayLimit.count}/{globalDisplayLimit.limit}
        </div>
      )}
      {hasDetails && (
        <button
          type="button"
          // Reports what is actually on screen. Keyboard users never set
          // `hovered`, so for them this is exactly `detailsOpen`; for a pointer
          // user it avoids announcing "collapsed" over a visibly open panel.
          aria-expanded={showDetails}
          aria-label={t('validation_details', 'Validation details')}
          onClick={() => setDetailsOpen((o) => !o)}
          className={clsx(
            'grid place-items-center rounded-[4px] p-[1px]',
            status === 'invalid' && 'text-pqOnBrand'
          )}
        >
          <svg
            className={clsx(showDetails && 'rotate-180')}
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 16 16"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M5.4563 6L10.5437 6C10.9494 6 11.1526 6.56798 10.8657 6.90016L8.32201 9.84556C8.14417 10.0515 7.85583 10.0515 7.67799 9.84556L5.13429 6.90016C4.84741 6.56798 5.05059 6 5.4563 6Z"
              fill="currentColor"
            />
          </svg>
        </button>
      )}
      {showDetails && (
        <div
          className={clsx(
            // Nothing in here is clickable, but it is z-[300] and sits directly
            // over the editor: without this it swallows clicks aimed at the text
            // area, and the 5px gap between it and the pill lets a slow pointer
            // trip the wrapper's mouseleave on the way up.
            'pointer-events-none absolute bottom-[100%] end-0 z-[300] mb-[5px] flex flex-col rounded-[12px] bg-newBgColorInner p-[12px]',
            isValid ? 'border border-newColColor' : 'border border-pqWarn'
          )}
        >
          {requireContent && !isPicture && !totalChars && (
            <div
              className={clsx(
                'whitespace-nowrap text-sm text-pqWarn',
                isGlobal && selectedIntegrations.length && 'mb-[12px]'
              )}
            >
              {variant === 'comment'
                ? t(
                    'your_comment_should_have_at_least_one_character_or_one_image',
                    'Your comment should have at least one character or one image.'
                  )
                : t(
                    'your_post_should_have_at_least_one_character_or_one_image',
                    'Your post should have at least one character or one image.'
                  )}
            </div>
          )}
          {isGlobal && (
            <div className="grid grid-cols-[auto_auto_auto] items-center gap-[8px] text-[14px] font-[500]">
              {selectedIntegrations.map((p, index) => (
                <Fragment key={p.integration.id}>
                  <div>
                    {isBrandMark(p.integration.identifier) ? (
                      <PlatformMark
                        identifier={p.integration.identifier}
                        size={16}
                      />
                    ) : (
                      <SafeImage
                        src={`/icons/platforms/${p.integration.identifier}.png`}
                        alt={p.integration.name}
                        className="h-[16px] w-[16px] min-h-[16px] min-w-[16px] rounded-[4px]"
                        width={16}
                        height={16}
                      />
                    )}
                  </div>
                  <div
                    className={clsx(
                      'whitespace-nowrap',
                      isInternal?.[index]
                        ? ''
                        : countFor(p.integration.identifier) >
                          (chars?.[p.integration.id] || 0)
                        ? 'text-pqWarn'
                        : ''
                    )}
                  >
                    {p.integration.name} (
                    {channelListSubtitle(p.integration)}):
                  </div>
                  <div
                    className={clsx(
                      'whitespace-nowrap',
                      isInternal?.[index]
                        ? ''
                        : countFor(p.integration.identifier) >
                          (chars?.[p.integration.id] || 0)
                        ? 'text-pqWarn'
                        : ''
                    )}
                  >
                    {isInternal?.[index]
                      ? t('internal_edit', 'Internal Edit')
                      : `${countFor(p.integration.identifier)}/${
                          chars?.[p.integration.id] || 0
                        }`}
                  </div>
                </Fragment>
              ))}
            </div>
          )}
          {showStripLinkWarning && (
            <div
              className={clsx(
                'whitespace-nowrap text-sm text-pqWarn',
                ((isGlobal && selectedIntegrations.length) ||
                  (requireContent && !isPicture && !totalChars)) &&
                  'mt-[12px]'
              )}
            >
              {t('links_will_be_removed_from', 'Links will be removed from')}:{' '}
              {stripLinkNames.join(', ')}
            </div>
          )}
          {showCannotCommentWarning && (
            <div
              className={clsx(
                'text-sm text-pqWarn text-balance',
                ((isGlobal && selectedIntegrations.length) ||
                  showStripLinkWarning ||
                  (requireContent && !isPicture && !totalChars)) &&
                  'mt-[12px]'
              )}
            >
              {t(
                'comments_cannot_be_published_on',
                'Comments cannot be published on'
              )}
              : {cannotCommentNames.join(', ')}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
