/**
 * Forecast tracking (PG-079): tracked accuracy, month forecasts and manual adjustments.
 *
 * Replaces the synthetic back-test that used to fill `forecastAccuracy`. Accuracy now compares the
 * snapshots the events-worker stored (`forecast_snapshots`) with what was actually closed-won once
 * a month ended. With no closed month to compare yet it is `null`, never a made-up number.
 *
 * Reads go through the caller's tenant-scoped client and also name the tenant explicitly.
 */

import { TRPCError } from '@trpc/server';
import {
  FORECAST_ACCURACY_TARGET,
  forecastDay,
  forecastForPeriod,
  forecastPeriodKey,
  nextForecastPeriodStart,
  parseForecastPeriod,
  startOfForecastPeriod,
  trackForecastAccuracy,
  type ForecastAccuracyReport,
  type ForecastDealInput,
  type ForecastLeadTime,
  type PeriodAccuracy,
} from '@intelliflow/domain';
import { ACTIVE_OPPORTUNITY, type PrismaClient } from '@intelliflow/db';

type DecimalLike = { toString(): string } | number | string | null | undefined;

function toNumber(value: DecimalLike): number {
  if (value === null || value === undefined) return 0;
  const n = Number(String(value));
  return Number.isFinite(n) ? n : 0;
}

export interface TrackedAccuracy {
  readonly accuracy: number;
  readonly target: number;
  readonly isAtRisk: boolean;
  /** Which lead time the headline uses: 30 days before the month ended, else the first snapshot. */
  readonly leadTime: ForecastLeadTime;
  /** Closed months scored. */
  readonly periods: number;
  /** Positive = the forecast ran high. */
  readonly biasPct: number | null;
  readonly absErrorPct: number | null;
  /** The adjusted forecasts alone, over the months that had one; null when none did. */
  readonly adjusted: {
    readonly accuracy: number | null;
    readonly biasPct: number | null;
    readonly periods: number;
  } | null;
  readonly rows: readonly PeriodAccuracy[];
}

/** The API shape of a report: null while there is nothing real to show. */
export function toTrackedAccuracy(report: ForecastAccuracyReport): TrackedAccuracy | null {
  if (report.headline === null) return null;
  const lead = report.headline === 'thirtyDays' ? report.thirtyDays : report.first;
  if (lead.summary.accuracy === null) return null;
  return {
    accuracy: lead.summary.accuracy,
    target: FORECAST_ACCURACY_TARGET,
    isAtRisk: lead.summary.accuracy < FORECAST_ACCURACY_TARGET,
    leadTime: report.headline,
    periods: lead.summary.periods,
    biasPct: lead.summary.biasPct,
    absErrorPct: lead.summary.absErrorPct,
    adjusted: lead.adjustedSummary
      ? {
          accuracy: lead.adjustedSummary.accuracy,
          biasPct: lead.adjustedSummary.biasPct,
          periods: lead.adjustedSummary.periods,
        }
      : null,
    rows: lead.rows,
  };
}

