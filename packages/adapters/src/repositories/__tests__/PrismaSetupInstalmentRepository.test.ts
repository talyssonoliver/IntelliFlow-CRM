import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { PrismaClient } from '@intelliflow/db';
import { PrismaSetupInstalmentRepository } from '../PrismaSetupInstalmentRepository';
import type { SetupInstalmentSpec } from '@intelliflow/application';

const OPP = 'opp_1';
const TENANT = 'tenant_1';

const mockPrisma = {
  setupInstalment: {
    createMany: vi.fn(),
    findMany: vi.fn(),
    findFirst: vi.fn(),
    updateMany: vi.fn(),
  },
  dealRelease: { upsert: vi.fn() },
  domainEvent: { create: vi.fn() },
  activityEvent: { create: vi.fn(), findFirst: vi.fn() },
  $transaction: vi.fn(),
} as unknown as PrismaClient;

function plan(): SetupInstalmentSpec[] {
  return [
    { n: 1, amountCents: 16700, currency: 'GBP', status: 'due', dueAt: new Date('2026-06-01Z') },
    { n: 2, amountCents: 16700, currency: 'GBP', status: 'due', dueAt: new Date('2026-06-08Z') },
  ];
}

describe('PrismaSetupInstalmentRepository', () => {
  let repo: PrismaSetupInstalmentRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    repo = new PrismaSetupInstalmentRepository(mockPrisma);
  });

  describe('createForOpportunity', () => {
    it('createMany with mapped status + skipDuplicates', async () => {
      (mockPrisma.setupInstalment.createMany as any).mockResolvedValue({ count: 2 });
      await repo.createForOpportunity({
        opportunityId: OPP,
        tenantId: TENANT,
        instalments: plan(),
      });

      const arg = (mockPrisma.setupInstalment.createMany as any).mock.calls[0][0];
      expect(arg.skipDuplicates).toBe(true);
      expect(arg.data).toHaveLength(2);
      expect(arg.data[0]).toMatchObject({
        opportunityId: OPP,
        tenantId: TENANT,
        n: 1,
        amountCents: 16700,
        currency: 'GBP',
        status: 'DUE', // lowercase 'due' -> Prisma enum 'DUE'
      });
    });

    it('skips the DB call entirely for an empty plan', async () => {
      await repo.createForOpportunity({ opportunityId: OPP, tenantId: TENANT, instalments: [] });
      expect(mockPrisma.setupInstalment.createMany).not.toHaveBeenCalled();
    });
  });

  describe('findByOpportunity', () => {
    it('queries tenant-scoped, ordered by n, and maps the status back to lowercase', async () => {
      (mockPrisma.setupInstalment.findMany as any).mockResolvedValue([
        {
          n: 1,
          amountCents: 16700,
          currency: 'GBP',
          status: 'PAID',
          dueAt: new Date('2026-06-01Z'),
          paidAt: new Date('2026-06-02Z'),
          stripeInvoiceId: 'in_1',
        },
      ]);

      const rows = await repo.findByOpportunity(OPP, TENANT);

      expect((mockPrisma.setupInstalment.findMany as any).mock.calls[0][0]).toEqual({
        where: { opportunityId: OPP, tenantId: TENANT },
        orderBy: { n: 'asc' },
      });
      expect(rows[0]).toEqual({
        n: 1,
        amountCents: 16700,
        currency: 'GBP',
        status: 'paid',
        dueAt: new Date('2026-06-01Z'),
        paidAt: new Date('2026-06-02Z'),
        stripeInvoiceId: 'in_1',
      });
    });

    it('maps every DB status value (DUE/PAID/OVERDUE)', async () => {
      (mockPrisma.setupInstalment.findMany as any).mockResolvedValue([
        {
          n: 1,
          amountCents: 1,
          currency: 'GBP',
          status: 'DUE',
          dueAt: null,
          paidAt: null,
          stripeInvoiceId: null,
        },
        {
          n: 2,
          amountCents: 1,
          currency: 'GBP',
          status: 'OVERDUE',
          dueAt: null,
          paidAt: null,
          stripeInvoiceId: null,
        },
      ]);
      const rows = await repo.findByOpportunity(OPP, TENANT);
      expect(rows.map((r) => r.status)).toEqual(['due', 'overdue']);
    });
  });

  describe('setStripeInvoiceId', () => {
    it('updateMany scoped by opportunity + tenant + n', async () => {
      (mockPrisma.setupInstalment.updateMany as any).mockResolvedValue({ count: 1 });
      await repo.setStripeInvoiceId({
        opportunityId: OPP,
        tenantId: TENANT,
        n: 1,
        stripeInvoiceId: 'in_xyz',
      });
      expect((mockPrisma.setupInstalment.updateMany as any).mock.calls[0][0]).toEqual({
        where: { opportunityId: OPP, tenantId: TENANT, n: 1 },
        data: { stripeInvoiceId: 'in_xyz' },
      });
    });
  });

  describe('markPaidByStripeInvoiceId', () => {
    it('updateMany by the unique invoice id → status PAID + paidAt, returns the portal context', async () => {
      (mockPrisma.setupInstalment.findFirst as any).mockResolvedValue({
        n: 2,
        opportunityId: 'opp_1',
        tenantId: 'ten_1',
        opportunity: { tenantSlug: 'acme' },
      });
      (mockPrisma.setupInstalment.updateMany as any).mockResolvedValue({ count: 1 });
      const paidAt = new Date('2026-06-09T10:00:00.000Z');
      const ctx = await repo.markPaidByStripeInvoiceId({ stripeInvoiceId: 'in_xyz', paidAt });
      expect((mockPrisma.setupInstalment.updateMany as any).mock.calls[0][0]).toEqual({
        where: { stripeInvoiceId: 'in_xyz' },
        data: { status: 'PAID', paidAt },
      });
      expect(ctx).toEqual({ opportunityId: 'opp_1', tenantId: 'ten_1', tenantSlug: 'acme' });
    });

    it('returns null and does not update when no instalment carries the invoice', async () => {
      (mockPrisma.setupInstalment.findFirst as any).mockResolvedValue(null);
      const ctx = await repo.markPaidByStripeInvoiceId({
        stripeInvoiceId: 'in_none',
        paidAt: new Date(),
      });
      expect(ctx).toBeNull();
      expect(mockPrisma.setupInstalment.updateMany as any).not.toHaveBeenCalled();
    });
  });
});

