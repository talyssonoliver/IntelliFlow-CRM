import { describe, it, expect } from 'vitest';
import {
  ACCURACY_PENDING_MESSAGE,
  FORECAST_ACCURACY_TARGET,
  describeBias,
  describeLeadTime,
  formatErrorPct,
  formatForecastMonth,
  trackForecastAccuracy,
} from '../accuracy-tracker';

describe('accuracy-tracker (web)', () => {
  it('re-exports the shared tracker and target', () => {
    expect(FORECAST_ACCURACY_TARGET).toBe(85);
    const report = trackForecastAccuracy({
      snapshots: [],
      adjustments: [],
      closedWon: [],
      now: new Date('2026-12-12T00:00:00.000Z'),
    });
    expect(report.headline).toBeNull();
  });

  it('says what the KPI shows before there is anything real', () => {
    expect(ACCURACY_PENDING_MESSAGE).toBe(
      'Accuracy appears after the first full month of snapshots'
    );
  });

  describe('describeBias', () => {
    it('says which way the forecast leaned', () => {
      expect(describeBias(12.4)).toBe('Ran 12% high');
      expect(describeBias(-5.2)).toBe('Ran 5% low');
    });
    it('says on the mark inside half a percent', () => {
      expect(describeBias(0)).toBe('On the mark');
      expect(describeBias(0.4)).toBe('On the mark');
      expect(describeBias(-0.4)).toBe('On the mark');
    });
    it('says nothing without a bias', () => {
      expect(describeBias(null)).toBeNull();
    });
  });

  it('describes the lead time', () => {
    expect(describeLeadTime('thirtyDays')).toBe('forecast 30 days before month end');
    expect(describeLeadTime('first')).toBe('first forecast of the month');
  });

  it('formats a forecast month in UTC', () => {
    expect(formatForecastMonth('2026-12')).toBe('Dec 2026');
    expect(formatForecastMonth('2027-01')).toBe('Jan 2027');
    expect(formatForecastMonth('garbage')).toBe('garbage');
  });

  it('formats a signed error', () => {
    expect(formatErrorPct(20.2)).toBe('+20%');
    expect(formatErrorPct(-7.6)).toBe('-8%');
    expect(formatErrorPct(0.2)).toBe('0%');
    expect(formatErrorPct(null)).toBe('—');
  });
});
