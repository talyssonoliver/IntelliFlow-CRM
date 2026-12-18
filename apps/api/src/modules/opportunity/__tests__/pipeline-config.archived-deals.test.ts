/**
 * PG-074: pipeline-config stage stats exclude archived deals.
 */
import { describe, it, expect, vi } from 'vitest';
import { pipelineConfigRouter } from '../pipeline-config.router';
import { prismaMock, createTestContext } from '../../../test/setup';

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: vi.fn(() => ({ logAction: vi.fn().mockResolvedValue('audit-id') })),
}));

describe('pipeline-config getStats: archived deals (PG-074)', () => {
  // PG-074 review (trashed-deals-in-stage-statistics): a live deal is neither archived nor in the
  // trash, the same as the deal list (opportunity.router.ts list).
  it('groups only live deals by stage: not archived and not trashed', async () => {
    const db = prismaMock as any;
    db.opportunity.groupBy.mockResolvedValue([]);
    db.pipelineStageConfig.findMany.mockResolvedValue([]);

    await pipelineConfigRouter.createCaller(createTestContext()).getStats();

    expect(db.opportunity.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { archivedAt: null, deletedAt: null } })
    );
  });
});
