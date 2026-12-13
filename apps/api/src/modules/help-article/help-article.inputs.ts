/**
 * Inputs and role guards for the help article router (IFC-303 feedback, IFC-304 analytics).
 * Kept apart from help-article.router.ts so the router stays readable.
 */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { IDEMPOTENCY_KEY_MAX_LENGTH } from '@intelliflow/domain';

// ─── Feedback Schemas (IFC-303) ─────────────────────────────────────────────

export const submitFeedbackSchema = z.object({
  articleId: z.string().min(1),
  value: z.enum(['helpful', 'not_helpful']),
  comment: z.string().max(1000).optional(),
});

export const getFeedbackStatsSchema = z.object({
  articleId: z.string().min(1),
});

// ─── Analytics Schemas (IFC-304) ────────────────────────────────────────────

export const recordViewSchema = z.object({
  articleId: z.string().min(1),
  /** Opaque per-render nonce enabling idempotent retries. */
  idempotencyKey: z.string().min(1).max(IDEMPOTENCY_KEY_MAX_LENGTH).optional(),
});

export const recordSearchNoResultSchema = z.object({
  term: z.string().min(1).max(200),
  idempotencyKey: z.string().min(1).max(IDEMPOTENCY_KEY_MAX_LENGTH).optional(),
});

/** The windows the dashboard offers (ANALYTICS_WINDOWS in the domain). */
export const getAnalyticsSchema = z
  .object({
    days: z.union([z.literal(7), z.literal(30), z.literal(90)]).default(30),
  })
  .default({ days: 30 });

// ─── Role Guards ─────────────────────────────────────────────────────────────

export function assertAdminOrManager(role: string): void {
  if (role !== 'ADMIN' && role !== 'MANAGER') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Admin or Manager access required',
    });
  }
}

export function assertAdmin(role: string): void {
  if (role !== 'ADMIN') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Admin access required',
    });
  }
}
