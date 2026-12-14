import { TEST_UUIDS } from '../../../test/setup';
/**
 * Task Router Tests
 *
 * Comprehensive tests for task router procedures:
 * - create: Create a new task
 * - getById: Get a single task by ID
 * - list: List tasks with filtering and pagination
 * - update: Update a task
 * - delete: Delete a task
 * - complete: Mark a task as completed
 * - stats: Get task statistics
 *
 * Following hexagonal architecture - mocks services for business logic procedures.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TRPCError } from '@trpc/server';

// Mock RBACService to always grant permissions in unit tests
vi.mock('../../../security/rbac', () => ({
  RBACService: class {
    constructor(_prisma: any) {}
    async can() {
      return { granted: true };
    }
  },
}));

import { taskListWhere, taskRouter, withAssigneeVisibility } from '../task.router';
import {
  prismaMock,
  createTestContext,
  mockTask,
  mockUser,
  mockLead,
  mockContact,
  mockOpportunity,
} from '../../../test/setup';

/**
 * Create a mock domain task for service responses
 */
const createMockDomainTask = (overrides: Record<string, unknown> = {}) => ({
  id: { value: TEST_UUIDS.task1 },
  title: 'Follow up call',
  description: 'Call the lead to discuss requirements',
  status: 'PENDING',
  priority: 'HIGH',
  dueDate: new Date('2025-01-25'),
  leadId: null,
  contactId: null,
  opportunityId: null,
  ownerId: TEST_UUIDS.user1,
  isCompleted: false,
  isCancelled: false,
  isOverdue: false,
  createdAt: new Date(),
  updatedAt: new Date(),
  getDomainEvents: () => [],
  clearDomainEvents: () => {},
  ...overrides,
});

