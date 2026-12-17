/**
 * Feedback Survey Analytics Router - IFC-068
 *
 * Provides tRPC endpoints for customer feedback survey analytics:
 * - Dashboard summary (NPS, CSAT, CES, sentiment, trends)
 * - NPS trend data over time
 * - Sentiment breakdown
 * - Exportable data for CSV/PDF
 *
 * NOT to be confused with feedback.router.ts (IFC-024: AI Score Feedback).
 */

import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  adminTenantProcedure,
  createTRPCRouter,
  tenantProcedure,
  verifiedTenantProcedure,
} from '../../trpc';
import { type Context } from '../../context';
import {
  feedbackSurveyAnalyticsQuerySchema,
  feedbackSurveySettingsSchema,
  sendFeedbackSurveySchema,
} from '@intelliflow/validators';
import { createTenantWhereClause, getTenantContext } from '../../security/tenant-context';
import { createAndSendSurvey, loadSurveySettings, type SurveyDb } from './survey-service';

/**
 * Helper to get feedback survey service from context
 */
function getFeedbackSurveyService(ctx: Context) {
  if (!ctx.services?.feedbackSurvey) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Feedback Survey Analytics service not available',
    });
  }
  return ctx.services.feedbackSurvey;
}

const SEND_REFUSED_MESSAGE = {
  contact_not_found: 'Contact not found.',
  no_email: 'This contact has no email address.',
  restricted: 'This contact asked us to restrict use of their data, so no survey was sent.',
  throttled: 'This contact had a survey recently.',
  unsubscribed: 'This contact unsubscribed from surveys, so no survey was sent.',
  email_not_configured: 'Email sending is not set up, so a survey cannot be sent yet.',
} as const;

const REFUSED_CODE = {
  contact_not_found: 'NOT_FOUND',
  email_not_configured: 'PRECONDITION_FAILED',
} as const;

const COMMENT_LIMIT = 20;
const COMMENT_BATCH = 200;
const COMMENT_STATUSES = ['RESPONDED', 'FOLLOWED_UP', 'CLOSED'] as const;

function withoutContactId<T extends { contactId: string }>(rows: T[]): Array<Omit<T, 'contactId'>> {
  return rows.map(({ contactId: _contactId, ...row }) => row);
}

/** Position of the last answer read: the next page starts strictly after it. */
interface CommentCursor {
  respondedAt: Date;
  id: string;
}

/** Newest first; the id breaks ties so two answers at the same instant keep a fixed order. */
const COMMENT_ORDER = [{ respondedAt: 'desc' as const }, { id: 'desc' as const }];

/** Rows strictly after the cursor in COMMENT_ORDER. */
function afterCursor(cursor: CommentCursor | null) {
  if (!cursor) return {};
  return {
    OR: [
      { respondedAt: { lt: cursor.respondedAt } },
      { respondedAt: cursor.respondedAt, id: { lt: cursor.id } },
    ],
  };
}

/**
 * A scoped caller: walks the newest answers in keyset batches (respondedAt, id) and keeps those
 * whose contact they can see, up to the limit (a contact outside their owner / team scope never
 * shows). It scans until the limit is filled or the answers run out, so a long run of other
 * owners' answers hides nothing. A keyset cursor, unlike an offset, cannot repeat or skip a row
 * when a newer answer arrives between two batches.
 */
async function collectVisibleComments<
  T extends { contactId: string; id: string; respondedAt: Date | null },
>(
  fetchBatch: (cursor: CommentCursor | null, take: number) => Promise<T[]>,
  allowedContacts: (ids: string[]) => Promise<Set<string>>
): Promise<Array<Omit<T, 'contactId'>>> {
  const visible: T[] = [];
  let cursor: CommentCursor | null = null;
  while (visible.length < COMMENT_LIMIT) {
    const rows: T[] = await fetchBatch(cursor, COMMENT_BATCH);
    const allowed = await allowedContacts([...new Set(rows.map((r) => r.contactId))]);
    visible.push(...rows.filter((r) => allowed.has(r.contactId)));
    const last = rows.at(-1);
    if (rows.length < COMMENT_BATCH || !last?.respondedAt) break;
    cursor = { respondedAt: last.respondedAt, id: last.id };
  }
  return withoutContactId(visible.slice(0, COMMENT_LIMIT));
}

