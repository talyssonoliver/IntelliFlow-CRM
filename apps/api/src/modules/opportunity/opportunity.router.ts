/**
 * Opportunity Router
 *
 * Provides type-safe tRPC endpoints for opportunity/deal management:
 * - CRUD operations (create, read, update, delete)
 * - List with filtering and pagination
 * - Stage progression and pipeline analytics
 *
 * Following hexagonal architecture - uses OpportunityService for business logic.
 */

import { z } from 'zod';
import { recordIdSchema } from '@intelliflow/validators/record-id';
import { TRPCError } from '@trpc/server';
import { createTRPCRouter, tenantProcedure } from '../../trpc';
import {
  createOpportunitySchema,
  updateOpportunitySchema,
  opportunityQuerySchema,
  idSchema,
  moveStageSchema,
  opportunityHistoryQuerySchema,
  opportunityProductsQuerySchema,
  opportunityPipelineQuerySchema,
  DEFAULT_STAGE_NAMES,
  DEFAULT_STAGE_COLORS,
  DEFAULT_STAGE_PROBABILITIES,
  reassignDealSchema,
  bulkReassignDealsSchema,
  bulkUpdateStageSchema,
  bulkDeleteDealsSchema,
} from '@intelliflow/validators/opportunity';
import { executeMoveStage } from './move-stage';
import { dealActionProcedures } from './deal-actions';
import { readableDealWhere } from './deal-read-access';
import { queueSurveyForWonDeal, type SurveyDb } from '../feedback/survey-service';
import {
  performDealReassign,
  emitDealReassignSideEffects,
  logDealReassignPermissionDenied,
} from './deal-reassign';
import { OPPORTUNITY_STAGES } from '@intelliflow/domain';
import { Decimal } from '@intelliflow/db';
import { mapOpportunityToResponse } from '../../shared/mappers';
import { type Context } from '../../context';
import { getTenantContext, createTenantWhereClause } from '../../security/tenant-context';
import { createNotification } from '../notifications/notifications.router';
import { getAuditLogger } from '../../security/audit-logger';
import { RBACService } from '../../security/rbac';
import type { RoleName } from '../../security/types';
import { recordForecastAdjustmentSchema } from '@intelliflow/validators';
import { forecastPeriodKey } from '@intelliflow/domain';
import {
  loadPeriodForecasts,
  loadTrackedAccuracy,
  resolveAdjustablePeriod,
} from './forecast-tracking';
import { recordStageMove } from './stage-move-record';
import {
  loadDealAutomation,
  capitalizeDealName,
  normalizeDealValue,
  assertCanCreateDealOrMerge,
  assertCanDeleteDeal,
  notifyDealDuplicate,
  notifyDealStageChange,
  notifyHighValueStageMove,
  type DealAutomationFlags,
  type DealNotifier,
} from './deal-automation';

/**
 * Helper to coerce a nullable value to number, falling back to a default.
 */
function coerceValue(
  raw: number | string | bigint | null | undefined,
  fallback: number | string | bigint | null | undefined
): number | undefined {
  if (typeof raw === 'number') return raw;
  if (raw != null) return Number(raw);
  if (fallback == null) return undefined;
  return Number(fallback);
}

/** Call-site handler for fire-and-forget deal notifications: log, never break the mutation. */
function logDealNotifyFailure(err: unknown): void {
  console.error('[opportunity.router] deal notify failed:', err);
}

/**
 * Fire-and-forget deal notifications after an update. Extracted to reduce
 * cognitive complexity of the update procedure.
 */
function triggerUpdateNotifications(
  ctx: Context,
  tenantId: string,
  actorId: string,
  id: string,
  automation: DealAutomationFlags,
  before: { stage: string; ownerId: string; value: unknown },
  newStage: string,
  finalValue: number
): void {
  const notifier = buildDealNotifier(ctx, tenantId);
  const { ownerId } = before;
  if (automation.notifyOnStageChange && before.stage !== newStage) {
    notifyDealStageChange(
      notifier,
      { opportunityId: id, ownerId, fromStage: before.stage, toStage: newStage, actorId },
      automation
    ).catch(logDealNotifyFailure);
  }
  if (automation.notifyOnHighValueStageMove && before.stage !== newStage) {
    if (finalValue >= automation.highValueThreshold) {
      notifyHighValueStageMove(
        notifier,
        {
          opportunityId: id,
          ownerId,
          fromStage: before.stage,
          toStage: newStage,
          value: finalValue,
          threshold: automation.highValueThreshold,
          actorId,
          toUserIds: [ownerId],
        },
        automation
      ).catch(logDealNotifyFailure);
    }
  }
}

/**
 * Build a fire-and-forget DealNotifier backed by createNotification. Used by
 * the category-1 deal-automation toggles in create/update so the helpers can
 * stay decoupled from the notification-orchestrator surface.
 */
function buildDealNotifier(ctx: Context, tenantId: string): DealNotifier {
  const titleFor = (type: string) => {
    if (type === 'deal_reassigned') return 'Deal reassigned';
    if (type === 'deal_stage_changed') return 'Deal stage changed';
    if (type === 'deal_high_value_moved') return 'High-value deal moved';
    return 'Duplicate deal suspected';
  };
  return {
    async send({ type, toUserIds, payload }) {
      const opportunityId = String(payload.opportunityId ?? '');
      const tasks = toUserIds.map((userId) =>
        createNotification(
          ctx.prismaWithTenant as unknown as Context['prisma'],
          {
            userId,
            tenantId,
            type,
            title: titleFor(type),
            body: `See deal ${opportunityId}`,
            priority: type === 'deal_high_value_moved' ? 'high' : 'normal',
            entityType: 'opportunity',
            entityId: opportunityId,
            actionUrl: `/deals/${opportunityId}`,
            metadata: payload,
          },
          ctx.services?.notificationOrchestrator
        ).catch((err) => console.error('[opportunity.router] deal notify failed:', err))
      );
      await Promise.all(tasks);
    },
  };
}

/**
 * Helper to get opportunity service from context
 */
function getOpportunityService(ctx: Context) {
  if (!ctx.services?.opportunity) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Opportunity service not available',
    });
  }
  return ctx.services.opportunity;
}

// ── Error-mapping helpers (reduce cognitive complexity in procedures) ──

function throwOpportunityCreateError(error: { code: string; message: string }): never {
  // IFC-282 B-09: only a genuine NOT_FOUND_ERROR is a 404. VALIDATION_ERROR
  // (createOpportunity returns it for a bad account/contact FK) + domain errors
  // are client-input problems → BAD_REQUEST, not NOT_FOUND.
  if (error.code === 'NOT_FOUND_ERROR') {
    throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
  }
  throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
}

function throwOpportunityUpdateError(error: { code: string; message: string }): never {
  const codeMap: Record<string, 'NOT_FOUND' | 'BAD_REQUEST' | 'INTERNAL_SERVER_ERROR'> = {
    NOT_FOUND_ERROR: 'NOT_FOUND',
    VALIDATION_ERROR: 'BAD_REQUEST',
    // IFC-282 B-04: a domain name-validation failure is client input → 400, not 500
    // (defence-in-depth; the Zod min(1) schema screens the empty-name API path).
    INVALID_OPPORTUNITY_NAME: 'BAD_REQUEST',
  };
  throw new TRPCError({
    code: codeMap[error.code] ?? 'INTERNAL_SERVER_ERROR',
    message: error.message,
  });
}

