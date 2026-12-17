/**
 * Forecast accuracy tracker (PG-079): stored forecasts vs what was actually closed-won.
 * Every test passes its own pinned `now`; nothing reads the wall clock.
 */

import { describe, it, expect } from 'vitest';
import {
  FORECAST_COMMIT_STAGES,
  FORECAST_METHOD_VERSION,
  forecastContribution,
  forecastForPeriod,
  forecastPeriodKey,
  parseForecastPeriod,
  forecastDay,
  nextForecastPeriodStart,
  startOfForecastPeriod,
  trackForecastAccuracy,
  type ForecastAdjustmentInput,
  type ForecastSnapshotInput,
} from '../ForecastAccuracy';

const d = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

function snap(
  period: string,
  day: string,
  forecastValue: number,
  over: Partial<ForecastSnapshotInput> = {}
): ForecastSnapshotInput {
  return {
    period: d(period),
    ownerId: null,
    snapshotDay: d(day),
    capturedAt: new Date(`${day}T06:00:00.000Z`),
    forecastValue,
    committedValue: forecastValue / 2,
    ...over,
  };
}

const NOW = new Date('2026-12-12T10:00:00.000Z');

describe('period helpers', () => {
  it('finds the month start and the next month start in UTC', () => {
    expect(startOfForecastPeriod(new Date('2026-12-31T23:59:59.999Z')).toISOString()).toBe(
      '2026-12-01T00:00:00.000Z'
    );
    expect(nextForecastPeriodStart(d('2026-12-01')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(nextForecastPeriodStart(d('2026-02-01')).toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  it('formats a day', () => {
    expect(forecastDay(new Date('2026-12-12T23:00:00.000Z'))).toBe('2026-12-12');
  });

  it('has a method version to stamp snapshots with', () => {
    expect(FORECAST_METHOD_VERSION).toBe('weighted-v1');
  });
});

describe('trackForecastAccuracy: nothing to score', () => {
  it('has no headline and no rows without snapshots', () => {
    const report = trackForecastAccuracy({
      snapshots: [],
      adjustments: [],
      closedWon: [],
      now: NOW,
    });
    expect(report.headline).toBeNull();
    expect(report.first.rows).toEqual([]);
    expect(report.first.summary.accuracy).toBeNull();
    expect(report.thirtyDays.summary.periods).toBe(0);
  });

  it('does not score a month that has not ended yet', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-12-01', '2026-11-20', 1000)],
      adjustments: [],
      closedWon: [{ period: d('2026-12-01'), wonValue: 900 }],
      now: NOW, // 12 Dec: December is still open
    });
    expect(report.headline).toBeNull();
    expect(report.first.rows).toHaveLength(0);
  });

  it('scores a month the moment it has ended', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-11-01', '2026-10-15', 1000)],
      adjustments: [],
      closedWon: [{ period: d('2026-11-01'), wonValue: 800 }],
      now: new Date('2026-12-01T00:00:00.000Z'),
    });
    expect(report.first.rows).toHaveLength(1);
  });

  it('ignores snapshots of other owners when scoring the tenant', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-11-01', '2026-10-15', 500, { ownerId: 'u1' })],
      adjustments: [],
      closedWon: [{ period: d('2026-11-01'), wonValue: 800 }],
      now: NOW,
    });
    expect(report.first.rows).toHaveLength(0);
  });

  it('scores one owner when asked for that owner', () => {
    const report = trackForecastAccuracy({
      snapshots: [
        snap('2026-11-01', '2026-10-15', 500, { ownerId: 'u1' }),
        snap('2026-11-01', '2026-10-15', 9999),
      ],
      adjustments: [],
      closedWon: [{ period: d('2026-11-01'), wonValue: 400 }],
      now: NOW,
      ownerId: 'u1',
    });
    expect(report.first.rows[0].forecast).toBe(500);
  });
});

