/**
 * Ticket Router
 *
 * Provides type-safe tRPC endpoints for support ticket management:
 * - CRUD operations (create, read, update, delete)
 * - List with filtering and pagination
 * - Ticket statistics for dashboard
 * - Add responses to tickets
 * - SLA tracking
 */

import { queueSurveyForResolvedTicket, type SurveyDb } from '../feedback/survey-service';
import { z } from 'zod';
import { tenantUserWhere } from '@intelliflow/db';
import { TRPCError } from '@trpc/server';
import { createTRPCRouter, moduleTenantProcedure } from '../../trpc';
import {
  createTicketSchema,
  updateTicketSchema,
  ticketQuerySchema,
  addResponseSchema,
  addAttachmentSchema,
  idSchema,
  ticketStatusSchema,
  statsInputSchema,
  type CreateTicketInput,
} from '@intelliflow/validators/ticket';
import { type Context } from '../../context';
import { enqueueOneShot } from '../../lib/queue-producer';
import { assertTenantContext, type TenantAwareContext } from '../../security/tenant-context';
import { assertTenantUsers } from '../../security/tenant-users';
import { createNotification } from '../notifications/notifications.router';
import {
  assertCanCreateTicketOrMerge,
  assertCanDeleteTicket,
  loadTicketAutomation,
  normalizeTicketSubject,
  notifyTicketDuplicate,
  notifyTicketEscalated,
  notifyTicketReassignment,
  notifyTicketResolved,
  resolveDefaultSlaPolicyId,
  trimTicketDescription,
} from './ticket-automation';

// ADR-070: server-side SUPPORT entitlement — ticket routers
// (a tenant on a plan without it must not reach these endpoints directly).
const tenantProcedure = moduleTenantProcedure('SUPPORT');

/** Helper to get ticket service from context */
function getTicketService(ctx: Context) {
  if (!ctx.services?.ticket) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Ticket service not available',
    });
  }
  return ctx.services.ticket;
}

function getAssigneeTitle(role?: string | null): string {
  switch (role) {
    case 'ADMIN':
      return 'Support Admin';
    case 'MANAGER':
      return 'Support Manager';
    case 'SALES_REP':
      return 'Support Specialist';
    case 'USER':
    default:
      return 'Support Agent';
  }
}

// =============================================================================
// Post-creation side-effect helpers (all fire-and-forget, non-blocking)
// =============================================================================

/** Notify the assigned agent (in-app) and enqueue an email notification via BullMQ. */
function notifyAssignee(
  ctx: Context & { prismaWithTenant: Context['prisma'] },
  params: { assigneeId: string; tenantId: string; ticketId: string; subject: string }
) {
  // In-app notification
  createNotification(
    ctx.prismaWithTenant,
    {
      userId: params.assigneeId,
      tenantId: params.tenantId,
      type: 'ticket_assigned',
      title: 'Ticket assigned to you',
      body: `Ticket "${params.subject}" has been assigned to you`,
      priority: 'normal',
      entityType: 'ticket',
      entityId: params.ticketId,
      entityName: params.subject,
      actionUrl: `/tickets/${params.ticketId}`,
    },
    ctx.services?.notificationOrchestrator
  ).catch(() => {});

  // BullMQ email notification (fire-and-forget)
  (async () => {
    const { QUEUE_NAMES, DEFAULT_QUEUE_CONFIGS } =
      await import('@intelliflow/platform/queues/types');
    const qConfig = DEFAULT_QUEUE_CONFIGS[QUEUE_NAMES.EMAIL_NOTIFICATIONS];
    const jobData = {
      type: 'ticket_assigned',
      recipientUserId: params.assigneeId,
      tenantId: params.tenantId,
      subject: `Ticket assigned: ${params.subject}`,
      body: `Ticket "${params.subject}" has been assigned to you. View it at /tickets/${params.ticketId}`,
      entityType: 'ticket',
      entityId: params.ticketId,
    };
    await enqueueOneShot(QUEUE_NAMES.EMAIL_NOTIFICATIONS, 'notification:email', jobData, {
      attempts: qConfig.defaultJobOptions.attempts,
      backoff: {
        type: qConfig.defaultJobOptions.backoff.type,
        delay: qConfig.defaultJobOptions.backoff.delay,
      },
      removeOnComplete: qConfig.defaultJobOptions.removeOnComplete,
      removeOnFail: qConfig.defaultJobOptions.removeOnFail,
    });
  })().catch(() => {});
}

