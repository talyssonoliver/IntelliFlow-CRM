/**
 * IFC-333: what the AI read of inbound mail from unknown senders (mail-sync-triage.ts), for a person
 * to check.
 *
 * - `list`: the two lists. "not an enquiry": mail classed supplier, spam/automated or existing
 *   customer (no lead was made); "needs a look": mail the model was unsure about or could not read.
 * - `overrule`: one click sets the class a person says it is. It is kept next to the model's own
 *   (a labelled example), and an overrule to new_enquiry makes the lead on the next sync tick.
 * - `forLead`: the source email of a lead made from an enquiry, with what was read from it.
 * Every read and write is tenant scoped and ANDs in the mail visibility policy (register #64):
 * personal-mailbox mail is its owner's.
 */
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { TRIAGE_CLASSES, isTriageClass, type TriageClass } from '@intelliflow/domain';
import { recordIdSchema } from '@intelliflow/validators/record-id';
import { createTRPCRouter, tenantProcedure } from '../../trpc';
import { assertTenantContext, createTenantWhereClause } from '../../security/tenant-context';
import { emailViewerOf, ownMail, visibleMail, type EmailRouterCtx } from './email-access';

const NOT_ENQUIRY: readonly TriageClass[] = ['existing_customer', 'supplier', 'spam_automated'];
const SNIPPET = 240;
const DEFAULT_LIMIT = 50;

export interface TriageMailDto {
  id: string;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  snippet: string;
  receivedAt: string;
  /** The model's class (null when it was unsure). */
  triageClass: TriageClass | null;
  /** A person's overrule, when there is one. */
  overrideClass: TriageClass | null;
  confidence: number | null;
  reason: string | null;
  modelVersion: string | null;
  leadId: string | null;
}

interface Row {
  id: string;
  fromEmail: string;
  subject: string;
  body: string;
  createdAt: Date;
  triageClass: string | null;
  triageOverrideClass: string | null;
  triageConfidence: number | null;
  triageReason: string | null;
  triageModel: string | null;
  triageLeadId: string | null;
  metadata: unknown;
}

const SELECT = {
  id: true,
  fromEmail: true,
  subject: true,
  body: true,
  createdAt: true,
  triageClass: true,
  triageOverrideClass: true,
  triageConfidence: true,
  triageReason: true,
  triageModel: true,
  triageLeadId: true,
  metadata: true,
} as const;

function classOf(value: string | null): TriageClass | null {
  return isTriageClass(value) ? value : null;
}

export function toTriageDto(row: Row): TriageMailDto {
  const fromName = (row.metadata as { fromName?: unknown } | null)?.fromName;
  return {
    id: row.id,
    fromEmail: row.fromEmail,
    fromName: typeof fromName === 'string' ? fromName : null,
    subject: row.subject,
    snippet: row.body.replaceAll(/\s+/g, ' ').trim().slice(0, SNIPPET),
    receivedAt: row.createdAt.toISOString(),
    triageClass: classOf(row.triageClass),
    overrideClass: classOf(row.triageOverrideClass),
    confidence: row.triageConfidence,
    reason: row.triageReason,
    modelVersion: row.triageModel,
    leadId: row.triageLeadId,
  };
}

const bucketWhere = {
  not_enquiry: {
    triageStatus: 'CLASSIFIED',
    OR: [
      { triageOverrideClass: { in: [...NOT_ENQUIRY] } },
      { triageOverrideClass: null, triageClass: { in: [...NOT_ENQUIRY] } },
    ],
  },
  needs_look: { triageStatus: 'NEEDS_LOOK' },
} as const;