function throwOpportunityDeleteError(error: { code: string; message: string }): never {
  if (error.code === 'NOT_FOUND_ERROR') {
    throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
  }
  if (error.code === 'VALIDATION_ERROR') {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: error.message });
  }
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.message });
}

function throwMoveStageError(error: { code: string; message: string }): never {
  if (error.code === 'NOT_FOUND_ERROR') {
    throw new TRPCError({ code: 'NOT_FOUND', message: error.message });
  }
  throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
}

// ── Deal forecast helpers (extracted for cognitive complexity reduction) ──

type RiskFactor = {
  id: string;
  factor: string;
  severity: 'high' | 'medium' | 'low';
  description: string;
  impact: string;
};
type Recommendation = {
  id: string;
  action: string;
  title: string;
  description: string;
  priority: 'high' | 'medium' | 'low';
};

function deriveDealRiskFactors(
  opportunity: {
    probability: number;
    stage: string;
    expectedCloseDate: Date | null;
    contact: unknown;
  },
  stageDefault: number,
  daysSinceActivity: number,
  lastActivity: { timestamp: Date } | null
): RiskFactor[] {
  const factors: RiskFactor[] = [];

  if (opportunity.probability < stageDefault) {
    const gap = stageDefault - opportunity.probability;
    factors.push({
      id: 'rf-prob-below-default',
      factor: 'Probability below stage default',
      severity: gap >= 20 ? 'high' : 'medium',
      description: `Current ${opportunity.probability}% vs ${stageDefault}% ${opportunity.stage} default`,
      impact: `${gap} points below expected`,
    });
  }
  if (!opportunity.expectedCloseDate) {
    factors.push({
      id: 'rf-no-close-date',
      factor: 'No expected close date',
      severity: 'high',
      description: 'Expected close date has not been set',
      impact: 'Cannot forecast timeline or measure slippage',
    });
  }
  if (daysSinceActivity > 14) {
    factors.push({
      id: 'rf-activity-gap',
      factor: 'Activity gap',
      severity: daysSinceActivity > 30 ? 'high' : 'medium',
      description: lastActivity
        ? `Last activity was ${daysSinceActivity} days ago`
        : 'No activity recorded',
      impact: 'No recent engagement',
    });
  }
  if (!opportunity.contact) {
    factors.push({
      id: 'rf-no-contact',
      factor: 'No contact associated',
      severity: 'medium',
      description: 'No primary contact linked to this opportunity',
      impact: 'Missing decision-maker relationship',
    });
  }
  if (opportunity.expectedCloseDate && new Date(opportunity.expectedCloseDate) < new Date()) {
    const daysOverdue = Math.floor(
      (Date.now() - new Date(opportunity.expectedCloseDate).getTime()) / (1000 * 60 * 60 * 24)
    );
    factors.push({
      id: 'rf-close-date-slippage',
      factor: 'Close date has passed',
      severity: daysOverdue > 30 ? 'high' : 'medium',
      description: `Expected close was ${daysOverdue} days ago`,
      impact: 'Deal may be stalled or lost',
    });
  }

  return factors;
}

function deriveDealRecommendations(
  opportunity: {
    probability: number;
    stage: string;
    expectedCloseDate: Date | null;
    contact: unknown;
  },
  stageDefault: number,
  daysSinceActivity: number
): Recommendation[] {
  const recs: Recommendation[] = [];

  if (daysSinceActivity > 7) {
    recs.push({
      id: 'rec-followup',
      action: 'SCHEDULE_CALL',
      title: 'Schedule follow-up call',
      description: 'Schedule follow-up call to qualify deal status',
      priority: daysSinceActivity > 14 ? 'high' : 'medium',
    });
  }
  if (!opportunity.contact) {
    recs.push({
      id: 'rec-add-contact',
      action: 'ADD_CONTACT',
      title: 'Add primary contact',
      description: 'Link a decision-maker contact to improve deal tracking',
      priority: 'high',
    });
  }
  if (opportunity.probability < stageDefault && opportunity.probability > 0) {
    recs.push({
      id: 'rec-update-prob',
      action: 'UPDATE_PROBABILITY',
      title: 'Review deal probability',
      description: `Current ${opportunity.probability}% is below ${opportunity.stage} default of ${stageDefault}%`,
      priority: 'medium',
    });
  }
  if (!opportunity.expectedCloseDate) {
    recs.push({
      id: 'rec-set-close-date',
      action: 'SET_CLOSE_DATE',
      title: 'Set expected close date',
      description: 'Add a close date to enable timeline tracking and forecasting',
      priority: 'high',
    });
  }

  return recs;
}

function deriveProbabilityHistory(
  activities: { type: string; stageTo: string | null; timestamp: Date }[],
  stageDefaults: Record<string, number>
): { date: string; probability: number; event?: string }[] {
  const history: { date: string; probability: number; event?: string }[] = [];
  for (const activity of activities) {
    if (activity.type === 'STAGE_CHANGE' && activity.stageTo) {
      const toStage = activity.stageTo;
      history.push({
        date: new Date(activity.timestamp).toISOString().split('T')[0],
        probability: stageDefaults[toStage] ?? 50,
        event: `Stage → ${toStage.replaceAll('_', ' ').replaceAll(/\b\w/g, (c) => c.toUpperCase())}`,
      });
    }
  }
  return history;
}

function computeConfidenceScore(
  activityCount: number,
  opportunity: { probability: number; contact: unknown; expectedCloseDate: Date | null },
  stageDefault: number
): number {
  let score = 0;
  let activityBonus: number;
  if (activityCount >= 5) {
    activityBonus = 0.25;
  } else if (activityCount >= 2) {
    activityBonus = 0.15;
  } else if (activityCount >= 1) {
    activityBonus = 0.1;
  } else {
    activityBonus = 0;
  }
  score += activityBonus;
  score += opportunity.probability === stageDefault ? 0.1 : 0.25;
  score += opportunity.contact ? 0.25 : 0;
  score += opportunity.expectedCloseDate ? 0.25 : 0;
  return score;
}

function buildRangeFilter(
  min: number | undefined,
  max: number | undefined
): Record<string, number> | undefined {
  if (min === undefined && max === undefined) return undefined;
  const filter: Record<string, number> = {};
  if (min !== undefined) filter.gte = min;
  if (max !== undefined) filter.lte = max;
  return filter;
}

function buildDateRangeFilter(
  from: Date | undefined,
  to: Date | undefined
): Record<string, Date> | undefined {
  if (!from && !to) return undefined;
  const filter: Record<string, Date> = {};
  if (from) filter.gte = from;
  if (to) filter.lte = to;
  return filter;
}

function buildOpportunityWhereClause(input: {
  search?: string;
  stage?: string[];
  ownerId?: string;
  accountId?: string;
  contactId?: string;
  minValue?: number;
  maxValue?: number;
  minProbability?: number;
  maxProbability?: number;
  dateFrom?: Date;
  dateTo?: Date;
  updatedBefore?: Date;
  archived?: 'exclude' | 'only' | 'include';
}): any {
  const where: any = { deletedAt: null };

  // PG-074: archived deals stay out of the list unless asked for.
  if (input.archived === 'only') where.archivedAt = { not: null };
  else if (input.archived !== 'include') where.archivedAt = null;

  if (input.search) {
    where.OR = [
      { name: { contains: input.search, mode: 'insensitive' } },
      { description: { contains: input.search, mode: 'insensitive' } },
    ];
  }
  if (input.stage && input.stage.length > 0) where.stage = { in: input.stage };
  if (input.ownerId) where.ownerId = input.ownerId;
  if (input.accountId) where.accountId = input.accountId;
  if (input.contactId) where.contactId = input.contactId;

  const valueFilter = buildRangeFilter(input.minValue, input.maxValue);
  if (valueFilter) where.value = valueFilter;

  const probFilter = buildRangeFilter(input.minProbability, input.maxProbability);
  if (probFilter) where.probability = probFilter;

  const dateFilter = buildDateRangeFilter(input.dateFrom, input.dateTo);
  if (dateFilter) where.expectedCloseDate = dateFilter;

  if (input.updatedBefore) where.updatedAt = { lt: input.updatedBefore };

  return where;
}

