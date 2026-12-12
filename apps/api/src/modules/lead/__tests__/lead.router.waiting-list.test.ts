/**
 * MVP-014: the leads-list "Waiting for reply" view orders and labels leads by how long each has
 * waited (the first unanswered inbound mail, what the dashboard card counts from), not by the
 * lead's created date, so it matches the card.
 */
import { describe, it, expect, vi } from 'vitest';

const scope = vi.hoisted(() => ({ waitingScope: vi.fn() }));
vi.mock('../../waiting/waiting-lead-filter', () => scope);
vi.mock('../lead-scoring-enqueue', () => ({ enqueueLeadAi: vi.fn(async () => undefined) }));

import { leadRouter } from '../lead.router';
import {
  prismaMock,
  createTestContext,
  mockLead,
  mockUser,
  mockContact,
} from '../../../test/setup';

const lead = (id: string, createdAt: string) => ({
  ...mockLead,
  id,
  createdAt: new Date(createdAt),
  owner: mockUser,
  contact: mockContact,
});

describe('lead.list with the waiting filter', () => {
  const caller = leadRouter.createCaller(createTestContext());
  // Created in the order a, b, c; but c wrote first and is still unanswered, then a, then b.
  const rows = [
    lead('a', '2026-12-01T10:00:00Z'),
    lead('b', '2026-12-02T10:00:00Z'),
    lead('c', '2026-12-03T10:00:00Z'),
  ];
  const since = new Map([
    ['c', new Date('2026-12-04T09:00:00Z')],
    ['a', new Date('2026-12-05T09:00:00Z')],
    ['b', new Date('2026-12-06T09:00:00Z')],
  ]);

  it('lists the longest wait first for the oldest-first sort, and carries waitingSince', async () => {
    scope.waitingScope.mockResolvedValue({ ids: ['a', 'b', 'c'], since });
    prismaMock.lead.findMany.mockResolvedValue(rows);
    prismaMock.lead.count.mockResolvedValue(3);

    const result = await caller.list({
      waitingForReply: true,
      sortBy: 'createdAt',
      sortOrder: 'asc',
    });

    expect(result.data.map((l) => l.id)).toEqual(['c', 'a', 'b']);
    expect(result.data[0]!.waitingSince).toEqual(new Date('2026-12-04T09:00:00Z'));
    expect(result.total).toBe(3);
    // The whole waiting set is read to sort it, then paged in memory.
    expect((prismaMock.lead.findMany.mock.calls[0]![0] as { take?: number }).take).toBeUndefined();
  });

  it('reverses for newest first and pages the sorted list', async () => {
    scope.waitingScope.mockResolvedValue({ ids: ['a', 'b', 'c'], since });
    prismaMock.lead.findMany.mockResolvedValue(rows);
    prismaMock.lead.count.mockResolvedValue(3);

    const first = await caller.list({
      waitingForReply: true,
      sortBy: 'createdAt',
      sortOrder: 'desc',
      page: 1,
      limit: 2,
    });
    expect(first.data.map((l) => l.id)).toEqual(['b', 'a']);
    expect(first.hasMore).toBe(true);
    const second = await caller.list({
      waitingForReply: true,
      sortBy: 'createdAt',
      sortOrder: 'desc',
      page: 2,
      limit: 2,
    });
    expect(second.data.map((l) => l.id)).toEqual(['c']);
    expect(second.hasMore).toBe(false);
  });

  it('keeps the database order and no waitingSince when the filter is off', async () => {
    scope.waitingScope.mockResolvedValue({ ids: undefined, since: null });
    prismaMock.lead.findMany.mockResolvedValue(rows);
    prismaMock.lead.count.mockResolvedValue(3);

    const result = await caller.list({ page: 1, limit: 20 });

    expect(result.data.map((l) => l.id)).toEqual(['a', 'b', 'c']);
    expect(result.data.every((l) => l.waitingSince === null)).toBe(true);
    expect((prismaMock.lead.findMany.mock.calls[0]![0] as { take?: number }).take).toBe(20);
  });
});
