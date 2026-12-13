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
        <table className="w-full text-left text-sm max-sm:block sm:min-w-[32rem]" role="table">
          <caption className="sr-only">Closed months: forecast against what was won</caption>
          <thead className="max-sm:sr-only">
            <tr className="border-b text-xs uppercase text-muted-foreground" role="row">
              <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                Month
              </th>
              <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                Forecast
              </th>
              {anyAdjusted && (
                <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                  Adjusted
                </th>
              )}
              <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                Won
              </th>
              <th scope="col" role="columnheader" className="py-2 font-medium">
                Error
              </th>
            </tr>
          </thead>
          <tbody className="max-sm:block">
            {accuracy.rows.map((row) => (
              <tr
                key={row.period}
                className="border-b last:border-0 max-sm:block max-sm:py-2"
                role="row"
              >
                <th
                  scope="row"
                  role="rowheader"
                  data-label="Month"
                  className="py-2 pr-4 font-medium max-sm:block max-sm:py-1 max-sm:text-base"
                >
                  {formatForecastMonth(row.period)}
                </th>
                <td
                  role="cell"
                  data-label="Forecast"
                  className="py-2 pr-4 max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                >
                  <div>
                    {formatMoney(row.forecast)}
                    {row.alreadyWon ? (
                      <span className="block text-xs text-muted-foreground">
                        incl. {formatMoney(row.alreadyWon)} already won
                      </span>
                    ) : null}
                  </div>
                </td>
                {anyAdjusted && (
                  <td
                    role="cell"
                    data-label="Adjusted"
                    className="py-2 pr-4 max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                  >
                    <div>
                      {row.adjusted
                        ? `${formatMoney(row.adjusted.value)} (${formatErrorPct(row.adjusted.errorPct)})`
                        : '—'}
                    </div>
                  </td>
                )}
                <td
                  role="cell"
                  data-label="Won"
                  className="py-2 pr-4 max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                >
                  <div>{formatMoney(row.actual)}</div>
                </td>
                <td
                  role="cell"
                  data-label="Error"
                  className="py-2 max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                >
                  <div>{formatErrorPct(row.errorPct)}</div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