function resolveStageNotification(targetStage: string): {
  type: 'deal_won' | 'deal_lost' | 'deal_stage_changed';
  title: string;
  priority: 'high' | 'normal';
} {
  if (targetStage === 'CLOSED_WON')
    return { type: 'deal_won', title: 'Deal won!', priority: 'high' };
  if (targetStage === 'CLOSED_LOST')
    return { type: 'deal_lost', title: 'Deal lost', priority: 'normal' };
  return { type: 'deal_stage_changed', title: `Deal moved to ${targetStage}`, priority: 'normal' };
}

function getRiskLevel(probability: number, value: number): 'low' | 'medium' | 'high' {
  if (probability >= 60) return 'low';
  if (probability >= 40 || value > 100000) return 'medium';
  return 'high';
}

function buildStageBreakdown(
  activeOpportunities: { stage: string; value: unknown; probability: number }[]
): Record<string, { count: number; totalValue: number; weightedValue: number }> {
  const breakdown: Record<string, { count: number; totalValue: number; weightedValue: number }> =
    {};
  for (const opp of activeOpportunities) {
    if (!breakdown[opp.stage]) {
      breakdown[opp.stage] = { count: 0, totalValue: 0, weightedValue: 0 };
    }
    breakdown[opp.stage].count += 1;
    breakdown[opp.stage].totalValue += Number(opp.value);
    breakdown[opp.stage].weightedValue += Number(opp.value) * (opp.probability / 100);
  }
  return breakdown;
}

function buildMonthlyRevenue(
  wonDeals: { closedAt: Date | null; value: unknown }[]
): Record<string, { actual: number; deals: number }> {
  const monthlyRevenue: Record<string, { actual: number; deals: number }> = {};
  for (const deal of wonDeals) {
    const month = new Date(deal.closedAt!).toLocaleString('en-GB', {
      month: 'short',
      timeZone: 'UTC',
    });
    if (!monthlyRevenue[month]) {
      monthlyRevenue[month] = { actual: 0, deals: 0 };
    }
    monthlyRevenue[month].actual += Number(deal.value);
    monthlyRevenue[month].deals += 1;
  }
  return monthlyRevenue;
}

// ── Forecast calculation helpers ──

type WonDeal = { value: unknown; closedAt: Date | null; createdAt: Date };

function computeWeightedValue(opps: { value: unknown; probability: number }[]): number {
  return opps.reduce((sum, opp) => {
    const value = Number(opp.value) || 0;
    const probability = (opp.probability ?? 0) / 100;
    return sum + value * probability;
  }, 0);
}

function computeTotalPipelineValue(opps: { value: unknown }[]): number {
  return opps.reduce((sum, opp) => sum + (Number(opp.value) || 0), 0);
}

function computeWinMetrics(
  closedDeals: { stage: string; value: unknown; closedAt: Date | null; createdAt: Date }[]
): { wonDeals: WonDeal[]; lostDeals: WonDeal[]; winRate: number } {
  const wonDeals = closedDeals.filter((d) => d.stage === 'CLOSED_WON');
  const lostDeals = closedDeals.filter((d) => d.stage === 'CLOSED_LOST');
  const totalClosed = wonDeals.length + lostDeals.length;
  const winRate = totalClosed > 0 ? Math.round((wonDeals.length / totalClosed) * 100) : 0;
  return { wonDeals, lostDeals, winRate };
}

function computeAvgDealSize(wonDeals: WonDeal[]): number {
  if (wonDeals.length === 0) return 0;
  return wonDeals.reduce((sum, d) => sum + Number(d.value), 0) / wonDeals.length;
}

function computeAvgSalesCycle(wonDeals: WonDeal[]): number {
  if (wonDeals.length === 0) return 0;
  const totalDays = wonDeals.reduce((sum, d) => {
    const created = new Date(d.createdAt);
    const closed = new Date(d.closedAt!);
    return sum + (closed.getTime() - created.getTime()) / (1000 * 60 * 60 * 24);
  }, 0);
  return Math.round(totalDays / wonDeals.length);
}

function buildOwnerAvatar(name: string | null | undefined): string {
  if (!name) return 'NA';
  return (
    name
      .split(' ')
      .map((n: string) => n[0])
      .join('')
      .toUpperCase() || 'NA'
  );
}

/**
 * Win rate per calendar month for the last six months, oldest first, ending with this month (UTC).
 * A month with no closed deals has `rate: null`: it was filled with the overall win rate before,
 * which drew history that never happened, and the month names were fixed to May-Oct (owner 23/11).
 */
export function buildWinRateTrend(
  closedDeals: { closedAt: Date | null; stage: string }[],
  now: Date = new Date()
): { month: string; rate: number | null; closed: number }[] {
  const trend: { month: string; rate: number | null; closed: number }[] = [];
  for (let back = 5; back >= 0; back--) {
    const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - back, 1));
    const year = start.getUTCFullYear();
    const month = start.getUTCMonth();
    const monthDeals = closedDeals.filter(
      (d) =>
        d.closedAt && d.closedAt.getUTCFullYear() === year && d.closedAt.getUTCMonth() === month
    );
    const won = monthDeals.filter((d) => d.stage === 'CLOSED_WON').length;
    trend.push({
      month: start.toLocaleString('en-GB', { month: 'short', timeZone: 'UTC' }),
      rate: monthDeals.length > 0 ? Math.round((won / monthDeals.length) * 100) : null,
      closed: monthDeals.length,
    });
  }
  return trend;
}

/** dealForecast input: the opportunity's record id (a cuid). */
const dealForecastInputSchema = z.object({ id: recordIdSchema });

/**
 * MVP-012: queues the NPS survey for deals that just moved into CLOSED_WON, whichever mutation
 * moved them (moveStage, update, bulkUpdateStage). One deal at a time in the background, so two
 * deals of one contact cannot both pass the 30-day throttle, and it never delays or fails the call.
 */
function queueSurveysForWonDeals(ctx: Context, tenantId: string, ids: string[]): void {
  if (ids.length === 0) return;
  (async () => {
    for (const id of ids) {
      await queueSurveyForWonDeal(
        ctx.prismaWithTenant as unknown as SurveyDb,
        ctx.adapters?.notificationService,
        tenantId,
        id
      );
    }
  })().catch((err) => console.error('[opportunity.router] Survey queue failed:', err));
}

