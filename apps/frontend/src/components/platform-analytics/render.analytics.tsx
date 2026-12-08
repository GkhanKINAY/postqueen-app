import { FC, ReactNode, useCallback, useMemo, useState } from 'react';
import useSWR from 'swr';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { ChartSocial } from '@gitroom/frontend/components/analytics/chart-social';
import { AnalyticsCardsGhost } from '@gitroom/frontend/components/layout/loading';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useOpenReconnectInChannels } from '@gitroom/frontend/components/launches/use.open.reconnect';
import clsx from 'clsx';
import {
  analyticsHasActivity,
  analyticsResponseIsFailure,
  analyticsResponseNeedsRefresh,
} from './analytics-activity';
import {
  AnalyticsMetric,
  formatMetricValue,
  isDailySeries,
  metricChange,
  metricValue,
} from './analytics-metric';
import { AnalyticsBreakdowns } from './analytics.breakdowns';

// Headline tiles: two rows of four on a wide screen. The rest go to the
// "More metrics" list, daily series first so the tiles can drive the chart.
const MAX_TILES = 8;

// The change against the previous period, when the platform loaded it.
export const AnalyticsChange: FC<{ metric: AnalyticsMetric }> = ({
  metric,
}) => {
  const t = useT();
  const change = metricChange(metric);
  if (!change) {
    return null;
  }

  const amount =
    change.kind === 'points'
      ? t('analytics_change_points', '{{value}} pp', {
          value: new Intl.NumberFormat(undefined, {
            maximumFractionDigits: 1,
          }).format(change.amount),
        })
      : new Intl.NumberFormat(undefined, {
          style: 'percent',
          maximumFractionDigits: 1,
        }).format(Math.min(change.amount, 999) / 100);
  const previous = formatMetricValue(change.previous, metric);
  const label =
    change.direction === 'up'
      ? t(
          'analytics_change_up',
          'Up {{value}} on the previous period ({{previous}})',
          { value: amount, previous }
        )
      : t(
          'analytics_change_down',
          'Down {{value}} on the previous period ({{previous}})',
          { value: amount, previous }
        );

  return (
    <span
      title={label}
      aria-label={label}
      className={clsx(
        'inline-flex h-[23px] shrink-0 items-center gap-[4px] rounded-full pe-[9px] ps-[7px] text-[12.5px] font-[600] tabular-nums',
        // Green when it moved the good way: down, for a metric such as
        // subscribers lost
        (change.direction === 'up') !== !!metric.lowerIsBetter
          ? 'bg-pqOkSoft text-pqOk'
          : 'bg-pqWarnSoft text-pqWarn'
      )}
    >
      <svg
        viewBox="0 0 12 12"
        width="10"
        height="10"
        fill="none"
        aria-hidden="true"
        className={clsx(change.direction === 'down' && 'rotate-180')}
      >
        <path d="M6 2.5L10 7.5H2L6 2.5Z" fill="currentColor" />
      </svg>
      {amount}
    </span>
  );
};

const AnalyticsCard: FC<{
  item: AnalyticsMetric;
  total: string;
  index: number;
  active?: boolean;
  onSelect?: () => void;
}> = ({ item, total, index, active, onSelect }) => {
  const t = useT();
  const colorVariants = ['purple', 'green', 'amber'] as const;
  const color = colorVariants[index % colorVariants.length];
  const series = isDailySeries(item);
  const inner = (
    <>
      <div className="flex min-h-[38px] items-center gap-[9px] px-[17px] pt-[15px]">
        <span
          title={item.label}
          className="min-w-0 flex-1 truncate text-[12px] font-[600] uppercase tracking-[0.06em] text-pqSoft"
        >
          {item.label}
        </span>
        <AnalyticsChange metric={item} />
      </div>
      <div className="px-[17px] pt-[10px]">
        <div className="text-[28px] font-[600] leading-[1.1] tracking-tight text-pqText tabular-nums">
          {total}
        </div>
      </div>
      {series ? (
        <div className="px-[12px] pb-[12px] pt-[8px]">
          <div className="relative h-[48px]">
            <ChartSocial
              data={item.data.map((point) => ({
                date: point.date,
                total: Number(point.total),
              }))}
              color={color === 'amber' ? 'blue' : color}
              variant="spark"
              label={item.label}
              key={`chart-${index}`}
            />
          </div>
        </div>
      ) : (
        // A period total or a level has no line to draw: say which it is
        <div className="px-[17px] pb-[15px] pt-[6px] text-[12px] text-pqMuted">
          {item.aggregation === 'latest'
            ? t('analytics_latest_value', 'Latest value')
            : t('analytics_period_total', 'Total for the period')}
        </div>
      )}
    </>
  );

  if (onSelect) {
    return (
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={!!active}
        className={clsx(
          'flex flex-col overflow-hidden rounded-pqMd bg-pqPop text-start shadow-[inset_0_0_0_1px_var(--border)] transition-[box-shadow]',
          active
            ? 'shadow-[inset_0_0_0_1px_var(--brand),var(--e2)]'
            : 'hover:shadow-[inset_0_0_0_1px_var(--brand),var(--e2)]',
        )}
      >
        {inner}
      </button>
    );
  }

  return (
    <div className="flex flex-col overflow-hidden rounded-pqMd bg-pqPop shadow-[inset_0_0_0_1px_var(--border)]">
      {inner}
    </div>
  );
};