describe('deposit matching on a paid invoice (LAOS WP-W1-05)', () => {
  const prisma = mockPrisma as any;
  const paidAt = new Date('2026-06-09T10:00:00.000Z');
  const row = (over: { stage?: string; depositInvoiceRef?: string | null } = {}) => ({
    n: 1,
    amountCents: 16700,
    currency: 'GBP',
    opportunityId: 'opp_1',
    tenantId: 'ten_1',
    opportunity: {
      tenantSlug: 'acme',
      stage: over.stage ?? 'CLOSED_WON',
      release: { depositInvoiceRef: over.depositInvoiceRef ?? null },
    },
  });
  const pay = (over: Record<string, unknown> = {}) =>
    new PrismaSetupInstalmentRepository(mockPrisma).markPaidByStripeInvoiceId({
      stripeInvoiceId: 'in_1',
      paidAt,
      amountPaidCents: 16700,
      currency: 'gbp',
      paymentRef: 'pi_1',
      ...over,
    });
  const eventTypes = () =>
    prisma.domainEvent.create.mock.calls.map((c: any) => c[0].data.eventType);

  beforeEach(() => {
    vi.clearAllMocks();
    prisma.setupInstalment.findFirst.mockResolvedValue(row());
    prisma.activityEvent.findFirst.mockResolvedValue(null);
  });

  it('stores the payment reference and asks for the release gate when it matches', async () => {
    expect(await pay()).toMatchObject({ opportunityId: 'opp_1' });

    expect(prisma.dealRelease.upsert.mock.calls[0][0].update).toEqual({
      depositInvoiceRef: 'in_1',
      depositPaymentRef: 'pi_1',
      depositAmountCents: 16700,
      depositConfirmedAt: paidAt,
    });
    expect(eventTypes()).toEqual(['opportunity.release_requested']);
  });

  it.each([
    ['amount', { amountPaidCents: 100 }],
    ['amount', { amountPaidCents: null }],
    ['currency', { currency: 'usd' }],
  ])('a wrong %s leaves it unpaid and raises a finance check', async (what, over) => {
    expect(await pay(over)).toBeNull();

    const paidWrites = prisma.$transaction.mock.calls[0][0];
    expect(paidWrites).toHaveLength(2);
    expect(prisma.dealRelease.upsert).not.toHaveBeenCalled();
    expect(eventTypes()).toEqual(['finance.deposit_check_requested']);
    expect(prisma.domainEvent.create.mock.calls[0][0].data.payload.mismatch).toBe(what);
  });

  it('an invoice other than the recorded deposit invoice is a mismatch', async () => {
    prisma.setupInstalment.findFirst.mockResolvedValue(row({ depositInvoiceRef: 'in_other' }));

    expect(await pay()).toBeNull();
    expect(eventTypes()).toEqual(['finance.deposit_check_requested']);
  });

  it('does not ask twice about the same mismatch', async () => {
    prisma.activityEvent.findFirst.mockResolvedValue({ id: 'a1' });

    expect(await pay({ amountPaidCents: 1 })).toBeNull();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('records the deposit of a deal not yet won without asking for a release', async () => {
    prisma.setupInstalment.findFirst.mockResolvedValue(row({ stage: 'NEGOTIATION' }));
    await pay();

    expect(prisma.dealRelease.upsert).toHaveBeenCalled();
    expect(eventTypes()).toEqual([]);
  });

  describe('recordAuthorisedCustomer', () => {
    it('fills only the authorisations still waiting for that email', async () => {
      (mockPrisma.setupInstalment.updateMany as any).mockResolvedValue({ count: 2 });
      await new PrismaSetupInstalmentRepository(mockPrisma).recordAuthorisedCustomer({
        opportunityId: OPP,
        tenantId: TENANT,
        email: 'client@example.invalid',
        customerId: 'cus_1',
      });

      expect(mockPrisma.setupInstalment.updateMany).toHaveBeenCalledWith({
        where: {
          opportunityId: OPP,
          tenantId: TENANT,
          authorisedCustomerEmail: 'client@example.invalid',
          authorisedCustomerId: null,
        },
        data: { authorisedCustomerId: 'cus_1' },
      });
    });
  });

  describe('markInvoiceFinalized', () => {
    const args = {
      stripeInvoiceId: 'in_1',
      finalizedAt: new Date('2026-06-02Z'),
      hostedInvoiceUrl: 'https://invoice.example.invalid/in_1',
    };

    it('stamps the first finalisation only and returns the portal context', async () => {
      (mockPrisma.setupInstalment.findFirst as any).mockResolvedValue({
        opportunityId: OPP,
        tenantId: TENANT,
        opportunity: { tenantSlug: 'acme' },
      });
      const repo = new PrismaSetupInstalmentRepository(mockPrisma);

      await expect(repo.markInvoiceFinalized(args)).resolves.toEqual({
        opportunityId: OPP,
        tenantId: TENANT,
        tenantSlug: 'acme',
      });
      expect(mockPrisma.setupInstalment.updateMany).toHaveBeenCalledWith({
        where: { stripeInvoiceId: 'in_1', invoiceFinalizedAt: null },
        data: { invoiceFinalizedAt: args.finalizedAt },
      });
      expect(mockPrisma.setupInstalment.updateMany).toHaveBeenCalledWith({
        where: { stripeInvoiceId: 'in_1' },
        data: { hostedInvoiceUrl: args.hostedInvoiceUrl },
      });
    });

    it('writes nothing for an invoice that is not a setup instalment', async () => {
      (mockPrisma.setupInstalment.findFirst as any).mockResolvedValue(null);
      (mockPrisma.setupInstalment.updateMany as any).mockClear();
      const repo = new PrismaSetupInstalmentRepository(mockPrisma);

      await expect(repo.markInvoiceFinalized(args)).resolves.toBeNull();
      expect(mockPrisma.setupInstalment.updateMany).not.toHaveBeenCalled();
    });
  });
});
