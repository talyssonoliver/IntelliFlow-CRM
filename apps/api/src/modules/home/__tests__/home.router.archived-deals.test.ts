/**
 * PG-074: archived and trashed deals stay out of the home widgets (welcome stats, AI insights,
 * daily goal).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { homeRouter } from '../home.router';
import { prismaMock, createTestContext, mockUser } from '../../../test/setup';

vi.mock('bullmq', () => ({
  Queue: class MockQueue {
    on() {
      return this;
    }
    add = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
  },
}));

const db = prismaMock as any;

function oppWheres(fn: 'count' | 'aggregate' | 'findMany'): Array<Record<string, unknown>> {
  return db.opportunity[fn].mock.calls.map((c: any[]) => c[0].where);
}

describe('home router: archived and trashed deals are excluded (PG-074)', () => {
  const caller = homeRouter.createCaller(createTestContext());

  beforeEach(() => {
    db.aIInsight.findMany.mockResolvedValue([]);
    db.user.findUnique.mockResolvedValue({ ...mockUser, preferences: null });
    db.task.count.mockResolvedValue(0);
    db.lead.count.mockResolvedValue(0);
    db.lead.findMany.mockResolvedValue([]);
    db.contact.findMany.mockResolvedValue([]);
    db.contact.count.mockResolvedValue(0);
    db.appointment.count.mockResolvedValue(0);
    db.opportunity.count.mockResolvedValue(0);
    db.opportunity.findMany.mockResolvedValue([]);
    db.opportunity.aggregate.mockResolvedValue({ _sum: { value: null } });
  });

  it('getWelcomeSummary counts only live closed-won deals', async () => {
    await caller.getWelcomeSummary();
    const wheres = oppWheres('count');
    expect(wheres.length).toBeGreaterThanOrEqual(4);
    for (const where of wheres) expect(where).toMatchObject({ archivedAt: null, deletedAt: null });
  });

  it('getDailyGoal revenue sums only live deals', async () => {
    await caller.getDailyGoal();
    const wheres = oppWheres('aggregate');
    expect(wheres.length).toBeGreaterThanOrEqual(1);
    for (const where of wheres) expect(where).toMatchObject({ archivedAt: null, deletedAt: null });
  });

  it('getAIInsights heuristics never read archived deals or count them as open', async () => {
    await caller.getAIInsights();
    const all = [...oppWheres('count'), ...oppWheres('aggregate'), ...oppWheres('findMany')];
    expect(all.length).toBeGreaterThan(0);
    for (const where of all) expect(where).toMatchObject({ archivedAt: null, deletedAt: null });
    // contacts "with open deals" must also ignore archived deals
    for (const call of db.contact.findMany.mock.calls) {
      const some = call[0].where?.opportunities?.some;
      if (some) expect(some).toMatchObject({ archivedAt: null, deletedAt: null });
    }
  });
});
