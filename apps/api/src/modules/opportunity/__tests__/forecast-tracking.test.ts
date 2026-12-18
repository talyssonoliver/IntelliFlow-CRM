/**
 * Forecast tracking (PG-079): tracked accuracy from stored snapshots, month forecasts next to the
 * latest adjustment, and which months can be adjusted. The clock is always passed in.
 */

import { describe, it, expect, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import type { PrismaClient } from '@intelliflow/db';
import {
  loadPeriodForecasts,
  loadTrackedAccuracy,
  resolveAdjustablePeriod,
  toTrackedAccuracy,
} from '../forecast-tracking';
import { trackForecastAccuracy } from '@intelliflow/domain';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const NOW = new Date('2026-12-12T10:00:00.000Z');

// No `opportunity` here on purpose: accuracy must never read deals live (PG-074, frozen months).
function makeDb(over: { snapshots?: unknown[]; actuals?: unknown[]; adjustments?: unknown[] }) {
  return {
    forecastSnapshot: { findMany: vi.fn().mockResolvedValue(over.snapshots ?? []) },
    forecastPeriodActual: { findMany: vi.fn().mockResolvedValue(over.actuals ?? []) },
    forecastAdjustment: { findMany: vi.fn().mockResolvedValue(over.adjustments ?? []) },
  };
}

/** A closed month's frozen actual, as the events-worker stores it. */
const frozen = (period: string, wins: Array<[closedAt: string, wonValue: number]>) => ({
  period: d(period),
  actualValue: { toString: () => String(wins.reduce((sum, [, wonValue]) => sum + wonValue, 0)) },
  wonDealCount: wins.length,
  wins: wins.map(([closedAt, wonValue]) => ({ closedAt, wonValue })),
});
const asPrisma = (db: unknown) => db as PrismaClient;

const snapshot = (period: string, day: string, forecast: number) => ({
  period: d(period),
  ownerId: null,
  snapshotDay: d(day),
  capturedAt: new Date(`${day}T05:00:00.000Z`),
  forecastValue: { toString: () => String(forecast) },
  committedValue: { toString: () => String(forecast / 2) },
});

describe('toTrackedAccuracy', () => {
  it('is null when no month has been scored', () => {
    const report = trackForecastAccuracy({
      snapshots: [],
      adjustments: [],
      closedWon: [],
      now: NOW,
    });
    expect(toTrackedAccuracy(report)).toBeNull();
  });

  it('is null when the scored months won nothing, so there is no honest percentage', () => {
    const report = trackForecastAccuracy({
      snapshots: [
        {
          period: d('2026-10-01'),
          ownerId: null,
          snapshotDay: d('2026-09-05'),
          capturedAt: new Date('2026-09-05T05:00:00.000Z'),
          forecastValue: 500,
          committedValue: 0,
        },
      ],
      adjustments: [],
      closedWon: [],
      now: NOW,
    });
    expect(toTrackedAccuracy(report)).toBeNull();
  });

  it('flags a score under the 85 target as at risk, and carries bias and rows', () => {
    const report = trackForecastAccuracy({
      snapshots: [
        {
          period: d('2026-10-01'),
          ownerId: null,
          snapshotDay: d('2026-09-05'),
          capturedAt: new Date('2026-09-05T05:00:00.000Z'),
          forecastValue: 1200,
          committedValue: 600,
        },
      ],
      adjustments: [
        {
          period: d('2026-10-01'),
          createdAt: new Date('2026-09-05T04:00:00.000Z'),
          adjustedValue: 1000,
        },
      ],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(toTrackedAccuracy(report)).toMatchObject({
      accuracy: 80,
      target: 85,
      isAtRisk: true,
      leadTime: 'thirtyDays',
      periods: 1,
      biasPct: 20,
      absErrorPct: 20,
      adjusted: { accuracy: 100, biasPct: 0, periods: 1 },
    });
    expect(toTrackedAccuracy(report)?.rows).toHaveLength(1);
  });

  it('falls back to the first snapshot when none was taken 30 days before month end', () => {
    const report = trackForecastAccuracy({
      snapshots: [
        {
          period: d('2026-10-01'),
          ownerId: null,
          snapshotDay: d('2026-10-20'),
          capturedAt: new Date('2026-10-20T05:00:00.000Z'),
          forecastValue: 900,
          committedValue: 0,
        },
      ],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(toTrackedAccuracy(report)?.leadTime).toBe('first');
  });

  it('is on target at or above 85', () => {
    const report = trackForecastAccuracy({
      snapshots: [
        {
          period: d('2026-10-01'),
          ownerId: null,
          snapshotDay: d('2026-09-05'),
          capturedAt: new Date('2026-09-05T05:00:00.000Z'),
          forecastValue: 900,
          committedValue: 0,
        },
      ],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    const tracked = toTrackedAccuracy(report);
    expect(tracked?.accuracy).toBe(90);
    expect(tracked?.isAtRisk).toBe(false);
    expect(tracked?.adjusted).toBeNull();
  });
});

describe('loadTrackedAccuracy', () => {
  it('is null, and reads nothing else, when no closed month has snapshots', async () => {
    const db = makeDb({});
    expect(await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW)).toBeNull();
    expect(db.forecastPeriodActual.findMany).not.toHaveBeenCalled();
    expect(db.forecastSnapshot.findMany.mock.calls[0][0].where).toEqual({
      tenantId: 'ten-1',
      ownerId: null,
      period: { lt: d('2026-12-01') },
    });
  });

  it("scores a closed month against that month's frozen actual", async () => {
    const db = makeDb({
      snapshots: [snapshot('2026-10-01', '2026-09-05', 1200)],
      actuals: [
        frozen('2026-10-01', [
          ['2026-10-03T10:00:00.000Z', 400],
          ['2026-10-30T23:59:00.000Z', 600],
        ]),
      ],
    });
    const tracked = await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW);

    expect(tracked).toMatchObject({ accuracy: 80, biasPct: 20, periods: 1 });
    expect(tracked?.rows[0]).toMatchObject({ period: '2026-10-01', forecast: 1200, actual: 1000 });
  });

  it('adds what was already won when the snapshot was captured to the forecast', async () => {
    // Captured 20 Oct 05:00 with 5,000 of open pipeline; 10,000 closed on the 5th, 5,000 on the 25th.
    const db = makeDb({
      snapshots: [snapshot('2026-10-01', '2026-10-20', 5000)],
      actuals: [
        frozen('2026-10-01', [
          ['2026-10-05T10:00:00.000Z', 10000],
          ['2026-10-25T10:00:00.000Z', 5000],
        ]),
      ],
    });
    const tracked = await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW);

    expect(tracked?.rows[0]).toMatchObject({ forecast: 15000, alreadyWon: 10000, actual: 15000 });
    expect(tracked?.accuracy).toBe(100);
  });

  it("reads only this tenant's frozen months inside the closed range, never the deals", async () => {
    const db = makeDb({ snapshots: [snapshot('2026-10-01', '2026-09-05', 1)] });
    await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW);
    expect(db.forecastPeriodActual.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'ten-1', period: { gte: d('2026-10-01'), lt: d('2026-12-01') } },
      select: { period: true, actualValue: true, wonDealCount: true, wins: true },
    });
    expect(db.forecastAdjustment.findMany.mock.calls[0][0].where.tenantId).toBe('ten-1');
  });

  it('does not score a closed month whose actual is not frozen yet', async () => {
    const snapshots = [
      snapshot('2026-10-01', '2026-09-05', 1000),
      snapshot('2026-11-01', '2026-10-05', 1000),
    ];
    const octOnly = makeDb({
      snapshots,
      actuals: [frozen('2026-10-01', [['2026-10-05T10:00:00.000Z', 1000]])],
    });
    const tracked = await loadTrackedAccuracy(asPrisma(octOnly), 'ten-1', NOW);
    expect(tracked?.periods).toBe(1);
    expect(tracked?.rows.map((r) => r.period)).toEqual(['2026-10-01']);

    expect(await loadTrackedAccuracy(asPrisma(makeDb({ snapshots })), 'ten-1', NOW)).toBeNull();
  });

  it('keeps a scored month exactly as frozen, whatever happens to its deals later', async () => {
    // The frozen row is the only source: archiving, restoring or editing a deal changes no input.
    const input = {
      snapshots: [snapshot('2026-10-01', '2026-10-20', 0)],
      actuals: [
        frozen('2026-10-01', [
          ['2026-10-05T10:00:00.000Z', 10000],
          ['2026-10-25T00:00:00.000Z', 5000],
        ]),
      ],
    };
    const before = await loadTrackedAccuracy(asPrisma(makeDb(input)), 'ten-1', NOW);
    const later = await loadTrackedAccuracy(
      asPrisma(makeDb(input)),
      'ten-1',
      new Date('2027-03-01T10:00:00.000Z')
    );
    expect(later?.rows[0]).toEqual(before?.rows[0]);
    expect(before?.rows[0]).toMatchObject({ actual: 15000, alreadyWon: 10000 });
  });

  it('includes the adjustment standing when the snapshot was captured as the adjusted score', async () => {
    const db = makeDb({
      snapshots: [snapshot('2026-10-01', '2026-09-05', 1200)],
      actuals: [frozen('2026-10-01', [['2026-10-05T00:00:00.000Z', 1000]])],
      adjustments: [
        {
          period: d('2026-10-01'),
          createdAt: new Date('2026-09-05T04:00:00.000Z'),
          adjustedValue: { toString: () => '1000' },
        },
      ],
    });
    const tracked = await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW);
    expect(tracked?.adjusted).toMatchObject({ accuracy: 100 });
  });

  describe('a frozen month whose wins do not reconcile (silent undercount)', () => {
    const OCT_GOOD = [['2026-10-05T10:00:00.000Z', 1000]] as Array<[string, number]>;
    const unreadable = (wins: unknown[], actualValue = 1100, wonDealCount = wins.length) => ({
      period: d('2026-10-01'),
      actualValue: { toString: () => String(actualValue) },
      wonDealCount,
      wins,
    });
    const novemberOk = frozen('2026-11-01', [['2026-11-05T10:00:00.000Z', 1000]]);
    const snapshots = [
      snapshot('2026-10-01', '2026-09-05', 1000),
      snapshot('2026-11-01', '2026-10-05', 1000),
    ];

    it.each([
      [
        'a win with an unreadable date, value or shape',
        unreadable([
          { closedAt: '2026-10-05T10:00:00.000Z', wonValue: 1000 },
          { closedAt: 'not a date', wonValue: 50 },
          { closedAt: '2026-10-06T10:00:00.000Z', wonValue: 'lots' },
          null,
        ]),
      ],
      ['wins that are not a list', unreadable('not an array' as unknown as unknown[], 1000, 1)],
      [
        'a win count that differs from wonDealCount',
        { ...frozen('2026-10-01', OCT_GOOD), wonDealCount: 2 },
      ],
      [
        'wins that do not add up to actualValue',
        {
          ...frozen('2026-10-01', OCT_GOOD),
          actualValue: { toString: () => '1500' },
        },
      ],
    ])('leaves the month out of the score: %s', async (_label, october) => {
      const db = makeDb({ snapshots, actuals: [october, novemberOk] });

      const tracked = await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW);

      // October is not scored at all (not counted at 1,000 against a truth it cannot show).
      expect(tracked?.periods).toBe(1);
      expect(tracked?.rows.map((r) => r.period)).toEqual(['2026-11-01']);
    });

    it('scores a month whose wins reconcile, with a rounding difference of under a penny', async () => {
      const db = makeDb({
        snapshots: [snapshot('2026-10-01', '2026-09-05', 1000)],
        actuals: [
          {
            ...frozen('2026-10-01', [
              ['2026-10-05T10:00:00.000Z', 0.1],
              ['2026-10-06T10:00:00.000Z', 0.2],
            ]),
            actualValue: { toString: () => '0.3' },
          },
        ],
      });
      const row = (await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW))?.rows[0];
      expect(row?.actual).toBeCloseTo(0.3, 10);
    });

    it('has nothing to score when the only closed month does not reconcile', async () => {
      const db = makeDb({
        snapshots: [snapshots[0]],
        actuals: [unreadable([null], 1000, 1)],
      });
      expect(await loadTrackedAccuracy(asPrisma(db), 'ten-1', NOW)).toBeNull();
    });
  });

  it('tolerates a client that returns nothing', async () => {
    const empty = makeDb({ snapshots: [snapshot('2026-10-01', '2026-09-05', 100)] });
    empty.forecastPeriodActual.findMany.mockResolvedValue(undefined);
    empty.forecastAdjustment.findMany.mockResolvedValue(undefined);
    expect(await loadTrackedAccuracy(asPrisma(empty), 'ten-1', NOW)).toBeNull(); // nothing frozen
  });
});

