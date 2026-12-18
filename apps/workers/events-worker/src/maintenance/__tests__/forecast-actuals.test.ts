import { describe, expect, it, vi } from 'vitest';
import {
  BACKFILL_MONTHS,
  backfillClosedMonthActuals,
  freezeClosedMonthActuals,
  type ActualsDb,
  type FrozenActualRow,
} from '../forecast-actuals';

const NOV = new Date('2026-11-01T00:00:00Z');
const DEC = new Date('2026-12-01T00:00:00Z');

function makeDb(opts: {
  scoredTenants?: string[];
  frozenTenants?: string[];
  won?: Array<{ tenantId: string; value: unknown; closedAt: Date | null }>;
}) {
  const created: FrozenActualRow[] = [];
  const db = {
    forecastSnapshot: {
      findMany: vi
        .fn()
        .mockResolvedValue((opts.scoredTenants ?? []).map((tenantId) => ({ tenantId }))),
    },
    forecastPeriodActual: {
      findMany: vi
        .fn()
        .mockResolvedValue((opts.frozenTenants ?? []).map((tenantId) => ({ tenantId }))),
      createMany: vi.fn().mockImplementation(async ({ data }) => {
        created.push(...data);
        return { count: data.length };
      }),
    },
    opportunity: {
      findMany: vi.fn().mockResolvedValue(opts.won ?? []),
    },
  };
  return { db: db as unknown as ActualsDb & typeof db, created };
}