/**
 * Enhancement 1: Auto-route unassigned tickets using the routing service.
 * Attempts to find an eligible agent and assign the ticket automatically.
 * If routing succeeds, sends an assignment notification to the routed agent.
 */
function autoRouteNewTicket(
  ctx: Context & { prismaWithTenant: Context['prisma'] },
  params: { ticketId: string; tenantId: string; category?: string; subject: string }
) {
  const routingService = (ctx.services as Record<string, any>)?.ticketRouting;
  if (!routingService) return;

  const category = params.category || 'GENERAL';

  (async () => {
    // Check for a matching routing rule first
    const ticket = await ctx.prismaWithTenant.ticket.findUnique({
      where: { id: params.ticketId },
      select: { priority: true, status: true, slaStatus: true },
    });
    if (!ticket || ticket.status === 'ARCHIVED') return;

    const matchingRule = await routingService.findMatchingRule(
      params.tenantId,
      category,
      ticket.priority,
      { status: ticket.status, slaStatus: ticket.slaStatus }
    );

    // Find eligible agents; a matching rule resolves its own assignee and needs none
    const candidates = await routingService.suggestAssignees(params.tenantId, category, 10);
    if (candidates.length === 0 && !matchingRule) return; // No agents available — leave unassigned

    let assigneeId: string;
    let assigneeName: string;
    let reason: string;
    let routingMethod: string;
    let matchedSkill: string | null = null;
    let ruleId: string | null = null;

    if (matchingRule) {
      assigneeId = matchingRule.assignToUserId;
      assigneeName = matchingRule.assigneeName;
      reason = `Auto-routed on creation: rule match "${matchingRule.ruleName}"`;
      routingMethod = 'rule_match';
      ruleId = matchingRule.id;
    } else {
      // Skill/load balance — pick the top candidate
      assigneeId = candidates[0].agentId;
      assigneeName = candidates[0].name;
      reason = `Auto-routed on creation: skill match for ${category}`;
      routingMethod = 'skill_match';
      matchedSkill = candidates[0].skills?.[0] || null;
    }

    await routingService.routeTicket({
      ticketId: params.ticketId,
      tenantId: params.tenantId,
      inferredCategory: category,
      assigneeId,
      assigneeName,
      reason,
      routingMethod,
      matchedSkill,
      ruleId,
      confidence: 0.85,
      executionTimeMs: 0,
      modelVersion: 'router:v1-auto',
      isFallback: false,
    });

    // Notify the auto-assigned agent
    notifyAssignee(ctx, {
      assigneeId,
      tenantId: params.tenantId,
      ticketId: params.ticketId,
      subject: params.subject,
    });
  })().catch(() => {});
}

/**
 * Enhancement 2: Notify ADMIN and MANAGER users when a ticket is created unassigned.
 */
function notifyTeamUnassigned(
  ctx: Context & { prismaWithTenant: Context['prisma'] },
  params: { tenantId: string; ticketId: string; subject: string; priority: string }
) {
  (async () => {
    const teamMembers = await ctx.prismaWithTenant.user.findMany({
      where: {
        tenantId: params.tenantId,
        role: { in: ['ADMIN', 'MANAGER'] },
      },
      select: { id: true },
    });

    const priorityLabel: 'high' | 'normal' =
      params.priority === 'CRITICAL' || params.priority === 'HIGH' ? 'high' : 'normal';

    for (const member of teamMembers) {
      createNotification(
        ctx.prismaWithTenant,
        {
          userId: member.id,
          tenantId: params.tenantId,
          type: 'ticket_created',
          title: 'New unassigned ticket',
          body: `[${params.priority}] "${params.subject}" needs assignment`,
          priority: priorityLabel,
          entityType: 'ticket',
          entityId: params.ticketId,
          entityName: params.subject,
          actionUrl: `/tickets/${params.ticketId}`,
          actionLabel: 'View & Assign',
        },
        ctx.services?.notificationOrchestrator
      ).catch(() => {});
    }
  })().catch(() => {});
}