describe('loadPeriodForecasts', () => {
  const deals = [
    { value: 1000, probability: 50, stage: 'PROPOSAL', expectedCloseDate: d('2026-12-20') },
    { value: 2000, probability: 10, stage: 'PROSPECTING', expectedCloseDate: d('2027-01-10') },
    { value: 9999, probability: 90, stage: 'NEGOTIATION', expectedCloseDate: null },
  ];

  it('gives this month and next, the system forecast beside the latest adjustment', async () => {
    const db = makeDb({
      adjustments: [
        {
          period: d('2026-12-01'),
          adjustedValue: { toString: () => '700' },
          reason: 'newest',
          createdById: 'u1',
          createdAt: new Date('2026-12-11T09:00:00.000Z'),
        },
        {
          period: d('2026-12-01'),
          adjustedValue: { toString: () => '300' },
          reason: 'older',
          createdById: 'u1',
          createdAt: new Date('2026-12-01T09:00:00.000Z'),
        },
      ],
    });
    const result = await loadPeriodForecasts(asPrisma(db), 'ten-1', deals, NOW);

    expect(result).toEqual([
      {
        period: '2026-12',
        systemForecast: 500,
        committed: 1000,
        openDeals: 1,
        adjustment: {
          adjustedValue: 700,
          reason: 'newest',
          createdAt: '2026-12-11T09:00:00.000Z',
          createdById: 'u1',
        },
      },
      { period: '2027-01', systemForecast: 200, committed: 0, openDeals: 1, adjustment: null },
    ]);
    const args = db.forecastAdjustment.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      tenantId: 'ten-1',
      period: { in: [d('2026-12-01'), d('2027-01-01')] },
    });
    expect(args.orderBy).toEqual({ createdAt: 'desc' });
  });

  it('rolls into the next year in December', async () => {
    const db = makeDb({});
    const result = await loadPeriodForecasts(
      asPrisma(db),
      'ten-1',
      [],
      new Date('2026-12-31T23:00:00.000Z')
    );
    expect(result.map((r) => r.period)).toEqual(['2026-12', '2027-01']);
  });

  it('tolerates a client that returns nothing', async () => {
    const db = makeDb({});
    db.forecastAdjustment.findMany.mockResolvedValue(undefined);
    const result = await loadPeriodForecasts(asPrisma(db), 'ten-1', deals, NOW);
    expect(result.every((r) => r.adjustment === null)).toBe(true);
  });
});

