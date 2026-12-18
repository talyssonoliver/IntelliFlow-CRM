/**
 * PG-074: global search does not return archived deals.
 */
import { describe, it, expect } from 'vitest';
import { globalSearchRouter } from '../global-search.router';
import { prismaMock, createTestContext } from '../../../test/setup';

describe('global search: archived deals (PG-074)', () => {
  it('searches only live deals', async () => {
    const db = prismaMock as any;
    db.opportunity.findMany.mockResolvedValue([]);
    const ctx = {
      ...createTestContext(),
      container: { get: () => ({ isModuleEnabled: async () => true }) },
    } as any;

    await globalSearchRouter.createCaller(ctx).query({ query: 'acme', entityTypes: ['DEAL'] });

    expect(db.opportunity.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ archivedAt: null, deletedAt: null }),
      })
    );
  });
});
