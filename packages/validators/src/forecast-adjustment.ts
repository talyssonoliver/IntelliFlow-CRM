// IntelliFlow CRM - Forecast adjustment validators (PG-079)
// A manager's manual override of one month's forecast: the value they believe, and why.

import { z } from 'zod';

/** Largest value the DECIMAL(15,2) column holds. */
export const MAX_FORECAST_ADJUSTMENT_VALUE = 9_999_999_999_999.99;
export const MAX_FORECAST_ADJUSTMENT_REASON = 500;

/** A forecast month as "YYYY-MM". */
export const forecastPeriodSchema = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use a month like 2026-12');

export const recordForecastAdjustmentSchema = z.object({
  period: forecastPeriodSchema,
  adjustedValue: z.number().finite().min(0).max(MAX_FORECAST_ADJUSTMENT_VALUE),
  reason: z
    .string()
    .trim()
    .min(1, 'Say why the forecast is being adjusted')
    .max(MAX_FORECAST_ADJUSTMENT_REASON),
});
export type RecordForecastAdjustmentInput = z.infer<typeof recordForecastAdjustmentSchema>;
