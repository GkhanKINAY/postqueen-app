'use client';

import { FC, ReactNode, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import { Button } from '@gitroom/react/form/button';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { MobileSheet } from '@gitroom/frontend/components/layout/mobile-sheet';
import {
  fromUtc,
  newDayjs,
} from '@gitroom/frontend/components/layout/set.timezone';
import { useCalendar } from '@gitroom/frontend/components/launches/calendar.context';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';
import { dateChangeActionForDrop } from '@gitroom/frontend/components/launches/calendar.drop';

/**
 * Touch replacement for calendar HTML5 drag-reschedule. The caller still
 * owns the PUT — this only collects a local datetime. `onConfirm` answering
 * `false` keeps the sheet open, with the time that was picked.
 */
export const MovePostSheet: FC<{
  open: boolean;
  onClose: () => void;
  current: dayjs.Dayjs | Date | string;
  onConfirm: (next: dayjs.Dayjs) => void | boolean | Promise<void | boolean>;
}> = ({ open, onClose, current, onConfirm }) => {
  const t = useT();
  const initial = useMemo(
    () => newDayjs(current).format('YYYY-MM-DDTHH:mm'),
    [current]
  );
  const [value, setValue] = useState(initial);
  const [saving, setSaving] = useState(false);

  return (
    <MobileSheet
      open={open}
      onClose={onClose}
      title={t('reschedule_post', 'Reschedule the post')}
      footer={
        <Button
          type="button"
          disabled={saving || !value}
          className="h-[44px] w-full"
          onClick={async () => {
            setSaving(true);
            try {
              if ((await onConfirm(newDayjs(value))) !== false) {
                onClose();
              }
            } finally {
              setSaving(false);
            }
          }}
        >
          {t('move', 'Move')}
        </Button>
      }
    >
      <label className="flex flex-col gap-[8px] text-[13px] text-pqMuted">
        {t('date', 'Date')}
        <input
          type="datetime-local"
          // The picker offers no time already past; `confirm` below is what
          // refuses one typed in.
          min={newDayjs().format('YYYY-MM-DDTHH:mm')}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          className="h-[44px] w-full rounded-[10px] bg-pqTableHeader px-[12px] text-[16px] text-pqText shadow-[inset_0_0_0_1px_var(--border)] outline-none focus:shadow-[inset_0_0_0_1px_var(--brand)]"
        />
      </label>
    </MobileSheet>
  );
};

type MovablePost = {
  id: string;
  publishDate: string | Date;
  state?: string;
};

/**
 * Same PUT as HTML5 drop (`/posts/${id}/date`), including `action`. Without
 * it the server defaults to `update`, which re-arms a queued post for its new
 * time but refuses a time already past, where a drop schedules.
 *
 * And, like a drop on a past hour, no time already past: `schedule` there
 * publishes at once. The sheet picks a minute, so a past minute is refused.
 */
const useReschedule = (post: MovablePost) => {
  const t = useT();
  const fetch = useFetch();
  const toaster = useToaster();
  const { changeDate, reloadCalendarView } = useCalendar();
  const [open, setOpen] = useState(false);
  const current = fromUtc(post.publishDate);
  const confirm = async (next: dayjs.Dayjs) => {
    const item = post;
    if (next.isBefore(newDayjs().startOf('minute'))) {
      toaster.show(t('date_passed', 'Date passed'), 'warning');
      return false;
    }
    changeDate(item.id, next);
    const { status } = await fetch(`/posts/${item.id}/date`, {
      method: 'PUT',
      body: JSON.stringify({
        date: next.utc().format('YYYY-MM-DDTHH:mm:ss'),
        action: dateChangeActionForDrop(item.state),
      }),
    });
    if (status < 200 || status >= 300) {
      toaster.show(
        t('post_move_failed', 'Could not move this post, please try again'),
        'warning'
      );
      reloadCalendarView();
    }
  };
  return { open, setOpen, current, confirm };
};

/**
 * Move for a pointer that cannot hover. The date sheet stays mounted beside
 * the trigger so closing an actions sheet does not unmount it mid-open.
 */
export const MovePostControl: FC<{
  post: MovablePost;
  children: (openMove: () => void) => ReactNode;
}> = ({ post, children }) => {
  const { open, setOpen, current, confirm } = useReschedule(post);
  return (
    <>
      {children(() => setOpen(true))}
      <MovePostSheet
        open={open}
        onClose={() => setOpen(false)}
        current={current}
        onConfirm={confirm}
      />
    </>
  );
};

/**
 * Icon-bar Move. Hidden when the pointer can hover — those cards drag.
 * Callers only render this for posts that are not published.
 */
export const CalendarMoveButton: FC<{
  post: MovablePost;
  className?: string;
}> = ({ post, className }) => {
  const t = useT();
  const { canHover } = useViewport();
  const { open, setOpen, current, confirm } = useReschedule(post);
  if (canHover) return null;
  return (
    <>
      <button
        type="button"
        className={className}
        onClick={() => setOpen(true)}
        aria-label={t('move', 'Move')}
      >
        {t('move', 'Move')}
      </button>
      <MovePostSheet
        open={open}
        onClose={() => setOpen(false)}
        current={current}
        onConfirm={confirm}
      />
    </>
  );
};
