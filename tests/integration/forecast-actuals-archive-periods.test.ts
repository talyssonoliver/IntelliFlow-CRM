/**
 * PG-074 review (incorrect-historical-archive-predicate): a closed month is frozen with the deals
 * that were live AT its end. Whether a deal was archived then is read from its archive periods
 * (opportunity_archive_periods); Opportunity.archivedAt holds only the current state, so it decides
 * only for a legacy deal that has no period rows.
 *
 * Runs the real freeze against the local test database (DATABASE_URL); skips when it is not set.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import {
  backfillClosedMonthActuals,
  freezeClosedMonthActuals,
  type ActualsDb,
} from '../../apps/workers/events-worker/src/maintenance/forecast-actuals';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = `pg074fc_${Date.now()}`;
const USER = `${RUN}_u`;

const at = (iso: string) => new Date(`${iso}Z`);
const NOV = at('2026-11-01T00:00:00');
const OCT = at('2026-10-01T00:00:00');
/** The regular freeze runs just after November ended. */
const AFTER_NOV = at('2026-12-01T00:20:00');
/** A catch-up run late enough that October is a backfill month. */
const BACKFILL_RUN = at('2026-12-01T00:30:00');

interface Archive {
  archivedAt: string;
  unarchivedAt?: string;
}

describeDb('closed-month actuals read archive history (real database)', () => {
  let prisma: PrismaClient;
  const tenants: string[] = [];

  async function newTenant(
    label: string,
    period: Date
  ): Promise<{ id: string; accountId: string }> {
    const id = `${RUN}_${label}`;
    tenants.push(id);
    await prisma.tenant.create({ data: { id, name: id, slug: id } });
    const accountId = (
      await prisma.account.create({ data: { name: 'Acme', tenantId: id, ownerId: USER } })
    ).id;
    // A tenant-wide forecast for the month, so the month is one that gets frozen.
    await prisma.forecastSnapshot.create({
      data: {
        tenantId: id,
        period,
        ownerId: null,
        snapshotDay: period,
        forecastValue: 1000,
        committedValue: 500,
        openDealCount: 1,
        methodVersion: 'weighted-v1',
      },
    });
    return { id, accountId };
  }

  /** A deal won in the month, with its archive history and current archive state. */
  async function wonDeal(
    tenant: { id: string; accountId: string },
    value: number,
    closedAt: string,
    history: Archive[] | 'legacy',
    legacyArchivedAt: string | null = null
  ): Promise<string> {
    const id = randomUUID();
    const periods = history === 'legacy' ? [] : history;
    const open = periods.find((p) => !p.unarchivedAt);
    const current = history === 'legacy' ? legacyArchivedAt : (open?.archivedAt ?? null);
    await prisma.opportunity.create({
      data: {
        id,
        name: `Deal ${value}`,
        value,
        stage: 'CLOSED_WON',
        closedAt: at(closedAt),
        tenantId: tenant.id,
        ownerId: USER,
        accountId: tenant.accountId,
        archivedAt: current ? at(current) : null,
      },
    });
    for (const p of periods) {
      await prisma.opportunityArchivePeriod.create({
        data: {
          tenantId: tenant.id,
          opportunityId: id,
          archivedAt: at(p.archivedAt),
          unarchivedAt: p.unarchivedAt ? at(p.unarchivedAt) : null,
        },
      });
    }
    return id;
  }

  const frozenRow = (tenantId: string, period: Date) =>
    prisma.forecastPeriodActual.findUnique({ where: { tenantId_period: { tenantId, period } } });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    const home = `${RUN}_home`;
    tenants.push(home);
    await prisma.tenant.create({ data: { id: home, name: home, slug: home } });
    await prisma.user.create({
      data: { id: USER, tenantId: home, email: `${USER}@example.invalid`, name: 'Seed User' },
    });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.forecastPeriodActual.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.forecastSnapshot.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.opportunityArchivePeriod.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.opportunity.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.account.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.tenant.deleteMany({ where: { id: { in: tenants } } });
    await prisma.$disconnect();
  });

  it('freezes the deals live at the month end, whatever happened to them since', async () => {
    const t = await newTenant('freeze', NOV);
    // Archived and restored within the month: live at its end, counted.
    await wonDeal(t, 100, '2026-11-05T10:00:00', [
      { archivedAt: '2026-11-10T09:00:00', unarchivedAt: '2026-11-20T09:00:00' },
    ]);
    // Restored a second before the month ended: live at its end, counted.
    await wonDeal(t, 200, '2026-11-06T10:00:00', [
      { archivedAt: '2026-11-25T09:00:00', unarchivedAt: '2026-11-30T23:59:59' },
    ]);
    // Archived before the month ended, restored after it (before the freeze ran): out.
    await wonDeal(t, 300, '2026-11-07T10:00:00', [
      { archivedAt: '2026-11-25T09:00:00', unarchivedAt: '2026-12-01T00:10:00' },
    ]);
    // Archived only after the month ended (still archived now): counted.
    await wonDeal(t, 400, '2026-11-08T10:00:00', [{ archivedAt: '2026-12-01T00:05:00' }]);
    // Archived before the end, restored after, archived again after: out.
    await wonDeal(t, 800, '2026-11-09T10:00:00', [
      { archivedAt: '2026-11-25T09:00:00', unarchivedAt: '2026-12-01T00:01:00' },
      { archivedAt: '2026-12-01T00:02:00' },
    ]);
    // Legacy deals, no period rows: archivedAt decides.
    await wonDeal(t, 1600, '2026-11-10T10:00:00', 'legacy', '2026-11-15T10:00:00'); // out
    await wonDeal(t, 3200, '2026-11-11T10:00:00', 'legacy', '2026-12-01T00:03:00'); // counted
    await wonDeal(t, 6400, '2026-11-12T10:00:00', 'legacy', null); // counted

    const result = await freezeClosedMonthActuals(prisma as unknown as ActualsDb, AFTER_NOV);

    expect(result.failed).toEqual([]);
    const row = await frozenRow(t.id, NOV);
    // 100 + 200 (restored within the month) + 400 (archived only after it) + 3200 + 6400 (legacy).
    expect(row?.wonDealCount).toBe(5);
    expect(Number(row?.actualValue)).toBe(100 + 200 + 400 + 3200 + 6400);
  });

  it('a backfilled month uses the same history', async () => {
    const t = await newTenant('backfill', OCT);
    await wonDeal(t, 10, '2026-10-05T10:00:00', [
      { archivedAt: '2026-10-25T09:00:00', unarchivedAt: '2026-10-26T09:00:00' },
    ]);
    await wonDeal(t, 20, '2026-10-06T10:00:00', [{ archivedAt: '2026-10-28T09:00:00' }]);
    // Nothing of October changed after it ended (no updatedAt past November 1): reconstructable.
    await prisma.$executeRaw`UPDATE opportunities SET "updatedAt" = ${at('2026-10-29T00:00:00')}
      WHERE "tenantId" = ${t.id}`;

    const results = await backfillClosedMonthActuals(prisma as unknown as ActualsDb, BACKFILL_RUN);

    expect(results.find((r) => r.period === '2026-10-01')?.failed).toEqual([]);
    const row = await frozenRow(t.id, OCT);
    expect(row?.wonDealCount).toBe(1);
    expect(Number(row?.actualValue)).toBe(10);
  });
});
