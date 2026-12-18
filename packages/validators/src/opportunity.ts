import { z } from 'zod';
import { idSchema, paginationSchema, moneySchema, percentageSchema, nameSchema } from './common';
import {
  OPPORTUNITY_STAGES,
  DEFAULT_STAGE_PROBABILITIES as DOMAIN_STAGE_PROBABILITIES,
} from '@intelliflow/domain';

// Re-export common schemas used by API routers
export { idSchema } from './common';

// Enums - derived from domain constants (single source of truth)
export const opportunityStageSchema = z.enum(OPPORTUNITY_STAGES);

export type OpportunityStage = z.infer<typeof opportunityStageSchema>;

// Base opportunity fields schema (DRY - used by create and update)
const baseOpportunityFieldsSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(200)
    .transform((val) => val.trim()), // Opportunity names can be longer
  value: moneySchema, // Uses Money Value Object transformer
  stage: opportunityStageSchema,
  probability: percentageSchema, // Uses Percentage Value Object transformer
  expectedCloseDate: z.coerce.date().optional(),
  description: z
    .string()
    .max(1000)
    .transform((val) => val.trim())
    .optional(),
  accountId: idSchema,
  contactId: idSchema.optional(),
});

// Create Opportunity Schema - with defaults
export const createOpportunitySchema = baseOpportunityFieldsSchema.extend({
  stage: opportunityStageSchema.default('PROSPECTING'),
  // Note: probability default handled in domain layer (10% for PROSPECTING)
});

export type CreateOpportunityInput = z.infer<typeof createOpportunitySchema>;

// Update Opportunity Schema - all fields optional except id
export const updateOpportunitySchema = baseOpportunityFieldsSchema.partial().extend({
  id: idSchema,
  expectedCloseDate: z.coerce.date().optional().nullable(),
  contactId: idSchema.optional().nullable(),
});

export type UpdateOpportunityInput = z.infer<typeof updateOpportunitySchema>;

// Opportunity Query Schema
export const opportunityQuerySchema = paginationSchema.extend({
  search: z.string().max(200).optional(),
  stage: z.array(opportunityStageSchema).optional(),
  ownerId: idSchema.optional(),
  accountId: idSchema.optional(),
  contactId: idSchema.optional(),
  minValue: z.number().positive().optional(),
  maxValue: z.number().positive().optional(),
  minProbability: z.number().int().min(0).max(100).optional(),
  maxProbability: z.number().int().min(0).max(100).optional(),
  dateFrom: z.coerce.date().optional(),
  dateTo: z.coerce.date().optional(),
  /** Only deals not updated since this moment (the Deals sidebar's "Stalled" segment). */
  updatedBefore: z.coerce.date().optional(),
  /**
   * PG-074: archived deals are hidden from the list by default ('exclude'); 'only' lists just the
   * archived ones, 'include' lists both.
   */
  archived: z.enum(['exclude', 'only', 'include']).optional(),
});

export type OpportunityQueryInput = z.infer<typeof opportunityQuerySchema>;

// Opportunity Response Schema - uses Value Object transformers
export const opportunityResponseSchema = z.object({
  id: idSchema,
  name: nameSchema,
  value: moneySchema, // Uses Money Value Object transformer
  stage: opportunityStageSchema,
  probability: percentageSchema, // Uses Percentage Value Object transformer
  expectedCloseDate: z.coerce.date().nullable(),
  description: z.string().nullable(),
  ownerId: idSchema,
  accountId: idSchema,
  contactId: idSchema.nullable(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
  closedAt: z.coerce.date().nullable(),
});

export type OpportunityResponse = z.infer<typeof opportunityResponseSchema>;

// Opportunity List Response Schema - consistent with pagination pattern
export const opportunityListResponseSchema = z.object({
  // IFC-282 B-07: key is `opportunities` to match the opportunity.list router
  // response (`return { opportunities, … }`) and the frontend (`data?.opportunities`).
  opportunities: z.array(opportunityResponseSchema),
  total: z.number().int().nonnegative(),
  page: z.number().int().positive(),
  limit: z.number().int().positive().max(100),
  hasMore: z.boolean(),
});

export type OpportunityListResponse = z.infer<typeof opportunityListResponseSchema>;

// ============================================
// Stage Transition & History Schemas (IFC-186)
// ============================================

/**
 * Schema for moving an opportunity to a new pipeline stage
 * Routes to changeStage/markAsWon/markAsLost based on targetStage
 */
export const moveStageSchema = z
  .object({
    id: idSchema,
    targetStage: opportunityStageSchema,
    reason: z.string().min(10).max(1000).optional(),
  })
  // IFC-282 B-12: a CLOSED_LOST transition requires a loss reason (min 10 chars).
  // Without this, a no-reason CLOSED_LOST passed Zod (reason is optional) and only
  // failed deep in the service. Fail fast at the input boundary (→ BAD_REQUEST).
  .superRefine((val, ctx) => {
    if (val.targetStage === 'CLOSED_LOST' && (!val.reason || val.reason.trim().length < 10)) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'Loss reason must be at least 10 characters when closing a deal as lost',
      });
    }
  });