describe('resolveAdjustablePeriod', () => {
  it('accepts this month and next month, the same two months the forecast offers', () => {
    expect(resolveAdjustablePeriod('2026-12', NOW).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(resolveAdjustablePeriod('2027-01', NOW).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('follows the clock in UTC across a month rollover', () => {
    const rolled = new Date('2027-01-01T00:00:01.000Z');
    expect(resolveAdjustablePeriod('2027-01', rolled).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z'
    );
    expect(resolveAdjustablePeriod('2027-02', rolled).toISOString()).toBe(
      '2027-02-01T00:00:00.000Z'
    );
    expect(() => resolveAdjustablePeriod('2026-12', rolled)).toThrow(/already closed/);
    const lastSecond = new Date('2026-12-31T23:59:59.000Z');
    expect(() => resolveAdjustablePeriod('2027-02', lastSecond)).toThrow(/this month or next/);
  });

  it('refuses a month that is already scored', () => {
    expect(() => resolveAdjustablePeriod('2026-11', NOW)).toThrow(TRPCError);
    expect(() => resolveAdjustablePeriod('2026-11', NOW)).toThrow(/already closed/);
  });

  it('refuses any month after next month', () => {
    expect(() => resolveAdjustablePeriod('2027-02', NOW)).toThrow(TRPCError);
    expect(() => resolveAdjustablePeriod('2027-02', NOW)).toThrow(/this month or next/);
    expect(() => resolveAdjustablePeriod('2028-01', NOW)).toThrow(/this month or next/);
  });

  it('refuses a key that is not a month', () => {
    expect(() => resolveAdjustablePeriod('2026-13', NOW)).toThrow(/month like/);
  });
});
