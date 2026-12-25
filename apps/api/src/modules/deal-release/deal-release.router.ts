/**
 * Deal release record (LAOS WP-W1-05; SAL-10.01.01.*, LEG-01.02.02.*).
 *
 * `get` is how sales and finance read the contract record. Writing it is an allow-list:
 * `platformAdminTenantProcedure` only (verified email on PLATFORM_ADMIN_EMAILS, closed when unset).
 * Tenant ADMIN is not enough, because every self-serve sign-up is the ADMIN of its own tenant.
 * Nothing here signs or countersigns anything: the dates record what already happened.
 *
 * A write on a won deal enqueues `opportunity.release_requested`, and the events-worker runs the
 * release gate again.
 */
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { dealReleaseState, evaluateDealRelease } from '@intelliflow/domain';
import type { Prisma, PrismaClient } from '@intelliflow/db';
import {
  dealReleaseOpportunitySchema,
  dealReleaseRecordSchema,
  dealReleaseStartUnpaidSchema,
  dealReleaseWithdrawStartUnpaidSchema,
} from '@intelliflow/validators';
import { createTRPCRouter, platformAdminTenantProcedure, tenantProcedure } from '../../trpc';

/** Must match DOMAIN_EVENT_TYPES.DEAL_RELEASE_REQUESTED in the events-worker. */
export const DEAL_RELEASE_REQUESTED_EVENT = 'opportunity.release_requested';

async function requireDeal(
  prisma: Pick<PrismaClient, 'opportunity'>,
  opportunityId: string,
  tenantId: string
) {
  const deal = await prisma.opportunity.findFirst({
    where: { id: opportunityId, tenantId },
    select: { id: true, stage: true },
  });
  if (!deal) throw new TRPCError({ code: 'NOT_FOUND', message: 'Deal not found' });
  return deal;
}

const alreadyApproved = () =>
  new TRPCError({ code: 'CONFLICT', message: 'This deal already has a start-unpaid approval' });

/** Note the change on the deal and, once won, ask the worker to run the gate again. */
async function afterWrite(
  tx: Prisma.TransactionClient,
  ctx: { opportunityId: string; tenantId: string; userId: string; won: boolean; note: string }
): Promise<void> {
  const { opportunityId, tenantId, userId, won, note } = ctx;
  await tx.activityEvent.create({
    data: {
      type: 'SYSTEM',
      title: 'Release record updated',
      description: note,
      opportunityId,
      userId,
      tenantId,
    },
  });
  if (!won) return;
  await tx.domainEvent.create({
    data: {
      eventType: DEAL_RELEASE_REQUESTED_EVENT,
      aggregateType: 'Opportunity',
      aggregateId: opportunityId,
      payload: { opportunityId, tenantId },
      metadata: {
        tenantId,
        userId,
        correlationId: randomUUID(),
        timestamp: new Date().toISOString(),
        version: '1.0',
      },
      tenantId,
    },
  });
}