export const emailTriageRouter = createTRPCRouter({
  list: tenantProcedure
    .input(
      z.object({
        bucket: z.enum(['not_enquiry', 'needs_look']),
        limit: z.number().int().min(1).max(100).default(DEFAULT_LIMIT),
        /** The id of the last mail of the previous page (`nextCursor`). */
        cursor: recordIdSchema.optional(),
      })
    )
    .query(
      async ({ ctx, input }): Promise<{ items: TriageMailDto[]; nextCursor: string | null }> => {
        assertTenantContext(ctx);
        const c = ctx as unknown as EmailRouterCtx;
        const visible = await visibleMail(ctx);
        const rows: Row[] = await c.prismaWithTenant.emailRecord.findMany({
          where: { AND: [{ tenantId: c.tenant.tenantId }, visible, bucketWhere[input.bucket]] },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          // One more than a page: its presence says there is a next page.
          take: input.limit + 1,
          ...(input.cursor ? { cursor: { id: input.cursor }, skip: 0 } : {}),
          select: SELECT,
        });
        const page = rows.slice(0, input.limit);
        const nextCursor = rows.length > input.limit ? (rows[input.limit]?.id ?? null) : null;
        return { items: page.map(toTriageDto), nextCursor };
      }
    ),

  counts: tenantProcedure.query(async ({ ctx }) => {
    assertTenantContext(ctx);
    const c = ctx as unknown as EmailRouterCtx;
    const visible = await visibleMail(ctx);
    const count = (bucket: keyof typeof bucketWhere): Promise<number> =>
      c.prismaWithTenant.emailRecord.count({
        where: { AND: [{ tenantId: c.tenant.tenantId }, visible, bucketWhere[bucket]] },
      });
    const [notEnquiry, needsLook] = await Promise.all([count('not_enquiry'), count('needs_look')]);
    return { notEnquiry, needsLook };
  }),

  overrule: tenantProcedure
    .input(z.object({ emailId: recordIdSchema, triageClass: z.enum(TRIAGE_CLASSES) }))
    .mutation(async ({ ctx, input }) => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      const own = ownMail(ctx);
      const viewer = emailViewerOf(ctx);
      // A write: only mail in a mailbox that is the caller's or the company's, never mail they can
      // merely read because it is logged to a lead. Already read by triage (not still waiting).
      const result = await c.prismaWithTenant.emailRecord.updateMany({
        where: {
          AND: [
            { id: input.emailId, tenantId: c.tenant.tenantId },
            own,
            { triageStatus: { in: ['CLASSIFIED', 'NEEDS_LOOK'] } },
          ],
        },
        data: {
          triageOverrideClass: input.triageClass,
          triageOverriddenBy: viewer.userId,
          triageOverriddenAt: new Date(),
          triageStatus: 'CLASSIFIED',
        },
      });
      if (result.count === 0)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Email not found.' });
      return { emailId: input.emailId, triageClass: input.triageClass };
    }),

  /** The enquiry email a lead was made from, with what was read from it; null for any other lead. */
  forLead: tenantProcedure
    .input(z.object({ leadId: recordIdSchema }))
    .query(async ({ ctx, input }) => {
      assertTenantContext(ctx);
      const c = ctx as unknown as EmailRouterCtx;
      const lead = await c.prismaWithTenant.lead.findFirst({
        where: createTenantWhereClause(c.tenant as never, { id: input.leadId }),
        select: { id: true },
      });
      if (!lead) throw new TRPCError({ code: 'NOT_FOUND', message: 'Lead not found.' });
      const visible = await visibleMail(ctx);
      const row: (Row & { triageExtracted: unknown }) | null =
        await c.prismaWithTenant.emailRecord.findFirst({
          where: { AND: [{ tenantId: c.tenant.tenantId, triageLeadId: input.leadId }, visible] },
          orderBy: { createdAt: 'asc' },
          select: { ...SELECT, triageExtracted: true },
        });
      if (!row) return null;
      const extracted = (row.triageExtracted ?? {}) as Record<string, unknown>;
      const field = (key: string) =>
        typeof extracted[key] === 'string' ? (extracted[key] as string) : null;
      return {
        mail: toTriageDto(row),
        details: {
          work: field('work'),
          address: field('address'),
          postcode: field('postcode'),
          when: field('when'),
          budget: field('budget'),
          phone: field('phone'),
        },
      };
    }),
});
