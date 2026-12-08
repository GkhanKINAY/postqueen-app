import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatMetricValue,
  isDailySeries,
  metricChange,
  metricValue,
} from './analytics-metric.ts';

const days = (...totals: number[]) =>
  totals.map((total, i) => ({ total, date: `2026-12-0${i + 1}` }));

describe('metricValue', () => {
  it('takes the total the server worked out', () => {
    assert.equal(metricValue({ label: 'Likes', data: days(1, 2), total: '40' }), 40);
  });

  it('works it out the same way for an answer cached without one', () => {
    assert.equal(metricValue({ label: 'Likes', data: days(1, 2, 3) }), 6);
    assert.equal(
      metricValue({ label: 'Reach', data: days(2, 4), average: true, unit: 'count' }),
      3
    );
    assert.equal(
      metricValue({ label: 'Followers', data: days(10, 12, 11), aggregation: 'latest' }),
      11
    );
  });
});

describe('isDailySeries', () => {
  it('charts a point a day, never a start and an end value', () => {
    assert.equal(isDailySeries({ label: 'Views', data: days(1, 2) }), true);
    assert.equal(isDailySeries({ label: 'Views', data: days(1) }), false);
    assert.equal(
      isDailySeries({ label: 'Impressions', data: days(0, 9), notDaily: true }),
      false
    );
  });
});

describe('formatMetricValue', () => {
  it('shows a count, a rate and a duration each in its own way', () => {
    assert.equal(formatMetricValue(1234.4, {}), new Intl.NumberFormat().format(1234));
    assert.equal(formatMetricValue(3.456, { average: true, unit: 'percent' }), '3.46%');
    assert.equal(
      formatMetricValue(12, { average: true, unit: 'count' }),
      new Intl.NumberFormat().format(12)
    );
    assert.match(formatMetricValue(42, { average: true, unit: 'seconds' }), /42/);
  });
});

describe('metricChange', () => {
  const previous = (total: string) => ({ total, from: '2026-11-24', to: '2026-12-01' });

  it('compares a count in percent of the previous period', () => {
    assert.deepEqual(
      metricChange({ label: 'Views', data: days(60, 60), previous: previous('100') }),
      { direction: 'up', kind: 'percent', amount: 20, previous: 100 }
    );
    assert.deepEqual(
      metricChange({ label: 'Views', data: days(40, 35), previous: previous('100') }),
      { direction: 'down', kind: 'percent', amount: 25, previous: 100 }
    );
  });

  it('compares a rate in percentage points', () => {
    assert.deepEqual(
      metricChange({
        label: 'Engagement Rate',
        data: days(3, 5),
        average: true,
        unit: 'percent',
        previous: previous('2.5'),
      }),
      { direction: 'up', kind: 'points', amount: 1.5, previous: 2.5 }
    );
  });

  it('compares a level by its latest value', () => {
    assert.deepEqual(
      metricChange({
        label: 'Followers',
        data: days(90, 110),
        aggregation: 'latest',
        previous: previous('100'),
      }),
      { direction: 'up', kind: 'percent', amount: 10, previous: 100 }
    );
  });

  it('says nothing without a previous period, from 0, or when nothing moved', () => {
    assert.equal(metricChange({ label: 'Views', data: days(5) }), undefined);
    assert.equal(
      metricChange({ label: 'Views', data: days(5), previous: previous('0') }),
      undefined
    );
    assert.equal(
      metricChange({ label: 'Views', data: days(50, 50), previous: previous('100') }),
      undefined
    );
  });
});
