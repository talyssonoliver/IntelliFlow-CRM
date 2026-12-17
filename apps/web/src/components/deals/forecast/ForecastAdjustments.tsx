'use client';

/**
 * ForecastAdjustments (PG-079)
 *
 * This month and next: the system forecast (open deals x probability) next to the manager's
 * manual adjustment, with the reason. Managers and admins can record an adjustment; everyone sees
 * them. Adjusted forecasts are scored against what was won once the month closes.
 */

import { useId, useState } from 'react';
import { Card, Button, toast } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { formatForecastMonth } from '@/lib/deals/accuracy-tracker';

export interface PeriodForecastRow {
  readonly period: string;
  readonly systemForecast: number;
  readonly committed: number;
  readonly openDeals: number;
  readonly adjustment: {
    readonly adjustedValue: number;
    readonly reason: string;
    readonly createdAt: string;
  } | null;
}

export interface ForecastAdjustmentsProps {
  readonly periods: readonly PeriodForecastRow[];
  readonly canAdjust: boolean;
  readonly formatMoney: (value: number) => string;
}

const MAX_REASON = 500;

function formatRecorded(iso: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(iso));
}

function formatClosedMonth(period: string): string {
  const [year, month] = period.split('-').map(Number);
  if (!year || !month) return period;
  return new Intl.DateTimeFormat('en-GB', {
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(year, month - 1, 1)));
}

