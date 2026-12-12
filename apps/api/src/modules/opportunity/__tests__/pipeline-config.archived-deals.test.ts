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
  it('groups only live deals by stage', async () => {
    const db = prismaMock as any;
    db.opportunity.groupBy.mockResolvedValue([]);
    db.pipelineStageConfig.findMany.mockResolvedValue([]);

    await pipelineConfigRouter.createCaller(createTestContext()).getStats();

    expect(db.opportunity.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ archivedAt: null }) })
    );
  });
});
