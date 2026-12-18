/**
 * Daily forecast snapshots (PG-079): one row per tenant (and per owner with open deals) per month
 * per day, for the current and the next month. Every test pins `now`.
 */

import { describe, it, expect, vi } from 'vitest';
import { trackForecastAccuracy } from '@intelliflow/domain';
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
type SnapshotLike = {
  ownerId: string | null;
  period: Date;
  snapshotDay: Date;
  capturedAt: Date;
  forecastValue: number;
  committedValue: number;
};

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

function makeDb(groupsByCall: Group[][] = [[], []], tenants: string[] = []) {
  const groupBy = vi.fn();
  for (const g of groupsByCall) groupBy.mockResolvedValueOnce(g);
  groupBy.mockResolvedValue([]);
  return {
    opportunity: { groupBy },
    tenant: { findMany: vi.fn().mockResolvedValue(tenants.map((id) => ({ id }))) },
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

  it('leaves archived deals out of both months, as the live forecast does (PG-074)', async () => {
    const db = makeDb();
    await captureForecastSnapshots(db, NOW);

    const [first, second] = db.opportunity.groupBy.mock.calls.map((c) => c[0]);
    expect(first.where.archivedAt).toBeNull();
    expect(second.where.archivedAt).toBeNull();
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

  it('writes nothing when there is no tenant and no open deal', async () => {
    const db = makeDb();
    const result = await captureForecastSnapshots(db, NOW);
    expect(result).toEqual({ offered: 0, inserted: 0 });
    expect(db.forecastSnapshot.createMany).not.toHaveBeenCalled();
  });

  describe('a tenant with an empty pipeline (C4)', () => {
    it('stores a zero tenant-wide row per month, so its accuracy has a forecast to compare', async () => {
      const db = makeDb([[], []], ['ten-empty']);
      const result = await captureForecastSnapshots(db, NOW);

      expect(result).toEqual({ offered: 2, inserted: 2 });
      const rows = db.forecastSnapshot.createMany.mock.calls[0][0].data;
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          tenantId: 'ten-empty',
          ownerId: null,
          forecastValue: 0,
          committedValue: 0,
          openDealCount: 0,
        });
      }
      expect(rows.map((r: { period: Date }) => r.period.toISOString())).toEqual([
        '2026-12-01T00:00:00.000Z',
        '2027-01-01T00:00:00.000Z',
      ]);
    });

    it('reads only active and trial tenants, and adds a zero row only where there is no row yet', async () => {
      const db = makeDb([[group({ tenantId: 'ten-busy' })], []], ['ten-busy', 'ten-empty']);
      await captureForecastSnapshots(db, NOW);

      expect(db.tenant.findMany.mock.calls[0][0].where).toEqual({
        status: { in: ['ACTIVE', 'TRIAL'] },
      });
      const rows = db.forecastSnapshot.createMany.mock.calls[0][0].data as Array<{
        tenantId: string;
        ownerId: string | null;
        period: Date;
        openDealCount: number;
      }>;
      const wide = (tenantId: string) =>
        rows.filter((r) => r.tenantId === tenantId && r.ownerId === null);
      // ten-busy: December from its deals, January a zero row. ten-empty: two zero rows.
      expect(wide('ten-busy').map((r) => r.openDealCount)).toEqual([2, 0]);
      expect(wide('ten-empty').map((r) => r.openDealCount)).toEqual([0, 0]);
    });
  });

  describe('capturedAt is taken before the pipeline is read (C1)', () => {
    const WON_AT = new Date(NOW.getTime() + 1000); // won in the gap after the read
    const INSERTED_AT = new Date(NOW.getTime() + 2000); // what CURRENT_TIMESTAMP would stamp

    it('stamps every row with the moment before the read, not left to the insert default', async () => {
      const db = makeDb([[group()], [group({ probability: 20 })]], ['ten-1']);
      await captureForecastSnapshots(db, NOW);
      const rows = db.forecastSnapshot.createMany.mock.calls[0][0].data;
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) expect(row.capturedAt).toEqual(NOW);
    });

    it('does not count a deal won between the read and the insert twice', async () => {
      // A GBP 100k deal at 50% is open when read; it is won a second later; the insert
      // lands a second after that. A row with no capturedAt takes the insert time.
      const stored: SnapshotLike[] = [];
      const db = makeDb(
        [
          [group({ stage: 'PROPOSAL', probability: 50, value: '100000.00', _count: { _all: 1 } })],
          [],
        ],
        ['ten-1']
      );
      db.forecastSnapshot.createMany.mockImplementation(async ({ data }) => {
        stored.push(
          ...data.map((r: SnapshotLike) => ({ ...r, capturedAt: r.capturedAt ?? INSERTED_AT }))
        );
        return { count: data.length };
      });
      await captureForecastSnapshots(db, NOW);

      const tenantWide = stored.filter(
        (r) => r.ownerId === null && r.period.getTime() === DEC.getTime()
      );
      const report = trackForecastAccuracy({
        snapshots: tenantWide.map((r) => ({
          period: r.period,
          ownerId: r.ownerId,
          snapshotDay: r.snapshotDay,
          capturedAt: r.capturedAt,
          forecastValue: r.forecastValue,
          committedValue: r.committedValue,
        })),
        adjustments: [],
        closedWon: [{ period: DEC, wonValue: 100000, closedAt: WON_AT }],
        now: new Date('2027-01-05T00:00:00.000Z'),
      });

      const row = report.first.rows[0];
      expect(row.alreadyWon).toBe(0);
      expect(row.forecast).toBe(50000);
      expect(row.actual).toBe(100000);
    });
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