export type MoveStageInput = z.infer<typeof moveStageSchema>;

/**
 * Schema for querying opportunity activity history with cursor pagination
 */
export const opportunityHistoryQuerySchema = z.object({
  opportunityId: idSchema,
  limit: z.number().int().min(1).max(100).default(20),
  cursor: z.iso.datetime().optional(),
  types: z
    .array(
      z.enum(['EMAIL', 'CALL', 'MEETING', 'NOTE', 'TASK', 'STAGE_CHANGE', 'AGENT_ACTION', 'SYSTEM'])
    )
    .optional(),
});

export type OpportunityHistoryQueryInput = z.infer<typeof opportunityHistoryQuerySchema>;

/**
 * Schema for querying deal products (line items)
 */
export const opportunityProductsQuerySchema = z.object({
  opportunityId: idSchema,
});

export type OpportunityProductsQueryInput = z.infer<typeof opportunityProductsQuerySchema>;

// ============================================
// Deal detail actions (PG-074): clone, archive, add product, attach file
// ============================================

/** Clone, archive and unarchive act on one deal by id. */
export const dealActionSchema = z.object({ id: idSchema });

export type DealActionInput = z.infer<typeof dealActionSchema>;

/** One line item on a deal. The line total is quantity x unit price, computed by the server. */
export const addDealProductSchema = z.object({
  opportunityId: idSchema,
  name: z.string().trim().min(1, 'Product name is required').max(200),
  description: z.string().trim().max(500).optional(),
  quantity: z.number().int().min(1).max(1_000_000).default(1),
  unitPrice: z
    .number()
    .min(0)
    .max(1_000_000_000)
    // Whole pence only: toFixed(2) rounds to the nearest 2-decimal double, so a value that
    // survives the round trip has no hidden third decimal (float-safe, unlike x * 100 checks).
    .refine(
      (value) => Number(value.toFixed(2)) === value,
      'Price can have at most 2 decimal places'
    ),
});

export type AddDealProductInput = z.infer<typeof addDealProductSchema>;

/** Largest amount in pence a Decimal(15,2) column holds. */
const MAX_LINE_CENTS = 999_999_999_999_999n;

