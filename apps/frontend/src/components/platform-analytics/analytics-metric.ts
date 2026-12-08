/**
 * A metric as the analytics endpoints answer it: the channel view
 * (`/analytics/:id`) and a post's Statistics (`/analytics/post/:id`).
 */
export interface AnalyticsMetric {
  label: string;
  data: Array<{ total: number | string; date: string }>;
  percentageChange?: number;
  // The period value is the average of the points, not their sum
  average?: boolean;
  unit?: 'percent' | 'seconds' | 'count';
  // A level read now (followers): the period value is the latest point
  aggregation?: 'latest';
  // A start and an end value rather than one point a day: never charted
  notDaily?: boolean;
  // A rise is bad news (subscribers lost)
  lowerIsBetter?: boolean;
  breakdowns?: Array<{
    label: string;
    values: Array<{ label: string; total: number | string }>;
  }>;
  // The period value, as the server worked it out
  total?: string;
  // The same value over the previous period of the same length
  previous?: { total: string; from: string; to: string };
  hint?: string;
}

/** A point a day, so it can draw the chart; a period total cannot. */
export function isDailySeries(metric: AnalyticsMetric): boolean {
  return (metric.data?.length || 0) > 1 && !metric.notDaily;
}

/**
 * The metric's value for the whole period. The server sends it as `total`;
 * an answer cached before it did gets the same rule here.
 */
export function metricValue(metric: AnalyticsMetric): number {
  if (metric.total !== undefined && metric.total !== '') {
    const total = Number(metric.total);
    if (Number.isFinite(total)) {
      return total;
    }
  }

  const values = (metric.data || [])
    .map((point) => Number(point.total))
    .filter((point) => Number.isFinite(point));
  if (!values.length) {
    return 0;
  }

  if (metric.aggregation === 'latest') {
    return values[values.length - 1];
  }

  const sum = values.reduce((all, point) => all + point, 0);
  return metric.average ? sum / values.length : sum;
}

/** Whether the metric reads as a percentage (a rate). */
export function isPercentMetric(
  metric: Pick<AnalyticsMetric, 'average' | 'unit'>,
): boolean {
  // An average without a unit was always shown as a percentage
  return !!metric.average && metric.unit !== 'seconds' && metric.unit !== 'count';
}

/** The value as a person reads it: a count, a percentage or seconds. */
export function formatMetricValue(
  value: number,
  metric: Pick<AnalyticsMetric, 'average' | 'unit'>,
): string {
  if (metric.average && metric.unit === 'seconds') {
    return new Intl.NumberFormat(undefined, {
      style: 'unit',
      unit: 'second',
      unitDisplay: 'short',
      maximumFractionDigits: 0,
    }).format(value);
  }
  if (isPercentMetric(metric)) {
    return value.toFixed(2) + '%';
  }
  return new Intl.NumberFormat().format(Math.round(value));
}

/**
 * How the period compares with the previous one, when the platform loaded
 * it. A rate moves in percentage points (from 3% to 4% is +1 pp, not +33%);
 * everything else in percent of the previous value. Nothing when there was
 * nothing to compare with (no previous period, or 0 before), or when it did
 * not move.
 */
export function metricChange(
  metric: AnalyticsMetric,
):
  | { direction: 'up' | 'down'; kind: 'points' | 'percent'; amount: number; previous: number }
  | undefined {
  if (!metric.previous) {
    return undefined;
  }
  const previous = Number(metric.previous.total);
  const current = metricValue(metric);
  if (!Number.isFinite(previous) || !Number.isFinite(current)) {
    return undefined;
  }

  const kind = isPercentMetric(metric) ? 'points' : 'percent';
  if (kind === 'percent' && previous === 0) {
    return undefined;
  }
  const change =
    kind === 'points'
      ? current - previous
      : ((current - previous) / Math.abs(previous)) * 100;

  // Shown with one decimal: a change that rounds to 0.0 did not move
  const amount = Math.round(Math.abs(change) * 10) / 10;
  if (!amount) {
    return undefined;
  }

  return {
    direction: change > 0 ? 'up' : 'down',
    kind,
    amount,
    previous,
  };
}
