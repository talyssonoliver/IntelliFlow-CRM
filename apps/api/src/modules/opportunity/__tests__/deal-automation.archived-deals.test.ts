/**
 * PG-074: the exact-name duplicate check does not merge a new deal into an archived or trashed one.
 */
import { describe, it, expect } from 'vitest';
import { assertCanCreateDealOrMerge } from '../deal-automation';
import { prismaMock, createTestContext } from '../../../test/setup';

describe('deal automation duplicate lookup: archived deals (PG-074)', () => {
  it('looks only at live deals', async () => {
    const db = prismaMock as any;
    db.opportunity.findFirst.mockResolvedValue(null);

    const decision = await assertCanCreateDealOrMerge(
      createTestContext() as any,
      { name: 'Deal', accountId: 'acc-1' } as any,
      { autoMergeOnExactNameAccount: true }
    );

    expect(decision).toEqual({ action: 'CREATE', duplicateId: null });
    expect(db.opportunity.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ archivedAt: null, deletedAt: null, name: 'Deal' }),
    });
  });
});
