import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  fileURLToPath(new URL('./statistics.tsx', import.meta.url)),
  'utf8',
);

describe('Statistics modal', () => {
  it('uses the same 7d 30d 90d pills as analytics, not a Days dropdown', () => {
    assert.match(source, /range_7d/);
    assert.match(source, /range_30d/);
    assert.match(source, /range_90d/);
    assert.doesNotMatch(source, /from '@gitroom\/react\/form\/select'/);
    assert.doesNotMatch(source, /7 Days/);
  });

  it('plots daily points and totals the card the way channel analytics does', () => {
    assert.match(source, /ChartSocial/);
    // the shared rule: a sum, an average or the latest value (analytics-metric.spec.ts)
    assert.match(source, /formatMetricValue\(metricValue\(series\), series\)/);
    assert.match(source, /variant="spark"/);
  });

  it('draws a line only for a point a day, as the channel view does', () => {
    // one point (an average watch time, a skip rate) is a period value, not a dot
    assert.match(source, /const hasLine = isDailySeries\(series\);/);
    assert.doesNotMatch(source, /\.length >= 1/);
    assert.match(source, /analytics_period_total/);
    assert.match(source, /analytics_latest_value/);
  });

  it('shows the splits a platform sends with the post', () => {
    assert.match(source, /<AnalyticsBreakdowns metrics=\{analyticsData\} \/>/);
  });

  it('gives the empty short-link state a finished card, not a lone muted line', () => {
    assert.match(source, /no_short_link_results_hint/);
    assert.match(source, /This post has no tracked short links/);
  });
});
