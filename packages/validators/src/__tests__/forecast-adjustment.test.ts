import { describe, it, expect } from 'vitest';
import {
  MAX_FORECAST_ADJUSTMENT_REASON,
  MAX_FORECAST_ADJUSTMENT_VALUE,
  forecastPeriodSchema,
  recordForecastAdjustmentSchema,
} from '../forecast-adjustment';

describe('forecast-adjustment validators (PG-079)', () => {
  describe('forecastPeriodSchema', () => {
    it('accepts YYYY-MM', () => {
      expect(forecastPeriodSchema.parse('2026-12')).toBe('2026-12');
    });
    it('rejects anything else', () => {
      for (const bad of ['2026-13', '2026-00', '2026-1', '2026-12-01', '', 'x']) {
        expect(forecastPeriodSchema.safeParse(bad).success).toBe(false);
      }
    });
  });

  describe('recordForecastAdjustmentSchema', () => {
    const ok = { period: '2026-12', adjustedValue: 125000.5, reason: 'Big renewal slipped' };

    it('accepts a month, a value and a reason', () => {
      expect(recordForecastAdjustmentSchema.parse(ok)).toEqual(ok);
    });

    it('trims the reason', () => {
      expect(recordForecastAdjustmentSchema.parse({ ...ok, reason: '  slipped  ' }).reason).toBe(
        'slipped'
      );
    });

    it('requires a reason', () => {
      expect(recordForecastAdjustmentSchema.safeParse({ ...ok, reason: '   ' }).success).toBe(
        false
      );
      expect(recordForecastAdjustmentSchema.safeParse({ ...ok, reason: '' }).success).toBe(false);
    });

    it('caps the reason', () => {
      const long = 'x'.repeat(MAX_FORECAST_ADJUSTMENT_REASON + 1);
      expect(recordForecastAdjustmentSchema.safeParse({ ...ok, reason: long }).success).toBe(false);
    });

    it('accepts 0 and the column maximum, refuses negative, non-finite and too large', () => {
      expect(recordForecastAdjustmentSchema.safeParse({ ...ok, adjustedValue: 0 }).success).toBe(
        true
      );
      expect(
        recordForecastAdjustmentSchema.safeParse({
          ...ok,
          adjustedValue: MAX_FORECAST_ADJUSTMENT_VALUE,
        }).success
      ).toBe(true);
      for (const bad of [
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        MAX_FORECAST_ADJUSTMENT_VALUE + 1000,
      ]) {
        expect(
          recordForecastAdjustmentSchema.safeParse({ ...ok, adjustedValue: bad }).success
        ).toBe(false);
      }
    });

    it('accepts the last 99 cents of the DECIMAL(15,2) range and refuses the next whole unit', () => {
      expect(
        recordForecastAdjustmentSchema.safeParse({ ...ok, adjustedValue: 9_999_999_999_999.99 })
          .success
      ).toBe(true);
      expect(
        recordForecastAdjustmentSchema.safeParse({ ...ok, adjustedValue: 10_000_000_000_000 })
          .success
      ).toBe(false);
    });
  });
});
