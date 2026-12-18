/**
 * PG-074: contact pages count and list only live deals.
 */
import { describe, it, expect, vi } from 'vitest';
import { contactRouter } from '../contact.router';
import { prismaMock, createTestContext, mockContact } from '../../../test/setup';

vi.mock('../../../lib/load-bullmq', () => ({
  loadBullMQ: vi.fn(async () => ({
    Queue: class MockQueue {
      on() {
        return this;
      }
      add = vi.fn().mockResolvedValue({ id: 'job-stub' });
      close = vi.fn().mockResolvedValue(undefined);
    },
  })),
}));

describe('contact router: archived deals (PG-074)', () => {
  it('list counts only live deals per contact', async () => {
    const db = prismaMock as any;
    db.contact.findMany.mockResolvedValue([
      { ...mockContact, _count: { opportunities: 1, tasks: 0 } },
    ]);
    db.contact.count.mockResolvedValue(1);

    await contactRouter.createCaller(createTestContext()).list({ page: 1, limit: 20 });

    const select = db.contact.findMany.mock.calls[0][0].include._count.select;
    expect(select.opportunities).toEqual({ where: { archivedAt: null, deletedAt: null } });
  });
});
