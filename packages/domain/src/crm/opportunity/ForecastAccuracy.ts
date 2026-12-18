/**
 * Forecast accuracy tracking (PG-079) — pure, no infrastructure.
 *
 * A daily job stores what the pipeline forecast said ("snapshots"). Once a month is over, this
 * compares the snapshot taken at a fixed lead time with what was actually closed-won in that
 * month. Nothing here invents a number: a month with no snapshot is not scored.
 *
 * Lead times (both reported, never mixed):
 * - `first`      the first snapshot ever taken for the month (the longest lead time we have).
 * - `thirtyDays` the last snapshot taken on or before 30 days before the month ended.
 *
 * Error and bias (per period): errorValue = forecast - actual; errorPct = errorValue / actual
 * (null when nothing was won, a percentage of zero is meaningless). Positive = over-forecast.
 *
 * Summary over the scored periods uses weighted absolute percentage error (WAPE), so a month
 * that forecast something and won nothing still counts against the score:
 *   absErrorPct = sum|forecast - actual| / sum(actual) * 100
 *   biasPct     = sum(forecast - actual)  / sum(actual) * 100
 *   accuracy    = max(0, 100 - absErrorPct)
 * accuracy is null when the scored months won nothing in total.
 *
 * "Adjusted": a manual adjustment replaces the system forecast for a month. Only the adjustment
 * standing when the snapshot was taken (recorded by the end of the snapshot day) counts, so an
 * adjustment made after the fact can never improve its own score.
 */

export const FORECAST_METHOD_VERSION = 'weighted-v1';
export const FORECAST_ACCURACY_TARGET = 85;
export const FORECAST_LEAD_TIME_DAYS = 30;

const DAY_MS = 86_400_000;

/** Late stages whose value counts as committed in a snapshot. */
export const FORECAST_COMMIT_STAGES = ['PROPOSAL', 'NEGOTIATION'] as const;

export interface ForecastContribution {
  /** value x probability / 100 */
  readonly forecast: number;
  /** value when the stage is a commit stage, else 0 */
  readonly committed: number;
}

/**
 * What `value` of open deals at `stage` and `probability` (0..100) adds to a month's forecast.
 * The single definition of the weighted method: the daily snapshot job and the live figure the
 * forecast page shows both come through here, so they can never drift apart.
 */
export function forecastContribution(
  value: number,
  probability: number,
  stage: string
): ForecastContribution {
  return {
    forecast: (value * probability) / 100,
    committed: (FORECAST_COMMIT_STAGES as readonly string[]).includes(stage) ? value : 0,
  };
}

export interface ForecastDealInput {
  readonly value: number;
  readonly probability: number;
  readonly stage: string;
  readonly expectedCloseDate: Date | null;
}

export interface PeriodForecast {
  readonly forecast: number;
  readonly committed: number;
  readonly openDeals: number;
}

/** The live forecast of the open deals expected to close in the month starting at `period`. */
export function forecastForPeriod(
  deals: readonly ForecastDealInput[],
  period: Date
): PeriodForecast {
  const start = period.getTime();
  const end = nextForecastPeriodStart(period).getTime();
  let forecast = 0;
  let committed = 0;
  let openDeals = 0;
  for (const deal of deals) {
    const closes = deal.expectedCloseDate?.getTime();
    if (closes === undefined || closes < start || closes >= end) continue;
    const part = forecastContribution(deal.value, deal.probability, deal.stage);
    forecast += part.forecast;
    committed += part.committed;
    openDeals += 1;
  }
  return {
    forecast: roundTo(forecast, 2),
    committed: roundTo(committed, 2),
    openDeals,
  };
}

export type ForecastLeadTime = 'first' | 'thirtyDays';

export interface ForecastSnapshotInput {
  /** First day (UTC) of the forecast month. */
  readonly period: Date;
  /** null = the whole tenant. */
  readonly ownerId: string | null;
  /** The UTC day the snapshot was taken. */
  readonly snapshotDay: Date;
  readonly capturedAt: Date;
  readonly forecastValue: number;
  readonly committedValue: number;
}

export interface ForecastAdjustmentInput {
  readonly period: Date;
  readonly createdAt: Date;
  readonly adjustedValue: number;
}

export interface ClosedWonInput {
  readonly period: Date;
  readonly wonValue: number;
  /**
   * When the deal(s) closed. A win closed before a snapshot was captured is revenue the snapshot
   * (open deals only) could not contain, so it is added to that snapshot's forecast. Absent =
   * counted as won after the capture.
   */
  readonly closedAt?: Date;
  /**
   * PG-074: when the deal was archived, if it is. A deal archived before its month ended is left
   * out of that month (actual and already won), as the revenue figures leave it out. One archived
   * after the month ended still counts, so archiving never changes a month already scored.
   */
  readonly archivedAt?: Date | null;
}

export interface AdjustedComparison {
  readonly value: number;
  readonly errorValue: number;
  readonly errorPct: number | null;
}

