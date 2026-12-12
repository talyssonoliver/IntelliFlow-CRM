/**
 * Daily forecast snapshots (PG-079): one row per tenant (and per owner with open deals) per month
 * per day, for the current and the next month. Every test pins `now`.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  SNAPSHOT_INSERT_BATCH,
  buildSnapshotRows,
  captureForecastSnapshots,
  snapshotDayOf,
  snapshotPeriods,
  type PipelineGroup,
} from '../forecast-snapshots';

const NOW = new Date('2026-12-12T10:30:00.000Z');
const DEC = new Date('2026-12-01T00:00:00.000Z');
const DAY = new Date('2026-12-12T00:00:00.000Z');

type Group = PipelineGroup & { _count: { _all: number } };

function group(over: Partial<Group> & { value?: unknown } = {}): Group {
  const { value, ...rest } = over;
  return {
    tenantId: 'ten-1',
    ownerId: 'u1',
    stage: 'PROPOSAL',
    probability: 50,
    _sum: { value: value === undefined ? '1000.00' : value },
    _count: { _all: 2 },
    ...rest,
  };
}

function makeDb(groupsByCall: Group[][] = [[], []]) {
  const groupBy = vi.fn();
  for (const g of groupsByCall) groupBy.mockResolvedValueOnce(g);
  groupBy.mockResolvedValue([]);
  return {
    opportunity: { groupBy },
    forecastSnapshot: {
      createMany: vi.fn().mockImplementation(async ({ data }) => ({ count: data.length })),
    },
  };
}

describe('snapshotPeriods / snapshotDayOf', () => {
  it('covers the current and the next month', () => {
    expect(snapshotPeriods(NOW).map((p) => p.toISOString())).toEqual([
      '2026-12-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
    ]);
  });

  it('rolls the year over in December and stays in UTC', () => {
    expect(snapshotPeriods(new Date('2026-12-31T23:59:59.000Z'))[1].toISOString()).toBe(
      '2027-01-01T00:00:00.000Z'
    );
  });

  it('takes the UTC day', () => {
    expect(snapshotDayOf(new Date('2026-12-12T23:59:59.999Z')).toISOString()).toBe(
      '2026-12-12T00:00:00.000Z'
    );
  });
});

describe('buildSnapshotRows', () => {
  it('weights each stage group by its probability and totals the tenant and the owner', () => {
    const rows = buildSnapshotRows(
      [
        group({ stage: 'PROPOSAL', probability: 50, value: '1000.00', _count: { _all: 2 } }),
        group({ stage: 'PROSPECTING', probability: 10, value: '3000.00', _count: { _all: 3 } }),
      ],
      DEC,
      DAY
    );
    const tenantRow = rows.find((r) => r.ownerId === null)!;
    expect(tenantRow).toMatchObject({
      tenantId: 'ten-1',
      period: DEC,
      snapshotDay: DAY,
      forecastValue: 800, // 1000*0.5 + 3000*0.1
      committedValue: 1000, // only the PROPOSAL group is committed
      openDealCount: 5,
      methodVersion: 'weighted-v1',
    });
    const ownerRow = rows.find((r) => r.ownerId === 'u1')!;
    expect(ownerRow.forecastValue).toBe(800);
  });

  it('counts PROPOSAL and NEGOTIATION as committed, nothing earlier', () => {
    const rows = buildSnapshotRows(
      [
        group({ stage: 'NEGOTIATION', probability: 80, value: '100' }),
        group({ stage: 'QUALIFICATION', probability: 20, value: '500' }),
        group({ stage: 'NEEDS_ANALYSIS', probability: 30, value: '500' }),
      ],
      DEC,
      DAY
    );
    expect(rows.find((r) => r.ownerId === null)!.committedValue).toBe(100);
  });

  it('keeps tenants apart and splits a tenant by owner', () => {
    const rows = buildSnapshotRows(
      [
        group({ tenantId: 'ten-1', ownerId: 'u1', value: '100', probability: 100 }),
        group({ tenantId: 'ten-1', ownerId: 'u2', value: '200', probability: 100 }),
        group({ tenantId: 'ten-2', ownerId: 'u9', value: '999', probability: 100 }),
      ],
      DEC,
      DAY
    );
    const forecast = (t: string, o: string | null) =>
      rows.find((r) => r.tenantId === t && r.ownerId === o)?.forecastValue;
    expect(forecast('ten-1', null)).toBe(300);
    expect(forecast('ten-1', 'u1')).toBe(100);
    expect(forecast('ten-1', 'u2')).toBe(200);
    expect(forecast('ten-2', null)).toBe(999);
    expect(rows).toHaveLength(5);
  });

  it('treats a missing or unreadable sum as 0 and rounds to pennies', () => {
    const rows = buildSnapshotRows(
      [
        group({ value: null, ownerId: 'u1' }),
        group({ value: 'not a number', ownerId: 'u2' }),
        group({ value: '10.005', probability: 33, ownerId: 'u3' }),
      ],
      DEC,
      DAY
    );
    expect(rows.find((r) => r.ownerId === 'u1')!.forecastValue).toBe(0);
    expect(rows.find((r) => r.ownerId === 'u2')!.forecastValue).toBe(0);
    expect(rows.find((r) => r.ownerId === 'u3')!.forecastValue).toBe(3.3);
  });

  it('reads a Decimal-like sum', () => {
    const decimalLike = { toString: () => '250.50' };
    const rows = buildSnapshotRows([group({ value: decimalLike, probability: 100 })], DEC, DAY);
    expect(rows[0].forecastValue).toBe(250.5);
  });

  it('makes no rows when there are no open deals', () => {
    expect(buildSnapshotRows([], DEC, DAY)).toEqual([]);
  });
});

describe('captureForecastSnapshots', () => {
  it('asks for open, expected-to-close deals of each of the two months, grouped', async () => {
    const db = makeDb();
    await captureForecastSnapshots(db, NOW);

    expect(db.opportunity.groupBy).toHaveBeenCalledTimes(2);
    const [first, second] = db.opportunity.groupBy.mock.calls.map((c) => c[0]);
    expect(first.by).toEqual(['tenantId', 'ownerId', 'stage', 'probability']);
    expect(first.where.deletedAt).toBeNull();
    expect(first.where.stage.notIn).toEqual(['CLOSED_WON', 'CLOSED_LOST']);
    expect(first.where.expectedCloseDate).toEqual({
      gte: new Date('2026-12-01T00:00:00.000Z'),
      lt: new Date('2027-01-01T00:00:00.000Z'),
    });
    expect(second.where.expectedCloseDate).toEqual({
      gte: new Date('2027-01-01T00:00:00.000Z'),
      lt: new Date('2027-02-01T00:00:00.000Z'),
    });
  });

  it('inserts with skipDuplicates so a second run on the same day changes nothing', async () => {
    const db = makeDb([[group()], [group({ probability: 20 })]]);
    const result = await captureForecastSnapshots(db, NOW);

    expect(result.offered).toBe(4); // (tenant + owner) x 2 months
    const call = db.forecastSnapshot.createMany.mock.calls[0][0];
    expect(call.skipDuplicates).toBe(true);
    expect(
      call.data.every((r: { snapshotDay: Date }) => r.snapshotDay.getTime() === DAY.getTime())
    ).toBe(true);
    const periods = new Set(call.data.map((r: { period: Date }) => r.period.toISOString()));
    expect(periods).toEqual(new Set(['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z']));
  });

  it('reports only the rows the database really inserted', async () => {
    const db = makeDb([[group()], []]);
    db.forecastSnapshot.createMany.mockResolvedValue({ count: 0 });
    const result = await captureForecastSnapshots(db, NOW);
    expect(result).toEqual({ offered: 2, inserted: 0 });
  });

  it('writes nothing when no tenant has an open deal in either month', async () => {
    const db = makeDb();
    const result = await captureForecastSnapshots(db, NOW);
    expect(result).toEqual({ offered: 0, inserted: 0 });
    expect(db.forecastSnapshot.createMany).not.toHaveBeenCalled();
  });

  it('inserts in bounded batches', async () => {
    const many = Array.from({ length: SNAPSHOT_INSERT_BATCH + 10 }, (_, i) =>
      group({ tenantId: `ten-${i}`, ownerId: 'u1' })
    );
    const db = makeDb([many, []]);
    await captureForecastSnapshots(db, NOW);
    const sizes = db.forecastSnapshot.createMany.mock.calls.map((c) => c[0].data.length);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(SNAPSHOT_INSERT_BATCH);
    expect(sizes.reduce((a: number, b: number) => a + b, 0)).toBe((SNAPSHOT_INSERT_BATCH + 10) * 2);
  });
});
