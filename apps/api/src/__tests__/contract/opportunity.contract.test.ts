/**
 * Opportunity Router Contract Tests (IFC-129)
 *
 * Verifies the tRPC API contract for opportunity/deal operations:
 * - Input/output type validation
 * - Stage progression contracts
 * - Value and probability contracts
 *
 * @see Sprint 6 - IFC-129: UI and Contract Tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';
import { Prisma } from '@intelliflow/db';
import { opportunityRouter } from '../../modules/opportunity/opportunity.router';
import {
  prismaMock,
  createTestContext,
  mockOpportunity,
  mockAccount,
  mockContact,
  mockUser,
  mockTask,
  TEST_UUIDS,
} from '../../test/setup';

/**
 * Opportunity stages contract
 */
const opportunityStages = [
  'PROSPECTING',
  'QUALIFICATION',
  'NEEDS_ANALYSIS',
  'PROPOSAL',
  'NEGOTIATION',
  'CLOSED_WON',
  'CLOSED_LOST',
] as const;

/**
 * Opportunity list response contract
 */
const opportunityListResponseSchema = z.object({
  opportunities: z.array(z.any()),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  limit: z.number().int().min(1),
  hasMore: z.boolean(),
});

/**
 * Opportunity stats response contract
 */
const opportunityStatsResponseSchema = z.object({
  total: z.number().int().min(0),
  byStage: z.record(
    z.string(),
    z.object({
      count: z.number().int().min(0),
      totalValue: z.string(),
    })
  ),
  totalValue: z.string(),
  averageProbability: z.number().min(0).max(100),
});

/**
 * Forecast response contract
 */
const forecastResponseSchema = z.object({
  totalOpportunities: z.number().int().min(0),
  weightedValue: z.string(),
});

/**
 * Create a mock domain opportunity for service responses
 */
const createMockDomainOpportunity = (overrides: Record<string, unknown> = {}) => ({
  id: { value: TEST_UUIDS.opportunity1 },
  name: 'Enterprise Deal',
  value: { amount: 50000, currency: 'GBP' },
  probability: { value: 60 },
  stage: 'PROPOSAL' as const,
  expectedCloseDate: new Date('2025-12-31'),
  accountId: TEST_UUIDS.account1,
  contactId: null,
  ownerId: TEST_UUIDS.user1,
  tenantId: TEST_UUIDS.tenant,
  weightedValue: { amount: 30000 },
  isClosed: false,
  isWon: false,
  isLost: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  getDomainEvents: () => [],
  clearDomainEvents: () => {},
  ...overrides,
});