export const dealReleaseRouter = createTRPCRouter({
  get: tenantProcedure.input(dealReleaseOpportunitySchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;
    const prisma = ctx.prismaWithTenant;
    await requireDeal(prisma, input.opportunityId, tenantId);
    const record = await prisma.dealRelease.findFirst({
      where: { opportunityId: input.opportunityId, tenantId },
    });
    const deposit = await prisma.setupInstalment.findFirst({
      where: { opportunityId: input.opportunityId, tenantId, n: 1 },
      select: { amountCents: true },
    });
    const expected = deposit?.amountCents ?? null;
    const decision = evaluateDealRelease(record, expected);
    return { record, state: dealReleaseState(record, expected), ...decision };
  }),

  record: platformAdminTenantProcedure
    .input(dealReleaseRecordSchema)
    .mutation(async ({ ctx, input }) => {
      const { opportunityId, promises, ...facts } = input;
      const { tenantId, userId } = ctx.user;
      const recorded = Object.keys(input).filter((k) => k !== 'opportunityId');
      const deal = await requireDeal(ctx.prismaWithTenant, opportunityId, tenantId);
      await ctx.prismaWithTenant.$transaction(async (tx) => {
        await tx.dealRelease.upsert({
          where: { opportunityId },
          create: { ...facts, opportunityId, tenantId, updatedById: userId },
          update: { ...facts, updatedById: userId },
        });
        // Merged after the upsert: it holds the row lock until commit, so a concurrent
        // request reads these promises before it adds its own.
        if (promises) {
          const existing = await tx.dealRelease.findFirst({
            where: { opportunityId, tenantId },
            select: { promises: true },
          });
          await tx.dealRelease.updateMany({
            where: { opportunityId, tenantId },
            data: {
              promises: { ...(existing?.promises as Prisma.JsonObject | null), ...promises },
            },
          });
        }
        await afterWrite(tx, {
          opportunityId,
          tenantId,
          userId,
          won: deal.stage === 'CLOSED_WON',
          note: facts.acceptanceQuestion
            ? `Owner question on the acceptance: ${facts.acceptanceQuestion}`
            : `Recorded: ${recorded.join(', ')}`,
        });
      });
      return { recorded };
    }),

  approveStartUnpaid: platformAdminTenantProcedure
    .input(dealReleaseStartUnpaidSchema)
    .mutation(async ({ ctx, input }) => {
      const { opportunityId, approvalId } = input;
      const { tenantId, userId } = ctx.user;
      const deal = await requireDeal(ctx.prismaWithTenant, opportunityId, tenantId);
      await ctx.prismaWithTenant.$transaction(async (tx) => {
        const existing = await tx.dealRelease.findFirst({
          where: { opportunityId, tenantId },
          select: { startUnpaidApprovalId: true },
        });
        if (existing?.startUnpaidApprovalId && existing.startUnpaidApprovalId !== approvalId) {
          throw alreadyApproved();
        }
        if (existing?.startUnpaidApprovalId === approvalId) return;
        const approval = {
          startUnpaidApprovalId: approvalId,
          startUnpaidApprovedById: userId,
          startUnpaidApprovedAt: new Date(),
          updatedById: userId,
        };
        // Two requests can both read "no approval", so the write repeats the condition: the loser
        // matches no row, or hits the one-record-per-deal constraint on create.
        if (existing) {
          const { count } = await tx.dealRelease.updateMany({
            where: { opportunityId, tenantId, startUnpaidApprovalId: null },
            data: approval,
          });
          if (count !== 1) throw alreadyApproved();
        } else {
          await tx.dealRelease.create({ data: { ...approval, opportunityId, tenantId } });
        }
        await afterWrite(tx, {
          opportunityId,
          tenantId,
          userId,
          won: deal.stage === 'CLOSED_WON',
          note: `Owner start-unpaid approval ${approvalId}`,
        });
      });
      return { approvalId };
    }),

  /**
   * Take a start-unpaid approval back, while nothing has been released on it. The worker sets
   * `releaseBasis` before it opens the portal, so of the two only the first one wins. The note on
   * the deal keeps who approved and who withdrew.
   */
  withdrawStartUnpaid: platformAdminTenantProcedure
    .input(dealReleaseWithdrawStartUnpaidSchema)
    .mutation(async ({ ctx, input }) => {
      const { opportunityId, approvalId, reason } = input;
      const { tenantId, userId } = ctx.user;
      const deal = await requireDeal(ctx.prismaWithTenant, opportunityId, tenantId);
      await ctx.prismaWithTenant.$transaction(async (tx) => {
        const existing = await tx.dealRelease.findFirst({
          where: { opportunityId, tenantId },
          select: {
            startUnpaidApprovalId: true,
            startUnpaidApprovedById: true,
            startUnpaidApprovedAt: true,
          },
        });
        if (existing?.startUnpaidApprovalId !== approvalId) {
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'This deal does not have that start-unpaid approval',
          });
        }
        const { count } = await tx.dealRelease.updateMany({
          where: {
            opportunityId,
            tenantId,
            startUnpaidApprovalId: approvalId,
            releasedAt: null,
            releaseBasis: null,
          },
          data: {
            startUnpaidApprovalId: null,
            startUnpaidApprovedById: null,
            startUnpaidApprovedAt: null,
            updatedById: userId,
          },
        });
        if (count !== 1) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'The release on this approval has started, so it cannot be withdrawn',
          });
        }
        const by = existing.startUnpaidApprovedById ?? 'unknown';
        const at = existing.startUnpaidApprovedAt?.toISOString() ?? 'unknown';
        await afterWrite(tx, {
          opportunityId,
          tenantId,
          userId,
          won: deal.stage === 'CLOSED_WON',
          note: `Start-unpaid approval ${approvalId} withdrawn (approved by ${by} at ${at}). Reason: ${reason}`,
        });
      });
      return { approvalId };
    }),
});