export interface PeriodAccuracy {
  /** YYYY-MM-DD, first day of the month. */
  readonly period: string;
  readonly leadTime: ForecastLeadTime;
  /** YYYY-MM-DD of the snapshot used. */
  readonly snapshotDay: string;
  /** The snapshot's open pipeline forecast plus `alreadyWon`: a whole-month figure. */
  readonly forecast: number;
  /** Revenue already won in the month when the snapshot was captured (open deals only are stored). */
  readonly alreadyWon: number;
  readonly committed: number;
  readonly actual: number;
  readonly errorValue: number;
  readonly errorPct: number | null;
  /** null when no adjustment was standing when the snapshot was taken. */
  readonly adjusted: AdjustedComparison | null;
}

export interface AccuracySummary {
  /** Closed months scored. */
  readonly periods: number;
  readonly totalForecast: number;
  readonly totalActual: number;
  readonly absErrorPct: number | null;
  /** Positive = the forecast ran high (over-forecasting). */
  readonly biasPct: number | null;
  readonly accuracy: number | null;
}

export interface LeadTimeReport {
  readonly leadTime: ForecastLeadTime;
  readonly rows: readonly PeriodAccuracy[];
  readonly summary: AccuracySummary;
  /** Scores of the adjusted forecasts alone; null when no scored month had an adjustment. */
  readonly adjustedSummary: AccuracySummary | null;
}

export interface ForecastAccuracyReport {
  readonly first: LeadTimeReport;
  readonly thirtyDays: LeadTimeReport;
  /** Which lead time headlines the KPI: thirtyDays when it has scored months, else first. */
  readonly headline: ForecastLeadTime | null;
}

export interface TrackAccuracyInput {
  readonly snapshots: readonly ForecastSnapshotInput[];
  readonly adjustments: readonly ForecastAdjustmentInput[];
  readonly closedWon: readonly ClosedWonInput[];
  readonly now: Date;
  /** null (default) = tenant-wide snapshots; an id = that owner's. */
  readonly ownerId?: string | null;
}

/** First day (UTC) of the month containing `date`. */
export function startOfForecastPeriod(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

/** First day (UTC) of the month after `period`: the exclusive end of the month. */
export function nextForecastPeriodStart(period: Date): Date {
  return new Date(Date.UTC(period.getUTCFullYear(), period.getUTCMonth() + 1, 1));
}

/** YYYY-MM-DD of a UTC date. */
export function forecastDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** "2026-12" for the month starting at `period`. */
export function forecastPeriodKey(period: Date): string {
  return period.toISOString().slice(0, 7);
}

/** The first day (UTC) of the month named "YYYY-MM", or null when it is not a real month. */
export function parseForecastPeriod(key: string): Date | null {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(key);
  if (!match) return null;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1));
}

function roundTo(value: number, places: number): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function errorPctOf(errorValue: number, actual: number): number | null {
  return actual > 0 ? roundTo((errorValue / actual) * 100, 1) : null;
}

function pickSnapshot(
  snapshots: readonly ForecastSnapshotInput[],
  leadTime: ForecastLeadTime,
  periodEnd: Date
): ForecastSnapshotInput | null {
  if (snapshots.length === 0) return null;
  const byTime = [...snapshots].sort((a, b) => a.capturedAt.getTime() - b.capturedAt.getTime());
  if (leadTime === 'first') return byTime[0];

  const cutoffDay = new Date(periodEnd.getTime() - FORECAST_LEAD_TIME_DAYS * DAY_MS);
  const eligible = byTime.filter((s) => s.snapshotDay.getTime() <= cutoffDay.getTime());
  return eligible.length > 0 ? eligible[eligible.length - 1] : null;
}

/**
 * The adjustment standing when the snapshot was captured: the latest one recorded no later than
 * that instant. A revision made later the same day knows more than the snapshot did, so it must
 * not be scored against it.
 */
function standingAdjustment(
  adjustments: readonly ForecastAdjustmentInput[],
  snapshot: ForecastSnapshotInput
): ForecastAdjustmentInput | null {
  const periodDay = forecastDay(snapshot.period);
  const capturedAt = snapshot.capturedAt.getTime();
  let standing: ForecastAdjustmentInput | null = null;
  for (const adjustment of adjustments) {
    if (forecastDay(adjustment.period) !== periodDay) continue;
    if (adjustment.createdAt.getTime() > capturedAt) continue;
    if (!standing || adjustment.createdAt.getTime() >= standing.createdAt.getTime()) {
      standing = adjustment;
    }
  }
  return standing;
}

/** Revenue closed strictly before `capturedAt` among the month's wins. */
function wonBefore(wins: readonly ClosedWonInput[], capturedAt: Date): number {
  let total = 0;
  for (const win of wins) {
    if (win.closedAt && win.closedAt.getTime() < capturedAt.getTime()) total += win.wonValue;
  }
  return roundTo(total, 2);
}