// The metrics past the tiles, one line each
const MoreMetrics: FC<{
  rows: AnalyticsMetric[];
  totals: Map<string, string>;
  selected?: string;
  onSelect: (label: string) => void;
}> = ({ rows, totals, selected, onSelect }) => {
  const t = useT();
  if (!rows.length) {
    return null;
  }

  return (
    <section
      data-pq="analytics-more-metrics"
      className="rounded-pqMd bg-pqPop p-[16px] shadow-[inset_0_0_0_1px_var(--border)]"
    >
      <div className="mb-[8px] font-display text-[16px] font-[600] text-pqText">
        {t('analytics_more_metrics', 'More metrics')}
      </div>
      <div className="grid grid-cols-1 gap-x-[24px] sm:grid-cols-2 lg:grid-cols-3">
        {rows.map((row) => {
          const content = (
            <>
              <span className="min-w-0 flex-1 truncate text-pqMuted">
                {row.label}
              </span>
              <AnalyticsChange metric={row} />
              <span className="shrink-0 font-[600] tabular-nums text-pqText">
                {totals.get(row.label)}
              </span>
            </>
          );
          const className =
            'flex min-h-[40px] items-center gap-[10px] border-b border-pqLine px-[6px] text-[13.5px] text-start';
          return isDailySeries(row) ? (
            <button
              key={row.label}
              type="button"
              aria-pressed={selected === row.label}
              onClick={() => onSelect(row.label)}
              className={clsx(
                className,
                'rounded-[6px] transition-colors hover:bg-pqHover',
                selected === row.label && 'bg-pqHover'
              )}
            >
              {content}
            </button>
          ) : (
            <div key={row.label} className={className}>
              {content}
            </div>
          );
        })}
      </div>
    </section>
  );
};

