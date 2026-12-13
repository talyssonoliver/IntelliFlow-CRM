'use client';

/**
 * ForecastAccuracyCard (PG-079)
 *
 * The closed months behind the accuracy figure: what the forecast said at the lead time, what
 * the adjustment said (when there was one), what was won, and the error. With no closed month
 * yet it renders nothing: the accuracy KPI already says "appears after the first full month of
 * snapshots", and a second empty card would only repeat it.
 */

import { Card } from '@intelliflow/ui';
import {
  describeBias,
  describeLeadTime,
  formatErrorPct,
  formatForecastMonth,
  type ForecastLeadTime,
} from '@/lib/deals/accuracy-tracker';

export interface AccuracyRow {
  readonly period: string;
  /** Open pipeline at capture plus what was already won that month. */
  readonly forecast: number;
  /** Revenue already won in the month when the forecast was captured. */
  readonly alreadyWon?: number;
  readonly actual: number;
  readonly errorPct: number | null;
  readonly adjusted: { readonly value: number; readonly errorPct: number | null } | null;
}

export interface ForecastAccuracyCardProps {
  /** null = no closed month has stored forecasts yet. */
  readonly accuracy: {
    readonly leadTime: ForecastLeadTime;
    readonly biasPct: number | null;
    readonly rows: readonly AccuracyRow[];
  } | null;
  readonly formatMoney: (value: number) => string;
}

export function ForecastAccuracyCard({
  accuracy,
  formatMoney,
}: Readonly<ForecastAccuracyCardProps>) {
  if (!accuracy) return null;

  const bias = describeBias(accuracy.biasPct);
  const anyAdjusted = accuracy.rows.some((r) => r.adjusted !== null);

  return (
    <Card className="p-5" data-testid="forecast-accuracy-card">
      <h2 className="text-base font-semibold">Forecast accuracy by month</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        Compared with what was won, using the {describeLeadTime(accuracy.leadTime)}.
        {bias ? ` ${bias} overall.` : ''}
      </p>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[32rem] text-left text-sm">
          <caption className="sr-only">Closed months: forecast against what was won</caption>
          <thead>
            <tr className="border-b text-xs uppercase text-muted-foreground">
              <th scope="col" className="py-2 pr-4 font-medium">
                Month
              </th>
              <th scope="col" className="py-2 pr-4 font-medium">
                Forecast
              </th>
              {anyAdjusted && (
                <th scope="col" className="py-2 pr-4 font-medium">
                  Adjusted
                </th>
              )}
              <th scope="col" className="py-2 pr-4 font-medium">
                Won
              </th>
              <th scope="col" className="py-2 font-medium">
                Error
              </th>
            </tr>
          </thead>
          <tbody>
            {accuracy.rows.map((row) => (
              <tr key={row.period} className="border-b last:border-0">
                <th scope="row" className="py-2 pr-4 font-medium">
                  {formatForecastMonth(row.period)}
                </th>
                <td className="py-2 pr-4">
                  {formatMoney(row.forecast)}
                  {row.alreadyWon ? (
                    <span className="block text-xs text-muted-foreground">
                      incl. {formatMoney(row.alreadyWon)} already won
                    </span>
                  ) : null}
                </td>
                {anyAdjusted && (
                  <td className="py-2 pr-4">
                    {row.adjusted
                      ? `${formatMoney(row.adjusted.value)} (${formatErrorPct(row.adjusted.errorPct)})`
                      : '—'}
                  </td>
                )}
                <td className="py-2 pr-4">{formatMoney(row.actual)}</td>
                <td className="py-2">{formatErrorPct(row.errorPct)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
