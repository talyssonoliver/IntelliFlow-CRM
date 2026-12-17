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
 * - Which wins: closed-won in the month, not deleted, and not archived before the month ended (an
 *   archived deal leaves the revenue figures; one archived after the month ended still counts).
 * - Each win keeps its close time: the tracker needs it to tell what was already won when a
 *   snapshot was captured.
 * - Written once: UNIQUE (tenant, month) plus `skipDuplicates`, and tenants already frozen are not
 *   read again, so later runs are cheap no-ops.
 * - A month the worker never reached (down for its whole following month) stays unfrozen and is not
 *   scored: a figure read later from live deals could already have moved.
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
      select: { tenantId: true; value: true; closedAt: true };
    }): Promise<Array<{ tenantId: string; value: unknown; closedAt: Date | null }>>;
  };
}

export interface FreezeResult {
  /** YYYY-MM-DD of the month this run looked at. */
  readonly period: string;
  /** Rows actually inserted this run. */
  readonly frozen: number;
  /** Tenants whose row the database refused; they stay unfrozen and are retried next run. */
  readonly failed: ReadonlyArray<{ readonly tenantId: string; readonly reason: string }>;
}

function money(value: unknown): number {
  if (value === null || value === undefined) return 0;
  const n = Number(String(value));
  return Number.isFinite(n) ? n : 0;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** The month that ended most recently before `now`. */
function lastClosedMonth(now: Date): Date {
  const current = startOfForecastPeriod(now);
  return new Date(Date.UTC(current.getUTCFullYear(), current.getUTCMonth() - 1, 1));
}

/** Freezes what last month won for every tenant whose forecast for it is stored. Safe to rerun. */
export async function freezeClosedMonthActuals(db: ActualsDb, now: Date): Promise<FreezeResult> {
  const period = lastClosedMonth(now);
  const periodEnd = nextForecastPeriodStart(period);
  const result = (frozen: number, failed: FreezeResult['failed'] = []): FreezeResult => ({
    period: forecastDay(period),
    frozen,
    failed,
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
  const pending = tenantIds.filter((id) => !done.has(id));
  if (pending.length === 0) return result(0);

  const won = await db.opportunity.findMany({
    where: {
      tenantId: { in: pending },
      stage: 'CLOSED_WON',
      deletedAt: null,
      closedAt: { gte: period, lt: periodEnd },
      // Archived before the month ended = out of that month; archived later = still counted.
      OR: [{ ...ACTIVE_OPPORTUNITY }, { archivedAt: { gte: periodEnd } }],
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
      actualValue: round2(wins.reduce((sum, win) => sum + win.wonValue, 0)),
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
  return result(frozen, failed);
}
