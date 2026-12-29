/**
 * Billing Router Tests
 *
 * @implements PG-025 (Billing Portal)
 */

import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { TRPCError } from '@trpc/server';
import { getQuotaLimitsForPlan, type PlanTier } from '@intelliflow/domain';
import { PRICE_UNREADABLE_MESSAGE } from '@intelliflow/validators';
import { billingRouter, clearBillingCache } from '../billing.router';
import { createTRPCRouter } from '../../../trpc';
import type { UserSession } from '../../../context';
import { chargedChanges, SHOWN_PRICE, shownFor } from './charged-change-mock';
import { checkoutDb } from './checkout-db';

// Mock subscription data
const mockSubscription = {
  id: 'sub_123',
  customerId: 'cus_123',
  status: 'active' as const,
  priceId: 'price_professional_monthly',
  itemId: 'si_123',
  quantity: 5,
  currency: 'gbp',
  currentPeriodStart: new Date('2025-01-01'),
  currentPeriodEnd: new Date('2025-02-01'),
  cancelAtPeriodEnd: false,
  // Without this label the plan of the workspace is looked up in our own table.
  metadata: { tenantId: 'tenant_123' },
};

// Mock invoice data
const mockInvoice = {
  id: 'in_123',
  customerId: 'cus_123',
  subscriptionId: 'sub_123',
  status: 'paid' as const,
  amountDue: 7900,
  amountPaid: 7900,
  amountRemaining: 0,
  currency: 'gbp',
  created: new Date('2024-12-01'),
  invoicePdf: 'https://example.com/invoice.pdf',
};

// Mock payment method
const mockPaymentMethod = {
  id: 'pm_123',
  type: 'card' as const,
  customerId: 'cus_123',
  card: {
    brand: 'visa',
    last4: '4242',
    expMonth: 12,
    expYear: 2026,
    funding: 'credit',
  },
  billingDetails: {
    name: 'Test User',
    email: 'test@example.com',
  },
  created: new Date('2024-01-01'),
};

// Mock customer
const mockCustomer = {
  id: 'cus_123',
  email: 'test@example.com',
  name: 'Test User',
  balance: 0,
  currency: 'gbp',
  created: new Date('2024-01-01'),
  defaultPaymentMethodId: 'pm_123',
};

// Mock StripeAdapter methods for spy access
const mockStripeAdapterMethods: Record<string, any> = {
  listSubscriptions: vi.fn(),
  listInvoices: vi.fn(),
  listPaymentMethods: vi.fn(),
  getCustomer: vi.fn(),
  getPaymentMethod: vi.fn(),
  attachPaymentMethod: vi.fn(),
  detachPaymentMethod: vi.fn(),
  updateSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  createCustomer: vi.fn(),
  updateCustomer: vi.fn(),
  createSubscription: vi.fn(),
  getInvoice: vi.fn(),
  payInvoice: vi.fn(),
  previewNextBill: vi.fn(),
};

// Create a proper class mock for StripeAdapter
const charged = chargedChanges(mockStripeAdapterMethods as never);
class MockStripeAdapter {
  getPrice = charged.getPrice;
  previewPlanChange = charged.previewPlanChange;
  previewNextPeriod = charged.previewNextPeriod;
  getSubscription = charged.getSubscription;
  chargePlanChange = charged.chargePlanChange;
  listSubscriptions = mockStripeAdapterMethods.listSubscriptions;
  listInvoices = mockStripeAdapterMethods.listInvoices;
  listPaymentMethods = mockStripeAdapterMethods.listPaymentMethods;
  getCustomer = mockStripeAdapterMethods.getCustomer;
  hasWaitingItem = async () => ({ isSuccess: true, isFailure: false, value: false });
  getPaymentMethod = mockStripeAdapterMethods.getPaymentMethod;
  attachPaymentMethod = mockStripeAdapterMethods.attachPaymentMethod;
  detachPaymentMethod = mockStripeAdapterMethods.detachPaymentMethod;
  updateSubscription = mockStripeAdapterMethods.updateSubscription;
  cancelSubscription = mockStripeAdapterMethods.cancelSubscription;
  createCustomer = mockStripeAdapterMethods.createCustomer;
  updateCustomer = mockStripeAdapterMethods.updateCustomer;
  // What checkout sends reaches createSubscription as the order it was made from.
  subscriptionForm = (order: object) => JSON.stringify(order);
  sendSubscription = (form: string) =>
    mockStripeAdapterMethods.createSubscription(JSON.parse(form));
  getInvoice = mockStripeAdapterMethods.getInvoice;
  payInvoice = mockStripeAdapterMethods.payInvoice;
  previewNextBill = mockStripeAdapterMethods.previewNextBill;
}

// Mock the StripeAdapter module with a proper class
vi.mock('@intelliflow/adapters', () => ({
  StripeAdapter: MockStripeAdapter,
}));

/** Nobody has saved the card yet. */
const isNewCard = () =>
  mockStripeAdapterMethods.getPaymentMethod.mockResolvedValue({
    isSuccess: true,
    isFailure: false,
    value: { ...mockPaymentMethod, customerId: undefined },
  });