const AnalyticsChartBoard: FC<{
  rows: AnalyticsMetric[];
  hint?: string;
}> = ({ rows, hint }) => {
  const t = useT();
  const [selected, setSelected] = useState<string>();

  // Daily series first, they can drive the chart
  const ordered = useMemo(
    () => [
      ...rows.filter((row) => isDailySeries(row)),
      ...rows.filter((row) => !isDailySeries(row)),
    ],
    [rows],
  );
  const totals = useMemo(
    () =>
      new Map(
        ordered.map((row) => [
          row.label,
          formatMetricValue(metricValue(row), row),
        ]),
      ),
    [ordered],
  );
  const tiles = ordered.slice(0, MAX_TILES);
  const rest = ordered.slice(MAX_TILES);
  const chartIndex = Math.max(
    0,
    ordered.findIndex((row) => row.label === selected && isDailySeries(row)),
  );
  const item = isDailySeries(ordered[chartIndex] || ({} as AnalyticsMetric))
    ? ordered[chartIndex]
    : undefined;
  const colorVariants = ['purple', 'green', 'amber'] as const;
  const color = colorVariants[chartIndex % colorVariants.length];

  if (!ordered.length) {
    return null;
  }

  return (
    <div className="flex flex-col gap-[13px]">
      <div
        className={clsx(
          // One column on a phone, as the design's 300px tile minimum gives
          // there, so a label keeps room next to its change
          'grid grid-cols-1 gap-[10px] sm:grid-cols-2',
          tiles.length >= 4
            ? 'lg:grid-cols-4'
            : tiles.length > 2
              ? 'lg:grid-cols-3'
              : 'lg:grid-cols-2',
        )}
      >
        {tiles.map((row, index) => (
          <AnalyticsCard
            key={row.label}
            item={row}
            total={totals.get(row.label) || ''}
            index={index}
            active={!!item && row.label === item.label}
            onSelect={
              isDailySeries(row) ? () => setSelected(row.label) : undefined
            }
          />
        ))}
      </div>
      {item && (
        <div className="overflow-hidden rounded-pqMd bg-pqPop shadow-[inset_0_0_0_1px_var(--border)]">
          <div className="flex items-center gap-[9px] px-[17px] pt-[15px] pb-[2px]">
            <span className="min-w-0 flex-1 truncate text-[12px] font-[600] uppercase tracking-[0.06em] text-pqSoft">
              {/* An average already names a daily figure ("Average Daily
                  Reach"), and a level is not a figure per day. */}
              {item.data.length > 2 &&
              !item.average &&
              item.aggregation !== 'latest'
                ? `${t('daily', 'Daily')} ${item.label.toLowerCase()}`
                : item.label}
            </span>
          </div>
          {item.hint || hint ? (
            <div className="px-[17px] pb-[2px] text-[12px] text-pqMuted">
              {item.hint || hint}
            </div>
          ) : null}
          <div className="px-[12px] pb-[16px] pt-[8px]">
            <div className="relative h-[260px]">
              <ChartSocial
                data={item.data.map((point) => ({
                  date: point.date,
                  total: Number(point.total),
                }))}
                color={color === 'amber' ? 'blue' : color}
                variant="hero"
                label={item.label}
                key={`hero-${item.label}`}
              />
            </div>
          </div>
        </div>
      )}
      <AnalyticsBreakdowns metrics={ordered} />
      <MoreMetrics
        rows={rest}
        totals={totals}
        selected={item?.label}
        onSelect={setSelected}
      />
    </div>
  );
};

const AnalyticsPaneMessage: FC<{
  icon: ReactNode;
  iconClassName: string;
  children: ReactNode;
}> = ({ icon, iconClassName, children }) => (
  <div className="col-span-full flex flex-col items-center justify-center rounded-pqMd bg-pqPop px-[24px] py-[48px] shadow-[inset_0_0_0_1px_var(--border)]">
    <div
      className={clsx(
        'mb-[16px] flex h-[48px] w-[48px] items-center justify-center rounded-full',
        iconClassName,
      )}
    >
      {icon}
    </div>
    {children}
  </div>
);

const RefreshChannelState: FC<{ onRefresh: () => void }> = ({ onRefresh }) => {
  const t = useT();

  return (
    <AnalyticsPaneMessage
      iconClassName="bg-pqBrandSoft"
      icon={
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="text-pqBrand"
        >
          <path d="M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
          <path d="M12 8v4l2 2" />
        </svg>
      }
    >
      <p className="mb-[12px] text-center text-[15px] text-pqText">
        {t(
          'channel_disconnected_click_to_reconnect',
          'Channel disconnected, click to reconnect.',
        )}
      </p>
      <button
        type="button"
        onClick={onRefresh}
        className="inline-flex items-center gap-[6px] rounded-[8px] bg-pqBrand px-[16px] py-[8px] text-[14px] font-medium text-pqOnBrand transition-colors hover:bg-pqBrandHover"
      >
        {t('reconnect_channel', 'Reconnect channel')}
      </button>
    </AnalyticsPaneMessage>
  );
};

const NoPeriodDataState: FC = () => {
  const t = useT();

  return (
    <AnalyticsPaneMessage
      iconClassName="bg-pqSettings"
      icon={
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="text-pqMuted"
        >
          <path d="M4 19V9M10 19V5M16 19v-7M22 19H2" />
        </svg>
      }
    >
      <p className="text-center text-[15px] text-pqText">
        {t('no_data_in_this_period', 'No data in this period')}
      </p>
    </AnalyticsPaneMessage>
  );
};

// A manual-only channel shows only what its last Refresh stored, so an empty
// pane says where to get numbers rather than that the period was quiet.
const ManualRefreshState: FC = () => {
  const t = useT();
  return (
    <AnalyticsPaneMessage
      iconClassName="bg-pqSettings"
      icon={
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="text-pqMuted"
        >
          <path d="M4 19V9M10 19V5M16 19v-7M22 19H2" />
        </svg>
      }
    >
      <p className="text-center text-[15px] text-pqText">
        {t(
          'analytics_manual_refresh_empty',
          'No numbers for this channel yet. Choose Refresh below to read the latest.',
        )}
      </p>
    </AnalyticsPaneMessage>
  );
};