function summarise(pairs: ReadonlyArray<{ forecast: number; actual: number }>): AccuracySummary {
  const totalForecast = pairs.reduce((sum, p) => sum + p.forecast, 0);
  const totalActual = pairs.reduce((sum, p) => sum + p.actual, 0);
  if (pairs.length === 0 || totalActual <= 0) {
    return {
      periods: pairs.length,
      totalForecast: roundTo(totalForecast, 2),
      totalActual: roundTo(totalActual, 2),
      absErrorPct: null,
      biasPct: null,
      accuracy: null,
    };
  }
  const absError = pairs.reduce((sum, p) => sum + Math.abs(p.forecast - p.actual), 0);
  const absErrorPct = roundTo((absError / totalActual) * 100, 1);
  return {
    periods: pairs.length,
    totalForecast: roundTo(totalForecast, 2),
    totalActual: roundTo(totalActual, 2),
    absErrorPct,
    biasPct: roundTo(((totalForecast - totalActual) / totalActual) * 100, 1),
    accuracy: roundTo(Math.max(0, 100 - absErrorPct), 1),
  };
}

/**
 * An adjustment is a whole-month figure written at its own time, so it takes the wins booked
 * before it was made, not before the snapshot (that would count later wins twice).
 */
function adjustedComparison(
  adjustment: ForecastAdjustmentInput | null,
  wins: readonly ClosedWonInput[],
  actual: number
): AdjustedComparison | null {
  if (!adjustment) return null;
  const value = roundTo(adjustment.adjustedValue + wonBefore(wins, adjustment.createdAt), 2);
  return {
    value,
    errorValue: roundTo(value - actual, 2),
    errorPct: errorPctOf(value - actual, actual),
  };
}

/** The month's wins that still count when it ended: none archived before `periodEnd`. */
function winsCountedAt(wins: readonly ClosedWonInput[], periodEnd: Date): ClosedWonInput[] {
  return wins.filter((win) => !win.archivedAt || win.archivedAt.getTime() >= periodEnd.getTime());
}

function buildLeadTimeReport(
  leadTime: ForecastLeadTime,
  input: TrackAccuracyInput,
  ownerId: string | null
): LeadTimeReport {
  const closedWonByPeriod = new Map<string, ClosedWonInput[]>();
  for (const won of input.closedWon) {
    const key = forecastDay(won.period);
    closedWonByPeriod.set(key, [...(closedWonByPeriod.get(key) ?? []), won]);
  }

  const snapshotsByPeriod = new Map<string, ForecastSnapshotInput[]>();
  for (const snapshot of input.snapshots) {
    if (snapshot.ownerId !== ownerId) continue;
    const key = forecastDay(snapshot.period);
    const list = snapshotsByPeriod.get(key) ?? [];
    list.push(snapshot);
    snapshotsByPeriod.set(key, list);
  }

  const rows: PeriodAccuracy[] = [];
  for (const [periodKey, snapshots] of [...snapshotsByPeriod.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    const period = new Date(`${periodKey}T00:00:00.000Z`);
    const periodEnd = nextForecastPeriodStart(period);
    if (periodEnd.getTime() > input.now.getTime()) continue; // still open: nothing to score yet

    const snapshot = pickSnapshot(snapshots, leadTime, periodEnd);
    if (!snapshot) continue;

    // The same wins make up the actual and what was already won, so a win left out of one is
    // left out of the other (PG-074: archived before the month ended).
    const wins = winsCountedAt(closedWonByPeriod.get(periodKey) ?? [], periodEnd);
    const actual = wins.reduce((sum, win) => sum + win.wonValue, 0);
    // A snapshot holds open deals only. Revenue won before it was captured is part of the month's
    // actual but could never be in the forecast, so it is added to the forecast (and to an
    // adjustment, which is written on the same open-pipeline footing).
    const alreadyWon = wonBefore(wins, snapshot.capturedAt);
    const forecast = roundTo(snapshot.forecastValue + alreadyWon, 2);
    const errorValue = roundTo(forecast - actual, 2);
    const adjustment = standingAdjustment(input.adjustments, snapshot);
    const adjusted = adjustedComparison(adjustment, wins, actual);
    rows.push({
      period: periodKey,
      leadTime,
      snapshotDay: forecastDay(snapshot.snapshotDay),
      forecast,
      alreadyWon,
      committed: snapshot.committedValue,
      actual,
      errorValue,
      errorPct: errorPctOf(errorValue, actual),
      adjusted,
    });
  }

  const adjustedRows = rows.filter((r) => r.adjusted !== null);
  return {
    leadTime,
    rows,
    summary: summarise(rows.map((r) => ({ forecast: r.forecast, actual: r.actual }))),
    adjustedSummary:
      adjustedRows.length > 0
        ? summarise(
            adjustedRows.map((r) => ({ forecast: r.adjusted?.value ?? 0, actual: r.actual }))
          )
        : null,
  };
}

/** Compares the stored forecasts of every closed month with what was won in it. */
export function trackForecastAccuracy(input: TrackAccuracyInput): ForecastAccuracyReport {
  const ownerId = input.ownerId ?? null;
  const first = buildLeadTimeReport('first', input, ownerId);
  const thirtyDays = buildLeadTimeReport('thirtyDays', input, ownerId);

  let headline: ForecastLeadTime | null = null;
  if (thirtyDays.rows.length > 0) headline = 'thirtyDays';
  else if (first.rows.length > 0) headline = 'first';

  return { first, thirtyDays, headline };
}