describe('Task Router', () => {
  const ctx = createTestContext();
  const caller = taskRouter.createCaller(ctx);

  beforeEach(() => {
    // Reset is handled by setup.ts
  });

  // Mock task with relations
  const mockTaskWithRelations = {
    ...mockTask,
    owner: mockUser,
    lead: mockLead,
    contact: mockContact,
    opportunity: mockOpportunity,
  };

  describe('create', () => {
    it('should create a new task successfully', async () => {
      const mockDomainTask = createMockDomainTask();

      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.create({
        title: 'Follow up call',
        description: 'Call the lead to discuss requirements',
        dueDate: new Date('2025-01-25'),
        priority: 'HIGH',
        status: 'PENDING',
      });

      expect(result.id).toBe(TEST_UUIDS.task1);
      expect(result.title).toBe('Follow up call');
      expect(ctx.services!.task!.createTask).toHaveBeenCalled();
    });

    it('stores a per-task reminder offset chosen on the form (PG-081)', async () => {
      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask({ id: { toString: () => TEST_UUIDS.task1 } }),
      });
      prismaMock.task.update.mockResolvedValue({ ...mockTask, reminderMinutesBefore: 15 });

      await caller.create({ title: 'Follow up call', priority: 'HIGH', reminderMinutesBefore: 15 });

      expect(prismaMock.task.update).toHaveBeenCalledWith({
        where: { id: TEST_UUIDS.task1 },
        data: { reminderMinutesBefore: 15 },
      });
      // The offset is not a domain field: the service never sees it.
      const serviceInput = (ctx.services!.task!.createTask as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(serviceInput).not.toHaveProperty('reminderMinutesBefore');
    });

    it('stores "off" (0) as a deliberate choice', async () => {
      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask({ id: { toString: () => TEST_UUIDS.task1 } }),
      });
      prismaMock.task.update.mockResolvedValue({ ...mockTask, reminderMinutesBefore: 0 });

      await caller.create({ title: 'Follow up call', priority: 'HIGH', reminderMinutesBefore: 0 });

      expect(prismaMock.task.update).toHaveBeenCalledWith({
        where: { id: TEST_UUIDS.task1 },
        data: { reminderMinutesBefore: 0 },
      });
    });

    it('writes nothing extra when no offset is chosen (tenant default applies)', async () => {
      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask({ id: { toString: () => TEST_UUIDS.task1 } }),
      });
      prismaMock.task.update.mockClear();

      await caller.create({
        title: 'Follow up call',
        priority: 'HIGH',
        reminderMinutesBefore: null,
      });

      expect(prismaMock.task.update).not.toHaveBeenCalled();
    });

    it('rejects an offset outside 0..40320 minutes', async () => {
      await expect(
        caller.create({ title: 'x', priority: 'HIGH', reminderMinutesBefore: 40321 })
      ).rejects.toThrow();
      await expect(
        caller.create({ title: 'x', priority: 'HIGH', reminderMinutesBefore: -1 })
      ).rejects.toThrow();
    });

    it('should create task with leadId', async () => {
      const mockDomainTask = createMockDomainTask({ leadId: TEST_UUIDS.lead1 });

      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.create({
        title: 'Follow up call',
        dueDate: new Date('2025-01-25'),
        priority: 'HIGH',
        leadId: TEST_UUIDS.lead1,
      });

      expect(result.leadId).toBe(TEST_UUIDS.lead1);
    });

    it('should throw NOT_FOUND if leadId is invalid', async () => {
      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'VALIDATION_ERROR', message: `Lead not found: ${TEST_UUIDS.nonExistent}` },
      });

      await expect(
        caller.create({
          title: 'Follow up call',
          dueDate: new Date('2025-01-25'),
          priority: 'HIGH',
          leadId: TEST_UUIDS.nonExistent,
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });

    it('should create task with contactId', async () => {
      const mockDomainTask = createMockDomainTask({ contactId: TEST_UUIDS.contact1 });

      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.create({
        title: 'Meeting',
        dueDate: new Date('2025-01-25'),
        priority: 'MEDIUM',
        contactId: TEST_UUIDS.contact1,
      });

      expect(result.contactId).toBe(TEST_UUIDS.contact1);
    });

    it('should throw NOT_FOUND if contactId is invalid', async () => {
      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Contact not found: ${TEST_UUIDS.nonExistent}`,
        },
      });

      await expect(
        caller.create({
          title: 'Meeting',
          dueDate: new Date('2025-01-25'),
          priority: 'MEDIUM',
          contactId: TEST_UUIDS.nonExistent,
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });

    it('should create task with opportunityId', async () => {
      const mockDomainTask = createMockDomainTask({ opportunityId: TEST_UUIDS.opportunity1 });

      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.create({
        title: 'Proposal review',
        dueDate: new Date('2025-01-25'),
        priority: 'HIGH',
        opportunityId: TEST_UUIDS.opportunity1,
      });

      expect(result.opportunityId).toBe(TEST_UUIDS.opportunity1);
    });

    it('should throw NOT_FOUND if opportunityId is invalid', async () => {
      ctx.services!.task!.createTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: {
          code: 'VALIDATION_ERROR',
          message: `Opportunity not found: ${TEST_UUIDS.nonExistent}`,
        },
      });

      await expect(
        caller.create({
          title: 'Proposal review',
          dueDate: new Date('2025-01-25'),
          priority: 'HIGH',
          opportunityId: TEST_UUIDS.nonExistent,
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });
  });

  describe('getById', () => {
    it('should return task by ID', async () => {
      prismaMock.task.findFirst.mockResolvedValue(mockTaskWithRelations as any);

      const result = await caller.getById({ id: TEST_UUIDS.task1 });

      expect(result.id).toBe(TEST_UUIDS.task1);
      expect(result.title).toBe(mockTask.title);
      expect(prismaMock.task.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: TEST_UUIDS.task1 }),
        })
      );
    });

    it('should throw NOT_FOUND for non-existent task', async () => {
      prismaMock.task.findFirst.mockResolvedValue(null);

      await expect(caller.getById({ id: TEST_UUIDS.nonExistent })).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });
  });

  describe('list', () => {
    const mockTaskList = [
      mockTaskWithRelations,
      { ...mockTaskWithRelations, id: TEST_UUIDS.task2 },
    ];

    it('should return paginated list of tasks', async () => {
      prismaMock.task.findMany.mockResolvedValue(mockTaskList);
      prismaMock.task.count.mockResolvedValue(2);

      const result = await caller.list({});

      expect(result.tasks).toHaveLength(2);
      expect(result.total).toBe(2);
      expect(result.page).toBe(1);
      expect(result.hasMore).toBe(false);
    });

    it("selects the lead's company, so a company-only lead is named on the Tasks page (owner 27/11)", async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({});

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            lead: { select: expect.objectContaining({ company: true }) },
          }),
        })
      );
    });

    it('should filter by search term', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({ search: 'follow up' });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: [
              { title: { contains: 'follow up', mode: 'insensitive' } },
              { description: { contains: 'follow up', mode: 'insensitive' } },
            ],
          }),
        })
      );
    });

    it('should filter by status', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({ status: ['PENDING', 'IN_PROGRESS'] });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            status: { in: ['PENDING', 'IN_PROGRESS'] },
          }),
        })
      );
    });

    it('should filter by priority', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({ priority: ['HIGH', 'URGENT'] });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            priority: { in: ['HIGH', 'URGENT'] },
          }),
        })
      );
    });

    it('should filter by ownerId', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({ ownerId: TEST_UUIDS.user1 });

      // PG-208 ruling 6: visibility is "owner or assignee"; an explicit owner filter still narrows it.
      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            ownerId: TEST_UUIDS.user1,
            AND: [{ OR: [{ ownerId: TEST_UUIDS.user1 }, { assigneeId: TEST_UUIDS.user1 }] }],
          }),
        })
      );
    });

    it('should filter by leadId', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({ leadId: TEST_UUIDS.lead1 });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            leadId: TEST_UUIDS.lead1,
          }),
        })
      );
    });

    it('should filter by date range', async () => {
      prismaMock.task.findMany.mockResolvedValue(mockTaskList);
      prismaMock.task.count.mockResolvedValue(2);
      const dueDateFrom = new Date('2025-01-01');
      const dueDateTo = new Date('2025-01-31');

      await caller.list({ dueDateFrom, dueDateTo });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            dueDate: {
              gte: dueDateFrom,
              lte: dueDateTo,
            },
          }),
        })
      );
    });

    it('should filter for overdue tasks', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(1);

      await caller.list({ overdue: true });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            dueDate: { lt: expect.any(Date) },
            status: { notIn: ['COMPLETED', 'CANCELLED'] },
          }),
        })
      );
    });

    it('should support pagination', async () => {
      prismaMock.task.findMany.mockResolvedValue([mockTaskWithRelations]);
      prismaMock.task.count.mockResolvedValue(50);

      const result = await caller.list({ page: 2, limit: 10 });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          skip: 10, // (page - 1) * limit = (2-1) * 10
          take: 10,
        })
      );
      expect(result.hasMore).toBe(true);
    });

    it('should support sorting', async () => {
      prismaMock.task.findMany.mockResolvedValue(mockTaskList);
      prismaMock.task.count.mockResolvedValue(2);

      await caller.list({ sortBy: 'dueDate', sortOrder: 'asc' });

      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: { dueDate: 'asc' },
        })
      );
    });
  });

  describe('update', () => {
    it('should update task title via service', async () => {
      const mockDomainTask = createMockDomainTask({ title: 'Updated title' });

      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask(),
      });

      ctx.services!.task!.updateTaskInfo = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.update({
        id: TEST_UUIDS.task1,
        title: 'Updated title',
      });

      expect(result.title).toBe('Updated title');
      expect(ctx.services!.task!.updateTaskInfo).toHaveBeenCalled();
    });

    it('changes the reminder offset, and null puts the task back on the tenant default', async () => {
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask({ id: { toString: () => TEST_UUIDS.task1 } }),
      });
      prismaMock.task.update.mockResolvedValue({ ...mockTask, reminderMinutesBefore: 1440 });

      await caller.update({ id: TEST_UUIDS.task1, reminderMinutesBefore: 1440 });
      expect(prismaMock.task.update).toHaveBeenLastCalledWith({
        where: { id: TEST_UUIDS.task1 },
        data: { reminderMinutesBefore: 1440 },
      });

      await caller.update({ id: TEST_UUIDS.task1, reminderMinutesBefore: null });
      expect(prismaMock.task.update).toHaveBeenLastCalledWith({
        where: { id: TEST_UUIDS.task1 },
        data: { reminderMinutesBefore: null },
      });
    });

    it('should throw NOT_FOUND for non-existent task', async () => {
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Task not found: ${TEST_UUIDS.nonExistent}` },
      });

      await expect(
        caller.update({
          id: TEST_UUIDS.nonExistent,
          title: 'Updated title',
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });

    it('should validate leadId on update — single batched findUnique call', async () => {
      // validateEntityReferences issues all 3 lookups concurrently via Promise.all.
      // When only leadId is present, lead.findUnique is called exactly once and the
      // other two slots resolve to null immediately (no DB round-trip).
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask(),
      });
      prismaMock.lead.findUnique.mockResolvedValue(null);

      await expect(
        caller.update({
          id: TEST_UUIDS.task1,
          leadId: TEST_UUIDS.nonExistent,
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );

      // Regression guard: lead.findUnique called exactly once (batched, not per-item)
      expect(prismaMock.lead.findUnique).toHaveBeenCalledTimes(1);
      // The other two lookups are not called when their ids are absent
      expect(prismaMock.contact.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.opportunity.findUnique).not.toHaveBeenCalled();
    });

    it('should validate contactId on update — single batched findUnique call', async () => {
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask(),
      });
      prismaMock.contact.findUnique.mockResolvedValue(null);

      await expect(
        caller.update({
          id: TEST_UUIDS.task1,
          contactId: TEST_UUIDS.nonExistent,
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );

      // Regression guard: contact.findUnique called exactly once (batched, not per-item)
      expect(prismaMock.contact.findUnique).toHaveBeenCalledTimes(1);
      expect(prismaMock.lead.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.opportunity.findUnique).not.toHaveBeenCalled();
    });

    it('should validate opportunityId on update — single batched findUnique call', async () => {
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask(),
      });
      prismaMock.opportunity.findUnique.mockResolvedValue(null);

      await expect(
        caller.update({
          id: TEST_UUIDS.task1,
          opportunityId: TEST_UUIDS.nonExistent,
        })
      ).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );

      // Regression guard: opportunity.findUnique called exactly once (batched, not per-item)
      expect(prismaMock.opportunity.findUnique).toHaveBeenCalledTimes(1);
      expect(prismaMock.lead.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.contact.findUnique).not.toHaveBeenCalled();
    });

    it('should allow setting leadId to valid lead', async () => {
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask(),
      });
      prismaMock.lead.findUnique.mockResolvedValue(mockLead);
      prismaMock.task.update.mockResolvedValue({ ...mockTask, leadId: TEST_UUIDS.lead1 });

      const result = await caller.update({
        id: TEST_UUIDS.task1,
        leadId: TEST_UUIDS.lead1,
      });

      expect(result.leadId).toBe(TEST_UUIDS.lead1);
      // Exactly one findUnique per referenced entity type — constant regardless of collection size
      expect(prismaMock.lead.findUnique).toHaveBeenCalledTimes(1);
    });

    it('should issue all 3 entity lookups concurrently when all refs are present', async () => {
      // N+1 regression: Promise.all means the 3 findUnique calls happen in a single
      // concurrent batch, never serially. Assert call counts are each exactly 1
      // regardless of how many refs are passed — not N calls for N entities.
      ctx.services!.task!.getTaskById = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: createMockDomainTask(),
      });
      prismaMock.lead.findUnique.mockResolvedValue(mockLead);
      prismaMock.contact.findUnique.mockResolvedValue(mockContact);
      prismaMock.opportunity.findUnique.mockResolvedValue(mockOpportunity);
      prismaMock.task.update.mockResolvedValue({
        ...mockTask,
        leadId: TEST_UUIDS.lead1,
        contactId: TEST_UUIDS.contact1,
        opportunityId: TEST_UUIDS.opportunity1,
      });

      await caller.update({
        id: TEST_UUIDS.task1,
        leadId: TEST_UUIDS.lead1,
        contactId: TEST_UUIDS.contact1,
        opportunityId: TEST_UUIDS.opportunity1,
      });

      // Each entity type is looked up exactly once — the total is 3, not 3×N
      expect(prismaMock.lead.findUnique).toHaveBeenCalledTimes(1);
      expect(prismaMock.contact.findUnique).toHaveBeenCalledTimes(1);
      expect(prismaMock.opportunity.findUnique).toHaveBeenCalledTimes(1);
    });
  });

  describe('delete', () => {
    it('should delete task successfully', async () => {
      ctx.services!.task!.deleteTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: undefined,
      });

      const result = await caller.delete({ id: TEST_UUIDS.task1 });

      expect(result.success).toBe(true);
      expect(result.id).toBe(TEST_UUIDS.task1);
      expect(ctx.services!.task!.deleteTask).toHaveBeenCalledWith(TEST_UUIDS.task1);
    });

    it('should throw NOT_FOUND for non-existent task', async () => {
      ctx.services!.task!.deleteTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Task not found: ${TEST_UUIDS.nonExistent}` },
      });

      await expect(caller.delete({ id: TEST_UUIDS.nonExistent })).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });

    it('should throw PRECONDITION_FAILED for completed task', async () => {
      ctx.services!.task!.deleteTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Cannot delete completed tasks. They are kept for audit purposes.',
        },
      });

      await expect(caller.delete({ id: TEST_UUIDS.task1 })).rejects.toThrow(
        expect.objectContaining({
          code: 'PRECONDITION_FAILED',
        })
      );
    });
  });

  describe('complete', () => {
    it('should complete task successfully', async () => {
      const mockDomainTask = createMockDomainTask({
        status: 'COMPLETED',
        isCompleted: true,
      });

      ctx.services!.task!.completeTask = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.complete({ taskId: TEST_UUIDS.task1 });

      expect(result.status).toBe('COMPLETED');
      expect(result.isCompleted).toBe(true);
      expect(ctx.services!.task!.completeTask).toHaveBeenCalledWith(
        TEST_UUIDS.task1,
        TEST_UUIDS.user1
      );
    });

    it('should throw NOT_FOUND for non-existent task', async () => {
      ctx.services!.task!.completeTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'NOT_FOUND_ERROR', message: `Task not found: ${TEST_UUIDS.nonExistent}` },
      });

      await expect(caller.complete({ taskId: TEST_UUIDS.nonExistent })).rejects.toThrow(
        expect.objectContaining({
          code: 'NOT_FOUND',
        })
      );
    });

    it('should throw BAD_REQUEST if task is already completed', async () => {
      ctx.services!.task!.completeTask = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'VALIDATION_ERROR', message: 'Task is already completed' },
      });

      await expect(caller.complete({ taskId: TEST_UUIDS.task1 })).rejects.toThrow(
        expect.objectContaining({
          code: 'BAD_REQUEST',
          message: 'Task is already completed',
        })
      );
    });
  });

  describe('stats', () => {
    const mockStats = {
      total: 100,
      byStatus: [
        { status: 'PENDING', _count: 40 },
        { status: 'IN_PROGRESS', _count: 30 },
        { status: 'COMPLETED', _count: 25 },
        { status: 'CANCELLED', _count: 5 },
      ],
      byPriority: [
        { priority: 'LOW', _count: 20 },
        { priority: 'MEDIUM', _count: 35 },
        { priority: 'HIGH', _count: 30 },
        { priority: 'URGENT', _count: 15 },
      ],
    };

    it('should return task statistics', async () => {
      // stats calls Promise.all with 5 concurrent queries:
      //   count()                          → total (no where)
      //   groupBy({by: ['status'], ...})   → byStatus
      //   groupBy({by: ['priority'], ...}) → byPriority
      //   count({where: {dueDate: {lt}}})  → overdue
      //   count({where: {dueDate: {gte, lt}}}) → dueToday
      (prismaMock.task.count as any).mockImplementation(
        (args?: { where?: Record<string, unknown> }) => {
          if (!args?.where) return Promise.resolve(mockStats.total);
          const dueDate = args.where.dueDate as Record<string, unknown> | undefined;
          if (dueDate?.gte !== undefined) return Promise.resolve(5); // dueToday has both gte and lt
          if (dueDate?.lt !== undefined) return Promise.resolve(10); // overdue has only lt
          return Promise.resolve(0);
        }
      );
      (prismaMock.task.groupBy as any).mockImplementation((args: { by: string[] }) => {
        if (args.by?.includes('status')) return Promise.resolve(mockStats.byStatus);
        if (args.by?.includes('priority')) return Promise.resolve(mockStats.byPriority);
        return Promise.resolve([]);
      });

      const result = await caller.stats();

      expect(result.total).toBe(100);
      expect(result.byStatus).toEqual({
        PENDING: 40,
        IN_PROGRESS: 30,
        COMPLETED: 25,
        CANCELLED: 5,
      });
      expect(result.byPriority).toEqual({
        LOW: 20,
        MEDIUM: 35,
        HIGH: 30,
        URGENT: 15,
      });
      expect(result.overdue).toBe(10);
      expect(result.dueToday).toBe(5);
    });

    it('should count overdue tasks correctly', async () => {
      (prismaMock.task.count as any).mockResolvedValue(100);
      (prismaMock.task.groupBy as any).mockResolvedValue([]);

      await caller.stats();

      // Check that overdue count query has the right filters
      expect(prismaMock.task.count).toHaveBeenCalledWith({
        where: {
          dueDate: { lt: expect.any(Date) },
          status: { notIn: ['COMPLETED', 'CANCELLED'] },
        },
      });
    });

    it('should count due today tasks correctly', async () => {
      (prismaMock.task.count as any).mockResolvedValue(100);
      (prismaMock.task.groupBy as any).mockResolvedValue([]);

      await caller.stats();

      // Check that dueToday count query has date range and status filters
      expect(prismaMock.task.count).toHaveBeenCalledWith({
        where: {
          dueDate: {
            gte: expect.any(Date),
            lt: expect.any(Date),
          },
          status: { notIn: ['COMPLETED', 'CANCELLED'] },
        },
      });
    });

    it('should handle empty statistics', async () => {
      (prismaMock.task.count as any).mockResolvedValue(0);
      (prismaMock.task.groupBy as any).mockResolvedValue([]);

      const result = await caller.stats();

      expect(result.total).toBe(0);
      expect(result.byStatus).toEqual({});
      expect(result.byPriority).toEqual({});
      expect(result.overdue).toBe(0);
      expect(result.dueToday).toBe(0);
    });
  });

  describe('assign', () => {
    it('should assign task to lead via service', async () => {
      const mockDomainTask = createMockDomainTask({ leadId: TEST_UUIDS.lead1 });

      ctx.services!.task!.assignToLead = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.assign({
        taskId: TEST_UUIDS.task1,
        entityType: 'lead',
        entityId: TEST_UUIDS.lead1,
      });

      expect(result.leadId).toBe(TEST_UUIDS.lead1);
      expect(ctx.services!.task!.assignToLead).toHaveBeenCalledWith(
        TEST_UUIDS.task1,
        TEST_UUIDS.lead1,
        TEST_UUIDS.user1
      );
    });

    it('should assign task to contact via service', async () => {
      const mockDomainTask = createMockDomainTask({ contactId: TEST_UUIDS.contact1 });

      ctx.services!.task!.assignToContact = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.assign({
        taskId: TEST_UUIDS.task1,
        entityType: 'contact',
        entityId: TEST_UUIDS.contact1,
      });

      expect(result.contactId).toBe(TEST_UUIDS.contact1);
      expect(ctx.services!.task!.assignToContact).toHaveBeenCalledWith(
        TEST_UUIDS.task1,
        TEST_UUIDS.contact1,
        TEST_UUIDS.user1
      );
    });

    it('should assign task to opportunity via service', async () => {
      const mockDomainTask = createMockDomainTask({ opportunityId: TEST_UUIDS.opportunity1 });

      ctx.services!.task!.assignToOpportunity = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.assign({
        taskId: TEST_UUIDS.task1,
        entityType: 'opportunity',
        entityId: TEST_UUIDS.opportunity1,
      });

      expect(result.opportunityId).toBe(TEST_UUIDS.opportunity1);
      expect(ctx.services!.task!.assignToOpportunity).toHaveBeenCalledWith(
        TEST_UUIDS.task1,
        TEST_UUIDS.opportunity1,
        TEST_UUIDS.user1,
        expect.any(String)
      );
    });

    it('should throw NOT_FOUND for non-existent task', async () => {
      ctx.services!.task!.assignToLead = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'VALIDATION_ERROR', message: `Task not found: ${TEST_UUIDS.nonExistent}` },
      });

      await expect(
        caller.assign({
          taskId: TEST_UUIDS.nonExistent,
          entityType: 'lead',
          entityId: TEST_UUIDS.lead1,
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    });

    it('should throw BAD_REQUEST for completed task', async () => {
      ctx.services!.task!.assignToLead = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Cannot reassign completed or cancelled tasks',
        },
      });

      await expect(
        caller.assign({
          taskId: TEST_UUIDS.task1,
          entityType: 'lead',
          entityId: TEST_UUIDS.lead1,
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    });
  });

  describe('reschedule', () => {
    it('should reschedule task with new due date', async () => {
      const newDueDate = new Date('2025-02-15');
      const mockDomainTask = createMockDomainTask({ dueDate: newDueDate });

      ctx.services!.task!.updateDueDate = vi.fn().mockResolvedValue({
        isSuccess: true,
        isFailure: false,
        value: mockDomainTask,
      });

      const result = await caller.reschedule({
        taskId: TEST_UUIDS.task1,
        newDueDate,
      });

      expect(result.dueDate).toEqual(newDueDate);
      expect(ctx.services!.task!.updateDueDate).toHaveBeenCalledWith(
        TEST_UUIDS.task1,
        newDueDate,
        TEST_UUIDS.user1
      );
    });

    it('should throw NOT_FOUND for non-existent task', async () => {
      ctx.services!.task!.updateDueDate = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'VALIDATION_ERROR', message: `Task not found: ${TEST_UUIDS.nonExistent}` },
      });

      await expect(
        caller.reschedule({
          taskId: TEST_UUIDS.nonExistent,
          newDueDate: new Date('2025-02-15'),
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'NOT_FOUND' }));
    });

    it('should throw BAD_REQUEST for past date', async () => {
      ctx.services!.task!.updateDueDate = vi.fn().mockResolvedValue({
        isSuccess: false,
        isFailure: true,
        error: { code: 'VALIDATION_ERROR', message: 'Due date cannot be in the past' },
      });

      await expect(
        caller.reschedule({
          taskId: TEST_UUIDS.task1,
          newDueDate: new Date('2020-01-01'),
        })
      ).rejects.toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    });
  });

  describe('getReminders', () => {
    it('should return overdue and due-soon tasks', async () => {
      const overdueTask = createMockDomainTask({ title: 'Overdue task', isOverdue: true });
      const dueSoonTask = createMockDomainTask({ title: 'Due soon task' });

      ctx.services!.task!.getOverdueTasks = vi.fn().mockResolvedValue([overdueTask]);
      ctx.services!.task!.getTasksDueSoon = vi.fn().mockResolvedValue([dueSoonTask]);

      const result = await caller.getReminders({});

      expect(result.overdue).toHaveLength(1);
      expect(result.dueSoon).toHaveLength(1);
      expect(result.overdueCount).toBe(1);
      expect(result.dueSoonCount).toBe(1);
      expect(result.overdue[0].title).toBe('Overdue task');
      expect(result.dueSoon[0].title).toBe('Due soon task');
    });

    it('should return empty arrays when no tasks need attention', async () => {
      ctx.services!.task!.getOverdueTasks = vi.fn().mockResolvedValue([]);
      ctx.services!.task!.getTasksDueSoon = vi.fn().mockResolvedValue([]);

      const result = await caller.getReminders({});

      expect(result.overdue).toHaveLength(0);
      expect(result.dueSoon).toHaveLength(0);
      expect(result.overdueCount).toBe(0);
      expect(result.dueSoonCount).toBe(0);
    });

    it('should filter by ownerId when provided', async () => {
      ctx.services!.task!.getOverdueTasks = vi.fn().mockResolvedValue([]);
      ctx.services!.task!.getTasksDueSoon = vi.fn().mockResolvedValue([]);

      await caller.getReminders({ ownerId: TEST_UUIDS.user1 });

      expect(ctx.services!.task!.getOverdueTasks).toHaveBeenCalledWith(TEST_UUIDS.user1);
      expect(ctx.services!.task!.getTasksDueSoon).toHaveBeenCalledWith(TEST_UUIDS.user1);
    });

    it('should default to current user when no ownerId provided', async () => {
      ctx.services!.task!.getOverdueTasks = vi.fn().mockResolvedValue([]);
      ctx.services!.task!.getTasksDueSoon = vi.fn().mockResolvedValue([]);

      await caller.getReminders({});

      // Falls back to typedCtx.tenant.userId (TEST_UUIDS.user1)
      expect(ctx.services!.task!.getOverdueTasks).toHaveBeenCalledWith(TEST_UUIDS.user1);
      expect(ctx.services!.task!.getTasksDueSoon).toHaveBeenCalledWith(TEST_UUIDS.user1);
    });
  });

  describe('getByEntity', () => {
    it('should return tasks for a lead', async () => {
      const taskWithLead = { ...mockTaskWithRelations, leadId: TEST_UUIDS.lead1 };
      prismaMock.task.findMany.mockResolvedValue([taskWithLead] as any);

      const result = await caller.getByEntity({
        entityType: 'lead',
        entityId: TEST_UUIDS.lead1,
      });

      expect(result).toHaveLength(1);
      expect(result[0].leadId).toBe(TEST_UUIDS.lead1);
      expect(prismaMock.task.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ leadId: TEST_UUIDS.lead1 }),
        })
      );
    });

    it('should return tasks for a contact', async () => {
      const taskWithContact = { ...mockTaskWithRelations, contactId: TEST_UUIDS.contact1 };
      prismaMock.task.findMany.mockResolvedValue([taskWithContact] as any);

      const result = await caller.getByEntity({
        entityType: 'contact',
        entityId: TEST_UUIDS.contact1,
      });

      expect(result).toHaveLength(1);
      expect(result[0].contactId).toBe(TEST_UUIDS.contact1);
    });

    it('should return tasks for an opportunity', async () => {
      const taskWithOpp = { ...mockTaskWithRelations, opportunityId: TEST_UUIDS.opportunity1 };
      prismaMock.task.findMany.mockResolvedValue([taskWithOpp] as any);

      const result = await caller.getByEntity({
        entityType: 'opportunity',
        entityId: TEST_UUIDS.opportunity1,
      });

      expect(result).toHaveLength(1);
      expect(result[0].opportunityId).toBe(TEST_UUIDS.opportunity1);
    });

    it('should return empty array for entity with no tasks', async () => {
      prismaMock.task.findMany.mockResolvedValue([]);

      const result = await caller.getByEntity({
        entityType: 'lead',
        entityId: TEST_UUIDS.lead1,
      });

      expect(result).toHaveLength(0);
    });
  });

  describe('input validation', () => {
    it('should require title for create', async () => {
      // @ts-expect-error - Testing invalid input
      await expect(caller.create({ dueDate: new Date(), priority: 'HIGH' })).rejects.toThrow();
    });

    it('should require id for getById', async () => {
      // @ts-expect-error - Testing invalid input
      await expect(caller.getById({})).rejects.toThrow();
    });

    it('should require id for update', async () => {
      // @ts-expect-error - Testing invalid input
      await expect(caller.update({ title: 'Updated' })).rejects.toThrow();
    });

    it('should require id for delete', async () => {
      // @ts-expect-error - Testing invalid input
      await expect(caller.delete({})).rejects.toThrow();
    });

    it('should require taskId for complete', async () => {
      // @ts-expect-error - Testing invalid input
      await expect(caller.complete({})).rejects.toThrow();
    });

    it('should validate page is positive', async () => {
      await expect(caller.list({ page: 0 })).rejects.toThrow();
    });

    it('should validate limit is positive', async () => {
      await expect(caller.list({ limit: 0 })).rejects.toThrow();
    });
  });
});

// PG-208 owner ruling 6: non-admins see tasks they own OR are assigned to (list + detail).
describe('Task Router assignee visibility (PG-208)', () => {
  const userCtx = createTestContext();
  const userId = TEST_UUIDS.user1;
  const tenantId = TEST_UUIDS.tenant;
  const caller = taskRouter.createCaller(userCtx);

  function lastWhere(fn: { mock: { calls: unknown[][] } }) {
    return (fn.mock.calls.at(-1)![0] as { where: Record<string, unknown> }).where;
  }

  it('lists owned or assigned tasks for a regular user', async () => {
    prismaMock.task.findMany.mockResolvedValue([]);
    prismaMock.task.count.mockResolvedValue(0);
    await caller.list({});
    const where = lastWhere(prismaMock.task.findMany as never);
    expect(where.tenantId).toBe(tenantId);
    expect(where.ownerId).toBeUndefined();
    expect(where.AND).toEqual([{ OR: [{ ownerId: userId }, { assigneeId: userId }] }]);
  });

  it('keeps the search filter alongside the visibility filter', async () => {
    prismaMock.task.findMany.mockResolvedValue([]);
    prismaMock.task.count.mockResolvedValue(0);
    await caller.list({ search: 'call' });
    const where = lastWhere(prismaMock.task.findMany as never);
    expect(where.OR).toEqual([
      { title: { contains: 'call', mode: 'insensitive' } },
      { description: { contains: 'call', mode: 'insensitive' } },
    ]);
    expect(where.AND).toEqual([{ OR: [{ ownerId: userId }, { assigneeId: userId }] }]);
    expect(lastWhere(prismaMock.task.count as never)).toEqual(where);
  });

  it('getById finds an assigned task within the tenant only', async () => {
    prismaMock.task.findFirst.mockResolvedValue({
      id: TEST_UUIDS.task1,
      assigneeId: userId,
    } as never);
    await caller.getById({ id: TEST_UUIDS.task1 });
    const where = lastWhere(prismaMock.task.findFirst as never);
    expect(where).toEqual({
      id: TEST_UUIDS.task1,
      tenantId,
      AND: [{ OR: [{ ownerId: userId }, { assigneeId: userId }] }],
    });
  });

  it("getByEntity shows a record's tasks the user owns or is assigned to", async () => {
    prismaMock.task.findMany.mockResolvedValue([]);
    await caller.getByEntity({ entityType: 'lead', entityId: TEST_UUIDS.lead1 });
    const where = lastWhere(prismaMock.task.findMany as never);
    expect(where).toEqual({
      leadId: TEST_UUIDS.lead1,
      tenantId,
      AND: [{ OR: [{ ownerId: userId }, { assigneeId: userId }] }],
    });
  });

  it('getById of a task neither owned nor assigned is NOT_FOUND', async () => {
    prismaMock.task.findFirst.mockResolvedValue(null);
    await expect(caller.getById({ id: TEST_UUIDS.task2 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('withAssigneeVisibility (PG-208)', () => {
  it('widens a manager team filter to the manager’s assigned tasks', () => {
    expect(
      withAssigneeVisibility({ tenantId: 't1', ownerId: { in: ['u1', 'member-1'] } }, 'u1')
    ).toEqual({
      tenantId: 't1',
      AND: [{ OR: [{ ownerId: { in: ['u1', 'member-1'] } }, { assigneeId: 'u1' }] }],
    });
  });

  it('leaves an admin where (no owner filter) unchanged', () => {
    const where = { tenantId: 't1', status: { in: ['PENDING'] } };
    expect(withAssigneeVisibility(where, 'u1')).toBe(where);
  });

  it('wraps a single-object AND instead of dropping it', () => {
    expect(
      withAssigneeVisibility({ tenantId: 't1', ownerId: 'u1', AND: { leadId: 'l1' } }, 'u1')
    ).toEqual({
      tenantId: 't1',
      AND: [{ leadId: 'l1' }, { OR: [{ ownerId: 'u1' }, { assigneeId: 'u1' }] }],
    });
  });

  it('appends to an existing AND', () => {
    expect(
      withAssigneeVisibility({ tenantId: 't1', ownerId: 'u1', AND: [{ leadId: 'l1' }] }, 'u1')
    ).toEqual({
      tenantId: 't1',
      AND: [{ leadId: 'l1' }, { OR: [{ ownerId: 'u1' }, { assigneeId: 'u1' }] }],
    });
  });
});

describe('taskListWhere (PG-208)', () => {
  const admin = { tenantId: 't1', userId: 'u1', role: 'ADMIN' } as never;
  const user = { tenantId: 't1', userId: 'u1', role: 'USER' } as never;

  it('keeps an admin owner filter a plain filter (never widened to assignee)', () => {
    expect(taskListWhere(admin, { ownerId: 'u9', status: { in: ['PENDING'] } })).toEqual({
      tenantId: 't1',
      ownerId: 'u9',
      status: { in: ['PENDING'] },
    });
  });

  it('gives a user owner-or-assignee visibility, narrowed by an owner filter', () => {
    expect(taskListWhere(user, {})).toEqual({
      tenantId: 't1',
      AND: [{ OR: [{ ownerId: 'u1' }, { assigneeId: 'u1' }] }],
    });
    expect(taskListWhere(user, { ownerId: 'u9' })).toEqual({
      tenantId: 't1',
      ownerId: 'u9',
      AND: [{ OR: [{ ownerId: 'u1' }, { assigneeId: 'u1' }] }],
    });
  });

  it('leaves an admin without filters unscoped by owner', () => {
    expect(taskListWhere(admin, {})).toEqual({ tenantId: 't1' });
  });
});