describe('trackForecastAccuracy: lead times', () => {
  const snapshots = [
    snap('2026-10-01', '2026-09-05', 1000), // first snapshot of October
    snap('2026-10-01', '2026-10-01', 1100),
    snap('2026-10-01', '2026-10-01', 1100, {
      capturedAt: new Date('2026-10-01T18:00:00.000Z'),
    }),
    snap('2026-10-01', '2026-10-02', 1200), // last on or before 2 Oct (31 Oct end - 30 days = 2 Oct)
    snap('2026-10-01', '2026-10-20', 1500), // too late for the 30 day point
  ];

  it('uses the first snapshot ever taken for the month', () => {
    const report = trackForecastAccuracy({
      snapshots,
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.first.rows[0]).toMatchObject({ snapshotDay: '2026-09-05', forecast: 1000 });
  });

  it('uses the last snapshot on or before 30 days before the month ended', () => {
    const report = trackForecastAccuracy({
      snapshots,
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    // October ends 1 Nov 00:00; 30 days earlier is 2 Oct.
    expect(report.thirtyDays.rows[0]).toMatchObject({ snapshotDay: '2026-10-02', forecast: 1200 });
  });

  it('has no 30 day point when every snapshot is too late', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-10-20', 1500)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.thirtyDays.rows).toHaveLength(0);
    expect(report.first.rows).toHaveLength(1);
    expect(report.headline).toBe('first');
  });

  it('headlines the 30 day point when it exists', () => {
    const report = trackForecastAccuracy({
      snapshots,
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.headline).toBe('thirtyDays');
  });
});

describe('trackForecastAccuracy: error and bias', () => {
  it('divides the error by what was actually won, to one decimal', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 8)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 7 }],
      now: NOW,
    });
    // 1 over on 7 won = 14.285...% -> 14.3 (dividing by the forecast would give 12.5)
    expect(report.first.rows[0].errorPct).toBe(14.3);
    expect(report.first.summary.biasPct).toBe(14.3);
    expect(report.first.summary.accuracy).toBe(85.7);
  });

  it('reports a signed error: over-forecast is positive', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 1200)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.first.rows[0]).toMatchObject({ actual: 1000, errorValue: 200, errorPct: 20 });
    expect(report.first.summary).toMatchObject({
      periods: 1,
      absErrorPct: 20,
      biasPct: 20,
      accuracy: 80,
    });
  });

  it('reports under-forecasting as negative bias', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 750)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.first.rows[0].errorPct).toBe(-25);
    expect(report.first.summary.biasPct).toBe(-25);
    expect(report.first.summary.accuracy).toBe(75);
  });

  it('lets over- and under-forecasts cancel in bias but not in accuracy', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-09-01', '2026-08-05', 1200), snap('2026-10-01', '2026-09-05', 800)],
      adjustments: [],
      closedWon: [
        { period: d('2026-09-01'), wonValue: 1000 },
        { period: d('2026-10-01'), wonValue: 1000 },
      ],
      now: NOW,
    });
    expect(report.first.summary.biasPct).toBe(0);
    expect(report.first.summary.absErrorPct).toBe(20);
    expect(report.first.summary.accuracy).toBe(80);
  });

  it('floors accuracy at zero for a wild miss', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 5000)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.first.summary.accuracy).toBe(0);
  });

  it('counts a month that forecast something and won nothing as a miss, with no percentage', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-09-01', '2026-08-05', 500), snap('2026-10-01', '2026-09-05', 1000)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    const september = report.first.rows.find((r) => r.period === '2026-09-01');
    expect(september).toMatchObject({ actual: 0, errorValue: 500, errorPct: null });
    expect(report.first.summary.absErrorPct).toBe(50); // 500 / 1000
  });

  it('has no accuracy when nothing was won in any scored month', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 500)],
      adjustments: [],
      closedWon: [],
      now: NOW,
    });
    expect(report.first.summary).toMatchObject({ periods: 1, accuracy: null, biasPct: null });
  });

  it('sums won value reported in several rows of the same month', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 1000)],
      adjustments: [],
      closedWon: [
        { period: d('2026-10-01'), wonValue: 400 },
        { period: d('2026-10-01'), wonValue: 600 },
      ],
      now: NOW,
    });
    expect(report.first.rows[0].actual).toBe(1000);
  });

  it('orders rows by month', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 1), snap('2026-08-01', '2026-07-05', 1)],
      adjustments: [],
      closedWon: [],
      now: NOW,
    });
    expect(report.first.rows.map((r) => r.period)).toEqual(['2026-08-01', '2026-10-01']);
  });
});

