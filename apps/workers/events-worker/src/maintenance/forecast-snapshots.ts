/**
 * Daily forecast snapshots (PG-079).
 *
 * Once a day (the first run after 00:00 UTC) this stores what the open pipeline forecasts for the
 * current month and the next one, per tenant and per owner with open deals. The accuracy tracker
 * later compares those stored numbers with what was actually won, so they must be taken as they
 * were, never recomputed afterwards.
 *
 * - forecastValue  = sum(value x probability / 100) of open deals expected to close in the month.
 * - committedValue = sum(value) of those deals in the late stages (PROPOSAL, NEGOTIATION).
 *   Both come from `forecastContribution` in the domain, shared with the live forecast page.
 * - Deals without an expected close date cannot be placed in a month and are not counted.
 * - Idempotent per day: the unique key (tenant, month, owner, day) plus `skipDuplicates` turn
 *   every later run of the same day into a no-op. Two unique indexes back it (one for owner rows,
 *   a partial one for the tenant-wide row where the owner is NULL).
 * - Cheap: one grouped query per month (rows grouped by tenant, owner, stage, probability), never
 *   a read of individual deals.
 */

import {
  FORECAST_METHOD_VERSION,
  forecastContribution,
  nextForecastPeriodStart,
  startOfForecastPeriod,
} from '@intelliflow/domain';

export const SNAPSHOT_INSERT_BATCH = 500;

const CLOSED_STAGES = ['CLOSED_WON', 'CLOSED_LOST'] as const;

export interface PipelineGroup {
  tenantId: string;
  ownerId: string;
  stage: string;
  probability: number;
  _sum: { value: unknown };
}

export interface SnapshotRow {
  tenantId: string;
  period: Date;
  ownerId: string | null;
  snapshotDay: Date;
  forecastValue: number;
  committedValue: number;
  openDealCount: number;
  methodVersion: string;
}

export interface SnapshotDb {
  opportunity: {
    groupBy(args: {
      by: string[];
      where: Record<string, unknown>;
      _sum: { value: true };
      _count: { _all: true };
    }): Promise<Array<PipelineGroup & { _count: { _all: number } }>>;
  };
  forecastSnapshot: {
    createMany(args: { data: SnapshotRow[]; skipDuplicates: true }): Promise<{ count: number }>;
  };
}

export interface SnapshotResult {
  /** Rows offered to the database (already-taken ones are skipped there). */
  readonly offered: number;
  /** Rows actually inserted this run. */
  readonly inserted: number;
}

interface Totals {
  forecast: number;
  committed: number;
  deals: number;
}

function money(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(String(value));
  return Number.isFinite(n) ? n : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function add(
  map: Map<string, Totals>,
  key: string,
  forecast: number,
  committed: number,
  deals: number
) {
  const totals = map.get(key) ?? { forecast: 0, committed: 0, deals: 0 };
  totals.forecast += forecast;
  totals.committed += committed;
  totals.deals += deals;
  map.set(key, totals);
}

/** The months a snapshot covers on `now`: this month and the next. */
export function snapshotPeriods(now: Date): Date[] {
  const current = startOfForecastPeriod(now);
  return [current, nextForecastPeriodStart(current)];
}

/** UTC midnight of the day `now` falls on. */
export function snapshotDayOf(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/** Folds the grouped pipeline of one month into tenant-wide and per-owner snapshot rows. */
export function buildSnapshotRows(
  groups: ReadonlyArray<PipelineGroup & { _count: { _all: number } }>,
  period: Date,
  snapshotDay: Date
): SnapshotRow[] {
  const perOwner = new Map<string, Totals>();
  const perTenant = new Map<string, Totals>();

  for (const group of groups) {
    const value = money(group._sum.value);
    const { forecast, committed } = forecastContribution(value, group.probability, group.stage);
    const deals = group._count._all;
    add(perOwner, `${group.tenantId}\u0000${group.ownerId}`, forecast, committed, deals);
    add(perTenant, group.tenantId, forecast, committed, deals);
  }

  const rows: SnapshotRow[] = [];
  const toRow = (tenantId: string, ownerId: string | null, t: Totals): SnapshotRow => ({
    tenantId,
    period,
    ownerId,
    snapshotDay,
    forecastValue: round2(t.forecast),
    committedValue: round2(t.committed),
    openDealCount: t.deals,
    methodVersion: FORECAST_METHOD_VERSION,
  });
  for (const [tenantId, totals] of perTenant) rows.push(toRow(tenantId, null, totals));
  for (const [key, totals] of perOwner) {
    const [tenantId, ownerId] = key.split('\u0000');
    rows.push(toRow(tenantId, ownerId, totals));
  }
  return rows;
}

/** Captures today's snapshots for the current and next month. Safe to run any number of times. */
export async function captureForecastSnapshots(db: SnapshotDb, now: Date): Promise<SnapshotResult> {
  const snapshotDay = snapshotDayOf(now);
  const rows: SnapshotRow[] = [];

  for (const period of snapshotPeriods(now)) {
    const groups = await db.opportunity.groupBy({
      by: ['tenantId', 'ownerId', 'stage', 'probability'],
      where: {
        deletedAt: null,
        stage: { notIn: [...CLOSED_STAGES] },
        expectedCloseDate: { gte: period, lt: nextForecastPeriodStart(period) },
      },
      _sum: { value: true },
      _count: { _all: true },
    });
    rows.push(...buildSnapshotRows(groups, period, snapshotDay));
  }

  let inserted = 0;
  for (let i = 0; i < rows.length; i += SNAPSHOT_INSERT_BATCH) {
    const result = await db.forecastSnapshot.createMany({
      data: rows.slice(i, i + SNAPSHOT_INSERT_BATCH),
      skipDuplicates: true,
    });
    inserted += result.count;
  }
  return { offered: rows.length, inserted };
}