/**
 * Enhancement 4: Write a TicketActivity on the contact's record when a ticket
 * is created for them, linking the ticket to their activity timeline.
 */
function writeContactActivity(
  ctx: Context & { prismaWithTenant: Context['prisma'] },
  params: {
    tenantId: string;
    contactEmail: string;
    contactName: string;
    ticketId: string;
    subject: string;
  }
) {
  (async () => {
    // Look up the contact by email
    const contact = await ctx.prismaWithTenant.contact.findFirst({
      where: { email: params.contactEmail, tenantId: params.tenantId },
      select: { id: true },
    });
    if (!contact) return;

    // Write to the contact's activity log
    await ctx.prismaWithTenant.contactActivity.create({
      data: {
        contactId: contact.id,
        tenantId: params.tenantId,
        type: 'TICKET',
        title: `Support ticket created: ${params.subject}`,
        description: `A support ticket "${params.subject}" was created for ${params.contactName}`,
        userName: 'System',
        metadata: {
          ticketId: params.ticketId,
          ticketSubject: params.subject,
        },
      },
    });
  })().catch(() => {});
}

// ─── Extracted procedure handlers ───────────────────────────────────────────

/** The people and records a new ticket names must be in the caller's workspace. */
async function assertTicketRefsInTenant(
  ctx: TenantAwareContext,
  refs: Pick<CreateTicketInput, 'assigneeId' | 'contactId' | 'slaPolicyId'>
): Promise<void> {
  const db = ctx.prismaWithTenant;
  await assertTenantUsers(db, ctx.tenant.tenantId, [refs.assigneeId]);
  if (refs.contactId && !(await db.contact.findUnique({ where: { id: refs.contactId } }))) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Contact not found' });
  }
  if (refs.slaPolicyId && !(await db.sLAPolicy.findUnique({ where: { id: refs.slaPolicyId } }))) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'SLA policy not found' });
  }
}

async function handleTicketCreate(ctx: Context, input: CreateTicketInput) {
  assertTenantContext(ctx);
  const ticketService = getTicketService(ctx);
  const tenantId = ctx.tenant.tenantId;
  await assertTicketRefsInTenant(ctx, input);

  // PG-185: apply category-1 automation (data hygiene + default SLA)
  const automation = await loadTicketAutomation(ctx);
  const normalizedSubject = normalizeTicketSubject(input.subject, automation);
  const trimmedDescription = trimTicketDescription(input.description, automation);
  let resolvedSlaPolicyId: string | undefined = input.slaPolicyId;
  if (!resolvedSlaPolicyId) {
    const fallback = await resolveDefaultSlaPolicyId(ctx, automation);
    if (fallback) resolvedSlaPolicyId = fallback;
  }

  // PG-185 Cat-2: duplicate detection + auto-merge when toggles enabled.
  const subjectForCheck = normalizedSubject ?? input.subject;
  const duplicateCandidates = await fetchTicketDuplicateCandidates(ctx, input, tenantId);

  const mergeDecision = assertCanCreateTicketOrMerge(
    { contactEmail: input.contactEmail ?? '', subject: subjectForCheck },
    duplicateCandidates.map((t) => ({
      id: t.id,
      ticketNumber: t.ticketNumber,
      subject: t.subject,
      contactEmail: t.contactEmail ?? '',
      status: t.status,
    })),
    automation
  );

  if (mergeDecision.action === 'MERGE') {
    const existing = await ctx.prismaWithTenant.ticket.findFirst({
      where: { id: mergeDecision.targetId, tenantId },
    });
    if (existing) return existing;
  }

  try {
    const ticket = await ticketService.create({
      ...input,
      subject: normalizedSubject ?? input.subject,
      description: trimmedDescription ?? input.description,
      slaPolicyId: resolvedSlaPolicyId ?? input.slaPolicyId,
      tenantId,
    });

    // PG-185 Cat-2: emit duplicate-suspected notification when toggle on
    // and the candidate scan surfaced matches.
    if (duplicateCandidates.length > 0) {
      const reporterUserId = ctx.user?.userId ?? null;
      notifyTicketDuplicate(
        {
          ticketId: ticket.id,
          ticketNumber: ticket.ticketNumber ?? ticket.id,
          subject: ticket.subject ?? subjectForCheck,
          tenantId,
          actingUserId: ctx.user?.userId ?? '',
          reporterUserId,
          duplicates: duplicateCandidates.map((t) => ({
            id: t.id,
            ticketNumber: t.ticketNumber,
            subject: t.subject,
            contactEmail: t.contactEmail ?? '',
            status: t.status,
          })),
        },
        automation,
        (params) => createNotification(ctx.prisma, params, ctx.services?.notificationOrchestrator)
      ).catch((err) =>
        console.warn('[ticket.router] notifyTicketDuplicate failed (fire-and-forget):', err)
      );
    }

    dispatchTicketPostCreateSideEffects(ctx, ticket, input, tenantId, subjectForCheck);
    return ticket;
  } catch (error) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: error instanceof Error ? error.message : 'Failed to create ticket',
    });
  }
}