describe('trackForecastAccuracy: wins already booked at capture', () => {
  const closed = (iso: string, wonValue: number) => ({
    period: d('2026-10-01'),
    wonValue,
    closedAt: new Date(iso),
  });

  it('adds revenue already won before the snapshot to the forecast, which counts open deals only', () => {
    // Tracking starts on 20 Oct: 10,000 is already won, the open pipeline says 5,000 more, and
    // exactly 5,000 more is won. The forecast was right; it must not score as 10,000 out.
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-10-20', 5000)],
      adjustments: [],
      closedWon: [
        closed('2026-10-05T10:00:00.000Z', 10000),
        closed('2026-10-25T10:00:00.000Z', 5000),
      ],
      now: NOW,
    });
    expect(report.first.rows[0]).toMatchObject({
      forecast: 15000,
      alreadyWon: 10000,
      actual: 15000,
      errorValue: 0,
      errorPct: 0,
    });
    expect(report.first.summary).toMatchObject({ accuracy: 100, biasPct: 0 });
  });

  it('counts a win closed after the capture as won after it, not already booked', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-10-20', 5000)],
      adjustments: [],
      closedWon: [closed('2026-10-20T06:00:01.000Z', 5000)],
      now: NOW,
    });
    expect(report.first.rows[0]).toMatchObject({ forecast: 5000, alreadyWon: 0, errorValue: 0 });
  });

  it('puts an adjustment on the same footing', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-10-20', 5000)],
      adjustments: [
        {
          period: d('2026-10-01'),
          createdAt: new Date('2026-10-20T05:00:00.000Z'),
          adjustedValue: 4000,
        },
      ],
      closedWon: [
        closed('2026-10-05T10:00:00.000Z', 10000),
        closed('2026-10-25T10:00:00.000Z', 4000),
      ],
      now: NOW,
    });
    expect(report.first.rows[0].adjusted).toEqual({ value: 14000, errorValue: 0, errorPct: 0 });
  });

  it('does not double count pipeline won between the adjustment and the snapshot', () => {
    // 10,000 adjusted on 5 Oct for the open pipeline, that pipeline is won on 10 Oct, and the
    // snapshot is taken on 20 Oct. The adjustment was right: adjusted must be 10,000, 0% out.
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-10-20', 0)],
      adjustments: [
        {
          period: d('2026-10-01'),
          createdAt: new Date('2026-10-05T09:00:00.000Z'),
          adjustedValue: 10000,
        },
      ],
      closedWon: [closed('2026-10-10T10:00:00.000Z', 10000)],
      now: NOW,
    });
    const row = report.first.rows[0];
    expect(row.adjusted).toEqual({ value: 10000, errorValue: 0, errorPct: 0 });
    expect(row.forecast).toBe(10000);
    expect(row.alreadyWon).toBe(10000);
  });

  it('treats a win with no close time as won after the capture (nothing is booked early)', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-09-05', 1200)],
      adjustments: [],
      closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
      now: NOW,
    });
    expect(report.first.rows[0]).toMatchObject({ forecast: 1200, alreadyWon: 0 });
  });
});

describe('trackForecastAccuracy: archived won deals (PG-074)', () => {
  // October is scored: tracking starts on 20 Oct with 5,000 open; 10,000 was won on 5 Oct.
  const won = (archivedAt: string | null) => ({
    period: d('2026-10-01'),
    wonValue: 10000,
    closedAt: new Date('2026-10-05T10:00:00.000Z'),
    archivedAt: archivedAt === null ? null : new Date(archivedAt),
  });
  const score = (archivedAt: string | null) =>
    trackForecastAccuracy({
      snapshots: [snap('2026-10-01', '2026-10-20', 5000)],
      adjustments: [
        {
          period: d('2026-10-01'),
          createdAt: new Date('2026-10-20T05:00:00.000Z'),
          adjustedValue: 4000,
        },
      ],
      closedWon: [won(archivedAt), { ...won(null), wonValue: 5000, closedAt: d('2026-10-25') }],
      now: NOW,
    }).first.rows[0];

  it('keeps a scored month as it was when a won deal is archived after the month ended', () => {
    const live = score(null);
    const archivedLater = score('2026-11-15T09:00:00.000Z');

    expect(archivedLater).toEqual(live);
    expect(archivedLater).toMatchObject({ actual: 15000, alreadyWon: 10000, forecast: 15000 });
  });

  it('counts a deal archived on the first instant of the next month as still in its month', () => {
    expect(score('2026-11-01T00:00:00.000Z')).toEqual(score(null));
  });

  it('leaves a won deal archived before its month ended out of actual and already won', () => {
    const row = score('2026-10-28T09:00:00.000Z');

    expect(row).toMatchObject({ actual: 5000, alreadyWon: 0, forecast: 5000 });
    expect(row.adjusted).toEqual({ value: 4000, errorValue: -1000, errorPct: -20 });
  });
});