describe('freezeClosedMonthActuals (PG-074: freeze closed months)', () => {
  const now = new Date('2026-12-01T00:20:00Z');

  it('freezes last month once per tenant that has a stored forecast for it', async () => {
    const { db, created } = makeDb({
      scoredTenants: ['t1', 't2'],
      won: [
        { tenantId: 't1', value: '1000.50', closedAt: new Date('2026-11-03T10:00:00Z') },
        { tenantId: 't1', value: 2000, closedAt: new Date('2026-11-20T10:00:00Z') },
      ],
    });

    const result = await freezeClosedMonthActuals(db, now);

    expect(result).toEqual({ period: '2026-11-01', frozen: 2, failed: [] });
    expect(created).toEqual([
      {
        tenantId: 't1',
        period: NOV,
        actualValue: 3000.5,
        wonDealCount: 2,
        wins: [
          { closedAt: '2026-11-03T10:00:00.000Z', wonValue: 1000.5 },
          { closedAt: '2026-11-20T10:00:00.000Z', wonValue: 2000 },
        ],
      },
      // A month that won nothing is frozen as zero, so it is still scored.
      { tenantId: 't2', period: NOV, actualValue: 0, wonDealCount: 0, wins: [] },
    ]);
    expect(db.forecastPeriodActual.createMany).toHaveBeenCalledWith(
      expect.objectContaining({ skipDuplicates: true })
    );
  });

  // PG-074 review (frozen-total-arithmetic-mismatch): the reader (forecast-tracking.ts
  // reconciledWins) adds the wins in whole cents and rejects a month whose total differs by a
  // penny. A float sum rounded once drifts on large totals, so the month was never scored.
  it('adds the wins in whole cents, exactly as the accuracy reader reconciles them', async () => {
    const won = Array.from({ length: 1000 }, (_, i) => ({
      tenantId: 't1',
      value: '1000000000.01',
      closedAt: new Date(Date.UTC(2026, 10, 1 + (i % 28), 10)),
    }));
    const { db, created } = makeDb({ scoredTenants: ['t1'], won });

    await freezeClosedMonthActuals(db, now);

    const cents = created[0].wins.reduce((sum, w) => sum + Math.round(w.wonValue * 100), 0);
    expect(cents).toBe(1_000_000_000_010_00);
    expect(created[0].actualValue).toBe(cents / 100);
  });

  it('reads only last month, tenant-wide forecasts, and skips tenants already frozen', async () => {
    const { db, created } = makeDb({ scoredTenants: ['t1', 't2'], frozenTenants: ['t1'] });

    await freezeClosedMonthActuals(db, now);

    expect(db.forecastSnapshot.findMany).toHaveBeenCalledWith({
      where: { period: NOV, ownerId: null },
      select: { tenantId: true },
      distinct: ['tenantId'],
    });
    expect(db.forecastPeriodActual.findMany).toHaveBeenCalledWith({
      where: { period: NOV, tenantId: { in: ['t1', 't2'] } },
      select: { tenantId: true },
    });
    const where = db.opportunity.findMany.mock.calls[0][0].where;
    expect(where.tenantId).toEqual({ in: ['t2'] });
    expect(created.map((r) => r.tenantId)).toEqual(['t2']);
  });

  // The cases themselves run on the real database: tests/integration/
  // forecast-actuals-archive-periods.test.ts. This pins the query shape.
  it('counts a won deal unless its archive periods show it archived at the month end', async () => {
    const { db } = makeDb({ scoredTenants: ['t1'] });

    await freezeClosedMonthActuals(db, now);

    expect(db.opportunity.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: { in: ['t1'] },
        stage: 'CLOSED_WON',
        deletedAt: null,
        closedAt: { gte: NOV, lt: DEC },
        archivePeriods: {
          none: {
            archivedAt: { lt: DEC },
            OR: [{ unarchivedAt: null }, { unarchivedAt: { gte: DEC } }],
          },
        },
        // Legacy deals (no period rows): the current archivedAt decides.
        OR: [{ archivedAt: null }, { archivedAt: { gte: DEC } }, { archivePeriods: { some: {} } }],
      },
      select: { tenantId: true, value: true, closedAt: true },
    });
  });

  it('does nothing when no tenant forecast last month, or every one is frozen', async () => {
    const none = makeDb({});
    expect(await freezeClosedMonthActuals(none.db, now)).toEqual({
      period: '2026-11-01',
      frozen: 0,
      failed: [],
    });
    expect(none.db.forecastPeriodActual.findMany).not.toHaveBeenCalled();
    expect(none.db.opportunity.findMany).not.toHaveBeenCalled();

    const done = makeDb({ scoredTenants: ['t1'], frozenTenants: ['t1'] });
    expect(await freezeClosedMonthActuals(done.db, now)).toEqual({
      period: '2026-11-01',
      frozen: 0,
      failed: [],
    });
    expect(done.db.opportunity.findMany).not.toHaveBeenCalled();
    expect(done.db.forecastPeriodActual.createMany).not.toHaveBeenCalled();
  });

  it('reports the rows the database inserted, not the rows offered', async () => {
    const { db } = makeDb({ scoredTenants: ['t1', 't2'] });
    db.forecastPeriodActual.createMany.mockResolvedValueOnce({ count: 0 });

    expect(await freezeClosedMonthActuals(db, now)).toEqual({
      period: '2026-11-01',
      frozen: 1,
      failed: [],
    });
  });

  it("freezes each tenant on its own, so one tenant's bad row never blocks the others", async () => {
    const { db, created } = makeDb({
      scoredTenants: ['t1', 'bad', 't3'],
      won: [{ tenantId: 't3', value: 50, closedAt: new Date('2026-11-05T10:00:00Z') }],
    });
    const realInsert = db.forecastPeriodActual.createMany.getMockImplementation()!;
    db.forecastPeriodActual.createMany.mockImplementation(async (args) => {
      if (args.data.some((row: FrozenActualRow) => row.tenantId === 'bad')) {
        throw new Error('numeric field overflow');
      }
      return realInsert(args);
    });

    const result = await freezeClosedMonthActuals(db, now);

    expect(result).toEqual({
      period: '2026-11-01',
      frozen: 2,
      failed: [{ tenantId: 'bad', reason: 'numeric field overflow' }],
    });
    expect(created.map((r) => r.tenantId)).toEqual(['t1', 't3']);
    expect(created.find((r) => r.tenantId === 't3')?.actualValue).toBe(50);
    // One insert per tenant: a failure rolls back only that tenant's row.
    expect(db.forecastPeriodActual.createMany).toHaveBeenCalledTimes(3);
    for (const call of db.forecastPeriodActual.createMany.mock.calls) {
      expect(call[0].data).toHaveLength(1);
      expect(call[0].skipDuplicates).toBe(true);
    }
  });
});

