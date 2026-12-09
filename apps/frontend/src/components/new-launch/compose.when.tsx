'use client';

import { FC } from 'react';
import clsx from 'clsx';
import dayjs from 'dayjs';
import { DatePicker } from '@gitroom/frontend/components/launches/helpers/date.picker';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';

export const ComposeWhen: FC<{
  date: dayjs.Dayjs;
  onChange: (date: dayjs.Dayjs) => void;
  /** Whose time this is, when the channels of a post each have their own. */
  label?: string;
}> = ({ date, onChange, label }) => {
  const { touch } = useViewport();
  return (
    <div
      data-pq="composer-when"
      className={clsx(
        'min-w-0',
        // The label sits above the picker: beside it, it took the width the
        // footer's other controls needed, and they were drawn over it. A
        // grid, so the picker keeps its height (it grows as a flex item).
        label ? 'grid gap-[4px]' : 'flex items-center',
        touch && 'w-full'
      )}
    >
      {!!label && (
        // As wide as the picker under it and no wider (w-0 keeps the label
        // out of the width the column takes from its content).
        <span className="w-0 min-w-full truncate text-[12.5px] text-pqMuted">
          {label}
        </span>
      )}
      <DatePicker
        date={date}
        onChange={onChange}
        className={clsx(
          '!ml-0 text-[15px] font-[600] text-pqText',
          touch && 'w-full'
        )}
      />
    </div>
  );
};