/** Fetch open-ticket candidates for duplicate detection (best-effort). */
async function fetchTicketDuplicateCandidates(
  ctx: TenantAwareContext,
  input: CreateTicketInput,
  tenantId: string
): Promise<
  Array<{
    id: string;
    ticketNumber: string;
    subject: string;
    contactEmail: string | null;
    status: string;
  }>
> {
  if (!input.contactEmail) return [];
  try {
    return ctx.prismaWithTenant.ticket.findMany({
      where: {
        tenantId,
        contactEmail: { equals: input.contactEmail, mode: 'insensitive' },
        status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER'] },
      },
      select: { id: true, ticketNumber: true, subject: true, contactEmail: true, status: true },
      take: 10,
    });
  } catch (err) {
    console.warn('[ticket.router] duplicate-candidate fetch failed, proceeding:', err);
    return [];
  }
}

/** Fire-and-forget post-create notifications and activity writes. */
function dispatchTicketPostCreateSideEffects(
  ctx: TenantAwareContext,
  ticket: { id: string; ticketNumber?: string | null; subject?: string | null },
  input: CreateTicketInput,
  tenantId: string,
  subjectForCheck: string
) {
  if (input.assigneeId) {
    notifyAssignee(ctx, {
      assigneeId: input.assigneeId,
      tenantId,
      ticketId: ticket.id,
      subject: input.subject,
    });
  } else {
    autoRouteNewTicket(ctx, {
      ticketId: ticket.id,
      tenantId,
      category: input.category,
      subject: input.subject,
    });
    notifyTeamUnassigned(ctx, {
      tenantId,
      ticketId: ticket.id,
      subject: input.subject,
      priority: input.priority,
    });
  }
  if (input.contactEmail) {
    writeContactActivity(ctx, {
      tenantId,
      contactEmail: input.contactEmail,
      contactName: input.contactName,
      ticketId: ticket.id,
      subject: input.subject ?? subjectForCheck,
    });
  }
}

/**
 * MVP-012: after a bulk change, survey the contacts of the tickets that ended up resolved or closed.
 * Runs one ticket at a time in the background, so two tickets of one contact cannot both pass the
 * 30-day throttle, and never delays or fails the bulk call.
 */
function queueSurveysForBulk(ctx: Context, tenantId: string, ids: string[]): void {
  (async () => {
    for (const id of ids) {
      await queueSurveyForResolvedTicket(
        ctx.prismaWithTenant as unknown as SurveyDb,
        ctx.adapters?.notificationService,
        tenantId,
        id
      );
    }
  })().catch((err) => console.error('[ticket.router] Bulk survey queue failed:', err));
}

/**
 * MVP-012: sets one ticket's status in a bulk call and says whether it should be surveyed: only
 * when it moved into RESOLVED or CLOSED. A ticket already in that status (closed months ago, say)
 * is updated but never surveyed again, as the single update does. Throws when the update fails.
 */
type TicketService = ReturnType<typeof getTicketService>;

