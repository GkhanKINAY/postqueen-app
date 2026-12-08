'use client';

import { FC } from 'react';
import Link from 'next/link';
import clsx from 'clsx';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import {
  useAutomations,
  useAutomationTypes,
} from '@gitroom/frontend/components/automations/use.automations';

/**
 * Channels → Automations for a channel whose platform has comment
 * automations (Facebook, Instagram). The way into /automations: there is no
 * rail item for it. Renders nothing while comment automations are off, since
 * no platform type is loaded then.
 */
export const ChannelCommentAutomations: FC<{
  integration: any;
  reconnect: () => void;
}> = ({ integration, reconnect }) => {
  const t = useT();
  const { data: types } = useAutomationTypes();
  const { data: automations, isLoading, error } = useAutomations();

  const type = (types || []).find(
    (p) => p.identifier === integration.identifier,
  );
  if (!type) {
    return null;
  }

  // live ones that can answer this channel's comments: its own, and the
  // ones picked on posts
  const live = (automations || []).filter(
    (automation) =>
      automation.platform === integration.identifier &&
      automation.activated &&
      (!automation.channels.length ||
        automation.channels.includes(integration.id)),
  ).length;

  // connected before comment automations, or a permission was declined; a
  // disabled channel sends nothing anyway
  const missing =
    !integration.disabled &&
    type.actions.some(
      (action) => !(integration.automations || []).includes(action.type),
    );

  return (
    <div
      data-channel-comment-automations="1"
      className="flex flex-col gap-[8px]"
    >
      <div className="px-[2px] text-[10.5px] font-[600] uppercase tracking-[0.07em] text-pqSoft">
        {t('automations', 'Automations')}
      </div>
      <div className="flex flex-col gap-[9px] rounded-pqMd bg-pqPop px-[15px] py-[14px] shadow-[inset_0_0_0_1px_var(--border)]">
        <div className="flex items-center gap-[11px]">
          <span className="grid size-[30px] shrink-0 place-items-center rounded-[9px] bg-pqSettings text-pqMuted">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
              <path
                d="M20 11.5a7.5 7.5 0 0 1-11 6.6L4 19.5l1.4-4.6A7.5 7.5 0 1 1 20 11.5ZM9 10.5h6M9 13.5h4"
                stroke="currentColor"
                strokeWidth="1.7"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </span>
          <span className="min-w-0 flex-1 truncate text-[13.5px] font-[600] text-pqText">
            {t('comment_automations', 'Comment automations')}
          </span>
          {error ? null : isLoading ? (
            <Skeleton className="h-[20px] w-[52px] shrink-0 rounded-full" />
          ) : (
            <span
              className={clsx(
                'grid h-[20px] shrink-0 place-items-center rounded-full px-[8px] text-[11px] font-[600]',
                live ? 'bg-pqOkSoft text-pqOk' : 'bg-pqSettings text-pqMuted',
              )}
            >
              {live
                ? t('comment_automations_live_count', '{{count}} live', {
                    count: live,
                  })
                : t('off', 'Off')}
            </span>
          )}
        </div>
        <div className="text-[12.5px] leading-[1.55] text-pqMuted">
          {missing
            ? t(
                'comment_automation_channel_reconnect',
                'Reconnect this channel to allow replies and private messages to the people who comment.',
              )
            : t(
                'comment_automation_channel_description',
                'Reply to comments and send a private message to the people who comment on this channel.',
              )}
        </div>
        <div className="flex flex-wrap gap-[8px]">
          {missing && (
            <button
              type="button"
              onClick={reconnect}
              className="h-[30px] rounded-pqSm bg-pqBrand px-[12px] text-[12.5px] font-[600] text-pqOnBrand hover:bg-pqBrandHover"
            >
              {t('reconnect', 'Reconnect')}
            </button>
          )}
          <Link
            href={`/automations?platform=${encodeURIComponent(
              integration.identifier,
            )}`}
            className={clsx(
              'grid h-[30px] place-items-center rounded-pqSm px-[12px] text-[12.5px] font-[600]',
              missing
                ? 'bg-pqBtnSimple text-pqText hover:bg-pqHover'
                : 'bg-pqBrand text-pqOnBrand hover:bg-pqBrandHover',
            )}
          >
            {t('comment_automations_open', 'Open comment automations')}
          </Link>
        </div>
      </div>
    </div>
  );
};
