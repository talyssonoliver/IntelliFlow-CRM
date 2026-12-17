import { describe, it, expect, beforeEach, vi } from 'vitest';
import { alertOverdueDepositInvoices } from '../deposit-invoice-alert';

const NOW = new Date('2026-06-03T00:00:00.000Z');
const prisma = {
  domainEvent: { findMany: vi.fn() },
  opportunity: { findFirst: vi.fn() },
  activityEvent: { create: vi.fn() },
  notification: { create: vi.fn() },
  $transaction: vi.fn(),
};
const run = () => alertOverdueDepositInvoices(prisma as any, NOW);

describe('alertOverdueDepositInvoices', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.domainEvent.findMany.mockResolvedValue([{ aggregateId: 'opp_1', tenantId: 'ten_1' }]);
    prisma.opportunity.findFirst.mockResolvedValue({ name: 'Acme', ownerId: 'u1' });
  });

  it('looks only at requests over 24 hours old and alerts the deal owner', async () => {
    expect(await run()).toBe(1);
    expect(prisma.domainEvent.findMany.mock.calls[0][0].where.occurredAt.lte).toEqual(
      new Date('2026-06-02T00:00:00.000Z')
    );
    expect(prisma.notification.create.mock.calls[0][0].data).toMatchObject({
      recipientId: 'u1',
      tenantId: 'ten_1',
      priority: 'HIGH',
    });
  });

  it('stays quiet once an invoice exists, the deal is released or it was already alerted', async () => {
    prisma.opportunity.findFirst.mockResolvedValue(null);
    expect(await run()).toBe(0);
    expect(prisma.notification.create).not.toHaveBeenCalled();
    expect(prisma.opportunity.findFirst.mock.calls[0][0].where).toMatchObject({
      tenantId: 'ten_1',
      setupInstalments: { none: { n: 1, invoiceFinalizedAt: { not: null } } },
      release: { is: { depositInvoiceRef: null, releasedAt: null } },
      activities: { none: { title: 'Deposit invoice overdue' } },
    });
  });
});