function AdjustmentForm({ periods }: Readonly<{ periods: readonly PeriodForecastRow[] }>) {
  const ids = { period: useId(), value: useId(), reason: useId(), error: useId() };
  const utils = trpc.useUtils();
  const [chosen, setChosen] = useState(periods[0]?.period ?? '');
  const [typedValue, setValue] = useState('');
  const [typedReason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  // The page can stay open across a month rollover: the offered months then move on. A chosen
  // month that is no longer offered is closed, and the draft typed for it must not move to another
  // month. It is derived, not reset in an effect: while the choice is closed the form reads as
  // empty, and picking a month (below) drops the stale text for good.
  const closed = chosen !== '' && !periods.some((p) => p.period === chosen);
  const period = closed ? '' : chosen;
  const value = closed ? '' : typedValue;
  const reason = closed ? '' : typedReason;

  function pickPeriod(next: string) {
    if (closed) {
      setValue('');
      setReason('');
      setError(null);
    }
    setChosen(next);
  }

  const mutation = trpc.opportunity.recordForecastAdjustment.useMutation({
    onSuccess: async () => {
      setValue('');
      setReason('');
      setError(null);
      toast({
        title: 'Adjustment recorded',
        description: 'It now shows next to the system forecast.',
      });
      await utils.opportunity.forecast.invalidate();
    },
    onError: (err: { message: string }) => setError(err.message),
  });

  function submit(event: React.SyntheticEvent) {
    event.preventDefault();
    if (period === '') {
      setError('Pick a month before recording the adjustment');
      return;
    }
    const adjustedValue = Number(value);
    if (value.trim() === '' || !Number.isFinite(adjustedValue) || adjustedValue < 0) {
      setError('Enter the forecast you believe, as a number of 0 or more');
      return;
    }
    if (reason.trim() === '') {
      setError('Say why the forecast is being adjusted');
      return;
    }
    setError(null);
    mutation.mutate({ period, adjustedValue, reason: reason.trim() });
  }

  return (
    <form onSubmit={submit} className="mt-4 grid gap-3 sm:grid-cols-2" aria-label="Adjust forecast">
      <div>
        <label htmlFor={ids.period} className="mb-1 block text-sm font-medium">
          Month
        </label>
        <select
          id={ids.period}
          value={period}
          onChange={(e) => pickPeriod(e.target.value)}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        >
          {closed && (
            <option value="" disabled>
              Pick a month
            </option>
          )}
          {periods.map((p) => (
            <option key={p.period} value={p.period}>
              {formatForecastMonth(p.period)}
            </option>
          ))}
        </select>
      </div>
      {closed && (
        <output className="block text-sm text-muted-foreground sm:col-span-2">
          {formatClosedMonth(chosen)} has closed. Pick a month and enter the adjustment again.
        </output>
      )}
      <div>
        <label htmlFor={ids.value} className="mb-1 block text-sm font-medium">
          Adjusted forecast
        </label>
        <input
          id={ids.value}
          type="number"
          inputMode="decimal"
          min={0}
          step="any"
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-invalid={error !== null}
          aria-describedby={error ? ids.error : undefined}
          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
        />
      </div>
      <div className="sm:col-span-2">
        <label htmlFor={ids.reason} className="mb-1 block text-sm font-medium">
          Reason
        </label>
        <textarea
          id={ids.reason}
          value={reason}
          maxLength={MAX_REASON}
          onChange={(e) => setReason(e.target.value)}
          aria-invalid={error !== null}
          aria-describedby={error ? ids.error : undefined}
          className="min-h-[72px] w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm"
        />
      </div>
      {error && (
        <p id={ids.error} role="alert" className="text-sm text-destructive sm:col-span-2">
          {error}
        </p>
      )}
      <div className="sm:col-span-2">
        <Button type="submit" disabled={mutation.isPending}>
          Record adjustment
        </Button>
      </div>
    </form>
  );
}

export function ForecastAdjustments({
  periods,
  canAdjust,
  formatMoney,
}: Readonly<ForecastAdjustmentsProps>) {
  if (periods.length === 0) return null;

  return (
    <Card className="p-5" data-testid="forecast-adjustments">
      <h2 className="text-base font-semibold">System forecast and adjustments</h2>
      <p className="mt-1 text-sm text-muted-foreground">
        The system forecast is each open deal&apos;s value × its probability, by the month it is
        expected to close. An adjustment is scored against what is won, next to the system forecast.
      </p>

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-left text-sm max-sm:block sm:min-w-[32rem]" role="table">
          <caption className="sr-only">System forecast and manual adjustment by month</caption>
          <thead className="max-sm:sr-only">
            <tr className="border-b text-xs uppercase text-muted-foreground" role="row">
              <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                Month
              </th>
              <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                System forecast
              </th>
              <th scope="col" role="columnheader" className="py-2 pr-4 font-medium">
                Adjusted
              </th>
              <th scope="col" role="columnheader" className="py-2 font-medium">
                Reason
              </th>
            </tr>
          </thead>
          <tbody className="max-sm:block">
            {periods.map((p) => (
              <tr
                key={p.period}
                className="border-b last:border-0 align-top max-sm:block max-sm:py-2"
                role="row"
              >
                <th
                  scope="row"
                  role="rowheader"
                  data-label="Month"
                  className="py-3 pr-4 font-medium max-sm:block max-sm:py-1 max-sm:text-base"
                >
                  {formatForecastMonth(p.period)}
                </th>
                <td
                  role="cell"
                  data-label="System forecast"
                  className="py-3 pr-4 max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                >
                  <div>
                    {formatMoney(p.systemForecast)}
                    <span className="block text-xs text-muted-foreground">
                      {p.openDeals} open {p.openDeals === 1 ? 'deal' : 'deals'}
                    </span>
                  </div>
                </td>
                <td
                  role="cell"
                  data-label="Adjusted"
                  className="py-3 pr-4 max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                >
                  <div>
                    {p.adjustment ? formatMoney(p.adjustment.adjustedValue) : 'No adjustment'}
                  </div>
                </td>
                <td
                  role="cell"
                  data-label="Reason"
                  className="py-3 text-muted-foreground max-sm:grid max-sm:grid-cols-[7rem_1fr] max-sm:gap-x-3 max-sm:py-1 max-sm:pr-0 before:content-[attr(data-label)] before:text-xs before:uppercase before:text-muted-foreground sm:before:hidden"
                >
                  <div>
                    {p.adjustment ? (
                      <>
                        {p.adjustment.reason}
                        <span className="block text-xs">
                          Recorded {formatRecorded(p.adjustment.createdAt)}
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canAdjust ? (
        <AdjustmentForm periods={periods} />
      ) : (
        <p className="mt-4 text-xs text-muted-foreground">
          Managers and admins can adjust the forecast.
        </p>
      )}
    </Card>
  );
}
