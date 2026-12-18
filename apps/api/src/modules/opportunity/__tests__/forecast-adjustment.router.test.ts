/**
 * opportunity.recordForecastAdjustment (PG-079): the manual forecast adjustment, behind the
 * existing RBAC matrix (opportunity:manage = managers and admins) and tenant-scoped.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { opportunityRouter } from '../opportunity.router';
import {
  prismaMock,
  createTestContext,
  createAdminContext,
  createManagerContext,
  TEST_UUIDS,
} from '../../../test/setup';

const PINNED_NOW = new Date('2026-12-12T10:00:00.000Z');

const created = {
  id: 'adj-1',
  tenantId: TEST_UUIDS.tenant,
  period: new Date('2026-12-01T00:00:00.000Z'),
  adjustedValue: { toString: () => '52000' },
  reason: 'Renewal signed early',
  createdById: TEST_UUIDS.manager1,
  createdAt: new Date('2026-12-12T10:00:00.000Z'),
};

describe('opportunity.recordForecastAdjustment', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    prismaMock.forecastAdjustment.create.mockResolvedValue(created as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const input = { period: '2026-12', adjustedValue: 52000, reason: 'Renewal signed early' };

  it('lets a manager record an adjustment for this month, in their own tenant', async () => {
    const caller = opportunityRouter.createCaller(createManagerContext());
    const result = await caller.recordForecastAdjustment(input);

    expect(prismaMock.forecastAdjustment.create).toHaveBeenCalledWith({
      data: {
        tenantId: TEST_UUIDS.tenant,
        period: new Date('2026-12-01T00:00:00.000Z'),
        adjustedValue: 52000,
        reason: 'Renewal signed early',
        createdById: TEST_UUIDS.manager1,
      },
    });
    expect(result).toEqual({
      id: 'adj-1',
      period: '2026-12',
      adjustedValue: 52000,
      reason: 'Renewal signed early',
      createdAt: '2026-12-12T10:00:00.000Z',
      createdById: TEST_UUIDS.manager1,
    });
  });

  it('lets an admin record one', async () => {
    const caller = opportunityRouter.createCaller(createAdminContext());
    await expect(caller.recordForecastAdjustment(input)).resolves.toMatchObject({ id: 'adj-1' });
  });

  it('refuses a sales rep and a basic user, and writes nothing', async () => {
    for (const role of ['SALES_REP', 'USER', 'VIEWER']) {
      // tenantProcedure rebuilds ctx.tenant.role from ctx.user.role, so the user's role is what
      // the guard sees; setting only ctx.tenant would test the default USER three times.
      const ctx = createTestContext();
      ctx.user = { ...ctx.user!, role } as never;
      const caller = opportunityRouter.createCaller(ctx);

      await expect(
        caller.recordForecastAdjustment(input),
        `role ${role} must be refused`
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(prismaMock.forecastAdjustment.create).not.toHaveBeenCalled();
  });

  it('refuses a month that is already scored', async () => {
    const caller = opportunityRouter.createCaller(createManagerContext());
    await expect(
      caller.recordForecastAdjustment({ ...input, period: '2026-11' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(prismaMock.forecastAdjustment.create).not.toHaveBeenCalled();
  });

  it('refuses any month after next month, as the forecast only offers this and next', async () => {
    const caller = opportunityRouter.createCaller(createManagerContext());
    for (const period of ['2027-02', '2028-01']) {
      await expect(caller.recordForecastAdjustment({ ...input, period })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('this month or next'),
      });
    }
    expect(prismaMock.forecastAdjustment.create).not.toHaveBeenCalled();
  });

  it('refuses the month that was current when the page loaded once the month has rolled over', async () => {
    vi.setSystemTime(new Date('2027-01-01T00:00:05.000Z'));
    const caller = opportunityRouter.createCaller(createManagerContext());
    await expect(caller.recordForecastAdjustment(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('already closed'),
    });
    expect(prismaMock.forecastAdjustment.create).not.toHaveBeenCalled();
  });

  it('refuses an empty reason, a negative value and a bad month before reaching the database', async () => {
    const caller = opportunityRouter.createCaller(createManagerContext());
    await expect(caller.recordForecastAdjustment({ ...input, reason: '  ' })).rejects.toThrow();
    await expect(
      caller.recordForecastAdjustment({ ...input, adjustedValue: -1 })
    ).rejects.toThrow();
    await expect(
      caller.recordForecastAdjustment({ ...input, period: '2026-13' })
    ).rejects.toThrow();
    expect(prismaMock.forecastAdjustment.create).not.toHaveBeenCalled();
  });

  it('needs a signed-in tenant user', async () => {
    const ctx = createTestContext({ user: undefined });
    const caller = opportunityRouter.createCaller(ctx);
    await expect(caller.recordForecastAdjustment(input)).rejects.toThrow();
  });
});

describe('opportunity.forecast tracked accuracy (PG-079)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    prismaMock.opportunity.findMany.mockResolvedValue([]);
    prismaMock.forecastAdjustment.findMany.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns no accuracy, never a made-up number, before any snapshot exists', async () => {
    prismaMock.forecastSnapshot.findMany.mockResolvedValue([]);
    const caller = opportunityRouter.createCaller(createManagerContext());

    const result = await caller.forecast();

    expect(result.forecastAccuracy).toBeNull();
  });

  it('returns accuracy tracked from a closed month of snapshots', async () => {
    prismaMock.forecastSnapshot.findMany.mockResolvedValue([
      {
        period: new Date('2026-10-01T00:00:00.000Z'),
        ownerId: null,
        snapshotDay: new Date('2026-09-05T00:00:00.000Z'),
        capturedAt: new Date('2026-09-05T05:00:00.000Z'),
        forecastValue: { toString: () => '1200' },
        committedValue: { toString: () => '600' },
      },
    ] as never);
    // PG-074: the closed month is scored against what the worker froze for it, not live deals.
    prismaMock.forecastPeriodActual.findMany.mockResolvedValue([
      {
        period: new Date('2026-10-01T00:00:00.000Z'),
        actualValue: 1000,
        wonDealCount: 1,
        wins: [{ closedAt: '2026-10-10T00:00:00.000Z', wonValue: 1000 }],
      },
    ] as never);
    const caller = opportunityRouter.createCaller(createManagerContext());

    const result = await caller.forecast();

    expect(result.forecastAccuracy).toMatchObject({ accuracy: 80, biasPct: 20, isAtRisk: true });
    expect(prismaMock.forecastPeriodActual.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ tenantId: expect.any(String) }),
      })
    );
  });

  it('lists this month and next beside any recorded adjustment', async () => {
    prismaMock.forecastSnapshot.findMany.mockResolvedValue([]);
    prismaMock.forecastAdjustment.findMany.mockResolvedValue([
      {
        period: new Date('2026-12-01T00:00:00.000Z'),
        adjustedValue: { toString: () => '52000' },
        reason: 'Renewal signed early',
        createdById: TEST_UUIDS.manager1,
        createdAt: new Date('2026-12-10T09:00:00.000Z'),
      },
    ] as never);
    const caller = opportunityRouter.createCaller(createManagerContext());

    const result = await caller.forecast();

    expect(result.periodForecasts.map((p: { period: string }) => p.period)).toEqual([
      '2026-12',
      '2027-01',
    ]);
    expect(result.periodForecasts[0].adjustment).toMatchObject({
      adjustedValue: 52000,
      reason: 'Renewal signed early',
    });
    expect(result.periodForecasts[1].adjustment).toBeNull();
  });
});
