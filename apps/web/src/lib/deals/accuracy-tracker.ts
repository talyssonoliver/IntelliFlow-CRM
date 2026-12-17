/**
 * Forecast accuracy on the web side (PG-079).
 *
 * The tracker itself (stored snapshots vs what was won, error %, bias, adjusted) is a pure domain
 * function shared with the API that runs it; it is re-exported here so the Deals screens read it
 * from one place. This file adds the wording the forecast page puts around the numbers.
 */

export {
  FORECAST_ACCURACY_TARGET,
  trackForecastAccuracy,
  type ForecastAccuracyReport,
  type ForecastLeadTime,
  type PeriodAccuracy,
} from '@intelliflow/domain';

import type { ForecastLeadTime } from '@intelliflow/domain';

/** What the accuracy KPI says until a month has closed with stored forecasts. Never a number. */
export const ACCURACY_PENDING_MESSAGE = 'Accuracy appears after the first full month of snapshots';

/** "Ran 12% high", "Ran 5% low", "On the mark": which way the forecast leaned. */
export function describeBias(biasPct: number | null): string | null {
  if (biasPct === null) return null;
  const rounded = Math.round(Math.abs(biasPct));
  if (rounded === 0) return 'On the mark';
  return `Ran ${rounded}% ${biasPct > 0 ? 'high' : 'low'}`;
}

/** The lead time behind the headline figure, in words. */
export function describeLeadTime(leadTime: ForecastLeadTime): string {
  return leadTime === 'thirtyDays'
    ? 'forecast 30 days before month end'
    : 'first forecast of the month';
}

/** "2026-12" -> "Dec 2026" (UTC, so the month never shifts with the viewer's time zone). */
export function formatForecastMonth(period: string): string {
  const [year, month] = period.split('-').map(Number);
  if (!year || !month) return period;
  return new Intl.DateTimeFormat('en-GB', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

/** "+12%" / "-5%" / "0%" for a signed error percentage; an em dash when there is none. */
export function formatErrorPct(errorPct: number | null): string {
  if (errorPct === null) return '—';
  const rounded = Math.round(errorPct);
  if (rounded === 0) return '0%';
  return `${rounded > 0 ? '+' : '-'}${Math.abs(rounded)}%`;
}
