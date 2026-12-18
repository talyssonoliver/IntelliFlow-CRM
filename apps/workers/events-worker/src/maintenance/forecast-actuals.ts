/**
 * Closed-month actuals (PG-074, owner ruling 2026-12-17: "freeze closed months").
 *
 * Forecast accuracy compares the stored forecasts of a month with what it won. Reading the won
 * deals live meant a later change to a deal (archived after its month, then restored, or edited)
 * moved a month that had already been scored. So the first run after a month ends stores what it
 * won, once, and the accuracy tracker scores a closed month from that row only.
 *
 * - Which tenants: those with a tenant-wide forecast snapshot for the month (only those months are
 *   scored). A tenant that won nothing gets a zero row, so the month is still scored.
 * - Which wins: closed-won in the month, not deleted, and not archived at the month's end, read
 *   from the deal's archive periods (an archived deal leaves the revenue figures; one archived and
 *   restored within the month, or archived only after it ended, still counts).
 * - Each win keeps its close time: the tracker needs it to tell what was already won when a
 *   snapshot was captured.
 * - Written once: UNIQUE (tenant, month) plus `skipDuplicates`, and tenants already frozen are not
 *   read again, so later runs are cheap no-ops.
 * - A month the worker never reached (down for its whole following month, or one that predates this
 *   job) is caught up by backfillClosedMonthActuals, up to BACKFILL_MONTHS months back. A
 *   backfilled month is rebuilt from live deals, so it is frozen only for a tenant none of whose
 *   deals closed in that month has changed since it ended. A deal edited, archived, deleted or
 *   reopened later can no longer show what the month won, and a deal that left CLOSED_WON leaves no
 *   trace to find: those months cannot be reconstructed reliably, stay unfrozen, and are not scored.
 */

import { forecastDay, nextForecastPeriodStart, startOfForecastPeriod } from '@intelliflow/domain';
import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';

export interface FrozenWin {
  /** ISO time the deal closed. */
  readonly closedAt: string;
  readonly wonValue: number;
}

export interface FrozenActualRow {
  tenantId: string;
  period: Date;
  actualValue: number;
  wonDealCount: number;
  wins: FrozenWin[];
}

export interface ActualsDb {
  forecastSnapshot: {
    findMany(args: {
      where: { period: Date; ownerId: null };
      select: { tenantId: true };
      distinct: ['tenantId'];
    }): Promise<Array<{ tenantId: string }>>;
  };
  forecastPeriodActual: {
    findMany(args: {
      where: { period: Date; tenantId: { in: string[] } };
      select: { tenantId: true };
    }): Promise<Array<{ tenantId: string }>>;
    createMany(args: { data: FrozenActualRow[]; skipDuplicates: true }): Promise<{ count: number }>;
  };
  opportunity: {
    findMany(args: {
      where: Record<string, unknown>;
      select: { tenantId: true; value: true; closedAt: true } | { tenantId: true };
      distinct?: ['tenantId'];
    }): Promise<Array<{ tenantId: string; value?: unknown; closedAt?: Date | null }>>;
  };
}

export interface FreezeResult {
  /** YYYY-MM-DD of the month this run looked at. */
  readonly period: string;
  /** Rows actually inserted this run. */
  readonly frozen: number;
  /** Tenants whose row the database refused; they stay unfrozen and are retried next run. */
  readonly failed: ReadonlyArray<{ readonly tenantId: string; readonly reason: string }>;
  /** Backfill only: tenants whose deals of the month changed after it ended, so it stays unfrozen. */
  readonly skipped?: readonly string[];
}

/** How many closed months back the catch-up looks, counting last month (which the regular run owns). */
export const BACKFILL_MONTHS = 6;

function money(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(String(value));
  return Number.isFinite(n) ? n : 0;
}

/**
 * The total of the wins, added in whole cents: the exact arithmetic the accuracy reader reconciles
 * with (forecast-tracking.ts reconciledWins). A float sum rounded once drifts by a penny on large
 * totals, and a month whose total does not reconcile is never scored.
 */
function totalOf(wins: readonly FrozenWin[]): number {
  return wins.reduce((cents, win) => cents + Math.round(win.wonValue * 100), 0) / 100;
}

/** The closed month `monthsBack` months before the current one (1 = the month that just ended). */
function closedMonth(now: Date, monthsBack: number): Date {
  const current = startOfForecastPeriod(now);
  return new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - monthsBack, 1));
}

/** Freezes what last month won for every tenant whose forecast for it is stored. Safe to rerun. */
export function freezeClosedMonthActuals(db: ActualsDb, now: Date): Promise<FreezeResult> {
  return freezeMonth(db, closedMonth(now, 1), false);
}

/**
 * Catches up the closed months before last month (2 to BACKFILL_MONTHS months back) that were never
 * frozen, one month at a time, newest first. A failure in one month is reported in its result and
 * never stops the others. Months it cannot reconstruct reliably stay unfrozen (see the header).
 */
