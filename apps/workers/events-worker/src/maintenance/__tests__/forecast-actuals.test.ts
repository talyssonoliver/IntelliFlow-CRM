import { describe, expect, it, vi } from 'vitest';
import {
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

  it('counts a won deal unless it was archived before the month ended', async () => {
    const { db } = makeDb({ scoredTenants: ['t1'] });

    await freezeClosedMonthActuals(db, now);

    expect(db.opportunity.findMany).toHaveBeenCalledWith({
      where: {
        tenantId: { in: ['t1'] },
        stage: 'CLOSED_WON',
        deletedAt: null,
        closedAt: { gte: NOV, lt: DEC },
        OR: [{ archivedAt: null }, { archivedAt: { gte: DEC } }],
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