const formatCents = (cents: bigint): string =>
  `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;

/**
 * The unit price and line total to store, as exact 2-decimal strings. The total is
 * quantity x the stored pence (integers, BigInt so a large quantity cannot lose precision), so
 * quantity x unitPrice always equals totalPrice. Null when the total would overflow the column.
 */
export function dealLineAmounts(
  quantity: number,
  unitPrice: number
): { unitPrice: string; totalPrice: string } | null {
  const unitCents = BigInt(Math.round(unitPrice * 100));
  const totalCents = BigInt(quantity) * unitCents;
  if (totalCents > MAX_LINE_CENTS) return null;
  return { unitPrice: formatCents(unitCents), totalPrice: formatCents(totalCents) };
}

/** Largest file a deal accepts through this endpoint (base64 travels in the request body). */
export const DEAL_FILE_MAX_BYTES = 10 * 1024 * 1024;

export const opportunityFilesQuerySchema = z.object({ opportunityId: idSchema });

/** Open one stored file of a deal: the file must be attached to that deal. */
export const dealFileLinkSchema = z.object({ opportunityId: idSchema, fileId: idSchema });

/**
 * Standard base64, checked by shape only: 4-character groups, = padding at the end. z.base64()
 * decodes the whole string to check it, which would copy an oversized body before the handler
 * can answer PAYLOAD_TOO_LARGE; a character-class test is linear and allocates nothing.
 */
const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/;

export const attachDealFileSchema = z.object({
  opportunityId: idSchema,
  filename: z.string().trim().min(1).max(255),
  mimeType: z.string().min(1).max(200),
  /** Standard base64 file content, checked here; the handler checks the size, then decodes. */
  content: z
    .string()
    .min(1)
    .refine((value) => value.length % 4 === 0 && BASE64_SHAPE.test(value), {
      message: 'Invalid base64 string',
    }),
});

export type AttachDealFileInput = z.infer<typeof attachDealFileSchema>;

/**
 * Schema for querying pipeline visualization data
 */
export const opportunityPipelineQuerySchema = z.object({
  includeClosedStages: z.boolean().default(false),
});

export type OpportunityPipelineQueryInput = z.infer<typeof opportunityPipelineQuerySchema>;

// ============================================
// Pipeline Stage Configuration
// ============================================

/**
 * Default display names for opportunity stages
 */
export const DEFAULT_STAGE_NAMES: Record<string, string> = {
  PROSPECTING: 'Prospecting',
  QUALIFICATION: 'Qualification',
  NEEDS_ANALYSIS: 'Needs Analysis',
  VALUE_PROPOSITION: 'Value Proposition',
  ID_DECISION_MAKERS: 'Decision Makers',
  PERCEPTION_ANALYSIS: 'Perception Analysis',
  PROPOSAL: 'Proposal',
  NEGOTIATION: 'Negotiation',
  CLOSED_WON: 'Closed Won',
  CLOSED_LOST: 'Closed Lost',
};

/**
 * Default colors for opportunity stages (hex values)
 */
export const DEFAULT_STAGE_COLORS: Record<string, string> = {
  PROSPECTING: '#94a3b8',
  QUALIFICATION: '#60a5fa',
  NEEDS_ANALYSIS: '#38bdf8',
  VALUE_PROPOSITION: '#2dd4bf',
  ID_DECISION_MAKERS: '#a78bfa',
  PERCEPTION_ANALYSIS: '#f472b6',
  PROPOSAL: '#fb923c',
  NEGOTIATION: '#facc15',
  CLOSED_WON: '#22c55e',
  CLOSED_LOST: '#ef4444',
};

/**
 * Default probabilities for opportunity stages (0-100)
 */
export const DEFAULT_STAGE_PROBABILITIES: Record<string, number> = {
  // Display-only keys that are not pipeline stages in the domain
  VALUE_PROPOSITION: 40,
  ID_DECISION_MAKERS: 50,
  PERCEPTION_ANALYSIS: 60,
  ...DOMAIN_STAGE_PROBABILITIES,
};

/**
 * Protected stages that cannot be deactivated (terminal pipeline stages)
 * These stages represent final outcomes and must always be available
 */
export const PROTECTED_STAGES = ['CLOSED_WON', 'CLOSED_LOST'] as const;
export type ProtectedStage = (typeof PROTECTED_STAGES)[number];

/**
 * Validates that protected stages are not being deactivated
 * @param stageKey - The stage key to validate
 * @param isActive - The new active state
 * @throws Error if attempting to deactivate a protected stage
 */
export function validateStageDeactivation(stageKey: string, isActive: boolean): void {
  if (PROTECTED_STAGES.includes(stageKey as ProtectedStage) && !isActive) {
    throw new Error(`Cannot deactivate terminal stage: ${stageKey}`);
  }
}

/**
 * Schema for updating a single pipeline stage configuration
 */
export const updatePipelineStageConfigSchema = z.object({
  stage: opportunityStageSchema,
  displayName: z.string().min(1).max(50).optional(),
  color: z
    .string()
    .check(z.regex(/^#[0-9a-fA-F]{6}$/, 'Must be a valid hex color'))
    .optional(),
  probability: z.number().int().min(0).max(100).optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.number().int().min(0).optional(),
});

export type UpdatePipelineStageConfigInput = z.infer<typeof updatePipelineStageConfigSchema>;

/**
 * Schema for batch updating pipeline configuration
 */
export const updatePipelineConfigSchema = z.object({
  stages: z.array(updatePipelineStageConfigSchema).min(1, 'At least one stage required'),
});

export type UpdatePipelineConfigInput = z.infer<typeof updatePipelineConfigSchema>;

// PG-184 Cat-2 follow-through: Deal reassign endpoints (mirrors
// reassignAccountSchema / bulkReassignAccountsSchema from account.ts).
export const reassignDealSchema = z.object({
  id: idSchema,
  ownerId: idSchema,
});
export type ReassignDealInput = z.infer<typeof reassignDealSchema>;

export const bulkReassignDealsSchema = z.object({
  ids: z.array(idSchema).min(1).max(100),
  ownerId: idSchema,
});
export type BulkReassignDealsInput = z.infer<typeof bulkReassignDealsSchema>;

// NP-024: Bulk stage update — replaces N per-deal updateMutation.mutateAsync calls
export const bulkUpdateStageSchema = z.object({
  ids: z.array(idSchema).min(1).max(100),
  stage: opportunityStageSchema,
});
export type BulkUpdateStageInput = z.infer<typeof bulkUpdateStageSchema>;

// NP-025: Bulk delete — replaces N per-deal deleteMutation.mutateAsync calls
export const bulkDeleteDealsSchema = z.object({
  ids: z.array(idSchema).min(1).max(100),
});
export type BulkDeleteDealsInput = z.infer<typeof bulkDeleteDealsSchema>;
