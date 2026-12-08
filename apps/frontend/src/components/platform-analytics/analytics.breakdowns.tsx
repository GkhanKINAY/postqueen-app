'use client';

import { FC, useMemo, useState } from 'react';
import clsx from 'clsx';
import type { AnalyticsMetric } from '@gitroom/frontend/components/platform-analytics/analytics-metric';

// The "By channel" ring's palette. A platform sends the parts of a split in a
// fixed order (at most six), so a part keeps its colour on every metric.
const PART_COLORS = [
  'var(--brand)',
  'var(--ok)',
  'var(--ltSolid)',
  'var(--pink)',
  'var(--warn)',
  'var(--soft)',
];

type BreakdownItem = {
  metric: string;
  values: Array<{ label: string; total: number }>;
};

const BreakdownPanel: FC<{ label: string; items: BreakdownItem[] }> = ({
  label,
  items,
}) => {
  const [current, setCurrent] = useState(0);
  // Another range or channel can bring fewer metrics under the same panel
  const index = current < items.length ? current : 0;
  const item = items[index];
  const parts = item.values
    .map((part, slot) => ({ ...part, color: PART_COLORS[slot % PART_COLORS.length] }))
    .filter((part) => part.total > 0);
  const sum = parts.reduce((all, part) => all + part.total, 0);

  return (
    <section
      data-pq="analytics-breakdown"
      className="flex h-full flex-col rounded-pqMd bg-pqPop p-[16px] shadow-[inset_0_0_0_1px_var(--border)]"
    >
      <div className="mb-[14px] flex flex-wrap items-center gap-[10px]">
        <div className="min-w-0 flex-1">
          <div className="truncate font-display text-[16px] font-[600] text-pqText">
            {label}
          </div>
          {items.length === 1 && (
            <div className="truncate text-[13px] text-pqMuted">
              {item.metric}
            </div>
          )}
        </div>
        {items.length > 1 && (
          <div className="flex max-w-full flex-wrap items-center gap-[3px] rounded-pqSm bg-pqSettings p-[3px]">
            {items.map((option, position) => (
              <button
                key={option.metric}
                type="button"
                aria-pressed={position === index}
                onClick={() => setCurrent(position)}
                className={clsx(
                  'h-[28px] rounded-[8px] px-[10px] text-[12.5px] transition-colors',
                  position === index
                    ? 'bg-pqInner font-[600] text-pqText shadow-[inset_0_0_0_1px_var(--border)]'
                    : 'font-[500] text-pqMuted hover:text-pqText'
                )}
              >
                {option.metric}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="flex h-[10px] gap-[2px] overflow-hidden rounded-full bg-pqSettings">
        {parts.map((part) => (
          <div
            key={part.label}
            className="h-full"
            style={{ flexGrow: part.total, flexBasis: 0, background: part.color }}
          />
        ))}
      </div>
      <div className="mt-[14px] flex flex-col gap-[10px]">
        {parts.map((part) => (
          <div
            key={part.label}
            className="flex items-center gap-[8px] text-[13px]"
          >
            <span
              className="size-[8px] shrink-0 rounded-full"
              style={{ background: part.color }}
            />
            <span className="min-w-0 flex-1 truncate text-pqText">
              {part.label}
            </span>
            <span className="shrink-0 tabular-nums text-pqText">
              {new Intl.NumberFormat().format(part.total)}
            </span>
            <span className="w-[44px] shrink-0 text-end tabular-nums text-pqMuted">
              {Math.round((part.total / sum) * 100)}%
            </span>
          </div>
        ))}
      </div>
    </section>
  );
};

/**
 * The splits of the metrics, one panel per dimension (content type,
 * audience, reaction...), with a switch between the metrics it splits.
 */
export const AnalyticsBreakdowns: FC<{
  metrics: AnalyticsMetric[];
  className?: string;
}> = ({ metrics, className }) => {
  const panels = useMemo(() => {
    const byDimension = new Map<string, BreakdownItem[]>();
    for (const metric of metrics) {
      for (const breakdown of metric.breakdowns || []) {
        const values = (breakdown.values || []).map((part) => ({
          label: part.label,
          total: Number(part.total) || 0,
        }));
        if (!values.some((part) => part.total > 0)) {
          continue;
        }
        byDimension.set(breakdown.label, [
          ...(byDimension.get(breakdown.label) || []),
          { metric: metric.label, values },
        ]);
      }
    }
    return [...byDimension.entries()];
  }, [metrics]);

  if (!panels.length) {
    return null;
  }

  return (
    <div
      className={clsx(
        'grid grid-cols-1 gap-[13px]',
        panels.length > 1 && 'lg:grid-cols-2',
        className
      )}
    >
      {panels.map(([label, items]) => (
        <BreakdownPanel key={label} label={label} items={items} />
      ))}
    </div>
  );
};