describe('billingRouter', () => {
  // Set environment variable before importing the router
  const originalEnv = process.env.STRIPE_SECRET_KEY;

  beforeAll(() => {
    // Set the env variable directly - vi.stubEnv can have timing issues
    process.env.STRIPE_SECRET_KEY = 'sk_test_123';
  });

  afterAll(() => {
    // Restore original env
    if (originalEnv !== undefined) {
      process.env.STRIPE_SECRET_KEY = originalEnv;
    } else {
      delete process.env.STRIPE_SECRET_KEY;
    }
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearBillingCache();
    mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
      isSuccess: true,
      isFailure: false,
      value: [],
    });
    mockStripeAdapterMethods.getCustomer.mockResolvedValue({
      isSuccess: true,
      isFailure: false,
      value: mockCustomer,
    });
    mockStripeAdapterMethods.getPaymentMethod.mockResolvedValue({
      isSuccess: true,
      isFailure: false,
      value: { ...mockPaymentMethod, customerId: 'cus_123' },
    });
    // #1239: a raw priceId must be a configured plan price, as it is in production.
    vi.stubEnv('STRIPE_PRICE_ENTERPRISE_MONTHLY', 'price_enterprise_monthly');
    // The plan in use: one at a price that is not configured is changed by us, not here.
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_OLD', mockSubscription.priceId);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // ============================================
  // getSubscription Tests
  // ============================================

  describe('getSubscription', () => {
    it('returns null when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      // Create a caller for testing
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getSubscription();
      expect(result).toBeNull();
    });

    it('returns subscription when user has active subscription', async () => {
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_OLD', '');
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getSubscription();
      // Who pays, and with what, stays on the server: every member of the workspace may ask.
      const {
        customerId: _customer,
        itemId: _item,
        metadata: _labels,
        ...shown
      } = mockSubscription;
      expect(result).toEqual({ ...shown, pause: null });
    });

    it('returns null when no subscriptions exist', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getSubscription();
      expect(result).toBeNull();
    });
  });

  // ============================================
  // listInvoices Tests
  // ============================================

  describe('listInvoices', () => {
    it('returns empty list when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.listInvoices({ page: 1, limit: 10 });
      expect(result.invoices).toEqual([]);
      expect(result.total).toBe(0);
    });

    it('returns paginated invoices', async () => {
      mockStripeAdapterMethods.listInvoices.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockInvoice],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.listInvoices({ page: 1, limit: 10 });
      expect(result.invoices).toHaveLength(1);
      expect(result.total).toBe(1);
      expect(result.hasMore).toBe(false);
    });
  });

  // ============================================
  // getPaymentMethods Tests
  // ============================================

  describe('getPaymentMethods', () => {
    it('returns empty list when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getPaymentMethods();
      expect(result).toEqual([]);
    });

    it('returns payment methods with isDefault flag', async () => {
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockPaymentMethod],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getPaymentMethods();
      expect(result).toHaveLength(1);
      expect(result[0].isDefault).toBe(true);
    });
  });

  // ============================================
  // cancelSubscription Tests
  // ============================================

  describe('cancelSubscription', () => {
    it('throws error when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.cancelSubscription({ atPeriodEnd: true })).rejects.toThrow(TRPCError);
    });

    it('cancels subscription at period end', async () => {
      const plan = { ...mockSubscription };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [plan],
      });

      mockStripeAdapterMethods.cancelSubscription.mockImplementation(async () => {
        plan.cancelAtPeriodEnd = true;
        return { isSuccess: true, isFailure: false, value: plan };
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.cancelSubscription({ atPeriodEnd: true });
      expect(result.cancelAtPeriodEnd).toBe(true);
      expect(mockStripeAdapterMethods.cancelSubscription).toHaveBeenCalledWith('sub_123', true);
    });
  });

  // ============================================
  // getUsageMetrics Tests
  // ============================================

  describe('getUsageMetrics', () => {
    // Build a prisma mock where every model's `count` resolves to 0.
    // The router queries ~25 different models in parallel inside getUsageMetrics,
    // so we provide a zero-count default rather than enumerating each model.
    const createUsageMetricsPrismaMock = (tenantPlan: string | null = 'PARTNER_FREE') =>
      new Proxy(
        {},
        {
          get: (_t, model) => ({
            count: vi.fn().mockResolvedValue(0),
            findMany: vi.fn().mockResolvedValue([]),
            findUnique: vi
              .fn()
              .mockResolvedValue(model === 'tenant' && tenantPlan ? { plan: tenantPlan } : null),
          }),
        }
      );

    it('returns real metrics against free-tier limits for an ADMIN with no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: createUsageMetricsPrismaMock() as unknown,
        prismaWithTenant: createUsageMetricsPrismaMock() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getUsageMetrics();
      expect(result).not.toBeNull();
      expect(result?.effectivePlan).toBe('free');
      expect(result?.planLimits.activeUsers.limit).toBe(2);
      expect(result?.planLimits.contacts.limit).toBe(500);
      expect(result?.crm).toBeDefined();
      expect(mockStripeAdapterMethods.listSubscriptions).not.toHaveBeenCalled();
    });

    it('gives a CUSTOM contract workspace with no Stripe customer unlimited limits, not Free', async () => {
      const caller = billingRouter.createCaller({
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: createUsageMetricsPrismaMock('CUSTOM') as unknown,
        prismaWithTenant: createUsageMetricsPrismaMock('CUSTOM') as unknown,
      } as unknown as Parameters<typeof billingRouter.createCaller>[0]);

      const result = await caller.getUsageMetrics();
      expect(result?.effectivePlan).toBe('contract');
      expect(result?.planLimits.activeUsers.limit).toBe(-1);
      expect(result?.planLimits.contacts.limit).toBe(-1);
      expect(result?.planLimits.aiPredictions.limit).toBe(-1);
      // An estimate: nothing refuses an upload for its size, so there is no limit to show.
      expect(result?.planLimits.storage).toEqual({ current: 0 });
    });

    it.each([
      ['ENTERPRISE', { seats: null, contacts: null }, -1, -1],
      ['PROFESSIONAL', { seats: 10, contacts: 20000 }, 10, 20000],
      ['STARTER', { seats: 3, contacts: 2000 }, 3, 2000],
      ['PARTNER_FREE', { seats: 2, contacts: 500 }, 2, 500],
    ])(
      'uses the enforced quotas for a %s tenant with no Stripe customer',
      async (plan, quota, seats, contacts) => {
        const getLimits = vi.fn().mockResolvedValue(quota);
        const caller = billingRouter.createCaller({
          user: {
            userId: 'user_123',
            email: 'test@example.com',
            role: 'ADMIN',
            tenantId: 'tenant_123',
            stripeCustomerId: undefined,
            emailVerified: true,
          } as UserSession,
          prisma: createUsageMetricsPrismaMock(plan) as unknown,
          prismaWithTenant: createUsageMetricsPrismaMock(plan) as unknown,
          services: { quota: { getLimits, getKeyUsage: vi.fn().mockResolvedValue(0) } },
        } as unknown as Parameters<typeof billingRouter.createCaller>[0]);

        const result = await caller.getUsageMetrics();
        expect(getLimits).toHaveBeenCalledWith('tenant_123');
        expect(result?.planLimits.activeUsers.limit).toBe(seats);
        expect(result?.planLimits.contacts.limit).toBe(contacts);
      }
    );

    describe('AI actions card (aiActionsPerMonth, shared with the pricing page and enforcement)', () => {
      const callerFor = (
        plan: string,
        quota: { getLimits: unknown; getKeyUsage: unknown } | undefined,
        stripeCustomerId?: string
      ) =>
        billingRouter.createCaller({
          user: {
            userId: 'user_123',
            email: 'test@example.com',
            role: 'ADMIN',
            tenantId: 'tenant_123',
            stripeCustomerId,
            emailVerified: true,
          } as UserSession,
          prisma: createUsageMetricsPrismaMock(plan) as unknown,
          prismaWithTenant: createUsageMetricsPrismaMock(plan) as unknown,
          services: quota ? { quota } : undefined,
        } as unknown as Parameters<typeof billingRouter.createCaller>[0]);

      it.each([
        ['STARTER', 1000, 1000],
        ['PROFESSIONAL', 10000, 10000],
        ['ENTERPRISE', null, -1],
        ['CUSTOM', null, -1],
      ])(
        'reads the %s plan limit and this month counter from QuotaService',
        async (plan, limit, shown) => {
          const getLimits = vi
            .fn()
            .mockResolvedValue({ seats: 5, contacts: 5, aiActionsPerMonth: limit });
          const getKeyUsage = vi.fn().mockResolvedValue(432);
          const result = await callerFor(plan, { getLimits, getKeyUsage }).getUsageMetrics();
          expect(getKeyUsage).toHaveBeenCalledWith('tenant_123', 'aiActionsPerMonth');
          expect(result?.planLimits.aiPredictions).toEqual({ current: 432, limit: shown });
        }
      );

      it('shows a tenant override of the allowance', async () => {
        const getLimits = vi
          .fn()
          .mockResolvedValue({ seats: 3, contacts: 2000, aiActionsPerMonth: 2500 });
        const getKeyUsage = vi.fn().mockResolvedValue(10);
        const result = await callerFor('STARTER', { getLimits, getKeyUsage }).getUsageMetrics();
        expect(result?.planLimits.aiPredictions).toEqual({ current: 10, limit: 2500 });
      });

      it('does not count AI score rows as the usage (that was the old duplicate table)', async () => {
        const getLimits = vi
          .fn()
          .mockResolvedValue({ seats: 3, contacts: 2000, aiActionsPerMonth: 1000 });
        const getKeyUsage = vi.fn().mockResolvedValue(0);
        const prisma = new Proxy(
          {},
          {
            get: (_t, model) => ({
              count: vi.fn().mockResolvedValue(model === 'aIScore' ? 777 : 0),
              findMany: vi.fn().mockResolvedValue([]),
              findUnique: vi.fn().mockResolvedValue({ plan: 'STARTER' }),
            }),
          }
        );
        const caller = billingRouter.createCaller({
          user: {
            userId: 'u',
            email: 'a@b.c',
            role: 'ADMIN',
            tenantId: 'tenant_123',
            stripeCustomerId: undefined,
            emailVerified: true,
          } as UserSession,
          prisma,
          prismaWithTenant: prisma,
          services: { quota: { getLimits, getKeyUsage } },
        } as unknown as Parameters<typeof billingRouter.createCaller>[0]);
        const result = await caller.getUsageMetrics();
        expect(result?.planLimits.aiPredictions.current).toBe(0);
        expect(result?.ai.scoresThisPeriod).toBe(777);
      });

      it('reads the enforced quota for a Stripe customer too', async () => {
        mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
          isSuccess: true,
          isFailure: false,
          value: [mockSubscription],
        });
        const getLimits = vi
          .fn()
          .mockResolvedValue({ seats: 10, contacts: 20000, aiActionsPerMonth: 10000 });
        const getKeyUsage = vi.fn().mockResolvedValue(9000);
        const result = await callerFor(
          'PROFESSIONAL',
          { getLimits, getKeyUsage },
          'cus_123'
        ).getUsageMetrics();
        expect(result?.planLimits.aiPredictions).toEqual({ current: 9000, limit: 10000 });
      });

      it.each([['free', 'PARTNER_FREE', 0]])(
        'falls back to the registry default without a quota service (%s)',
        async (_k, plan, limit) => {
          const result = await callerFor(plan, undefined).getUsageMetrics();
          expect(result?.planLimits.aiPredictions).toEqual({ current: 0, limit });
        }
      );
    });

    it('scopes every count to the caller tenant and gives SUPER_ADMIN the limits of that tenant', async () => {
      const countSpies: Array<ReturnType<typeof vi.fn>> = [];
      const prisma = new Proxy(
        {},
        {
          get: () => {
            const count = vi.fn().mockResolvedValue(3);
            countSpies.push(count);
            const findUnique = vi.fn().mockResolvedValue({ plan: 'STARTER' });
            return { count, findUnique, findMany: vi.fn().mockResolvedValue([]) };
          },
        }
      );
      const caller = billingRouter.createCaller({
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'SUPER_ADMIN',
          tenantId: 'tenant_abc',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma,
      } as unknown as Parameters<typeof billingRouter.createCaller>[0]);

      const result = await caller.getUsageMetrics();
      expect(result?.planLimits.contacts.limit).toBe(1000);
      expect(result?.crm.contacts).toBe(3);
      expect(countSpies.length).toBeGreaterThan(0);
      for (const spy of countSpies.filter(({ mock }) => mock.calls.length > 0)) {
        expect(JSON.stringify(spy.mock.calls[0]?.[0])).toContain('tenant_abc');
      }
    });

    it.each([
      ['the person', 'cus_123'],
      ['a colleague', undefined],
    ])('says that the plan %s has just paid is being switched on', async (_who, own) => {
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_1AbC');
      const paid = { ...mockSubscription, priceId: 'price_1AbC' };
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [paid],
      });
      const prisma = new Proxy(
        {},
        {
          get: (_t, model) => ({
            count: vi.fn().mockResolvedValue(0),
            findMany: vi
              .fn()
              .mockResolvedValue(
                model === 'stripeSubscription' ? [{ stripeCustomerId: 'cus_123' }] : []
              ),
            // The webhook has not switched the workspace over yet.
            findUnique: vi.fn().mockResolvedValue({ plan: 'PARTNER_FREE' }),
          }),
        }
      );
      const result = await billingRouter
        .createCaller({
          user: {
            userId: 'user_123',
            email: 'test@example.com',
            role: 'USER',
            tenantId: 'tenant_123',
            stripeCustomerId: own,
            emailVerified: true,
          } as UserSession,
          prisma,
        } as unknown as Parameters<typeof billingRouter.createCaller>[0])
        .getUsageMetrics();
      // Until then the server refuses at the old limits, so these are the ones shown.
      expect(result?.isPlanSwitching).toBe(true);
      expect(result?.effectivePlan).toBe('free');
      expect(result?.planLimits.contacts.limit).toBe(500);
    });

    it.each([
      ['its own limits', 'PROFESSIONAL', { seats: 40, contacts: null }, false, 40, -1],
      ['no limits of its own', 'PROFESSIONAL', {}, false, 25, 10_000],
      ['a bigger plan on the way', 'STARTER', {}, true, 5, 1000],
      ['a smaller plan on the way', 'ENTERPRISE', {}, true, -1, -1],
      ['a contract', 'CUSTOM', {}, false, -1, -1],
    ])('a paying workspace with %s sees what is enforced', async (_which, plan, own, ...shown) => {
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_1AbC');
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [{ ...mockSubscription, priceId: 'price_1AbC' }],
      });
      const enforced = { ...getQuotaLimitsForPlan(plan as PlanTier), ...own };
      const getLimits = vi.fn().mockResolvedValue(enforced);
      const db = createUsageMetricsPrismaMock(plan);
      const result = await billingRouter
        .createCaller({
          user: {
            userId: 'user_123',
            email: 'test@example.com',
            role: 'ADMIN',
            tenantId: 'tenant_123',
            stripeCustomerId: 'cus_123',
            emailVerified: true,
          } as UserSession,
          prisma: db,
          prismaWithTenant: db,
          services: { quota: { getLimits, getKeyUsage: vi.fn().mockResolvedValue(3) } },
        } as unknown as Parameters<typeof billingRouter.createCaller>[0])
        .getUsageMetrics();
      const { activeUsers, contacts, storage } = result.planLimits;
      expect([result.isPlanSwitching, activeUsers.limit, contacts.limit]).toEqual(shown);
      expect(storage).toEqual({ current: 0 });
      // The very call that refuses a new contact or a new person.
      expect(getLimits).toHaveBeenCalledExactlyOnceWith('tenant_123');
    });

    it("takes the workspace's own plan when Stripe cannot be asked", async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'no answer' },
      });
      const result = await billingRouter
        .createCaller({
          user: {
            userId: 'user_123',
            email: 'test@example.com',
            role: 'USER',
            tenantId: 'tenant_123',
            stripeCustomerId: 'cus_123',
            emailVerified: true,
          } as UserSession,
          prisma: createUsageMetricsPrismaMock('STARTER') as unknown,
        } as unknown as Parameters<typeof billingRouter.createCaller>[0])
        .getUsageMetrics();
      expect(result?.effectivePlan).toBe('starter');
    });

    it('returns usage metrics when user has subscription', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: createUsageMetricsPrismaMock() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getUsageMetrics();
      expect(result).not.toBeNull();
      expect(result?.planLimits).toBeDefined();
      expect(result?.crm).toBeDefined();
      expect(result?.activity).toBeDefined();
      expect(result?.content).toBeDefined();
    });
  });

  // ============================================
  // updatePaymentMethod Tests
  // ============================================

  describe('updatePaymentMethod', () => {
    it('throws error when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.updatePaymentMethod({ paymentMethodId: 'pm_new_123' })).rejects.toThrow(
        TRPCError
      );
    });

    it('attaches payment method successfully', async () => {
      const newPaymentMethod = {
        ...mockPaymentMethod,
        id: 'pm_new_123',
      };

      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: newPaymentMethod,
      });

      // setAsDefault defaults to true, so updateCustomer is called
      mockStripeAdapterMethods.updateCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.updatePaymentMethod({ paymentMethodId: 'pm_new_123' });
      expect(result.success).toBe(true);
      expect(result.paymentMethod.id).toBe('pm_new_123');
      expect(mockStripeAdapterMethods.attachPaymentMethod).toHaveBeenCalledWith(
        'pm_new_123',
        'cus_123'
      );
    });

    it('throws error when Stripe fails to attach payment method', async () => {
      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Invalid payment method' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.updatePaymentMethod({ paymentMethodId: 'pm_invalid' })).rejects.toThrow(
        TRPCError
      );
    });
  });

  // ============================================
  // removePaymentMethod Tests
  // ============================================

  describe('removePaymentMethod', () => {
    it('throws error when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.removePaymentMethod({ paymentMethodId: 'pm_123' })).rejects.toThrow(
        TRPCError
      );
    });

    it('detaches payment method successfully', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [], // No active subscriptions — guard passes
      });
      mockStripeAdapterMethods.detachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockPaymentMethod,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.removePaymentMethod({ paymentMethodId: 'pm_123' });
      expect(result.success).toBe(true);
      expect(mockStripeAdapterMethods.detachPaymentMethod).toHaveBeenCalledWith('pm_123');
    });

    it('throws error when Stripe fails to detach payment method', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [], // No active subscriptions — guard passes
      });
      mockStripeAdapterMethods.detachPaymentMethod.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Payment method not found' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.removePaymentMethod({ paymentMethodId: 'pm_nonexistent' })
      ).rejects.toThrow('Payment method not found');
    });
  });

  // ============================================
  // updateSubscription Tests
  // ============================================

  describe('updateSubscription', () => {
    it('throws error when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.updateSubscription({ priceId: 'price_enterprise_monthly' })
      ).rejects.toThrow(TRPCError);
    });

    it('throws error when no active subscription exists', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.updateSubscription({ priceId: 'price_enterprise_monthly' })
      ).rejects.toThrow('No active subscription found');
    });

    it('updates subscription price successfully', async () => {
      const updatedSubscription = {
        ...mockSubscription,
        priceId: 'price_enterprise_monthly',
      };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.updateSubscription.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: updatedSubscription,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.updateSubscription({
        priceId: 'price_enterprise_monthly',
        expected: shownFor(1),
      });
      expect(result).toMatchObject({
        status: 'changed',
        subscription: { priceId: 'price_enterprise_monthly', planId: 'enterprise' },
      });
      expect(mockStripeAdapterMethods.updateSubscription).toHaveBeenCalledWith('sub_123', {
        // #1239: the plan item is named, so Stripe replaces it rather than adding another.
        itemId: 'si_123',
        priceId: 'price_enterprise_monthly',
        // One plan per workspace, whatever the plan has now.
        quantity: 1,
      });
    });

    it('syncs Tenant.plan and modules to the tier of the new price', async () => {
      process.env.STRIPE_PRICE_ENTERPRISE_MONTHLY = 'price_enterprise_monthly';
      try {
        mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
          isSuccess: true,
          isFailure: false,
          value: [mockSubscription],
        });
        mockStripeAdapterMethods.updateSubscription.mockResolvedValue({
          isSuccess: true,
          isFailure: false,
          value: { ...mockSubscription, priceId: 'price_enterprise_monthly' },
        });
        const syncModulesToPlan = vi.fn().mockResolvedValue([]);
        const mockContext = {
          user: {
            userId: 'user_123',
            email: 'test@example.com',
            role: 'ADMIN',
            tenantId: 'tenant_123',
            stripeCustomerId: 'cus_123',
            emailVerified: true,
          } as UserSession,
          prisma: checkoutDb() as unknown,
          container: { get: vi.fn().mockReturnValue({ syncModulesToPlan }) },
        };
        const caller = billingRouter.createCaller(
          mockContext as unknown as Parameters<typeof billingRouter.createCaller>[0]
        );

        await caller.updateSubscription({
          priceId: 'price_enterprise_monthly',
          expected: shownFor(1),
        });

        expect(syncModulesToPlan).toHaveBeenCalledWith('tenant_123', 'ENTERPRISE');
      } finally {
        delete process.env.STRIPE_PRICE_ENTERPRISE_MONTHLY;
      }
    });

    it('answers with the plan as it is after the change', async () => {
      const updatedSubscription = {
        ...mockSubscription,
        priceId: 'price_enterprise_monthly',
      };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.updateSubscription.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: updatedSubscription,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.updateSubscription({
        priceId: 'price_enterprise_monthly',
        expected: shownFor(1),
      });
      expect(result).toMatchObject({ subscription: { planId: 'enterprise', quantity: 1 } });
    });

    it('throws error when Stripe fails to update subscription', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.updateSubscription.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Invalid price ID', code: 'STRIPE_INVALID_REQUEST' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.updateSubscription({
          priceId: 'price_enterprise_monthly',
          expected: shownFor(1),
        })
      ).rejects.toThrow('Invalid price ID');
    });

    it('throws error when listing subscriptions fails', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Stripe API error' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.updateSubscription({ priceId: 'price_enterprise_monthly' })
      ).rejects.toThrow('Stripe API error');
    });
  });

  // ============================================
  // getUpcomingInvoice Tests
  // ============================================

  describe('getUpcomingInvoice', () => {
    it('returns null when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getUpcomingInvoice({});
      expect(result).toBeNull();
    });

    it('returns upcoming invoice preview', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });
      mockStripeAdapterMethods.previewNextBill.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { amountDue: 7900, total: 7900, currency: 'GBP' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      expect(await caller.getUpcomingInvoice({})).toEqual({
        amountDue: 7900,
        currency: 'GBP',
        at: mockSubscription.currentPeriodEnd,
      });
    });

    it.each([
      ['the plan is ending', { ...mockSubscription, cancelAtPeriodEnd: true }, null],
      ['Stripe cannot say', mockSubscription, PRICE_UNREADABLE_MESSAGE],
    ])('shows no amount when %s', async (_case, plan, answer) => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [plan],
      });
      mockStripeAdapterMethods.previewNextBill.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: new Error('no answer'),
      });
      vi.spyOn(console, 'error').mockImplementationOnce(() => {});
      const caller = billingRouter.createCaller({
        user: {
          ...{ userId: 'user_123', email: 'test@example.com', role: 'USER' },
          ...{ tenantId: 'tenant_123', stripeCustomerId: 'cus_123', emailVerified: true },
        },
        prisma: checkoutDb(),
      } as never);
      const asked = caller.getUpcomingInvoice({}).catch((error: Error) => error.message);
      expect(await asked).toBe(answer);
    });
  });

  // ============================================
  // ensureCustomer Tests
  // ============================================

  describe('ensureCustomer', () => {
    it('returns existing customer when user already has stripeCustomerId', async () => {
      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          name: 'Test User',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: {
          user: {
            update: vi.fn(),
          },
        } as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.ensureCustomer();
      expect(result.id).toBe('cus_123');
      expect(mockStripeAdapterMethods.getCustomer).toHaveBeenCalledWith('cus_123');
      expect(mockStripeAdapterMethods.createCustomer).not.toHaveBeenCalled();
    });

    /** The one user this database has, and a Stripe that knows the customers it made. */
    function personWith(stripeCustomerId: string | null, name: string | undefined = 'Test User') {
      const row = { stripeCustomerId };
      const prisma = checkoutDb({
        findUnique: vi.fn(async () => ({ ...row })),
        updateMany: vi.fn(async ({ where, data }: { where: typeof row; data: typeof row }) => {
          const fits = where.stripeCustomerId === row.stripeCustomerId;
          if (fits) Object.assign(row, data);
          return { count: fits ? 1 : 0 };
        }),
      });
      const made: string[] = [];
      const answer = <T>(value: T) => ({ isSuccess: true, isFailure: false, value });
      mockStripeAdapterMethods.getCustomer.mockImplementation(async (id: string) =>
        answer(made.includes(id) ? { ...mockCustomer, id } : null)
      );
      mockStripeAdapterMethods.createCustomer.mockImplementation(
        async (_params: object, key: string) => {
          if (!made.includes(`cus_${key}`)) made.push(`cus_${key}`);
          return answer({ ...mockCustomer, id: `cus_${key}` });
        }
      );
      const caller = billingRouter.createCaller({
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          name,
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: stripeCustomerId ?? undefined,
          emailVerified: true,
        } as UserSession,
        prisma,
      } as unknown as Parameters<typeof billingRouter.createCaller>[0]);
      return { caller, made, row };
    }

    it('makes the customer checkout would make, and stores it', async () => {
      const { caller, made, row } = personWith(null);
      const result = await caller.ensureCustomer();
      expect(made).toEqual([expect.stringMatching(/^cus_customer-user_123-/)]);
      expect(result.id).toBe(made[0]);
      expect(row.stripeCustomerId).toBe(made[0]);
      expect(mockStripeAdapterMethods.createCustomer).toHaveBeenCalledWith(
        {
          email: 'test@example.com',
          name: 'Test User',
          metadata: { userId: 'user_123', tenantId: 'tenant_123' },
        },
        expect.any(String)
      );
    });

    it('gives two requests at once the same customer', async () => {
      const { caller, made } = personWith(null);
      const both = await Promise.all([caller.ensureCustomer(), caller.ensureCustomer()]);
      expect(made).toHaveLength(1);
      expect(both.map(({ id }) => id)).toEqual([made[0], made[0]]);
    });

    it('gives a first card and a first customer at once the same customer', async () => {
      isNewCard();
      const { caller, made } = personWith(null);
      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockPaymentMethod,
      });
      await Promise.all([
        caller.ensureCustomer(),
        caller.updatePaymentMethod({ paymentMethodId: 'pm_123', setAsDefault: false }),
      ]);
      expect(made).toHaveLength(1);
      expect(mockStripeAdapterMethods.attachPaymentMethod).toHaveBeenCalledWith('pm_123', made[0]);
    });

    it('throws error when user is not authenticated', async () => {
      const mockContext = {
        user: null,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.ensureCustomer()).rejects.toThrow('Authentication required');
    });

    it('makes a new one when Stripe no longer has the stored one', async () => {
      const { caller, made, row } = personWith('cus_deleted');
      expect((await caller.ensureCustomer()).id).toBe(made[0]);
      expect(row.stripeCustomerId).toBe(made[0]);
    });

    it('makes none when Stripe cannot say whether the stored one is there', async () => {
      const { caller, made, row } = personWith('cus_known');
      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'no answer' },
      });
      await expect(caller.ensureCustomer()).rejects.toThrow('no answer');
      expect(made).toEqual([]);
      expect(row.stripeCustomerId).toBe('cus_known');
    });

    it('works for someone without a name', async () => {
      const { caller, made } = personWith(null, '');
      expect((await caller.ensureCustomer()).id).toBe(made[0]);
      expect(mockStripeAdapterMethods.createCustomer.mock.calls[0][0].name).toBeUndefined();
    });

    it('throws error when Stripe fails to create customer', async () => {
      const { caller } = personWith(null);
      mockStripeAdapterMethods.createCustomer.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Stripe customer creation failed', code: 'STRIPE_INVALID_REQUEST' },
      });
      await expect(caller.ensureCustomer()).rejects.toThrow('Stripe customer creation failed');
    });
  });

  // ============================================
  // createCheckoutSubscription Tests
  // ============================================

  describe('createCheckoutSubscription', () => {
    it('throws error when user is not authenticated', async () => {
      const mockContext = {
        user: null,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.createCheckoutSubscription({
          planId: 'plan_pro',
          billingCycle: 'monthly',
          paymentMethodId: 'pm_123',
          expected: SHOWN_PRICE,
        })
      ).rejects.toThrow('Authentication required');
    });

    it('creates subscription with existing customer', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });
      mockStripeAdapterMethods.updateCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });
      // Stub the real env var so resolvePriceId succeeds
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_real_professional_monthly');

      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockPaymentMethod,
      });

      mockStripeAdapterMethods.createSubscription.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: {
          ...mockSubscription,
          latestInvoicePaymentIntentClientSecret: null,
        },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          name: 'Test User',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.createCheckoutSubscription({
        planId: 'professional',
        billingCycle: 'monthly',
        paymentMethodId: 'pm_123',
        expected: SHOWN_PRICE,
      });

      expect(result.subscriptionId).toBe('sub_123');
      expect(result.status).toBe('active');
      expect(result.clientSecret).toBeNull();
      expect(result.currentPeriodEnd).toBe(new Date('2025-02-01').toISOString());
      expect(mockStripeAdapterMethods.createCustomer).not.toHaveBeenCalled();
      expect(mockStripeAdapterMethods.attachPaymentMethod).toHaveBeenCalledWith(
        'pm_123',
        'cus_123'
      );
    });

    it('creates new customer when user has no stripeCustomerId', async () => {
      isNewCard();
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });
      mockStripeAdapterMethods.updateCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });
      // Stub the real env var so resolvePriceId succeeds
      vi.stubEnv('STRIPE_PRICE_ENTERPRISE_ANNUAL', 'price_real_enterprise_annual');

      const newCustomer = {
        ...mockCustomer,
        id: 'cus_new_456',
      };

      mockStripeAdapterMethods.createCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: newCustomer,
      });

      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockPaymentMethod,
      });

      mockStripeAdapterMethods.createSubscription.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: {
          ...mockSubscription,
          id: 'sub_new_789',
          customerId: 'cus_new_456',
          status: 'incomplete',
          latestInvoicePaymentIntentClientSecret: 'pi_secret_abc',
        },
      });

      const mockPrismaUpdate = vi.fn();
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          name: 'Test User',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb({ updateMany: mockPrismaUpdate }) as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.createCheckoutSubscription({
        planId: 'enterprise',
        billingCycle: 'annual',
        paymentMethodId: 'pm_456',
        expected: SHOWN_PRICE,
      });

      expect(result.subscriptionId).toBe('sub_new_789');
      expect(result.status).toBe('incomplete');
      expect(result.clientSecret).toBe('pi_secret_abc');
      expect(mockStripeAdapterMethods.createCustomer).toHaveBeenCalledWith(
        {
          email: 'test@example.com',
          name: 'Test User',
          metadata: { userId: 'user_123', tenantId: 'tenant_123' },
        },
        // One key per buyer, so two checkouts at once get the same customer.
        expect.stringMatching(/^customer-user_123-/)
      );
      expect(mockPrismaUpdate).toHaveBeenCalledWith({
        where: { id: 'user_123', stripeCustomerId: null },
        data: { stripeCustomerId: 'cus_new_456' },
      });
    });

    it('throws error when customer creation fails', async () => {
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_real_professional_monthly');
      mockStripeAdapterMethods.createCustomer.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Cannot create customer' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          name: 'Test User',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.createCheckoutSubscription({
          planId: 'professional',
          billingCycle: 'monthly',
          paymentMethodId: 'pm_123',
          expected: SHOWN_PRICE,
        })
      ).rejects.toThrow('Cannot create customer');
    });

    it('throws error when attaching payment method fails', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_real_professional_monthly');
      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Invalid payment method' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          name: 'Test User',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(
        caller.createCheckoutSubscription({
          planId: 'professional',
          billingCycle: 'monthly',
          paymentMethodId: 'pm_invalid',
          expected: SHOWN_PRICE,
        })
      ).rejects.toThrow('Invalid payment method');
    });
  });

  // ============================================
  // Error Handling Tests
  // ============================================

  describe('error handling', () => {
    it('getSubscription throws error when Stripe API fails', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Stripe API unavailable' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.getSubscription()).rejects.toThrow('An unexpected error occurred');
    });

    it('listInvoices throws error when Stripe API fails', async () => {
      mockStripeAdapterMethods.listInvoices.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Failed to fetch invoices' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.listInvoices({ page: 1, limit: 10 })).rejects.toThrow(
        'Failed to fetch invoices'
      );
    });

    it('getPaymentMethods throws error when Stripe API fails', async () => {
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Failed to fetch payment methods' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.getPaymentMethods()).rejects.toThrow('Failed to fetch payment methods');
    });

    it('cancelSubscription throws error when no active subscription found', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.cancelSubscription({ atPeriodEnd: true })).rejects.toThrow(
        'No active subscription found'
      );
    });

    it('cancelSubscription throws error when Stripe cancellation fails', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.cancelSubscription.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Subscription already canceled', code: 'STRIPE_INVALID_REQUEST' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.cancelSubscription({ atPeriodEnd: true })).rejects.toThrow(
        'Subscription already canceled'
      );
    });

    it('cancelSubscription throws error when listing subscriptions fails', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Stripe connection error' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.cancelSubscription({ atPeriodEnd: true })).rejects.toThrow(
        'Stripe connection error'
      );
    });
  });

  // ============================================
  // Edge Cases
  // ============================================

  describe('edge cases', () => {
    it('getSubscription returns first non-active subscription when no active/trialing exists', async () => {
      const pastDueSubscription = {
        ...mockSubscription,
        status: 'past_due' as const,
      };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [pastDueSubscription],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getSubscription();
      expect(result?.status).toBe('past_due');
    });

    it('getSubscription returns active subscription over past_due', async () => {
      const activeSubscription = { ...mockSubscription, status: 'active' as const };
      const pastDueSubscription = {
        ...mockSubscription,
        id: 'sub_456',
        status: 'past_due' as const,
      };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [pastDueSubscription, activeSubscription],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getSubscription();
      expect(result?.status).toBe('active');
    });

    it('getSubscription returns trialing subscription as active', async () => {
      const trialingSubscription = {
        ...mockSubscription,
        status: 'trialing' as const,
        trialStart: new Date('2025-01-01'),
        trialEnd: new Date('2025-01-15'),
      };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [trialingSubscription],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getSubscription();
      expect(result?.status).toBe('trialing');
    });

    it('listInvoices handles pagination correctly', async () => {
      const invoices = Array.from({ length: 25 }, (_, i) => ({
        ...mockInvoice,
        id: `in_${i + 1}`,
      }));

      mockStripeAdapterMethods.listInvoices.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: invoices,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      // First page
      const page1 = await caller.listInvoices({ page: 1, limit: 10 });
      expect(page1.invoices).toHaveLength(10);
      expect(page1.total).toBe(25);
      expect(page1.hasMore).toBe(true);

      // Second page
      const page2 = await caller.listInvoices({ page: 2, limit: 10 });
      expect(page2.invoices).toHaveLength(10);
      expect(page2.hasMore).toBe(true);

      // Third page
      const page3 = await caller.listInvoices({ page: 3, limit: 10 });
      expect(page3.invoices).toHaveLength(5);
      expect(page3.hasMore).toBe(false);
    });

    it('getPaymentMethods marks non-default payment method as not default', async () => {
      const nonDefaultPaymentMethod = {
        ...mockPaymentMethod,
        id: 'pm_other',
      };

      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [nonDefaultPaymentMethod],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer, // defaultPaymentMethodId is 'pm_123', not 'pm_other'
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getPaymentMethods();
      expect(result[0].isDefault).toBe(false);
    });

    it('getPaymentMethods handles customer fetch failure gracefully', async () => {
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockPaymentMethod],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { message: 'Customer not found' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getPaymentMethods();
      expect(result).toHaveLength(1);
      expect(result[0].isDefault).toBe(false);
    });

    it('updateSubscription finds trialing subscription', async () => {
      const trialingSubscription = {
        ...mockSubscription,
        status: 'trialing' as const,
      };

      const updatedSubscription = {
        ...trialingSubscription,
        priceId: 'price_enterprise_monthly',
      };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [trialingSubscription],
      });

      mockStripeAdapterMethods.updateSubscription.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: updatedSubscription,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'ADMIN',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.updateSubscription({
        priceId: 'price_enterprise_monthly',
        expected: shownFor(1),
      });
      expect(result).toMatchObject({
        subscription: { status: 'trialing', priceId: 'price_enterprise_monthly' },
      });
    });
  });

  // ============================================
  // getInvoice Tests (PG-028)
  // ============================================

  describe('getInvoice', () => {
    const detailedInvoice = {
      ...mockInvoice,
      number: 'INV-2025-001',
      subtotal: 7900,
      tax: 1580,
      discount: 0,
      customerEmail: 'test@example.com',
      customerName: 'Test User',
      lineItems: [
        {
          id: 'li_1',
          description: 'Professional Plan',
          quantity: 1,
          unitAmount: 7900,
          amount: 7900,
          currency: 'gbp',
        },
      ],
    };

    // T-021
    it('returns invoice for valid ID', async () => {
      mockStripeAdapterMethods.getInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: detailedInvoice,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.getInvoice({ invoiceId: 'in_123' });
      expect(result.id).toBe('in_123');
      expect(result.number).toBe('INV-2025-001');
      expect(result.lineItems).toHaveLength(1);
    });

    // T-022
    it('throws NOT_FOUND when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.getInvoice({ invoiceId: 'in_123' })).rejects.toThrow(
        expect.objectContaining({ code: 'NOT_FOUND' })
      );
    });

    // T-023
    it('throws NOT_FOUND when adapter returns null', async () => {
      mockStripeAdapterMethods.getInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: null,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.getInvoice({ invoiceId: 'in_notexist' })).rejects.toThrow(
        expect.objectContaining({ code: 'NOT_FOUND' })
      );
    });

    // T-024
    it('throws FORBIDDEN when invoice belongs to different customer', async () => {
      mockStripeAdapterMethods.getInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...detailedInvoice, customerId: 'cus_other' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.getInvoice({ invoiceId: 'in_123' })).rejects.toThrow(
        expect.objectContaining({ code: 'FORBIDDEN' })
      );
    });
  });

  // ============================================
  // payInvoice Tests (PG-028)
  // ============================================

  describe('payInvoice', () => {
    const openInvoice = {
      ...mockInvoice,
      status: 'open' as const,
      amountDue: 7900,
      amountPaid: 0,
      amountRemaining: 7900,
    };

    const paidInvoice = {
      ...openInvoice,
      status: 'paid' as const,
      amountPaid: 7900,
      amountRemaining: 0,
    };

    // T-025
    it('succeeds for open invoice', async () => {
      mockStripeAdapterMethods.getInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: openInvoice,
      });
      mockStripeAdapterMethods.payInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: paidInvoice,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.payInvoice({ invoiceId: 'in_123' });
      expect(result.status).toBe('paid');
      expect(result.amountPaid).toBe(7900);
    });

    // T-026
    it('rejects non-open invoice with BAD_REQUEST', async () => {
      mockStripeAdapterMethods.getInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...openInvoice, status: 'paid' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.payInvoice({ invoiceId: 'in_123' })).rejects.toThrow(
        expect.objectContaining({ code: 'BAD_REQUEST' })
      );
    });

    // T-027
    it('rejects wrong customer with FORBIDDEN', async () => {
      mockStripeAdapterMethods.getInvoice.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...openInvoice, customerId: 'cus_other' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.payInvoice({ invoiceId: 'in_123' })).rejects.toThrow(
        expect.objectContaining({ code: 'FORBIDDEN' })
      );
    });
  });

  // ============================================
  // updatePaymentMethod — setDefault Tests (PG-029)
  // ============================================

  describe('updatePaymentMethod - setDefault', () => {
    it('calls updateCustomer with defaultPaymentMethodId when setAsDefault is true', async () => {
      const newPaymentMethod = { ...mockPaymentMethod, id: 'pm_new_456' };

      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: newPaymentMethod,
      });

      // Mock updateCustomer for setDefault
      mockStripeAdapterMethods.updateCustomer = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...mockCustomer, defaultPaymentMethodId: 'pm_new_456' },
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await caller.updatePaymentMethod({ paymentMethodId: 'pm_new_456', setAsDefault: true });

      expect(mockStripeAdapterMethods.attachPaymentMethod).toHaveBeenCalledWith(
        'pm_new_456',
        'cus_123'
      );
      expect(mockStripeAdapterMethods.updateCustomer).toHaveBeenCalledWith(
        'cus_123',
        expect.objectContaining({ defaultPaymentMethodId: 'pm_new_456' })
      );
    });

    it('charges the new card for the plans of every workspace this person pays for', async () => {
      const answer = <T>(value: T) => ({ isSuccess: true, isFailure: false, value });
      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue(answer(mockPaymentMethod));
      mockStripeAdapterMethods.updateCustomer = vi.fn().mockResolvedValue(answer(mockCustomer));
      mockStripeAdapterMethods.updateSubscription.mockResolvedValue(answer(mockSubscription));
      const plan = (id: string, metadata: object, status = 'active') => ({
        ...mockSubscription,
        id,
        metadata,
        status,
      });
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue(
        answer([
          plan('sub_here', { tenantId: 'tenant_123' }),
          plan('sub_elsewhere', { tenantId: 'tenant_456' }),
          plan('sub_ended', { tenantId: 'tenant_456' }, 'canceled'),
          plan('sub_portal', { tenantId: 'tenant_123', tenantSlug: 'acme' }),
        ])
      );
      const caller = billingRouter.createCaller({
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        },
        prisma: checkoutDb(),
      } as never);

      await caller.updatePaymentMethod({ paymentMethodId: 'pm_123', setAsDefault: true });

      expect(mockStripeAdapterMethods.updateSubscription.mock.calls).toEqual([
        ['sub_here', { defaultPaymentMethodId: 'pm_123' }],
        ['sub_elsewhere', { defaultPaymentMethodId: 'pm_123' }],
      ]);
    });

    it('does NOT call updateCustomer when setAsDefault is false', async () => {
      const newPaymentMethod = { ...mockPaymentMethod, id: 'pm_new_789' };

      mockStripeAdapterMethods.attachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: newPaymentMethod,
      });

      mockStripeAdapterMethods.updateCustomer = vi.fn();

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await caller.updatePaymentMethod({ paymentMethodId: 'pm_new_789', setAsDefault: false });

      expect(mockStripeAdapterMethods.attachPaymentMethod).toHaveBeenCalled();
      expect(mockStripeAdapterMethods.updateCustomer).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // removePaymentMethod — subscription guard Tests (PG-029)
  // ============================================

  describe('removePaymentMethod - subscription guard', () => {
    it('succeeds when no active subscription exists', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...mockCustomer, defaultPaymentMethodId: 'pm_123' },
      });

      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockPaymentMethod],
      });

      mockStripeAdapterMethods.detachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockPaymentMethod,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      const result = await caller.removePaymentMethod({ paymentMethodId: 'pm_123' });
      expect(result.success).toBe(true);
    });

    it('throws PRECONDITION_FAILED when removing default card with active subscription', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...mockCustomer, defaultPaymentMethodId: 'pm_123' },
      });

      // Include a second card so it's NOT the "last card" — tests the default-card guard specifically
      const secondPm = { ...mockPaymentMethod, id: 'pm_other_card' };
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockPaymentMethod, secondPm],
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.removePaymentMethod({ paymentMethodId: 'pm_123' })).rejects.toThrow(
        'Cannot remove default payment method while you have an active subscription'
      );
    });

    it('throws error when removing last card with active subscription', async () => {
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...mockCustomer, defaultPaymentMethodId: 'pm_other' },
      });

      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockPaymentMethod], // Only one card
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      await expect(caller.removePaymentMethod({ paymentMethodId: 'pm_123' })).rejects.toThrow(
        /cannot remove/i
      );
    });

    it('succeeds when removing non-default card even with active subscription', async () => {
      const nonDefaultPm = { ...mockPaymentMethod, id: 'pm_456' };

      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockSubscription],
      });

      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...mockCustomer, defaultPaymentMethodId: 'pm_123' },
      });

      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [mockPaymentMethod, nonDefaultPm],
      });

      mockStripeAdapterMethods.detachPaymentMethod.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: nonDefaultPm,
      });

      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };

      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );

      // One plan still names the card that goes: the default card pays for it from now on.
      const answer = <T>(value: T) => ({ isSuccess: true, isFailure: false, value });
      mockStripeAdapterMethods.updateSubscription.mockResolvedValue(answer(mockSubscription));
      mockStripeAdapterMethods.listSubscriptions.mockResolvedValue(
        answer([
          { ...mockSubscription, id: 'sub_old', defaultPaymentMethodId: 'pm_456' },
          { ...mockSubscription, id: 'sub_new', defaultPaymentMethodId: 'pm_123' },
        ])
      );

      const result = await caller.removePaymentMethod({ paymentMethodId: 'pm_456' });
      expect(result.success).toBe(true);
      expect(mockStripeAdapterMethods.updateSubscription.mock.calls).toEqual([
        ['sub_old', { defaultPaymentMethodId: 'pm_123' }],
      ]);
    });
  });

  // ============================================
  // getBillingInformation Tests (PG-188)
  // ============================================

  describe('getBillingInformation', () => {
    it('returns null when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      const result = await caller.getBillingInformation();
      expect(result).toBeNull();
    });

    it('returns taxId and invoiceContact from Stripe customer metadata', async () => {
      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: {
          ...mockCustomer,
          metadata: { taxId: 'GB123456789', invoiceContact: 'ap@acme.com' },
        },
      });
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      const result = await caller.getBillingInformation();
      expect(result).not.toBeNull();
      expect(result?.taxId).toBe('GB123456789');
      expect(result?.invoiceContact).toBe('ap@acme.com');
    });

    it('returns null taxId and invoiceContact when metadata is absent', async () => {
      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: { ...mockCustomer, metadata: undefined },
      });
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      const result = await caller.getBillingInformation();
      expect(result?.taxId).toBeNull();
      expect(result?.invoiceContact).toBeNull();
    });

    it('returns null when getCustomer fails', async () => {
      mockStripeAdapterMethods.getCustomer.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: new Error('Stripe error'),
      });
      mockStripeAdapterMethods.listPaymentMethods.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: [],
      });
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      const result = await caller.getBillingInformation();
      expect(result).toBeNull();
    });
  });

  // ============================================
  // updateBillingInformation Tests (PG-188)
  // ============================================

  describe('updateBillingInformation', () => {
    it('throws BAD_REQUEST when user has no stripeCustomerId', async () => {
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: undefined,
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      await expect(caller.updateBillingInformation({ email: 'billing@acme.com' })).rejects.toThrow(
        /no billing account/i
      );
    });

    it('calls updateCustomer with taxId and invoiceContact in metadata', async () => {
      mockStripeAdapterMethods.updateCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      const result = await caller.updateBillingInformation({
        email: 'billing@acme.com',
        organization: 'Acme Corp',
        taxId: 'GB123456789',
        invoiceContact: 'ap@acme.com',
      });
      expect(result.success).toBe(true);
      expect(mockStripeAdapterMethods.updateCustomer).toHaveBeenCalledWith(
        'cus_123',
        expect.objectContaining({
          email: 'billing@acme.com',
          name: 'Acme Corp',
          metadata: { taxId: 'GB123456789', invoiceContact: 'ap@acme.com' },
        })
      );
    });

    it('clears taxId and invoiceContact when passed null', async () => {
      mockStripeAdapterMethods.updateCustomer.mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockCustomer,
      });
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      await caller.updateBillingInformation({
        email: 'billing@acme.com',
        taxId: null,
        invoiceContact: null,
      });
      expect(mockStripeAdapterMethods.updateCustomer).toHaveBeenCalledWith(
        'cus_123',
        expect.objectContaining({
          metadata: { taxId: '', invoiceContact: '' },
        })
      );
    });

    it('throws INTERNAL_SERVER_ERROR when updateCustomer fails', async () => {
      mockStripeAdapterMethods.updateCustomer.mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: new Error('Stripe error'),
      });
      const mockContext = {
        user: {
          userId: 'user_123',
          email: 'test@example.com',
          role: 'USER',
          tenantId: 'tenant_123',
          stripeCustomerId: 'cus_123',
          emailVerified: true,
        } as UserSession,
        prisma: checkoutDb() as unknown,
      };
      const caller = billingRouter.createCaller(
        mockContext as Parameters<typeof billingRouter.createCaller>[0]
      );
      await expect(
        caller.updateBillingInformation({
          email: 'billing@acme.com',
          taxId: 'GB123456789',
        })
      ).rejects.toThrow(/failed to update billing information/i);
    });
  });
});