export const feedbackSurveyRouter = createTRPCRouter({
  /**
   * Get full dashboard summary with NPS, CSAT, CES, sentiment, trends
   */
  getDashboardStats: tenantProcedure
    .input(feedbackSurveyAnalyticsQuerySchema)
    .query(async ({ ctx, input }) => {
      const service = getFeedbackSurveyService(ctx);
      const tenantId = ctx.tenant.tenantId;
      return service.getDashboardSummary(tenantId, input);
    }),

  /**
   * Get NPS trend data over time (subset of dashboard data)
   */
  getNPSTrend: tenantProcedure
    .input(feedbackSurveyAnalyticsQuerySchema)
    .query(async ({ ctx, input }) => {
      const service = getFeedbackSurveyService(ctx);
      const tenantId = ctx.tenant.tenantId;
      const data = await service.getDashboardSummary(tenantId, input);
      return { trends: data.trends, nps: data.nps };
    }),

  /**
   * Get sentiment breakdown (subset of dashboard data)
   */
  getSentimentBreakdown: tenantProcedure
    .input(feedbackSurveyAnalyticsQuerySchema)
    .query(async ({ ctx, input }) => {
      const service = getFeedbackSurveyService(ctx);
      const tenantId = ctx.tenant.tenantId;
      const data = await service.getDashboardSummary(tenantId, input);
      return data.sentiment;
    }),

  /**
   * MVP-012: the latest written answers in the period, newest first, so the page can show what
   * customers actually said next to the scores. Tenant from the session; at most 20 rows.
   *
   * The period is on createdAt, the same cohort the score cards use, so the two never disagree.
   * An answer names its contact, so a regular user or manager only sees answers from contacts the
   * contact router would show them (owner / team scope); an admin sees the tenant's.
   */
  recentComments: tenantProcedure
    .input(feedbackSurveyAnalyticsQuerySchema)
    .query(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const tenantId = typedCtx.tenant.tenantId;
      const where = {
        tenantId,
        status: { in: [...COMMENT_STATUSES] },
        comment: { not: null },
        respondedAt: { not: null },
        NOT: { comment: '' },
        ...(input.surveyType && { type: input.surveyType }),
        ...((input.dateFrom || input.dateTo) && {
          createdAt: {
            ...(input.dateFrom && { gte: input.dateFrom }),
            ...(input.dateTo && { lte: input.dateTo }),
          },
        }),
      };
      const select = {
        id: true,
        contactId: true,
        type: true,
        score: true,
        comment: true,
        sentiment: true,
        contactName: true,
        respondedAt: true,
      } as const;
      const db = typedCtx.prismaWithTenant;
      const fetchBatch = (cursor: CommentCursor | null, take: number) =>
        db.feedbackSurvey.findMany({
          where: { ...where, ...afterCursor(cursor) },
          orderBy: COMMENT_ORDER,
          take,
          select,
        });

      if (createTenantWhereClause(typedCtx.tenant).ownerId === undefined) {
        return withoutContactId(await fetchBatch(null, COMMENT_LIMIT));
      }
      return collectVisibleComments(fetchBatch, async (ids) => {
        const allowed = await db.contact.findMany({
          where: createTenantWhereClause(typedCtx.tenant, { id: { in: ids } }),
          select: { id: true },
        });
        return new Set(allowed.map((c: { id: string }) => c.id));
      });
    }),

  /**
   * Export data for CSV/PDF generation (returns full dashboard data)
   */
  exportData: tenantProcedure
    .input(feedbackSurveyAnalyticsQuerySchema)
    .query(async ({ ctx, input }) => {
      const service = getFeedbackSurveyService(ctx);
      const tenantId = ctx.tenant.tenantId;
      return service.getDashboardSummary(tenantId, input);
    }),

  /**
   * Contacts the caller may survey, found by full name or email: every word of the search must
   * match the first name, last name or email. The same owner / team scope as the contact list.
   */
  searchContacts: tenantProcedure
    .input(z.object({ search: z.string().trim().max(250).optional() }).strict())
    .query(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const words = (input.search ?? '').split(/\s+/).filter(Boolean);
      const where = createTenantWhereClause(typedCtx.tenant, {
        ...(words.length > 0 && {
          AND: words.map((word) => ({
            OR: [
              { firstName: { contains: word, mode: 'insensitive' as const } },
              { lastName: { contains: word, mode: 'insensitive' as const } },
              { email: { contains: word, mode: 'insensitive' as const } },
            ],
          })),
        }),
      });
      return typedCtx.prismaWithTenant.contact.findMany({
        where,
        take: 8,
        orderBy: [{ lastName: 'asc' }, { firstName: 'asc' }],
        select: { id: true, firstName: true, lastName: true, email: true },
      });
    }),

  /**
   * MVP-012: email one customer a short NPS or CSAT question with a single-use link. The tenant
   * comes from the session; the contact must belong to it AND be one the caller may access (owner
   * / team scope). Outbound email needs a verified address, like every other send.
   */
  send: verifiedTenantProcedure.input(sendFeedbackSurveySchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const sender = ctx.adapters?.notificationService;
    if (!sender) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message: SEND_REFUSED_MESSAGE.email_not_configured,
      });
    }
    const result = await createAndSendSurvey(ctx.prismaWithTenant as unknown as SurveyDb, sender, {
      tenantId: typedCtx.tenant.tenantId,
      contactId: input.contactId,
      surveyType: input.surveyType,
      trigger: 'MANUAL',
      sentById: typedCtx.tenant.userId,
      scope: typedCtx.tenant,
    });
    if (!result.ok) {
      const code = (REFUSED_CODE as Record<string, 'NOT_FOUND' | 'PRECONDITION_FAILED'>)[
        result.reason
      ];
      throw new TRPCError({
        code: code ?? 'BAD_REQUEST',
        message: SEND_REFUSED_MESSAGE[result.reason],
      });
    }
    return { surveyId: result.surveyId, delivered: result.delivered };
  }),

  /** The tenant's automatic-survey switches (no row: both off). */
  getSettings: tenantProcedure.query(async ({ ctx }) =>
    loadSurveySettings(ctx.prismaWithTenant as unknown as SurveyDb, ctx.tenant.tenantId)
  ),

  updateSettings: adminTenantProcedure
    .input(feedbackSurveySettingsSchema)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.tenant.tenantId;
      // Only the switches in the request are written: the column defaults (off) cover the rest,
      // so one admin's change never undoes another's.
      await ctx.prismaWithTenant.feedbackSurveySetting.upsert({
        where: { tenantId },
        create: { tenantId, ...input },
        update: input,
      });
      return input;
    }),
});
