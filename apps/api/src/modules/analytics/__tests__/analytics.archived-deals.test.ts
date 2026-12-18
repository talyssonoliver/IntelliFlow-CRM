/**
 * PG-074: top performers are ranked on live deals only.
 */
import { describe, it, expect } from 'vitest';
import { analyticsRouter } from '../analytics.router';
import { prismaMock, createTestContext } from '../../../test/setup';

describe('analytics topPerformers: archived deals (PG-074)', () => {
  it('groups only live closed-won deals', async () => {
    const db = prismaMock as any;
    db.opportunity.groupBy.mockResolvedValue([]);
    db.user.findMany.mockResolvedValue([]);
    const ctx = {
      ...createTestContext(),
      container: { get: () => ({ isModuleEnabled: async () => true }) },
    } as any;

    await analyticsRouter.createCaller(ctx).topPerformers();

    expect(db.opportunity.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { stage: 'CLOSED_WON', archivedAt: null, deletedAt: null },
      })
    );
  });
});
