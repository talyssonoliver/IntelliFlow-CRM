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
 * - capturedAt is `now`, which the caller takes before this runs, so it precedes every read. It is
 *   written on each row instead of left to the column default (the insert time): a deal won between
 *   the read and the insert would otherwise be in the snapshot AND counted as already won by the
 *   scorer (wins closed before capturedAt), a permanent double count.
 * - Every active or trial tenant gets a tenant-wide row per month, a zero one when its open pipeline
 *   is empty, so a month with no open deals is still scored (not silently left out of accuracy).
 * - Cheap: one grouped query per month (rows grouped by tenant, owner, stage, probability), never
 *   a read of individual deals.
 */

import {
  FORECAST_METHOD_VERSION,
  forecastContribution,
  nextForecastPeriodStart,
  startOfForecastPeriod,
} from '@intelliflow/domain';
import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';

export const SNAPSHOT_INSERT_BATCH = 500;

const CLOSED_STAGES = ['CLOSED_WON', 'CLOSED_LOST'] as const;

/** Tenants that get a snapshot; a suspended one is left out. */
const LIVE_TENANT_STATUSES = ['ACTIVE', 'TRIAL'] as const;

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
  /** When the pipeline was read (taken before the read), not when the row is inserted. */
  capturedAt: Date;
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
  tenant: {
    findMany(args: {
      where: { status: { in: string[] } };
      select: { id: true };
    }): Promise<Array<{ id: string }>>;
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
): Array<Omit<SnapshotRow, 'capturedAt'>> {
  const perOwner = new Map<string, Totals>();
  const perTenant = new Map<string, Totals>();

  for (const group of groups) {
    const value = money(group._sum.value);
    const { forecast, committed } = forecastContribution(value, group.probability, group.stage);
    const deals = group._count._all;
    add(perOwner, `${group.tenantId}\u0000${group.ownerId}`, forecast, committed, deals);
    add(perTenant, group.tenantId, forecast, committed, deals);
  }

  const rows: Array<Omit<SnapshotRow, 'capturedAt'>> = [];
  const toRow = (
    tenantId: string,
    ownerId: string | null,
    t: Totals
  ): Omit<SnapshotRow, 'capturedAt'> => ({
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

/**
 * Captures today's snapshots for the current and next month. Safe to run any number of times.
 * `now` must be taken by the caller before calling: it is the capture time stamped on every row.
 */
export async function captureForecastSnapshots(db: SnapshotDb, now: Date): Promise<SnapshotResult> {
  const snapshotDay = snapshotDayOf(now);
  const capturedAt = now;
  const rows: SnapshotRow[] = [];
  const tenants = await db.tenant.findMany({
    where: { status: { in: [...LIVE_TENANT_STATUSES] } },
    select: { id: true },
  });

  for (const period of snapshotPeriods(now)) {
    const groups = await db.opportunity.groupBy({
      by: ['tenantId', 'ownerId', 'stage', 'probability'],
      where: {
        deletedAt: null,
        // PG-074: an archived deal leaves the live forecast, so it leaves the stored one too.
        ...ACTIVE_OPPORTUNITY,
        stage: { notIn: [...CLOSED_STAGES] },
        expectedCloseDate: { gte: period, lt: nextForecastPeriodStart(period) },
      },
      _sum: { value: true },
      _count: { _all: true },
    });
    const built = buildSnapshotRows(groups, period, snapshotDay);
    rows.push(...built.map((row) => ({ ...row, capturedAt })));

    // A tenant with no open deal this month has no row above: store its zero forecast.
    const withWideRow = new Set(built.filter((r) => r.ownerId === null).map((r) => r.tenantId));
    for (const { id: tenantId } of tenants) {
      if (withWideRow.has(tenantId)) continue;
      rows.push({
        tenantId,
        period,
        ownerId: null,
        snapshotDay,
        forecastValue: 0,
        committedValue: 0,
        openDealCount: 0,
        methodVersion: FORECAST_METHOD_VERSION,
        capturedAt,
      });
    }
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