describe('backfillClosedMonthActuals (PG-074: a month that was never frozen is not lost for good)', () => {
  const now = new Date('2026-12-01T00:20:00Z');
  const month = (iso: string) => new Date(`${iso}T00:00:00Z`);
  const iso = (d: Date) => d.toISOString().slice(0, 10);

  /** A database with a stored forecast per month, some months already frozen, some deals touched. */
  function makeHistory(opts: {
    forecasts: Record<string, string[]>; // month -> tenants with a tenant-wide snapshot
    frozen?: Record<string, string[]>; // month -> tenants already frozen
    touched?: Record<string, string[]>; // month -> tenants with a deal of it edited after it ended
    won?: Record<string, Array<{ tenantId: string; value: number; closedAt: string }>>;
  }) {
    const created: FrozenActualRow[] = [];
    const db = {
      forecastSnapshot: {
        findMany: vi.fn(async ({ where }: { where: { period: Date } }) =>
          (opts.forecasts[iso(where.period)] ?? []).map((tenantId) => ({ tenantId }))
        ),
      },
      forecastPeriodActual: {
        findMany: vi.fn(async ({ where }: { where: { period: Date } }) =>
          (opts.frozen?.[iso(where.period)] ?? []).map((tenantId) => ({ tenantId }))
        ),
        createMany: vi.fn(async ({ data }: { data: FrozenActualRow[] }) => {
          created.push(...data);
          return { count: data.length };
        }),
      },
      opportunity: {
        findMany: vi.fn(
          async ({ where }: { where: { closedAt: { gte: Date }; updatedAt?: unknown } }) => {
            const key = iso(where.closedAt.gte);
            if (where.updatedAt)
              return (opts.touched?.[key] ?? []).map((tenantId) => ({ tenantId }));
            return (opts.won?.[key] ?? []).map((w) => ({
              tenantId: w.tenantId,
              value: w.value,
              closedAt: new Date(w.closedAt),
            }));
          }
        ),
      },
    };
    return { db: db as unknown as ActualsDb & typeof db, created };
  }

  it('freezes the older closed months that were missed, up to the bound, never further back', async () => {
    const { db, created } = makeHistory({
      forecasts: { '2026-10-01': ['t1'], '2026-09-01': ['t1'], '2026-01-01': ['t1'] },
      won: { '2026-10-01': [{ tenantId: 't1', value: 700, closedAt: '2026-10-09T10:00:00Z' }] },
    });

    const results = await backfillClosedMonthActuals(db, now);

    expect(results.map((r) => r.period)).toEqual([
      '2026-10-01',
      '2026-09-01',
      '2026-08-01',
      '2026-07-01',
      '2026-06-01',
    ]);
    expect(results.length).toBe(BACKFILL_MONTHS - 1); // last month is the regular freeze's job
    expect(created.map((r) => iso(r.period)).sort()).toEqual(['2026-09-01', '2026-10-01']);
    expect(created.find((r) => iso(r.period) === '2026-10-01')).toMatchObject({
      actualValue: 700,
      wonDealCount: 1,
    });
    // January is beyond the bound: its forecasts are never even read.
    const read = db.forecastSnapshot.findMany.mock.calls.map((c) => iso(c[0].where.period));
    expect(read).not.toContain('2026-01-01');
    expect(read).not.toContain('2026-11-01');
  });

  it('does not touch a month that is already frozen', async () => {
    const { db, created } = makeHistory({
      forecasts: { '2026-10-01': ['t1'] },
      frozen: { '2026-10-01': ['t1'] },
    });
    await backfillClosedMonthActuals(db, now);
    expect(created).toEqual([]);
    expect(db.opportunity.findMany).not.toHaveBeenCalled();
  });

  it('leaves a month unfrozen for a tenant whose deals of it changed after it ended', async () => {
    // Its live deals can no longer show what the month won, so the month stays out of scoring.
    const { db, created } = makeHistory({
      forecasts: { '2026-10-01': ['t1', 't2'] },
      touched: { '2026-10-01': ['t1'] },
      won: { '2026-10-01': [{ tenantId: 't2', value: 50, closedAt: '2026-10-03T10:00:00Z' }] },
    });

    const results = await backfillClosedMonthActuals(db, now);

    const october = results.find((r) => r.period === '2026-10-01');
    expect(october).toMatchObject({ frozen: 1, skipped: ['t1'] });
    expect(created.map((r) => r.tenantId)).toEqual(['t2']);
    const touchedQuery = db.opportunity.findMany.mock.calls.find((c) => c[0].where.updatedAt)![0];
    expect(touchedQuery.where).toMatchObject({
      tenantId: { in: ['t1', 't2'] },
      closedAt: { gte: month('2026-10-01'), lt: month('2026-11-01') },
      updatedAt: { gte: month('2026-11-01') },
    });
  });

  it('keeps going when one month fails, and reports it', async () => {
    const { db, created } = makeHistory({
      forecasts: { '2026-10-01': ['t1'], '2026-09-01': ['t1'] },
    });
    const insert = db.forecastPeriodActual.createMany.getMockImplementation()!;
    db.forecastPeriodActual.createMany.mockImplementation(async (args) => {
      if (iso(args.data[0].period) === '2026-10-01') throw new Error('numeric field overflow');
      return insert(args);
    });

    const results = await backfillClosedMonthActuals(db, now);

    expect(results.find((r) => r.period === '2026-10-01')?.failed).toEqual([
      { tenantId: 't1', reason: 'numeric field overflow' },
    ]);
    expect(created.map((r) => iso(r.period))).toEqual(['2026-09-01']);
  });
});