/** Tracked accuracy for the tenant, or null when no closed month has stored forecasts. */
export async function loadTrackedAccuracy(
  db: PrismaClient,
  tenantId: string,
  now: Date
): Promise<TrackedAccuracy | null> {
  const currentPeriod = startOfForecastPeriod(now);

  const snapshots =
    (await db.forecastSnapshot.findMany({
      where: { tenantId, ownerId: null, period: { lt: currentPeriod } },
      select: {
        period: true,
        ownerId: true,
        snapshotDay: true,
        capturedAt: true,
        forecastValue: true,
        committedValue: true,
      },
      orderBy: [{ period: 'asc' }, { capturedAt: 'asc' }],
    })) ?? [];
  if (snapshots.length === 0) return null;

  const firstPeriod = snapshots.reduce(
    (min, s) => (s.period.getTime() < min.getTime() ? s.period : min),
    snapshots[0].period
  );

  const [won, adjustments] = await Promise.all([
    db.opportunity.findMany({
      where: {
        tenantId,
        stage: 'CLOSED_WON',
        deletedAt: null,
        closedAt: { gte: firstPeriod, lt: currentPeriod },
        // PG-074: a won deal counts for its month unless it was archived before the month ended
        // (the tracker applies that per month). One archived before the first scored month ended
        // can count for no month, so it is not read.
        OR: [
          { ...ACTIVE_OPPORTUNITY },
          { archivedAt: { gte: nextForecastPeriodStart(firstPeriod) } },
        ],
      },
      select: { value: true, closedAt: true, archivedAt: true },
    }),
    db.forecastAdjustment.findMany({
      where: { tenantId, period: { gte: firstPeriod, lt: currentPeriod } },
      select: { period: true, createdAt: true, adjustedValue: true },
    }),
  ]);

  // One entry per won deal, with its close time: the tracker needs it to tell what was already
  // won when a snapshot was captured.
  const closedWon = (won ?? []).flatMap((deal) =>
    deal.closedAt
      ? [
          {
            period: startOfForecastPeriod(deal.closedAt),
            wonValue: toNumber(deal.value),
            closedAt: deal.closedAt,
            archivedAt: deal.archivedAt ?? null,
          },
        ]
      : []
  );

  const report = trackForecastAccuracy({
    snapshots: snapshots.map((s) => ({
      period: s.period,
      ownerId: s.ownerId,
      snapshotDay: s.snapshotDay,
      capturedAt: s.capturedAt,
      forecastValue: toNumber(s.forecastValue),
      committedValue: toNumber(s.committedValue),
    })),
    adjustments: (adjustments ?? []).map((a) => ({
      period: a.period,
      createdAt: a.createdAt,
      adjustedValue: toNumber(a.adjustedValue),
    })),
    closedWon,
    now,
  });
  return toTrackedAccuracy(report);
}

export interface PeriodForecastView {
  /** "YYYY-MM" */
  readonly period: string;
  /** What the open pipeline forecasts for the month right now (weighted). */
  readonly systemForecast: number;
  readonly committed: number;
  readonly openDeals: number;
  /** The latest manual adjustment for the month, if any. */
  readonly adjustment: {
    readonly adjustedValue: number;
    readonly reason: string;
    readonly createdAt: string;
    readonly createdById: string;
  } | null;
}

/** The months the forecast offers and an adjustment may target: this month and next, in UTC. */
export function adjustablePeriods(now: Date): [Date, Date] {
  const current = startOfForecastPeriod(now);
  return [current, nextForecastPeriodStart(current)];
}

/** The current and next month: the system forecast next to the latest adjustment. */
export async function loadPeriodForecasts(
  db: PrismaClient,
  tenantId: string,
  deals: readonly ForecastDealInput[],
  now: Date
): Promise<PeriodForecastView[]> {
  const periods = adjustablePeriods(now);

  const adjustments =
    (await db.forecastAdjustment.findMany({
      where: { tenantId, period: { in: periods } },
      orderBy: { createdAt: 'desc' },
      select: {
        period: true,
        adjustedValue: true,
        reason: true,
        createdById: true,
        createdAt: true,
      },
    })) ?? [];

  return periods.map((period) => {
    const live = forecastForPeriod(deals, period);
    const latest = adjustments.find((a) => forecastDay(a.period) === forecastDay(period));
    return {
      period: forecastPeriodKey(period),
      systemForecast: live.forecast,
      committed: live.committed,
      openDeals: live.openDeals,
      adjustment: latest
        ? {
            adjustedValue: toNumber(latest.adjustedValue),
            reason: latest.reason,
            createdAt: latest.createdAt.toISOString(),
            createdById: latest.createdById,
          }
        : null,
    };
  });
}

/**
 * The month an adjustment may target: this month or next, the same two the forecast offers. The
 * page can stay open across a month rollover, so this is the guarantee that a closed month, which
 * is already scored, never takes an adjustment.
 */
export function resolveAdjustablePeriod(key: string, now: Date): Date {
  const period = parseForecastPeriod(key);
  if (!period) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Use a month like 2026-12' });
  }
  const [current, next] = adjustablePeriods(now);
  if (period.getTime() < current.getTime()) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'That month has already closed and is scored: pick this month or next',
    });
  }
  if (period.getTime() > next.getTime()) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Only this month or next can be adjusted',
    });
  }
  return period;
}
