/**
 * PG-074: archived deals leave search. The intelligence search (ragSearch) asks for deals with the
 * archive filter, like the global search and the agent's deal search.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { intelligenceRouter } from '../intelligence.router';
import { createTestContext, mockServices, prismaMock } from '../../../test/setup';
import { underQuota } from '../../../test/quota';

vi.mock('bullmq', () => ({
  Queue: class MockQueue {
    on() {
      return this;
    }
    add = vi.fn();
    close = vi.fn().mockResolvedValue(undefined);
  },
}));

function caller() {
  return intelligenceRouter.createCaller(
    createTestContext({ services: { ...mockServices, quota: underQuota() as never } })
  );
}

describe('ragSearch and archived deals (PG-074)', () => {
  beforeEach(() => {
    prismaMock.opportunity.findMany.mockResolvedValue([] as never);
  });

  it('asks only for deals that are neither archived nor trashed', async () => {
    await caller().ragSearch({ query: 'renewal', sources: ['opportunities'], dateRange: 'all' });

    expect(prismaMock.opportunity.findMany).toHaveBeenCalledTimes(1);
    const { where } = prismaMock.opportunity.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
    };
    expect(where.archivedAt).toBeNull();
    expect(where.deletedAt).toBeNull();
    expect(where.tenantId).toBeDefined();
  });
});