export const opportunityRouter = createTRPCRouter({
  // PG-074: clone, archive, unarchive, addProduct, listFiles, attachFile.
  ...dealActionProcedures,

  /**
   * Create a new opportunity
   */
  create: tenantProcedure.input(createOpportunitySchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const opportunityService = getOpportunityService(ctx);

    // PG-184: Category-1 automation toggles — load once per mutation.
    const automation = await loadDealAutomation({
      tenant: typedCtx.tenant,
      user: ctx.user ? { role: ctx.user.role } : undefined,
      prismaWithTenant: ctx.prismaWithTenant,
    });

    const normalizedName = capitalizeDealName(input.name, automation) ?? input.name;
    const normalizedValueRaw = normalizeDealValue(input.value?.amount, automation);
    const normalizedValue = coerceValue(normalizedValueRaw, input.value?.amount);

    // PG-184: autoMergeOnExactNameAccount — short-circuit to existing deal when enabled.
    const mergeDecision = await assertCanCreateDealOrMerge(
      {
        tenant: typedCtx.tenant,
        user: ctx.user ? { role: ctx.user.role } : undefined,
        prismaWithTenant: ctx.prismaWithTenant,
      },
      { name: normalizedName, accountId: input.accountId, value: normalizedValue },
      automation
    );
    if (mergeDecision.action === 'MERGE' && mergeDecision.duplicateId) {
      const existing = await ctx.prismaWithTenant.opportunity.findFirst({
        where: { id: mergeDecision.duplicateId, tenantId: typedCtx.tenant.tenantId },
      });
      if (existing) {
        // mapOpportunityToResponse reads weightedValue + isClosed/isWon/isLost,
        // so derive them from the Prisma row here. Without these the mapper
        // throws on `.weightedValue.amount`.
        const numericValue = Number(existing.value);
        const isWon = existing.stage === 'CLOSED_WON';
        const isLost = existing.stage === 'CLOSED_LOST';
        return mapOpportunityToResponse({
          id: { value: existing.id },
          name: existing.name,
          stage: existing.stage,
          value: { amount: numericValue, currency: 'GBP' },
          probability: { value: existing.probability },
          weightedValue: { amount: numericValue * (existing.probability / 100), currency: 'GBP' },
          isClosed: isWon || isLost,
          isWon,
          isLost,
          closedAt: existing.closedAt,
          expectedCloseDate: existing.expectedCloseDate,
          accountId: existing.accountId,
          contactId: existing.contactId,
          ownerId: existing.ownerId,
          tenantId: existing.tenantId,
          description: existing.description,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        } as any);
      }
    }

    const result = await opportunityService.createOpportunity({
      ...input,
      name: normalizedName,
      value: input.value,
      ownerId: typedCtx.tenant.userId,
      tenantId: typedCtx.tenant.tenantId,
    });

    if (result.isFailure) {
      throwOpportunityCreateError(result.error);
    }

    // PG-184: Emit deal_duplicate_suspected when enabled and the merge audit
    // saw a match but the user opted not to merge (toggle off path still runs
    // the lookup when notifyOnDuplicate is on).
    if (automation.notifyOnDuplicate) {
      const notifier = buildDealNotifier(ctx, typedCtx.tenant.tenantId);
      const suspect = await ctx.prismaWithTenant.opportunity.findFirst({
        where: {
          tenantId: typedCtx.tenant.tenantId,
          name: normalizedName,
          accountId: input.accountId,
          archivedAt: null,
          deletedAt: null,
          NOT: { id: result.value.id.value },
        },
      });
      if (suspect) {
        notifyDealDuplicate(
          notifier,
          {
            opportunityId: result.value.id.value,
            duplicateOpportunityId: suspect.id,
            ownerId: typedCtx.tenant.userId,
            actorId: typedCtx.tenant.userId,
          },
          automation
        ).catch(logDealNotifyFailure);
      }
    }

    // Fire-and-forget notification
    createNotification(
      ctx.prismaWithTenant,
      {
        userId: typedCtx.tenant.userId,
        tenantId: typedCtx.tenant.tenantId,
        type: 'deal_assigned',
        title: 'New deal created',
        body: `Deal "${result.value.name}" has been created`,
        priority: 'normal',
        entityType: 'opportunity',
        entityId: result.value.id.value,
        entityName: result.value.name,
        actionUrl: `/deals/${result.value.id.value}`,
      },
      ctx.services?.notificationOrchestrator
    ).catch((err) => console.error('[opportunity.router] Notification failed:', err));

    // IFC-281: Fire-and-forget audit logging
    const auditLogger = getAuditLogger(ctx.prisma);
    auditLogger
      .logAction('CREATE', 'opportunity', result.value.id.value, typedCtx.tenant.tenantId, {
        actorId: typedCtx.tenant.userId,
        afterState: {
          name: result.value.name,
          stage: result.value.stage,
          value: result.value.value.amount,
        },
      })
      .catch((err) => console.error('[opportunity.router] Audit log failed:', err));

    return mapOpportunityToResponse(result.value);
  }),

  /**
   * Get a single opportunity by ID — enriched with owner/account/contact relations
   */
  getById: tenantProcedure.input(z.object({ id: idSchema })).query(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const record = await typedCtx.prismaWithTenant.opportunity.findFirst({
      // the one rule for who can open a deal; the deal's files read through it too
      where: readableDealWhere(typedCtx.tenant.tenantId, input.id),
      include: {
        owner: { select: { id: true, name: true, email: true } },
        account: { select: { id: true, name: true, website: true } },
        contact: {
          select: { id: true, firstName: true, lastName: true, title: true, email: true },
        },
      },
    });

    if (!record) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: `Opportunity not found: ${input.id}`,
      });
    }

    const numericValue = Number(record.value);
    return {
      id: record.id,
      name: record.name,
      value: numericValue,
      currency: 'GBP',
      probability: record.probability,
      stage: record.stage,
      expectedCloseDate: record.expectedCloseDate,
      accountId: record.accountId,
      contactId: record.contactId,
      ownerId: record.ownerId,
      tenantId: record.tenantId,
      weightedValue: numericValue * (record.probability / 100),
      isClosed: record.stage === 'CLOSED_WON' || record.stage === 'CLOSED_LOST',
      isWon: record.stage === 'CLOSED_WON',
      isLost: record.stage === 'CLOSED_LOST',
      // IFC-282 B-11: surface closedAt on the detail (Deal-360) response too, not
      // just the mapped list/create responses.
      closedAt: record.closedAt ?? null,
      // PG-074: an archived deal still opens (so it can be unarchived); the page says so.
      archivedAt: record.archivedAt ?? null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      description: record.description,
      owner: record.owner,
      account: record.account,
      contact: record.contact,
    };
  }),

  /**
   * List opportunities with filtering and pagination
   */
  list: tenantProcedure.input(opportunityQuerySchema).query(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const { page = 1, limit = 20, sortBy = 'createdAt', sortOrder = 'desc' } = input;

    const skip = (page - 1) * limit;
    const baseWhere = buildOpportunityWhereClause(input);
    const where = createTenantWhereClause(typedCtx.tenant, baseWhere);

    // Execute queries in parallel
    const [opportunities, total] = await Promise.all([
      typedCtx.prismaWithTenant.opportunity.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: sortOrder },
        include: {
          owner: {
            select: {
              id: true,
              email: true,
              name: true,
            },
          },
          account: {
            select: {
              id: true,
              name: true,
              industry: true,
            },
          },
          contact: {
            select: {
              id: true,
              email: true,
              firstName: true,
              lastName: true,
            },
          },
        },
      }),
      typedCtx.prismaWithTenant.opportunity.count({ where }),
    ]);

    return {
      opportunities,
      total,
      page,
      limit,
      hasMore: skip + opportunities.length < total,
    };
  }),

  /**
   * Dynamic filter options for the deals list/pipeline (IFC-287 F-12).
   *
   * Returns the real tenant owners (with deal counts) so the owner filter is no
   * longer two hardcoded options. Mirrors `account.filterOptions` — tenant-scoped
   * via createTenantWhereClause + prismaWithTenant; soft-deleted deals excluded.
   */
  filterOptions: tenantProcedure
    .input(
      z
        .object({
          search: z.string().optional(),
          ownerId: z.string().optional(),
        })
        .optional()
    )
    .query(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);

      const baseWhere: Record<string, unknown> = { deletedAt: null, archivedAt: null };
      if (input?.search) {
        baseWhere.OR = [
          { name: { contains: input.search, mode: 'insensitive' } },
          { description: { contains: input.search, mode: 'insensitive' } },
        ];
      }
      if (input?.ownerId) {
        baseWhere.ownerId = input.ownerId;
      }

      const where = createTenantWhereClause(typedCtx.tenant, baseWhere);

      const ownerCounts = await typedCtx.prismaWithTenant.opportunity.groupBy({
        by: ['ownerId'],
        where,
        _count: true,
      });

      const ownerIds = (ownerCounts ?? []).map((o) => o.ownerId).filter(Boolean);
      const owners =
        ownerIds.length > 0
          ? await typedCtx.prismaWithTenant.user.findMany({
              where: { id: { in: ownerIds } },
              select: { id: true, name: true, email: true },
            })
          : [];
      const ownerMap = new Map(owners.map((o) => [o.id, o.name || o.email]));

      return {
        owners: (ownerCounts ?? [])
          .filter((o) => o.ownerId)
          .map((o) => ({
            value: o.ownerId,
            label: ownerMap.get(o.ownerId) ?? o.ownerId,
            count: o._count,
          })),
      };
    }),

  /**
   * Update an opportunity
   */
  update: tenantProcedure.input(updateOpportunitySchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const opportunityService = getOpportunityService(ctx);

    const { id, ...data } = input;

    // PG-184: Category-1 automation toggles — snapshot before state for diff.
    const automation = await loadDealAutomation({
      tenant: typedCtx.tenant,
      user: ctx.user ? { role: ctx.user.role } : undefined,
      prismaWithTenant: ctx.prismaWithTenant,
    });
    const before = await ctx.prismaWithTenant.opportunity.findFirst({
      where: { id, tenantId: typedCtx.tenant.tenantId },
    });

    const normalizedName =
      data.name != null ? (capitalizeDealName(data.name, automation) ?? data.name) : data.name;
    const normalizedValueAmountRaw =
      data.value?.amount != null
        ? normalizeDealValue(data.value.amount, automation)
        : data.value?.amount;
    const normalizedValueAmount = coerceValue(normalizedValueAmountRaw, undefined);

    const result = await opportunityService.updateOpportunity(
      id,
      {
        ...data,
        name: normalizedName,
        value: normalizedValueAmount ?? data.value?.amount,
        probability: data.probability?.value,
      },
      typedCtx.tenant.userId,
      typedCtx.tenant.tenantId
    );

    if (result.isFailure) {
      throwOpportunityUpdateError(result.error);
    }

    // PG-184: Category-1 update-path notifications (stage change, high-value
    // stage move). `notifyOnOwnerChange` is explicitly Category-2 — the
    // consumer will land with IFC-311's reassign endpoint, which is the
    // only caller that can actually diff ownerId. Wiring it here against a
    // schema that cannot carry ownerId would be fake-wiring.
    if (before) {
      const newStage = result.value.stage;
      const finalValue =
        normalizedValueAmount ??
        (data.value?.amount != null ? Number(data.value.amount) : Number(before.value));
      triggerUpdateNotifications(
        ctx,
        typedCtx.tenant.tenantId,
        typedCtx.tenant.userId,
        id,
        automation,
        before,
        newStage,
        finalValue
      );
    }

    // MVP-012: an edit that wins the deal queues the survey, as the stage move does.
    if (before && before.stage !== 'CLOSED_WON' && result.value.stage === 'CLOSED_WON') {
      queueSurveysForWonDeals(ctx, typedCtx.tenant.tenantId, [id]);
    }

    // IFC-281: Fire-and-forget audit logging
    const auditLogger = getAuditLogger(ctx.prisma);
    auditLogger
      .logAction('UPDATE', 'opportunity', id, typedCtx.tenant.tenantId, {
        actorId: typedCtx.tenant.userId,
        afterState: { name: result.value.name, stage: result.value.stage },
      })
      .catch((err) => console.error('[opportunity.router] Audit log failed:', err));

    return mapOpportunityToResponse(result.value);
  }),

  /**
   * Delete an opportunity (soft-delete — moves to trash)
   */
  delete: tenantProcedure.input(z.object({ id: idSchema })).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const opportunityService = getOpportunityService(ctx);

    // PG-184: preventDeleteWithOpenTasks guard.
    const automation = await loadDealAutomation({
      tenant: typedCtx.tenant,
      user: ctx.user ? { role: ctx.user.role } : undefined,
      prismaWithTenant: ctx.prismaWithTenant,
    });
    if (automation.preventDeleteWithOpenTasks) {
      const openTasks = await ctx.prismaWithTenant.task.count({
        where: {
          tenantId: typedCtx.tenant.tenantId,
          opportunityId: input.id,
          status: { notIn: ['COMPLETED', 'CANCELLED', 'ARCHIVED'] },
        },
      });
      assertCanDeleteDeal({ openTasks }, automation);
    }

    const result = await opportunityService.deleteOpportunity(input.id, typedCtx.tenant.tenantId);

    if (result.isFailure) {
      throwOpportunityDeleteError(result.error);
    }

    // IFC-281: Fire-and-forget audit logging
    const auditLogger = getAuditLogger(ctx.prisma);
    auditLogger
      .logAction('DELETE', 'opportunity', input.id, typedCtx.tenant.tenantId, {
        actorId: typedCtx.tenant.userId,
      })
      .catch((err) => console.error('[opportunity.router] Audit log failed:', err));

    return { success: true, id: input.id };
  }),

  /**
   * List soft-deleted (trashed) opportunities with search + pagination
   */
  listTrashed: tenantProcedure
    .input(
      z.object({
        search: z.string().optional(),
        sortBy: z.enum(['name', 'value', 'deletedAt', 'stage']).optional().default('deletedAt'),
        sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
        page: z.number().int().positive().optional().default(1),
        limit: z.number().int().positive().max(100).optional().default(15),
      })
    )
    .query(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const { page, limit, sortBy, sortOrder, search } = input;
      const skip = (page - 1) * limit;

      const baseWhere: Record<string, unknown> = { deletedAt: { not: null } };
      if (search) {
        baseWhere.OR = [
          { name: { contains: search, mode: 'insensitive' } },
          { account: { name: { contains: search, mode: 'insensitive' } } },
        ];
      }
      const where = createTenantWhereClause(typedCtx.tenant, baseWhere);

      const [opportunities, total] = await Promise.all([
        typedCtx.prismaWithTenant.opportunity.findMany({
          where,
          skip,
          take: limit,
          orderBy: { [sortBy]: sortOrder },
          include: {
            owner: { select: { id: true, name: true, email: true } },
            account: { select: { id: true, name: true } },
            contact: { select: { id: true, firstName: true, lastName: true } },
          },
        }),
        typedCtx.prismaWithTenant.opportunity.count({ where }),
      ]);

      return {
        opportunities,
        total,
        page,
        limit,
        hasMore: skip + opportunities.length < total,
      };
    }),

  /**
   * Restore a soft-deleted opportunity from trash
   */
  restore: tenantProcedure
    .input(z.object({ id: recordIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const opportunityService = getOpportunityService(ctx);

      const result = await opportunityService.restoreOpportunity(
        input.id,
        typedCtx.tenant.tenantId
      );

      if (result.isFailure) {
        throwOpportunityDeleteError(result.error);
      }

      return { success: true, id: input.id };
    }),

  /**
   * Permanently delete a trashed opportunity (cannot be undone)
   */
  permanentDelete: tenantProcedure
    .input(z.object({ id: recordIdSchema }))
    .mutation(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const opportunityService = getOpportunityService(ctx);

      const result = await opportunityService.permanentDeleteOpportunity(
        input.id,
        typedCtx.tenant.tenantId
      );

      if (result.isFailure) {
        throwOpportunityDeleteError(result.error);
      }

      // IFC-281: Fire-and-forget audit logging
      const auditLogger = getAuditLogger(ctx.prisma);
      auditLogger
        .logAction('DELETE', 'opportunity', input.id, typedCtx.tenant.tenantId, {
          actorId: typedCtx.tenant.userId,
          metadata: { permanent: true },
        })
        .catch((err) => console.error('[opportunity.router] Audit log failed:', err));

      return { success: true, id: input.id };
    }),

  /**
   * Move opportunity to a new pipeline stage
   * Routes to appropriate service method based on target stage:
   * - CLOSED_WON → markAsWon()
   * - CLOSED_LOST → markAsLost(reason)
   * - Others → changeStage()
   */
  moveStage: tenantProcedure.input(moveStageSchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);

    // IFC-281: Capture previous stage BEFORE mutation for audit trail
    const preMutationRecord = await typedCtx.prismaWithTenant.opportunity.findUnique({
      where: { id: input.id },
      select: { stage: true },
    });
    const previousStage = preMutationRecord?.stage ?? undefined;

    const result = await executeMoveStage(
      ctx,
      input,
      typedCtx.tenant.userId,
      typedCtx.tenant.tenantId
    );

    if (result.isFailure) {
      throwMoveStageError(result.error);
    }

    const notif = resolveStageNotification(input.targetStage);
    createNotification(
      ctx.prismaWithTenant,
      {
        userId: typedCtx.tenant.userId,
        tenantId: typedCtx.tenant.tenantId,
        type: notif.type,
        title: notif.title,
        body: `"${result.value.name}" moved to ${input.targetStage}`,
        priority: notif.priority,
        entityType: 'opportunity',
        entityId: result.value.id.value,
        entityName: result.value.name,
        actionUrl: `/deals/${result.value.id.value}`,
      },
      ctx.services?.notificationOrchestrator
    ).catch((err) => console.error('[opportunity.router] Notification failed:', err));

    // IFC-281 audit row plus the deal's activity entry (#31); never fails the move itself.
    await recordStageMove(ctx, result.value, previousStage, input.targetStage, typedCtx.tenant);

    // MVP-012: a won deal queues a satisfaction survey (tenant switch, one per contact per 30 days).
    if (input.targetStage === 'CLOSED_WON' && previousStage !== 'CLOSED_WON') {
      queueSurveysForWonDeals(ctx, typedCtx.tenant.tenantId, [input.id]);
    }

    return mapOpportunityToResponse(result.value);
  }),

  /**
   * Get activity history for an opportunity with cursor pagination
   * Uses composite index [opportunityId, timestamp(sort: Desc)] on ActivityEvent
   */
  getHistory: tenantProcedure.input(opportunityHistoryQuerySchema).query(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const where: any = { opportunityId: input.opportunityId };

    if (input.types && input.types.length > 0) {
      where.type = { in: input.types };
    }
    if (input.cursor) {
      where.timestamp = { lt: new Date(input.cursor) };
    }

    const events = await typedCtx.prismaWithTenant.activityEvent.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: input.limit + 1,
    });

    const hasMore = events.length > input.limit;
    const items = hasMore ? events.slice(0, input.limit) : events;

    return {
      items,
      nextCursor: hasMore ? items.at(-1)!.timestamp.toISOString() : null,
      hasMore,
    };
  }),

  /**
   * Get deal products (line items) for an opportunity
   * DealProduct tenant isolation via parent opportunity FK
   */
  getProducts: tenantProcedure
    .input(opportunityProductsQuerySchema)
    .query(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);

      const products = await typedCtx.prismaWithTenant.dealProduct.findMany({
        where: { opportunityId: input.opportunityId },
        orderBy: { createdAt: 'asc' },
      });

      // Whole cents as BigInt, returned as a 2-decimal string: neither JavaScript numbers nor
      // Decimal addition (rounded to 20 significant digits) keep every cent of a large total.
      const totalCents = products.reduce(
        (sum, p) => sum + BigInt(new Decimal(p.totalPrice).toFixed(2).replace('.', '')),
        0n
      );
      // Format the absolute value: % and / keep the sign on both parts of a negative total.
      const absCents = totalCents < 0n ? -totalCents : totalCents;
      const totalValue = `${totalCents < 0n ? '-' : ''}${absCents / 100n}.${(absCents % 100n)
        .toString()
        .padStart(2, '0')}`;

      return { products, totalValue };
    }),

  /**
   * Get pipeline visualization data
   * Combines stage configuration with opportunity aggregation
   */
  getPipeline: tenantProcedure
    .input(opportunityPipelineQuerySchema)
    .query(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);

      const [stageConfigs, byStage] = await Promise.all([
        typedCtx.prismaWithTenant.pipelineStageConfig.findMany({
          where: { tenantId: typedCtx.tenant.tenantId },
          orderBy: { order: 'asc' },
        }),
        typedCtx.prismaWithTenant.opportunity.groupBy({
          by: ['stage'],
          where: { tenantId: typedCtx.tenant.tenantId, deletedAt: null, archivedAt: null },
          _count: true,
          _sum: { value: true },
          _avg: { probability: true },
        }),
      ]);

      const configMap = new Map(stageConfigs.map((c) => [c.stageKey, c]));

      const stages = OPPORTUNITY_STAGES.filter(
        (stage) => input.includeClosedStages || !['CLOSED_WON', 'CLOSED_LOST'].includes(stage)
      )
        .map((stageKey, index) => {
          const config = configMap.get(stageKey);
          const data = byStage.find((s) => s.stage === stageKey);
          return {
            stageKey,
            displayName: config?.displayName || DEFAULT_STAGE_NAMES[stageKey] || stageKey,
            color: config?.color || DEFAULT_STAGE_COLORS[stageKey] || '#6366f1',
            order: config?.order ?? index,
            count: data?._count ?? 0,
            totalValue: data?._sum?.value?.toString() || '0',
            weightedValue: data
              ? Math.round(
                  (Number(data._sum?.value || 0) * (data._avg?.probability || 0)) / 100
                ).toString()
              : '0',
            probability: config?.probability ?? DEFAULT_STAGE_PROBABILITIES[stageKey] ?? 0,
          };
        })
        .sort((a, b) => a.order - b.order);

      const totalOpportunities = byStage.reduce((sum, s) => sum + s._count, 0);
      const totalPipelineValue = byStage.reduce((sum, s) => sum + Number(s._sum?.value || 0), 0);

      return { stages, totalOpportunities, totalPipelineValue: totalPipelineValue.toString() };
    }),

  /**
   * Get opportunity statistics and pipeline analytics
   */
  stats: tenantProcedure.query(async ({ ctx }) => {
    const typedCtx = getTenantContext(ctx);
    const where = { tenantId: typedCtx.tenant.tenantId, deletedAt: null, archivedAt: null };
    const [total, byStage, totalValue, avgProbability] = await Promise.all([
      typedCtx.prismaWithTenant.opportunity.count({ where }),
      typedCtx.prismaWithTenant.opportunity.groupBy({
        by: ['stage'],
        where,
        _count: true,
        _sum: { value: true },
      }),
      typedCtx.prismaWithTenant.opportunity.aggregate({
        where,
        _sum: { value: true },
      }),
      typedCtx.prismaWithTenant.opportunity.aggregate({
        where,
        _avg: { probability: true },
      }),
    ]);

    return {
      total: total ?? 0,
      byStage: (byStage ?? []).reduce(
        (acc, item) => {
          acc[item.stage] = {
            count: item._count,
            totalValue: item._sum?.value?.toString() || '0',
          };
          return acc;
        },
        {} as Record<string, { count: number; totalValue: string }>
      ),
      totalValue: totalValue?._sum?.value?.toString() || '0',
      averageProbability: avgProbability?._avg?.probability || 0,
    };
  }),

  /**
   * Get pipeline forecast with full analytics
   * Returns: active deals, stage breakdown, win rates, projections
   */
  forecast: tenantProcedure.query(async ({ ctx }) => {
    const typedCtx = getTenantContext(ctx);

    // Get active opportunities (not closed)
    const activeOpportunities = await typedCtx.prismaWithTenant.opportunity.findMany({
      where: {
        stage: {
          notIn: ['CLOSED_WON', 'CLOSED_LOST'],
        },
        deletedAt: null,
        archivedAt: null,
      },
      include: {
        owner: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
        account: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: { value: 'desc' },
    });

    // Get closed deals for win rate calculation (last 6 months)
    // From the first day (UTC) of the oldest month buildWinRateTrend reports, so that month is
    // whole (codex review 26/11: setMonth(-6) could start partway through it).
    const now = new Date();
    const sixMonthsAgo = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 5, 1));

    const closedDeals = await typedCtx.prismaWithTenant.opportunity.findMany({
      where: {
        stage: {
          in: ['CLOSED_WON', 'CLOSED_LOST'],
        },
        closedAt: {
          gte: sixMonthsAgo,
        },
        deletedAt: null,
        archivedAt: null,
      },
      select: {
        id: true,
        value: true,
        stage: true,
        closedAt: true,
        createdAt: true,
      },
    });

    const activeOpps = activeOpportunities ?? [];
    const closed = closedDeals ?? [];

    const weightedValue = computeWeightedValue(activeOpps);
    const totalPipelineValue = computeTotalPipelineValue(activeOpps);
    const stageBreakdown = buildStageBreakdown(activeOpps);

    const { wonDeals, lostDeals, winRate } = computeWinMetrics(closed);
    const avgDealSize = computeAvgDealSize(wonDeals);
    const avgSalesCycle = computeAvgSalesCycle(wonDeals);

    const monthlyRevenue = buildMonthlyRevenue(wonDeals);
    const winRateTrend = buildWinRateTrend(closed);

    // Map opportunities to forecast deals format
    const forecastDeals = activeOpps.map((opp) => ({
      id: opp.id,
      name: opp.name,
      stage: opp.stage as
        | 'PROSPECTING'
        | 'QUALIFICATION'
        | 'NEEDS_ANALYSIS'
        | 'PROPOSAL'
        | 'NEGOTIATION',
      value: Number(opp.value),
      probability: opp.probability,
      expectedCloseDate: opp.expectedCloseDate?.toISOString().split('T')[0] || '',
      owner: {
        name: opp.owner?.name || 'Unassigned',
        avatar: buildOwnerAvatar(opp.owner?.name),
      },
      riskLevel: getRiskLevel(opp.probability, Number(opp.value)),
      accountName: opp.account?.name || null,
    }));

    // PG-079: accuracy of the stored forecasts against what was won; null until a month has closed
    // with snapshots, never a synthetic number.
    const forecastAccuracy = await loadTrackedAccuracy(
      typedCtx.prismaWithTenant,
      typedCtx.tenant.tenantId,
      now
    );
    const periodForecasts = await loadPeriodForecasts(
      typedCtx.prismaWithTenant,
      typedCtx.tenant.tenantId,
      activeOpps.map((opp) => ({
        value: Number(opp.value) || 0,
        probability: opp.probability ?? 0,
        stage: opp.stage,
        expectedCloseDate: opp.expectedCloseDate ?? null,
      })),
      now
    );

    return {
      // Summary metrics
      totalOpportunities: activeOpps.length,
      weightedValue: Math.round(weightedValue).toString(),
      totalPipelineValue: Math.round(totalPipelineValue),

      // Forecast accuracy (tracked; null until a closed month has snapshots)
      forecastAccuracy,

      // This month and next: the system forecast next to the latest manual adjustment
      periodForecasts,

      // Win rate metrics
      winRate,
      avgDealSize: Math.round(avgDealSize),
      avgSalesCycle,
      wonDealsCount: wonDeals.length,
      lostDealsCount: lostDeals.length,

      // Stage breakdown
      stageBreakdown: Object.entries(stageBreakdown).map(([stage, data]) => ({
        stage,
        ...data,
        percentage: Math.round((data.totalValue / totalPipelineValue) * 100) || 0,
      })),

      // Active deals
      deals: forecastDeals,

      // Historical monthly data
      monthlyRevenue: Object.entries(monthlyRevenue).map(([month, data]) => ({
        month,
        actual: data.actual,
        projected: null as number | null,
      })),

      // Win rate trend
      winRateTrend,
    };
  }),

  /**
   * Record a manual adjustment of one month's forecast (PG-079): the value the manager believes
   * and why. Append-only; the latest one standing is shown next to the system forecast and scored
   * as "adjusted" once the month closes. Needs opportunity:manage (managers and admins).
   */
  recordForecastAdjustment: tenantProcedure
    .input(recordForecastAdjustmentSchema)
    .mutation(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const { tenantId, userId, role } = typedCtx.tenant;
      const rbac = new RBACService(ctx.prisma);
      const auditLogger = getAuditLogger(ctx.prisma);

      const allowed = await rbac.can({
        userId,
        userRole: role as RoleName,
        resourceType: 'opportunity',
        action: 'manage',
      });
      if (!allowed.granted) {
        await auditLogger.logPermissionDenied('opportunity', '', 'opportunity:manage', tenantId, {
          actorId: userId,
        });
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: allowed.reason ?? 'Adjusting the forecast needs the manage permission',
        });
      }

      const period = resolveAdjustablePeriod(input.period, new Date());
      const created = await typedCtx.prismaWithTenant.forecastAdjustment.create({
        data: {
          tenantId,
          period,
          adjustedValue: input.adjustedValue,
          reason: input.reason,
          createdById: userId,
        },
      });

      auditLogger
        .logAction('CREATE', 'opportunity', created.id, tenantId, {
          actorId: userId,
          resourceName: `Forecast adjustment ${input.period}`,
          afterState: { period: input.period, adjustedValue: input.adjustedValue },
        })
        .catch((err) => console.error('[opportunity.router] Audit log failed:', err));

      return {
        id: created.id,
        period: forecastPeriodKey(created.period),
        adjustedValue: Number(created.adjustedValue),
        reason: created.reason,
        createdAt: created.createdAt.toISOString(),
        createdById: created.createdById,
      };
    }),

  /**
   * Get deal-specific forecast with risk factors, recommendations, history
   * PG-131: Deterministic risk scoring — no AI chain dependency
   */
  dealForecast: tenantProcedure.input(dealForecastInputSchema).query(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);

    // Fetch opportunity with relations, only in the caller's tenant (#1075 review)
    const opportunity = await typedCtx.prismaWithTenant.opportunity.findFirst({
      where: { id: input.id, tenantId: typedCtx.tenant.tenantId },
      include: {
        owner: { select: { id: true, name: true, email: true } },
        account: { select: { id: true, name: true } },
        contact: { select: { id: true, firstName: true, lastName: true, title: true } },
      },
    });

    if (!opportunity) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Opportunity not found' });
    }

    // Fetch activity events for last 30 days
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);

    const activities = await typedCtx.prismaWithTenant.activityEvent.findMany({
      where: {
        opportunityId: input.id,
        timestamp: { gte: thirtyDaysAgo },
      },
      orderBy: { timestamp: 'asc' },
    });

    const stageDefault = DEFAULT_STAGE_PROBABILITIES[opportunity.stage] ?? 50;

    const lastActivity = activities.length > 0 ? (activities.at(-1) ?? null) : null;
    const daysSinceActivity = lastActivity
      ? Math.floor(
          (Date.now() - new Date(lastActivity.timestamp).getTime()) / (1000 * 60 * 60 * 24)
        )
      : 999;

    const riskFactors = deriveDealRiskFactors(
      opportunity,
      stageDefault,
      daysSinceActivity,
      lastActivity
    );
    const recommendations = deriveDealRecommendations(opportunity, stageDefault, daysSinceActivity);
    const history = deriveProbabilityHistory(activities, DEFAULT_STAGE_PROBABILITIES);
    const confidenceScore = computeConfidenceScore(activities.length, opportunity, stageDefault);

    const ownerName = opportunity.owner?.name || 'Unassigned';
    const ownerAvatar = ownerName
      .split(' ')
      .map((n: string) => n[0])
      .join('')
      .toUpperCase();

    return {
      deal: {
        id: opportunity.id,
        name: opportunity.name,
        stage: opportunity.stage,
        probability: opportunity.probability,
        value: Number(opportunity.value),
        expectedCloseDate: opportunity.expectedCloseDate?.toISOString().split('T')[0] ?? null,
        owner: { name: ownerName, avatar: ownerAvatar },
        account: opportunity.account ? { name: opportunity.account.name } : null,
        contact: opportunity.contact
          ? {
              name: `${opportunity.contact.firstName} ${opportunity.contact.lastName}`.trim(),
              title: opportunity.contact.title ?? '',
            }
          : null,
      },
      riskFactors,
      recommendations,
      history,
      confidence: Math.min(1, confidenceScore),
      lastActivityAt: lastActivity ? lastActivity.timestamp.toISOString() : null,
      stageDefault,
    };
  }),

  /**
   * PG-184 Cat-2 follow-through: Deal reassign — wires
   * `notifyOnOwnerChange` via `notifyDealReassignment` helper.
   */
  reassign: tenantProcedure.input(reassignDealSchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const flags = await loadDealAutomation(typedCtx);
    const verdict = await performDealReassign(ctx, input);

    if (verdict.kind === 'FORBIDDEN') {
      logDealReassignPermissionDenied(ctx, input.id, 'deal:reassign');
      throw new TRPCError({ code: 'FORBIDDEN', message: 'Cannot reassign this deal' });
    }
    if (verdict.kind === 'NOT_FOUND') {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Deal not found' });
    }
    if (verdict.kind === 'TARGET_USER_NOT_FOUND') {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'Target user not found' });
    }
    if (verdict.kind === 'SKIPPED') {
      return { id: input.id, skipped: true, reason: 'already-owned' as const };
    }

    await emitDealReassignSideEffects(ctx, {
      id: input.id,
      dealName: verdict.dealName,
      previousOwnerId: verdict.previousOwnerId,
      newOwnerId: verdict.newOwnerId,
      flags,
    });

    return { id: input.id, skipped: false, newOwnerId: verdict.newOwnerId };
  }),

  /**
   * NP-024: Bulk stage update — single updateMany replaces N per-deal mutations.
   * Scoped to tenant via tenantId in WHERE clause. Non-existent IDs are silently
   * skipped (updateMany returns a count, not per-row errors).
   */
  bulkUpdateStage: tenantProcedure.input(bulkUpdateStageSchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const tenantId = typedCtx.tenant.tenantId;
    // Dedupe IDs before the in: query
    const uniqueIds = [...new Set(input.ids)];

    // MVP-012: remember which deals were not yet won, to survey only those.
    const notYetWon =
      input.stage === 'CLOSED_WON'
        ? (
            await ctx.prismaWithTenant.opportunity.findMany({
              where: { id: { in: uniqueIds }, tenantId, deletedAt: null },
              select: { id: true, stage: true },
            })
          )
            .filter((deal) => deal.stage !== 'CLOSED_WON')
            .map((deal) => deal.id)
        : [];

    const result = await ctx.prismaWithTenant.opportunity.updateMany({
      where: { id: { in: uniqueIds }, tenantId, deletedAt: null },
      data: { stage: input.stage },
    });
    queueSurveysForWonDeals(ctx, tenantId, notYetWon);

    // IFC-281: Fire-and-forget audit logging
    const auditLogger = getAuditLogger(ctx.prisma);
    auditLogger
      .logBulkOperation('BULK_UPDATE', 'opportunity', uniqueIds, tenantId, {
        actorId: typedCtx.tenant.userId,
        metadata: { stage: input.stage },
      })
      .catch((err) => console.error('[opportunity.router] Bulk audit log failed:', err));

    return { updated: result.count, ids: uniqueIds };
  }),

  /**
   * NP-025: Bulk soft-delete — single updateMany replaces N per-deal mutations.
   * Mirrors the single delete's soft-delete pattern (sets deletedAt, not destroys).
   * Scoped to tenant via tenantId in WHERE clause.
   */
  bulkDelete: tenantProcedure.input(bulkDeleteDealsSchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const tenantId = typedCtx.tenant.tenantId;
    // Dedupe IDs before the in: query
    const uniqueIds = [...new Set(input.ids)];

    const result = await ctx.prismaWithTenant.opportunity.updateMany({
      where: { id: { in: uniqueIds }, tenantId, deletedAt: null },
      data: { deletedAt: new Date() },
    });

    // IFC-281: Fire-and-forget audit logging
    const auditLogger = getAuditLogger(ctx.prisma);
    auditLogger
      .logBulkOperation('BULK_DELETE', 'opportunity', uniqueIds, tenantId, {
        actorId: typedCtx.tenant.userId,
      })
      .catch((err) => console.error('[opportunity.router] Bulk audit log failed:', err));

    return { deleted: result.count, ids: uniqueIds };
  }),

  /**
   * PG-184 Cat-2 follow-through: Bulk deal reassign.
   */
  bulkReassign: tenantProcedure.input(bulkReassignDealsSchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const flags = await loadDealAutomation(typedCtx);
    const results: Array<{ id: string; ok: boolean; reason?: string }> = [];

    for (const id of input.ids) {
      const verdict = await performDealReassign(ctx, { id, ownerId: input.ownerId });
      if (verdict.kind === 'OK') {
        await emitDealReassignSideEffects(ctx, {
          id,
          dealName: verdict.dealName,
          previousOwnerId: verdict.previousOwnerId,
          newOwnerId: verdict.newOwnerId,
          flags,
        });
        results.push({ id, ok: true });
      } else if (verdict.kind === 'SKIPPED') {
        results.push({ id, ok: true, reason: 'already-owned' });
      } else {
        results.push({ id, ok: false, reason: verdict.kind.toLowerCase() });
      }
    }

    return {
      total: input.ids.length,
      succeeded: results.filter((r) => r.ok).length,
      results,
    };
  }),
});
