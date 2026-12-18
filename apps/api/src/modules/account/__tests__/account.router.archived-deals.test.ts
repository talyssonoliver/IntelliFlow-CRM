/**
 * PG-074: account pages count and list only live deals.
 */
import { describe, it, expect } from 'vitest';
import { accountRouter } from '../account.router';
import { prismaMock, createTestContext, mockAccount, mockUser } from '../../../test/setup';

describe('account router: archived deals (PG-074)', () => {
  it('list counts only live deals per account', async () => {
    const db = prismaMock as any;
    db.account.findMany.mockResolvedValue([
      { ...mockAccount, owner: mockUser, _count: { contacts: 1, opportunities: 2 } },
    ]);
    db.account.count.mockResolvedValue(1);

    await accountRouter.createCaller(createTestContext()).list({ page: 1, limit: 20 });

    const select = db.account.findMany.mock.calls[0][0].include._count.select;
    expect(select.opportunities).toEqual({ where: { archivedAt: null, deletedAt: null } });
  });

  it('stats counts an account as having deals only when a live deal exists', async () => {
    const db = prismaMock as any;
    db.account.count.mockResolvedValue(0);
    db.account.aggregate.mockResolvedValue({ _sum: { revenue: null } });
    db.account.groupBy?.mockResolvedValue?.([]);

    await accountRouter.createCaller(createTestContext()).stats();

    const withDeals = db.account.count.mock.calls
      .map((c: any[]) => c[0]?.where?.opportunities?.some)
      .filter(Boolean);
    expect(withDeals).toEqual([{ archivedAt: null, deletedAt: null }]);
  });
});