describe('trackForecastAccuracy: adjusted forecasts', () => {
  const base = {
    snapshots: [snap('2026-10-01', '2026-09-05', 1200)],
    closedWon: [{ period: d('2026-10-01'), wonValue: 1000 }],
    now: NOW,
  };
  const adj = (iso: string, value: number): ForecastAdjustmentInput => ({
    period: d('2026-10-01'),
    createdAt: new Date(iso),
    adjustedValue: value,
  });

  it('is null when nothing was adjusted', () => {
    const report = trackForecastAccuracy({ ...base, adjustments: [] });
    expect(report.first.rows[0].adjusted).toBeNull();
    expect(report.first.adjustedSummary).toBeNull();
  });

  it('compares the adjustment standing on the snapshot day with what was won', () => {
    const report = trackForecastAccuracy({
      ...base,
      adjustments: [adj('2026-09-05T05:00:00.000Z', 1050)],
    });
    expect(report.first.rows[0].adjusted).toEqual({ value: 1050, errorValue: 50, errorPct: 5 });
    expect(report.first.adjustedSummary).toMatchObject({ periods: 1, accuracy: 95, biasPct: 5 });
    // The system forecast keeps its own score next to it.
    expect(report.first.summary.accuracy).toBe(80);
  });

  it('uses the latest adjustment standing at that time', () => {
    const report = trackForecastAccuracy({
      ...base,
      adjustments: [adj('2026-09-01T09:00:00.000Z', 900), adj('2026-09-04T09:00:00.000Z', 1010)],
    });
    expect(report.first.rows[0].adjusted?.value).toBe(1010);
  });

  it('ignores an adjustment recorded after the snapshot was captured, even on the same day', () => {
    // The snapshot is captured at 06:00. A 09:00 revision knows more than the snapshot did, so
    // it must not be scored against it (codex review).
    const report = trackForecastAccuracy({
      ...base,
      adjustments: [adj('2026-09-05T09:00:00.000Z', 1000), adj('2026-09-05T05:59:59.000Z', 1100)],
    });
    expect(report.first.rows[0].adjusted?.value).toBe(1100);
  });

  it('ignores an adjustment recorded after the snapshot day, so it cannot improve its own score', () => {
    const report = trackForecastAccuracy({
      ...base,
      adjustments: [adj('2026-09-06T00:00:00.000Z', 1000)],
    });
    expect(report.first.rows[0].adjusted).toBeNull();
  });

  it('ignores adjustments for another month', () => {
    const report = trackForecastAccuracy({
      ...base,
      adjustments: [
        {
          period: d('2026-11-01'),
          createdAt: new Date('2026-09-01T00:00:00.000Z'),
          adjustedValue: 1,
        },
      ],
    });
    expect(report.first.rows[0].adjusted).toBeNull();
  });

  it('scores only the months that were adjusted in the adjusted summary', () => {
    const report = trackForecastAccuracy({
      snapshots: [snap('2026-09-01', '2026-08-05', 2000), snap('2026-10-01', '2026-09-05', 1200)],
      adjustments: [adj('2026-09-05T05:00:00.000Z', 1000)],
      closedWon: [
        { period: d('2026-09-01'), wonValue: 1000 },
        { period: d('2026-10-01'), wonValue: 1000 },
      ],
      now: NOW,
    });
    expect(report.first.adjustedSummary?.periods).toBe(1);
    expect(report.first.adjustedSummary?.accuracy).toBe(100);
    expect(report.first.summary.periods).toBe(2);
  });
});

describe('forecastContribution', () => {
  it('weights the value by probability', () => {
    expect(forecastContribution(1000, 25, 'QUALIFICATION')).toEqual({
      forecast: 250,
      committed: 0,
    });
  });

  it('commits the whole value in a late stage', () => {
    expect(FORECAST_COMMIT_STAGES).toEqual(['PROPOSAL', 'NEGOTIATION']);
    expect(forecastContribution(1000, 60, 'PROPOSAL')).toEqual({ forecast: 600, committed: 1000 });
    expect(forecastContribution(1000, 80, 'NEGOTIATION').committed).toBe(1000);
  });
});

describe('forecastForPeriod', () => {
  const deals = [
    { value: 1000, probability: 50, stage: 'PROPOSAL', expectedCloseDate: d('2026-12-15') },
    { value: 400, probability: 10, stage: 'PROSPECTING', expectedCloseDate: d('2026-12-31') },
    { value: 9000, probability: 90, stage: 'NEGOTIATION', expectedCloseDate: d('2027-01-01') },
    { value: 9000, probability: 90, stage: 'NEGOTIATION', expectedCloseDate: d('2026-11-30') },
    { value: 9000, probability: 90, stage: 'NEGOTIATION', expectedCloseDate: null },
  ];

  it('counts only deals expected to close inside the month', () => {
    expect(forecastForPeriod(deals, d('2026-12-01'))).toEqual({
      forecast: 540,
      committed: 1000,
      openDeals: 2,
    });
  });

  it('puts a deal closing on the 1st in the new month, not the old one', () => {
    expect(forecastForPeriod(deals, d('2027-01-01')).openDeals).toBe(1);
  });

  it('is zero for a month with no deals', () => {
    expect(forecastForPeriod(deals, d('2027-05-01'))).toEqual({
      forecast: 0,
      committed: 0,
      openDeals: 0,
    });
  });
});

describe('forecast period keys', () => {
  it('names a month and reads it back', () => {
    expect(forecastPeriodKey(d('2026-12-01'))).toBe('2026-12');
    expect(parseForecastPeriod('2026-12')?.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(parseForecastPeriod('2027-01')?.toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });

  it('refuses anything that is not YYYY-MM', () => {
    for (const bad of ['2026-13', '2026-00', '2026-1', '26-12', '2026-12-01', '', 'december']) {
      expect(parseForecastPeriod(bad)).toBeNull();
    }
  });
});