export async function backfillClosedMonthActuals(
  db: ActualsDb,
  now: Date
): Promise<FreezeResult[]> {
  const results: FreezeResult[] = [];
  for (let back = 2; back <= BACKFILL_MONTHS; back++) {
    results.push(await freezeMonth(db, closedMonth(now, back), true));
  }
  return results;
}

/**
 * Deals that were not archived at the month's end. Archived over the end = out of that month;
 * archived and restored within it, or archived only after it ended = still counted.
 *
 * The archive periods (opportunity_archive_periods) record when a deal was archived and restored,
 * so they decide. Opportunity.archivedAt holds only the current state: a deal archived before the
 * end and restored before the freeze runs reads as live there. It decides only for a legacy deal
 * archived before the periods were recorded, which has no period rows.
 */
function liveAtMonthEnd(periodEnd: Date): Record<string, unknown> {
  return {
    archivePeriods: {
      none: {
        archivedAt: { lt: periodEnd },
        OR: [{ unarchivedAt: null }, { unarchivedAt: { gte: periodEnd } }],
      },
    },
    OR: [
      { ...ACTIVE_OPPORTUNITY },
      { archivedAt: { gte: periodEnd } },
      { archivePeriods: { some: {} } },
    ],
  };
}

/**
 * Tenants with a deal that closed in the month and has been changed since the month ended. Archive
 * and unarchive stamp updatedAt too, so a deal archived or restored since then counts as changed:
 * the month is skipped (never wrongly frozen), even where its archive periods could rebuild it.
 */
async function tenantsChangedSince(
  db: ActualsDb,
  tenantIds: string[],
  period: Date,
  periodEnd: Date
): Promise<Set<string>> {
  const touched = await db.opportunity.findMany({
    where: {
      tenantId: { in: tenantIds },
      closedAt: { gte: period, lt: periodEnd },
      updatedAt: { gte: periodEnd },
    },
    select: { tenantId: true },
    distinct: ['tenantId'],
  });
  return new Set(touched.map((t) => t.tenantId));
}

async function freezeMonth(
  db: ActualsDb,
  period: Date,
  reconstructed: boolean
): Promise<FreezeResult> {
  const periodEnd = nextForecastPeriodStart(period);
  const result = (
    frozen: number,
    failed: FreezeResult['failed'] = [],
    skipped: readonly string[] = []
  ): FreezeResult => ({
    period: forecastDay(period),
    frozen,
    failed,
    ...(skipped.length > 0 ? { skipped } : {}),
  });

  const scored = await db.forecastSnapshot.findMany({
    where: { period, ownerId: null },
    select: { tenantId: true },
    distinct: ['tenantId'],
  });
  const tenantIds = [...new Set(scored.map((s) => s.tenantId))];
  if (tenantIds.length === 0) return result(0);

  const already = await db.forecastPeriodActual.findMany({
    where: { period, tenantId: { in: tenantIds } },
    select: { tenantId: true },
  });
  const done = new Set(already.map((a) => a.tenantId));
  const notFrozen = tenantIds.filter((id) => !done.has(id));
  if (notFrozen.length === 0) return result(0);

  // A month rebuilt long after it ended is trusted only where nothing of it has changed since.
  const changed = reconstructed
    ? await tenantsChangedSince(db, notFrozen, period, periodEnd)
    : new Set<string>();
  const pending = notFrozen.filter((id) => !changed.has(id));
  const skipped = notFrozen.filter((id) => changed.has(id));
  if (pending.length === 0) return result(0, [], skipped);

  const won = await db.opportunity.findMany({
    where: {
      tenantId: { in: pending },
      stage: 'CLOSED_WON',
      deletedAt: null,
      closedAt: { gte: period, lt: periodEnd },
      ...liveAtMonthEnd(periodEnd),
    },
    select: { tenantId: true, value: true, closedAt: true },
  });

  const winsByTenant = new Map<string, FrozenWin[]>();
  for (const deal of won) {
    if (!deal.closedAt) continue;
    const wins = winsByTenant.get(deal.tenantId) ?? [];
    wins.push({ closedAt: deal.closedAt.toISOString(), wonValue: money(deal.value) });
    winsByTenant.set(deal.tenantId, wins);
  }

  const rows: FrozenActualRow[] = pending.map((tenantId) => {
    const wins = (winsByTenant.get(tenantId) ?? []).sort((a, b) =>
      a.closedAt.localeCompare(b.closedAt)
    );
    return {
      tenantId,
      period,
      actualValue: totalOf(wins),
      wonDealCount: wins.length,
      wins,
    };
  });

  // One insert per tenant: a row the database rejects (a sum past the column's precision, a failed
  // CHECK) leaves that tenant unfrozen for the next run and never blocks the others' months.
  let frozen = 0;
  const failed: Array<{ tenantId: string; reason: string }> = [];
  for (const row of rows) {
    try {
      const inserted = await db.forecastPeriodActual.createMany({
        data: [row],
        skipDuplicates: true,
      });
      frozen += inserted.count;
    } catch (error) {
      failed.push({
        tenantId: row.tenantId,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result(frozen, failed, skipped);
}