/** A failed ticket call: NOT_FOUND when the ticket is not in this workspace, else `code`. */
function ticketFailure(
  error: unknown,
  code: 'BAD_REQUEST' | 'PRECONDITION_FAILED',
  fallback: string
): TRPCError {
  if (error instanceof TRPCError) return error;
  const message = error instanceof Error ? error.message : fallback;
  const missing =
    (error as { code?: unknown } | null)?.code === 'P2025' ||
    message.startsWith('Ticket not found');
  return missing
    ? new TRPCError({ code: 'NOT_FOUND', message: 'Ticket not found' })
    : new TRPCError({ code, message });
}
type TicketStatusUpdate = NonNullable<Parameters<TicketService['update']>[1]['status']>;

async function setStatusForBulk(
  ticketService: TicketService,
  ticketId: string,
  status: TicketStatusUpdate
): Promise<boolean> {
  const before = await ticketService.findById(ticketId).catch(() => null);
  await ticketService.update(ticketId, { status });
  return (
    (status === 'RESOLVED' || status === 'CLOSED') && before != null && before.status !== status
  );
}

export const ticketRouter = createTRPCRouter({
  /**
   * Create a new ticket
   */
  create: tenantProcedure
    .input(createTicketSchema)
    .mutation(({ ctx, input }) => handleTicketCreate(ctx, input)),

  /**
   * Get a single ticket by ID
   */
  getById: tenantProcedure.input(z.object({ id: idSchema })).query(async ({ ctx, input }) => {
    const ticketService = getTicketService(ctx);

    const ticket = await ticketService.findById(input.id);

    if (!ticket) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Ticket not found',
      });
    }

    return ticket;
  }),

  /**
   * List tickets with filtering and pagination
   */
  list: tenantProcedure.input(ticketQuerySchema).query(async ({ ctx, input }) => {
    const startTime = performance.now();
    assertTenantContext(ctx);
    const ticketService = getTicketService(ctx);
    const tenantId = ctx.tenant.tenantId;

    const {
      page = 1,
      limit = 20,
      status,
      priority,
      assignedToId,
      search,
      sortBy,
      sortOrder,
    } = input;
    const offset = (page - 1) * limit;

    const result = await ticketService.findMany({
      status,
      priority,
      assignedToId,
      search,
      sortBy,
      sortOrder,
      limit,
      offset,
      tenantId,
    });

    const queryDurationMs = performance.now() - startTime;
    console.log(
      `[ticket.list] Fetched ${result.total} tickets (page ${page}) in ${queryDurationMs.toFixed(2)}ms`
    );
    if (queryDurationMs > 200) {
      console.warn(`[ticket.list] SLOW: ${queryDurationMs.toFixed(2)}ms (target: <200ms)`);
    }

    return {
      tickets: result.tickets,
      total: result.total,
      page,
      limit,
      hasMore: result.hasMore,
      queryDurationMs,
    };
  }),

  /**
   * Update a ticket
   */
  update: tenantProcedure.input(updateTicketSchema).mutation(async ({ ctx, input }) => {
    const ticketService = getTicketService(ctx);

    const { id, ...updateData } = input;
    await assertTenantUsers(ctx.prismaWithTenant, ctx.tenant.tenantId, [updateData.assigneeId]);

    // PG-185: snapshot "before" + load automation so we can gate
    // notification emissions after the update lands.
    const automation = await loadTicketAutomation(ctx);
    const before = await ticketService.findById(id);
    const normalizedSubject =
      updateData.subject != null
        ? normalizeTicketSubject(updateData.subject, automation)
        : updateData.subject;
    const trimmedDescription =
      updateData.description != null
        ? trimTicketDescription(updateData.description, automation)
        : updateData.description;

    try {
      const ticket = await ticketService.update(id, {
        subject: normalizedSubject ?? updateData.subject,
        description: trimmedDescription ?? updateData.description,
        status: updateData.status,
        priority: updateData.priority,
        assigneeId: updateData.assigneeId ?? undefined,
      });

      const tenantId = ctx.tenant.tenantId;

      // PG-185: notify assignee change (both old + new assignees)
      if (before && before.assigneeId !== ticket.assigneeId) {
        void notifyTicketReassignment(
          {
            tenantId,
            ticketId: ticket.id,
            ticketNumber: ticket.ticketNumber ?? ticket.id,
            subject: ticket.subject,
            actingUserId: ctx.user?.userId ?? 'system',
            previousAssigneeId: before.assigneeId ?? null,
            nextAssigneeId: ticket.assigneeId ?? null,
          },
          automation,
          (args) =>
            createNotification(ctx.prismaWithTenant, args, ctx.services?.notificationOrchestrator)
        ).catch(() => {});
      }

      // PG-185: notify on status → RESOLVED transition
      if (
        before &&
        before.status !== 'RESOLVED' &&
        ticket.status === 'RESOLVED' &&
        automation.notifyOnStatusResolved
      ) {
        void notifyTicketResolved(
          {
            tenantId,
            ticketId: ticket.id,
            ticketNumber: ticket.ticketNumber ?? ticket.id,
            subject: ticket.subject,
            actingUserId: ctx.user?.userId ?? 'system',
            reporterUserId: before.assigneeId ?? null,
          },
          automation,
          (args) =>
            createNotification(ctx.prismaWithTenant, args, ctx.services?.notificationOrchestrator)
        ).catch(() => {});
      }

      // MVP-012: a resolved or closed ticket queues a CSAT survey (tenant switch, 30-day throttle).
      if (
        before &&
        before.status !== ticket.status &&
        (ticket.status === 'RESOLVED' || ticket.status === 'CLOSED')
      ) {
        queueSurveyForResolvedTicket(
          ctx.prismaWithTenant as unknown as SurveyDb,
          ctx.adapters?.notificationService,
          tenantId,
          ticket.id
        ).catch((err) => console.error('[ticket.router] Survey queue failed:', err));
      }

      // PG-185: existing escalation notification — now gated on
      // automation.notifyOnEscalation (default TRUE preserves legacy
      // behavior for NULL-row tenants). Uses the new
      // notifyTicketEscalated helper.
      if (updateData.priority && ['URGENT', 'CRITICAL'].includes(updateData.priority)) {
        void notifyTicketEscalated(
          {
            tenantId,
            ticketId: ticket.id,
            ticketNumber: ticket.ticketNumber ?? ticket.id,
            subject: ticket.subject,
            actingUserId: ctx.user?.userId ?? 'system',
            recipientUserIds: [ticket.assigneeId || 'system'],
          },
          automation,
          (args) =>
            createNotification(ctx.prismaWithTenant, args, ctx.services?.notificationOrchestrator)
        ).catch(() => {});
      }

      return ticket;
    } catch (error) {
      throw ticketFailure(error, 'BAD_REQUEST', 'Failed to update ticket');
    }
  }),

  /**
   * Delete a ticket (soft delete)
   */
  delete: tenantProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const ticketService = getTicketService(ctx);

    // PG-185: delete guard — block when tenant has
    // preventDeleteWithOpenChildren=true AND the ticket has open children.
    const automation = await loadTicketAutomation(ctx);
    const tenantId = ctx.tenant.tenantId;
    const [openRelatedTickets, openActivities] = await Promise.all([
      ctx.prismaWithTenant.relatedTicket?.count({ where: { ticketId: input.id, tenantId } }) ??
        Promise.resolve(0),
      ctx.prismaWithTenant.ticketActivity?.count({ where: { ticketId: input.id, tenantId } }) ??
        Promise.resolve(0),
    ]);
    assertCanDeleteTicket({ openRelatedTickets, openActivities }, automation);

    try {
      await ticketService.delete(input.id);
      return { success: true };
    } catch (error) {
      throw ticketFailure(error, 'BAD_REQUEST', 'Failed to delete ticket');
    }
  }),

  /**
   * Archive a resolved or closed ticket
   */
  archive: tenantProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const ticketService = getTicketService(ctx);

    try {
      await ticketService.archive(input.id);
      return { success: true };
    } catch (error) {
      throw ticketFailure(error, 'PRECONDITION_FAILED', 'Failed to archive ticket');
    }
  }),

  /**
   * Get ticket statistics for dashboard
   */
  stats: tenantProcedure.input(statsInputSchema).query(async ({ ctx, input }) => {
    const startTime = performance.now();
    const ticketService = getTicketService(ctx);
    const tenantId = ctx.tenant.tenantId;

    const stats = await ticketService.getStats(tenantId, input.timeWindow);

    const queryDurationMs = performance.now() - startTime;
    console.log(
      `[ticket.stats] Computed stats (${input.timeWindow}) in ${queryDurationMs.toFixed(2)}ms`
    );
    if (queryDurationMs > 500) {
      console.warn(`[ticket.stats] SLOW: ${queryDurationMs.toFixed(2)}ms (target: <500ms)`);
    }

    return { ...stats, queryDurationMs };
  }),

  /**
   * Add a response to a ticket
   */
  addResponse: tenantProcedure.input(addResponseSchema).mutation(async ({ ctx, input }) => {
    const ticketService = getTicketService(ctx);

    try {
      await ticketService.addResponse(
        input.ticketId,
        input.content,
        input.authorName,
        input.authorRole,
        ctx.user?.userId
      );

      return { success: true };
    } catch (error) {
      throw ticketFailure(error, 'BAD_REQUEST', 'Failed to add response');
    }
  }),

  // ============================================
  // Bulk Operations
  // ============================================

  /**
   * Bulk assign tickets to an agent
   */
  bulkAssign: tenantProcedure
    .input(
      z.object({
        ticketIds: z.array(z.string()),
        assigneeId: z.string(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ticketService = getTicketService(ctx);
      const { ticketIds, assigneeId } = input;
      await assertTenantUsers(ctx.prismaWithTenant, ctx.tenant.tenantId, [assigneeId]);

      let successCount = 0;
      for (const ticketId of ticketIds) {
        try {
          await ticketService.update(ticketId, { assigneeId });
          successCount++;
        } catch {
          // Continue with other tickets even if one fails
        }
      }

      return { success: true, updated: successCount };
    }),

  /**
   * Bulk update ticket status
   */
  bulkUpdateStatus: tenantProcedure
    .input(
      z.object({
        ticketIds: z.array(z.string()),
        status: ticketStatusSchema,
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ticketService = getTicketService(ctx);
      const { ticketIds, status } = input;

      let successCount = 0;
      const surveyIds: string[] = [];
      for (const ticketId of ticketIds) {
        try {
          const survey = await setStatusForBulk(ticketService, ticketId, status);
          successCount++;
          if (survey) surveyIds.push(ticketId);
        } catch {
          // Continue with other tickets
        }
      }

      queueSurveysForBulk(ctx, ctx.tenant.tenantId, surveyIds);

      return { success: true, updated: successCount };
    }),

  /**
   * Bulk resolve tickets
   */
  bulkResolve: tenantProcedure
    .input(
      z.object({
        ticketIds: z.array(z.string()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ticketService = getTicketService(ctx);
      const { ticketIds } = input;

      let successCount = 0;
      const surveyIds: string[] = [];
      for (const ticketId of ticketIds) {
        try {
          const survey = await setStatusForBulk(ticketService, ticketId, 'RESOLVED');
          successCount++;
          if (survey) surveyIds.push(ticketId);
        } catch {
          // Continue with other tickets
        }
      }

      queueSurveysForBulk(ctx, ctx.tenant.tenantId, surveyIds);

      return { success: true, updated: successCount };
    }),

  /**
   * Bulk escalate tickets
   */
  bulkEscalate: tenantProcedure
    .input(
      z.object({
        ticketIds: z.array(z.string()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ticketService = getTicketService(ctx);
      const { ticketIds } = input;

      let successCount = 0;
      for (const ticketId of ticketIds) {
        try {
          await ticketService.update(ticketId, { priority: 'CRITICAL' });
          successCount++;
        } catch {
          // Continue with other tickets
        }
      }

      return { success: true, updated: successCount };
    }),

  /**
   * Bulk close tickets
   */
  bulkClose: tenantProcedure
    .input(
      z.object({
        ticketIds: z.array(z.string()),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const ticketService = getTicketService(ctx);
      const { ticketIds } = input;

      let successCount = 0;
      const surveyIds: string[] = [];
      for (const ticketId of ticketIds) {
        try {
          const survey = await setStatusForBulk(ticketService, ticketId, 'CLOSED');
          successCount++;
          if (survey) surveyIds.push(ticketId);
        } catch {
          // Continue with other tickets
        }
      }

      queueSurveysForBulk(ctx, ctx.tenant.tenantId, surveyIds);

      return { success: true, updated: successCount };
    }),

  /**
   * Team assignees for assignment actions
   */
  assignees: tenantProcedure.query(async ({ ctx }) => {
    assertTenantContext(ctx);
    const tenantId = ctx.tenant.tenantId;

    const users = await ctx.prismaWithTenant.user.findMany({
      where: tenantUserWhere(tenantId),
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        avatarUrl: true,
      },
      orderBy: [{ name: 'asc' }, { email: 'asc' }],
    });

    return users.map((user) => ({
      id: user.id,
      name: (user.name || user.email).trim(),
      title: getAssigneeTitle(user.role),
      avatar: user.avatarUrl ?? null,
    }));
  }),

  /**
   * Get filter options with counts
   *
   * Returns available filter values with count of matching records.
   * Used for dynamic filters that hide options with 0 matches.
   */
  filterOptions: tenantProcedure
    .input(
      z
        .object({
          search: z.string().optional(),
          status: z.string().optional(),
          priority: z.string().optional(),
          slaStatus: z.string().optional(),
          assigneeId: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      assertTenantContext(ctx);
      const tenantId = ctx.tenant.tenantId;

      // Build base where clause with current filters
      const baseWhere: Record<string, unknown> = { tenantId };

      if (input?.status) {
        baseWhere.status = input.status;
      }

      if (input?.priority) {
        baseWhere.priority = input.priority;
      }

      if (input?.slaStatus) {
        baseWhere.slaStatus = input.slaStatus;
      }

      if (input?.assigneeId) {
        baseWhere.assignedToId = input.assigneeId;
      }

      // Get counts for each filter option
      const [statusCounts, priorityCounts, slaCounts] = await Promise.all([
        ctx.prismaWithTenant.ticket.groupBy({
          by: ['status'],
          where: baseWhere,
          _count: true,
        }),
        ctx.prismaWithTenant.ticket.groupBy({
          by: ['priority'],
          where: baseWhere,
          _count: true,
        }),
        ctx.prismaWithTenant.ticket.groupBy({
          by: ['slaStatus'],
          where: baseWhere,
          _count: true,
        }),
      ]);

      return {
        statuses: statusCounts.map((s) => ({
          value: s.status,
          label: s.status,
          count: s._count,
        })),
        priorities: priorityCounts.map((p) => ({
          value: p.priority,
          label: p.priority,
          count: p._count,
        })),
        slaStatuses: slaCounts.map((s) => ({
          value: s.slaStatus,
          label: s.slaStatus,
          count: s._count,
        })),
      };
    }),

  /**
   * Add attachment to a ticket (PG-047)
   */
  addAttachment: tenantProcedure.input(addAttachmentSchema).mutation(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;

    // Verify ticket exists and belongs to tenant
    const ticket = await ctx.prismaWithTenant.ticket.findFirst({
      where: { id: input.ticketId, tenantId },
      select: { id: true },
    });

    if (!ticket) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Ticket not found',
      });
    }

    // Determine file type enum from MIME type
    const fileTypeMap: Record<string, string> = {
      'image/jpeg': 'IMAGE',
      'image/png': 'IMAGE',
      'image/gif': 'IMAGE',
      'image/webp': 'IMAGE',
      'application/pdf': 'PDF',
      'application/msword': 'DOCUMENT',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCUMENT',
      'text/plain': 'DOCUMENT',
      'text/csv': 'SPREADSHEET',
      'application/zip': 'ARCHIVE',
    };
    const dbFileType = fileTypeMap[input.fileType] ?? 'OTHER';

    const attachment = await ctx.prismaWithTenant.ticketAttachment.create({
      data: {
        name: input.name,
        size: input.size,
        sizeBytes: input.sizeBytes,
        fileType: dbFileType as never,
        url: `data:${input.fileType};base64,${input.content.slice(0, 100)}...`,
        ticketId: input.ticketId,
        uploadedById: ctx.user?.userId ?? null,
        tenantId,
      },
    });

    return { id: attachment.id, name: attachment.name, size: attachment.size };
  }),
});