const AnalyticsLoadFailedState: FC<{ onRetry: () => void }> = ({
  onRetry,
}) => {
  const t = useT();
  return (
    <AnalyticsPaneMessage
      iconClassName="bg-pqWarnSoft"
      icon={
        <svg
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          className="text-pqWarn"
        >
          <path d="M12 8v5M12 17h.01" />
          <circle cx="12" cy="12" r="9" />
        </svg>
      }
    >
      <p className="mb-[12px] text-center text-[15px] text-pqText">
        {t('analytics_load_failed', 'Could not load analytics')}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="rounded-[8px] bg-pqSettings px-[16px] py-[8px] text-[14px] font-medium text-pqText transition-colors hover:bg-pqHover"
      >
        {t('try_again', 'Try again')}
      </button>
    </AnalyticsPaneMessage>
  );
};

type AnalyticsIntegration = {
  id: string;
  identifier: string;
  internalId?: string;
  refreshNeeded?: boolean;
  analyticsManualOnly?: boolean;
};

export const RenderAnalytics: FC<{
  integration: AnalyticsIntegration;
  date: number;
}> = (props) => {
  const { integration, date } = props;
  const t = useT();
  const fetch = useFetch();

  const load = useCallback(async () => {
    const response = await fetch(
      `/analytics/${integration.id}?date=${date}`,
    );
    const body = await response.json();
    if (analyticsResponseIsFailure(response.ok, body)) {
      throw new Error('Could not load analytics');
    }
    return body;
  }, [fetch, integration.id, date]);

  // `isLoading` and not a flag set inside the fetcher: that flag flipped false
  // before the unawaited `.json()` had parsed, and it flipped true again on
  // every revalidation, so the whole grid was replaced by a ghost each refetch.
  const { data, isLoading, error, mutate } = useSWR(
    `/analytics-${integration?.id}-${date}`,
    load,
    {
      refreshInterval: 0,
      refreshWhenHidden: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
      refreshWhenOffline: false,
      revalidateOnMount: true,
      // Deliberately NOT `keepPreviousData`. It is the right trade when a key
      // varies by presentation — a page number, a range — but this key carries
      // `integration.id`, the entity itself. With laggy data on, clicking a
      // channel painted the previous channel's cards under the new channel's
      // name and @handle (the header two components up reads
      // `currentIntegration`, which switches immediately). Wrong numbers under
      // the right name is worse than a ghost.
    },
  );

  // A reconnect starts on Channels, as everywhere off that page.
  const openReconnectInChannels = useOpenReconnectInChannels();

  // One narrowing for the whole component. `customFetch` resolves a 4xx too, so
  // `data` can be `{ message, statusCode }` — `.map` on that is a render crash,
  // and guarding only the memo left the JSX below to do it anyway.
  // `integration.refreshNeeded` is a posting flag (Error on a calendar row).
  // It must not steal the analytics pane: a channel can fail to publish and
  // still have a quiet, valid insights week — that is "No data in this period".
  const rows: AnalyticsMetric[] = Array.isArray(data) ? data : [];
  const needsRefresh = !isLoading && analyticsResponseNeedsRefresh(data);
  const noPeriodData =
    !error && !needsRefresh && !analyticsHasActivity(rows);

  // Cards only — the channel rail and the range pills belong to the parent and
  // are already on screen, so a ghost that redraws them doubles them up. A
  // channel or range change is new content, so ghosting on it is correct.
  if (isLoading) {
    return (
      <div role="status" aria-busy="true" aria-label={t('loading', 'Loading')}>
        <AnalyticsCardsGhost pills={false} />
      </div>
    );
  }

  // Only the analytics endpoint saying the token is dead. Empty series is
  // "no activity", not a reconnect.
  if (needsRefresh) {
    return (
      <RefreshChannelState
        onRefresh={() => openReconnectInChannels(integration.id)}
      />
    );
  }

  if (error) {
    return <AnalyticsLoadFailedState onRetry={() => void mutate()} />;
  }

  if (noPeriodData) {
    return integration.analyticsManualOnly ? (
      <ManualRefreshState />
    ) : (
      <NoPeriodDataState />
    );
  }

  return <AnalyticsChartBoard rows={rows} />;
};
