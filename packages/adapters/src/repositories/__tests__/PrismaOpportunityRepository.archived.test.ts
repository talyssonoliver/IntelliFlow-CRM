/**
 * PG-074: list-style reads leave archived deals out; an explicit lookup by id still finds them.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { PrismaOpportunityRepository } from '../PrismaOpportunityRepository';
import { OpportunityId } from '@intelliflow/domain';

const makePrisma = () => ({
  opportunity: {
    findFirst: vi.fn().mockResolvedValue(null),
    findMany: vi.fn().mockResolvedValue([]),
    groupBy: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  },
});

describe('PrismaOpportunityRepository: archived deals (PG-074)', () => {
  let prisma: ReturnType<typeof makePrisma>;
  let repo: PrismaOpportunityRepository;

  beforeEach(() => {
    prisma = makePrisma();
    repo = new PrismaOpportunityRepository(prisma as any);
  });

  const lastWhere = (fn: 'findMany' | 'groupBy') =>
    (prisma.opportunity[fn].mock.calls.at(-1) as any[])[0].where;

  it.each([
    ['findByAccountId', () => repo.findByAccountId('a', 't'), 'findMany'],
    ['findByOwnerId', () => repo.findByOwnerId('o', 't'), 'findMany'],
    ['findByStage', () => repo.findByStage('PROPOSAL' as any, 't'), 'findMany'],
    ['findClosingSoon', () => repo.findClosingSoon(7, 't'), 'findMany'],
    ['findByContactId', () => repo.findByContactId('c', 't'), 'findMany'],
    ['findHighValue', () => repo.findHighValue(1000, 't'), 'findMany'],
    ['sumValueByStage', () => repo.sumValueByStage('t'), 'groupBy'],
    ['countByStage', () => repo.countByStage('t'), 'groupBy'],
  ] as const)('%s excludes archived deals', async (_name, run, fn) => {
    await run();
    expect(lastWhere(fn)).toMatchObject({ archivedAt: null, deletedAt: null });
  });

  it('findById does not filter on archivedAt, so an archived deal still opens', async () => {
    await repo.findById(OpportunityId.generate(), 't');
    const where = (prisma.opportunity.findFirst.mock.calls[0] as any[])[0].where;
    expect(where).not.toHaveProperty('archivedAt');
  });

  it('countArchivedOpenByAccountId counts only archived deals that are still open', async () => {
    prisma.opportunity.count.mockResolvedValue(2);

    await expect(repo.countArchivedOpenByAccountId('a', 't')).resolves.toBe(2);

    expect(prisma.opportunity.count).toHaveBeenCalledWith({
      where: {
        accountId: 'a',
        tenantId: 't',
        deletedAt: null,
        archivedAt: { not: null },
        stage: { notIn: ['CLOSED_WON', 'CLOSED_LOST'] },
      },
    });
  });
});