describe('Opportunity Router Contract Tests', () => {
  const ctx = createTestContext();
  const caller = opportunityRouter.createCaller(ctx);

  describe('create - Input Contract', () => {
    it('should require name, value, stage, probability, expectedCloseDate, and accountId', async () => {
      const validInput = {
        name: 'Enterprise Deal',
        value: { amount: 50000 },
        stage: 'PROPOSAL' as const,
        probability: 60,
        expectedCloseDate: new Date('2025-12-31'),
        accountId: TEST_UUIDS.account1,
      };

      const mockDomainOpportunity = createMockDomainOpportunity(validInput);
      ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainOpportunity,
      });

      const result = await caller.create(validInput);

      expect(result.name).toBe(validInput.name);
      expect(result.value).toBe(validInput.value.amount);
      expect(result.stage).toBe(validInput.stage);
    });

    it('should accept all valid stage enum values', async () => {
      for (const stage of opportunityStages) {
        const input = {
          name: `Deal for ${stage}`,
          value: { amount: 10000 },
          stage,
          probability: 50,
          expectedCloseDate: new Date('2025-12-31'),
          accountId: TEST_UUIDS.account1,
        };

        const mockDomainOpportunity = createMockDomainOpportunity({
          ...input,
          id: { value: TEST_UUIDS.opportunity1 },
        });
        ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
          isSuccess: true,
          isFailure: false,
          value: mockDomainOpportunity,
        });

        // Keep the rest for compatibility but it won't be used
        prismaMock.opportunity.create.mockResolvedValue({
          ...mockOpportunity,
          ...input,
          value: new Prisma.Decimal(input.value.amount),
        });

        const result = await caller.create(input);
        expect(result.stage).toBe(stage);
      }
    });

    it('should enforce probability range 0-100', async () => {
      const inputWithInvalidProbability = {
        name: 'Deal',
        value: { amount: 10000 },
        stage: 'PROPOSAL' as const,
        probability: 150, // Invalid
        expectedCloseDate: new Date('2025-12-31'),
        accountId: TEST_UUIDS.account1,
      };

      await expect(caller.create(inputWithInvalidProbability as any)).rejects.toThrow();
    });

    it('should enforce positive value', async () => {
      const inputWithNegativeValue = {
        name: 'Deal',
        value: -1000,
        stage: 'PROPOSAL' as const,
        probability: 50,
        expectedCloseDate: new Date('2025-12-31'),
        accountId: TEST_UUIDS.account1,
      };

      await expect(caller.create(inputWithNegativeValue as any)).rejects.toThrow();
    });

    it('should validate accountId exists', async () => {
      ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Account not found: ${TEST_UUIDS.nonExistent}` },
      });

      try {
        await caller.create({
          name: 'Deal',
          value: { amount: 10000 },
          stage: 'PROPOSAL',
          probability: 50,
          expectedCloseDate: new Date('2025-12-31'),
          accountId: TEST_UUIDS.nonExistent,
        });
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.code).toBe('NOT_FOUND');
        expect(error.message).toContain('Account');
      }
    });

    it('should validate contactId if provided', async () => {
      ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Contact not found: ${TEST_UUIDS.nonExistent}` },
      });

      try {
        await caller.create({
          name: 'Deal',
          value: { amount: 10000 },
          stage: 'PROPOSAL',
          probability: 50,
          expectedCloseDate: new Date('2025-12-31'),
          accountId: TEST_UUIDS.account1,
          contactId: TEST_UUIDS.nonExistent,
        });
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.code).toBe('NOT_FOUND');
        expect(error.message).toContain('Contact');
      }
    });
  });

  describe('create - Output Contract', () => {
    it('should return opportunity with all required fields', async () => {
      const mockDomainOpportunity = createMockDomainOpportunity();
      ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainOpportunity,
      });

      const result = await caller.create({
        name: 'New Deal',
        value: { amount: 50000 },
        stage: 'PROPOSAL',
        probability: 60,
        expectedCloseDate: new Date('2025-12-31'),
        accountId: TEST_UUIDS.account1,
      });

      expect(result).toHaveProperty('id');
      expect(result).toHaveProperty('name');
      expect(result).toHaveProperty('value');
      expect(result).toHaveProperty('stage');
      expect(result).toHaveProperty('probability');
      expect(result).toHaveProperty('expectedCloseDate');
      expect(result).toHaveProperty('accountId');
      expect(result).toHaveProperty('ownerId');
    });

    it('should return value as number', async () => {
      const mockDomainOpportunity = createMockDomainOpportunity({
        value: { amount: 50000, currency: 'GBP' },
      });
      ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainOpportunity,
      });

      const result = await caller.create({
        name: 'Deal',
        value: { amount: 50000 },
        stage: 'PROPOSAL',
        probability: 60,
        expectedCloseDate: new Date('2025-12-31'),
        accountId: TEST_UUIDS.account1,
      });

      // Value should be convertible to number
      expect(Number(result.value)).toBe(50000);
    });
  });

  describe('getById - Contract', () => {
    it('should require valid UUID', async () => {
      await expect(caller.getById({ id: 'invalid' })).rejects.toThrow();
    });

    it('should return opportunity via OpportunityService', async () => {
      // getById now queries prismaWithTenant.opportunity.findFirst directly
      // rather than going through OpportunityService. Mock the prisma call.
      prismaMock.opportunity.findFirst.mockResolvedValue({
        id: TEST_UUIDS.opportunity1,
        name: 'Enterprise Deal',
        value: 50000,
        probability: 60,
        stage: 'PROPOSAL',
        expectedCloseDate: new Date('2024-12-31'),
        accountId: TEST_UUIDS.account1,
        contactId: TEST_UUIDS.contact1,
        ownerId: TEST_UUIDS.user1,
        tenantId: TEST_UUIDS.tenant,
        sourceLeadId: null,
        description: 'Large enterprise opportunity',
        closedAt: null,
        deletedAt: null,
        createdAt: new Date('2024-01-01'),
        updatedAt: new Date('2024-01-01'),
        owner: { id: TEST_UUIDS.user1, name: 'Test', email: 'test@example.com' },
        account: { id: TEST_UUIDS.account1, name: 'Acme', website: null },
        contact: {
          id: TEST_UUIDS.contact1,
          firstName: 'Jane',
          lastName: 'Smith',
          title: 'CTO',
          email: 'jane@acme.com',
        },
      } as any);

      const result = await caller.getById({ id: TEST_UUIDS.opportunity1 });

      expect(result).toHaveProperty('id');
      expect(result).toHaveProperty('name');
      expect(result).toHaveProperty('value');
      expect(result).toHaveProperty('stage');
    });

    it('should throw NOT_FOUND for non-existent opportunity', async () => {
      ctx.services!.opportunity!.getOpportunityById = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: {
          code: 'NOT_FOUND_ERROR',
          message: `Opportunity not found: ${TEST_UUIDS.nonExistent}`,
        },
      });

      try {
        await caller.getById({ id: TEST_UUIDS.nonExistent });
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.code).toBe('NOT_FOUND');
      }
    });
  });

  describe('list - Contract', () => {
    beforeEach(() => {
      prismaMock.opportunity.findMany.mockResolvedValue([]);
      prismaMock.opportunity.count.mockResolvedValue(0);
    });

    it('should return paginated response', async () => {
      const result = await caller.list({});

      const parseResult = opportunityListResponseSchema.safeParse(result);
      expect(parseResult.success).toBe(true);
    });

    it('should accept stage filter with array of stages', async () => {
      await caller.list({ stage: ['PROPOSAL', 'NEGOTIATION'] });

      expect(prismaMock.opportunity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            stage: { in: ['PROPOSAL', 'NEGOTIATION'] },
          }),
        })
      );
    });

    it('should accept value range filters', async () => {
      await caller.list({ minValue: 10000, maxValue: 100000 });

      expect(prismaMock.opportunity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            value: { gte: 10000, lte: 100000 },
          }),
        })
      );
    });

    it('should accept probability range filters', async () => {
      await caller.list({ minProbability: 50, maxProbability: 80 });

      expect(prismaMock.opportunity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            probability: { gte: 50, lte: 80 },
          }),
        })
      );
    });

    it('should accept date range filters', async () => {
      const dateFrom = new Date('2025-01-01');
      const dateTo = new Date('2025-12-31');

      await caller.list({ dateFrom, dateTo });

      expect(prismaMock.opportunity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            expectedCloseDate: { gte: dateFrom, lte: dateTo },
          }),
        })
      );
    });

    it('should enforce pagination limits', async () => {
      await expect(caller.list({ page: 0 })).rejects.toThrow();
      await expect(caller.list({ limit: 0 })).rejects.toThrow();
    });
  });

  describe('update - Contract', () => {
    it('should require id for update', async () => {
      // @ts-expect-error - Testing contract
      await expect(caller.update({ name: 'Updated' })).rejects.toThrow();
    });

    it('should accept partial updates', async () => {
      const mockDomainOpportunity = createMockDomainOpportunity({ stage: 'NEGOTIATION' });
      ctx.services!.opportunity!.updateOpportunity = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainOpportunity,
      });

      const result = await caller.update({
        id: TEST_UUIDS.opportunity1,
        stage: 'NEGOTIATION',
      });

      expect(result.stage).toBe('NEGOTIATION');
    });

    it('should allow stage progression', async () => {
      for (const stage of opportunityStages) {
        const mockDomainOpportunity = createMockDomainOpportunity({ stage });
        ctx.services!.opportunity!.updateOpportunity = vi.fn().mockResolvedValue({
          isSuccess: true,
          isFailure: false,
          value: mockDomainOpportunity,
        });

        const result = await caller.update({
          id: TEST_UUIDS.opportunity1,
          stage,
        });

        expect(result.stage).toBe(stage);
      }
    });

    it('should validate accountId on update', async () => {
      ctx.services!.opportunity!.updateOpportunity = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Account not found: ${TEST_UUIDS.nonExistent}` },
      });

      try {
        await caller.update({
          id: TEST_UUIDS.opportunity1,
          accountId: TEST_UUIDS.nonExistent,
        });
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.code).toBe('NOT_FOUND');
        expect(error.message).toContain('Account');
      }
    });

    it('should validate contactId on update', async () => {
      ctx.services!.opportunity!.updateOpportunity = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Contact not found: ${TEST_UUIDS.nonExistent}` },
      });

      try {
        await caller.update({
          id: TEST_UUIDS.opportunity1,
          contactId: TEST_UUIDS.nonExistent,
        });
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.code).toBe('NOT_FOUND');
        expect(error.message).toContain('Contact');
      }
    });
  });

  describe('delete - Contract', () => {
    beforeEach(() => {
      // PG-184: opportunity.delete now runs the preventDeleteWithOpenTasks
      // guard before the service call. Default the automation setting and the
      // open-task count to zero so contract tests exercise the post-guard code
      // path; dedicated deal-automation tests cover the guard itself.
      (prismaMock.dealAutomationSetting as any).findUnique = vi.fn().mockResolvedValue(null);
      prismaMock.task.count.mockResolvedValue(0);
    });

    it('should return success response', async () => {
      ctx.services!.opportunity!.deleteOpportunity = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: undefined,
      });

      const result = await caller.delete({ id: TEST_UUIDS.opportunity1 });

      expect(result).toHaveProperty('success');
      expect(result).toHaveProperty('id');
      expect(result.success).toBe(true);
      expect(result.id).toBe(TEST_UUIDS.opportunity1);
    });

    it('should throw NOT_FOUND for non-existent opportunity', async () => {
      ctx.services!.opportunity!.deleteOpportunity = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: {
          code: 'NOT_FOUND_ERROR',
          message: `Opportunity not found: ${TEST_UUIDS.nonExistent}`,
        },
      });

      try {
        await caller.delete({ id: TEST_UUIDS.nonExistent });
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.code).toBe('NOT_FOUND');
      }
    });
  });

  describe('stats - Contract', () => {
    it('should return stats matching contract', async () => {
      prismaMock.opportunity.count.mockResolvedValue(50);
      (prismaMock.opportunity.groupBy as any).mockResolvedValue([
        { stage: 'PROPOSAL', _count: 15, _sum: { value: new Prisma.Decimal(500000) } },
        { stage: 'NEGOTIATION', _count: 10, _sum: { value: new Prisma.Decimal(300000) } },
      ]);
      (prismaMock.opportunity.aggregate as any).mockImplementation(
        (args: { _sum?: unknown; _avg?: unknown }) => {
          if (args._sum) return Promise.resolve({ _sum: { value: new Prisma.Decimal(2000000) } });
          if (args._avg) return Promise.resolve({ _avg: { probability: 65.5 } });
          return Promise.resolve({});
        }
      );

      const result = await caller.stats();

      const parseResult = opportunityStatsResponseSchema.safeParse(result);
      expect(parseResult.success).toBe(true);

      expect(result).toHaveProperty('total');
      expect(result).toHaveProperty('byStage');
      expect(result).toHaveProperty('totalValue');
      expect(result).toHaveProperty('averageProbability');
    });

    it('should return totalValue as string', async () => {
      prismaMock.opportunity.count.mockResolvedValue(10);
      (prismaMock.opportunity.groupBy as any).mockResolvedValue([]);
      (prismaMock.opportunity.aggregate as any).mockImplementation(
        (args: { _sum?: unknown; _avg?: unknown }) => {
          if (args._sum) return Promise.resolve({ _sum: { value: new Prisma.Decimal(1000000) } });
          if (args._avg) return Promise.resolve({ _avg: { probability: 50 } });
          return Promise.resolve({});
        }
      );

      const result = await caller.stats();

      expect(typeof result.totalValue).toBe('string');
    });

    it('should handle zero values correctly', async () => {
      prismaMock.opportunity.count.mockResolvedValue(0);
      (prismaMock.opportunity.groupBy as any).mockResolvedValue([]);
      (prismaMock.opportunity.aggregate as any).mockImplementation(
        (args: { _sum?: unknown; _avg?: unknown }) => {
          if (args._sum) return Promise.resolve({ _sum: { value: null } });
          if (args._avg) return Promise.resolve({ _avg: { probability: null } });
          return Promise.resolve({});
        }
      );

      const result = await caller.stats();

      expect(result.totalValue).toBe('0');
      expect(result.averageProbability).toBe(0);
    });
  });

  describe('forecast - Contract', () => {
    it('should return forecast matching contract', async () => {
      const forecastData = [
        { value: new Prisma.Decimal(100000), probability: 80, stage: 'NEGOTIATION' as const },
        { value: new Prisma.Decimal(50000), probability: 60, stage: 'PROPOSAL' as const },
      ];

      prismaMock.opportunity.findMany.mockResolvedValue(forecastData as any);

      const result = await caller.forecast();

      const parseResult = forecastResponseSchema.safeParse(result);
      expect(parseResult.success).toBe(true);

      expect(result).toHaveProperty('totalOpportunities');
      expect(result).toHaveProperty('weightedValue');
    });

    it('should calculate weighted value correctly', async () => {
      const forecastData = [
        { value: new Prisma.Decimal(100000), probability: 50, stage: 'PROPOSAL' as const },
      ];

      prismaMock.opportunity.findMany.mockResolvedValue(forecastData as any);

      const result = await caller.forecast();

      // 100000 * 0.5 = 50000
      expect(result.weightedValue).toBe('50000');
    });

    it('should exclude closed opportunities', async () => {
      prismaMock.opportunity.findMany.mockResolvedValue([]);

      await caller.forecast();

      // First findMany call should exclude closed stages
      expect(prismaMock.opportunity.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            stage: {
              notIn: ['CLOSED_WON', 'CLOSED_LOST'],
            },
          }),
        })
      );
    });

    it('should return weightedValue as string', async () => {
      prismaMock.opportunity.findMany.mockResolvedValue([]);

      const result = await caller.forecast();

      expect(typeof result.weightedValue).toBe('string');
    });
  });
});
