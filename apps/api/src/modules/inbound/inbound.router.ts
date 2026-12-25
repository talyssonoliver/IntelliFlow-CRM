/**
 * Inbound Router — cross-repo intake from leangency-portal.
 *
 * Four procedures (callers: leangency-portal for 1-3, and the outbound
 * prospecting system `client-acquisition-leangency` (COA) for 4):
 *
 * 1. `createLead` — /discover form submissions from leangency.com.
 *    Each successful submission lands as a Lead in this CRM.
 *
 * 2. `logCallBooking` — discovery-call bookings from the portal.
 *    Dedupes or creates the Lead, then attaches an Appointment, a
 *    reminder Task, and a LeadActivity for the booking event.
 *
 * 3. `logSupportTicket` — client support requests from the portal inbox.
 *    Creates a Ticket in the bound tenant.
 *
 * 4. `syncPipelineLead` — COA hands its contacted leads into this CRM, the
 *    single source of truth for the sales funnel (S-0204). Dedupes by
 *    (tenant, email) so a site lead and a COA lead for the same person are
 *    ONE record, then moves its status forward only (never back, never out of
 *    CONVERTED/LOST), stepping through LeadService so domain events fire.
 *    The sync NEVER sets CONVERTED: conversion runs a workflow that creates or
 *    links a Contact, so a COA win stops at NEGOTIATING, is tagged `coa-won`
 *    and noted, and a human converts it in the CRM.
 *
 * Auth: shared bearer `PORTAL_INTERNAL_SECRET` (server-to-server only).
 * The portal sends the SAME secret to two destinations (this CRM and the
 * lead-discovery pipeline at `client-acquisition-leangency`) — they MUST
 * match the value configured on the portal.
 *
 * Tenant binding (env-driven, single-tenant for now):
 *   - LEANGENCY_TENANT_ID       — tenant that owns inbound leads
 *   - LEANGENCY_SYSTEM_USER_ID  — user assigned as Lead owner
 *
 * Both must be set or this route returns 503. Easy to extend later by
 * resolving tenant from `sourceName` in the payload instead.
 *
 * Idempotency:
 *   - createLead: Lead tagged with `submission:<id>`.
 *   - logCallBooking: Appointment.externalCalendarId stores `booking:<submissionId>`.
 *   - logSupportTicket: the creating TicketActivity carries
 *     systemEventData.requestId (the portal inbox thread id).
 *   - syncPipelineLead: a NOTE LeadActivity carries metadata.syncKey
 *     `coa-sync:<coaLeadId>:<coaStage>:<status>`; a repeat of the same stage is a no-op.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { createTRPCRouter, serviceProcedure } from '../../trpc';
import type { Prisma, PrismaClient } from '@intelliflow/db';
import type { Context } from '../../context';
import { createTenantScopedPrisma, serviceTenantContext } from '../../security/tenant-context';
import { describePipelineSyncCopy } from './pipeline-sync-copy';
import {
  bookingIds,
  hasSourceTime,
  receivedAtOf,
  recordEnquiry,
  rebookTaskId,
  startReplyTimer,
  stampLead,
} from './enquiry-intake';
import { normaliseActor } from './enquiry-actor';
import { noteUnreadPhone, noteUnreadPhoneOnRetry, readEnquiryPhone } from './enquiry-phone';
import { applyLastContact, isCoaReplyStage } from './pipeline-last-contact';
import { enqueueLeadAiById } from '../lead/lead-scoring-enqueue';
import { restrictionReader } from '../privacy/restriction-reader';

// ============================================================================
// Input Schema
// ============================================================================

/**
 * Mirrors the leangency-portal `DiscoverFormData` shape, mapped to the
 * fields createLeadSchema accepts. The portal sends what it has; missing
 * fields are passed through as undefined.
 */
export const inboundLeadSchema = z.object({
  /** Supabase `discover_submissions.id` — required for idempotency. */
  submissionId: z.string().min(1),
  /** Contact email — the only field createLeadSchema requires. */
  email: z.string().email(),
  /** Optional name fields. Portal sends `fullName` which we split client-side. */
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  /** Maps from portal `brandName`. */
  company: z.string().trim().max(200).optional(),
  /** Portal `phone`. */
  phone: z.string().trim().max(50).optional(),
  /** Portal `currentWebsite` or `domainName` (caller picks). */
  website: z.string().trim().max(500).optional(),
  /** Portal `location`. */
  location: z.string().trim().max(200).optional(),
  /** Optional additional tags to attach to the Lead. */
  extraTags: z.array(z.string().max(50)).max(20).optional(),
  /** Full original payload — stored as JSON metadata on a NOTE LeadActivity. */
  submissionPayload: z.record(z.string(), z.unknown()).optional(),
  /**
   * Portal tenant externalRef (uuid). Accepted but ignored for now.
   * TODO(ADR-070): resolve the tenant by Tenant.externalRef once that column
   * lands; until then the tenant comes from LEANGENCY_TENANT_ID.
   */
  externalRef: z.string().uuid().optional(),
  /**
   * Who made the request: confirmed_human, likely_human, automated, internal or unknown.
   * Typed `unknown` on purpose: a missing or invalid value is stored as `unknown` by
   * `normaliseActor`, never refused, so no enquiry is lost to a sender mistake.
   */
  actorClass: z.unknown().optional(),
  /** Why the sender chose `actorClass` (max 120 characters kept, no personal data). */
  actorReason: z.unknown().optional(),
  /** Marketing attribution — stored with the submission record until Lead columns exist. */
  attribution: z
    .object({
      utmSource: z.string().max(512).optional(),
      utmMedium: z.string().max(512).optional(),
      utmCampaign: z.string().max(512).optional(),
      utmContent: z.string().max(512).optional(),
      utmTerm: z.string().max(512).optional(),
      clickId: z.string().max(512).optional(),
      referrer: z.string().max(512).optional(),
      landingPath: z.string().max(512).optional(),
    })
    .optional(),
});

export type InboundLeadInput = z.infer<typeof inboundLeadSchema>;

export interface InboundLeadOutput {
  readonly leadId: string;
  readonly tenantId: string;
  readonly submissionId: string;
  /** Indicates whether a new Lead was created (false on idempotent retry). */
  readonly created: boolean;
}

// ============================================================================
// logCallBooking — Input Schema & Output Interface
// ============================================================================

/**
 * Input for `inbound.logCallBooking`.
 *
 * The portal sends this when a prospect books a discovery call.
 * `submissionId` is the booking's stable identifier (used as the
 * idempotency key — stored in Appointment.externalCalendarId as
 * `booking:<submissionId>`).
 */
export const inboundCallBookingSchema = z.object({
  /** The booking's stable id — idempotency key. */
  submissionId: z.string().min(1),
  /** Contact email — lead dedup key. */
  email: z.string().email(),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  company: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(50).optional(),
  location: z.string().trim().max(200).optional(),
  website: z.string().trim().max(500).optional(),
  /** Call date as 'YYYY-MM-DD'. */
  callDate: z.string(),
  /** Call start time as 'HH:MM' (24-hour). */
  callTime: z.string(),
  /** Duration in minutes. Defaults to 30. */
  durationMinutes: z.number().int().positive().optional(),
  /** Free-form notes / message from the prospect. */
  notes: z.string().max(5000).optional(),
  /** Optional additional tags to attach to the Lead. */
  extraTags: z.array(z.string().max(50)).max(20).optional(),
  /** When the visitor booked, as the portal stored it. A retry keeps the first time. */
  receivedAt: z.string().max(40).optional(),
});

export type InboundCallBookingInput = z.infer<typeof inboundCallBookingSchema>;

export interface InboundCallBookingOutput {
  readonly leadId: string;
  readonly tenantId: string;
  readonly submissionId: string;
  /** True when the Lead was newly created; false when deduped by email. */
  readonly leadCreated: boolean;
  /** ID of the meeting, or null when there is none (see noMeeting). */
  readonly appointmentId: string | null;
  /**
   * Why there is no meeting: the owner already has one at that time, or the call's time had
   * passed when this send arrived. The sender must not confirm the call as booked.
   */
  readonly noMeeting?: 'slot_taken' | 'late';
  /** ID of the call (or rebook) task; null only for an older booking without one. */
  readonly taskId: string | null;
}

// ============================================================================
// logSupportTicket — Input Schema & Output Interface
// ============================================================================

/**
 * Input for `inbound.logSupportTicket`. Mirrors the payload built by
 * `forwardSupportTicketToIntelliFlow` in leangency-portal
 * (src/lib/integrations/crm.ts). `requestId` is the portal inbox thread id.
 */
export const inboundSupportTicketSchema = z.object({
  /** Portal inbox thread id — idempotency key. */
  requestId: z.string().min(1).max(200),
  email: z.string().email(),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  /** Tenant slug of the reporting client. */
  company: z.string().trim().max(200).optional(),
  /** 'bug' | 'change' | 'question' (free-form tolerated). */
  category: z.string().trim().max(50).optional(),
  subject: z.string().trim().min(1).max(500),
  message: z.string().max(20000),
  source: z.string().trim().max(50).optional(),
  extraTags: z.array(z.string().max(50)).max(20).optional(),
});

export type InboundSupportTicketInput = z.infer<typeof inboundSupportTicketSchema>;

export interface InboundSupportTicketOutput {
  readonly ticketId: string;
  /** False when the requestId was already ingested (idempotent retry). */
  readonly created: boolean;
}

// ============================================================================
// syncPipelineLead — Input Schema & Output Interface
// ============================================================================

const PIPELINE_TARGET_STATUSES = [
  'CONTACTED',
  'QUALIFIED',
  'NEGOTIATING',
  'CONVERTED',
  'LOST',
] as const;

/**
 * Input for `inbound.syncPipelineLead`. Sent by COA (client-acquisition-leangency)
 * when a prospecting lead moves through its pipeline. `status` is already mapped
 * to the CRM funnel by the caller; `coaStage` is the raw COA stage (audit only).
 */
export const inboundPipelineLeadSchema = z.object({
  /** COA Lead id — identity on the COA side. */
  coaLeadId: z.string().min(1).max(200),
  /** Dedup key in this CRM (tenant + email). */
  email: z.string().email(),
  firstName: z.string().trim().max(100).optional(),
  lastName: z.string().trim().max(100).optional(),
  company: z.string().trim().max(200).optional(),
  phone: z.string().trim().max(50).optional(),
  website: z.string().trim().max(500).optional(),
  location: z.string().trim().max(200).optional(),
  /** Target funnel status. */
  status: z.enum(PIPELINE_TARGET_STATUSES),
  /** Raw COA crmStage — audit note only. */
  coaStage: z.string().max(50),
  /** When COA moved the lead (ISO datetime). */
  stageChangedAt: z.string().datetime(),
  /** COA's latest send or reply to the lead. Absent = a contact stage dates it by stageChangedAt. */
  lastContactedAt: z.string().datetime().optional(),
  /** COA concept-page slug (`<slug>.leangency.com`). Absent = leave the stored one alone. */
  outreachSlug: z
    .string()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9-]+$/, 'outreachSlug must be lower-case letters, digits and hyphens')
    .optional(),
  /**
   * The business name as the listing (Google Maps etc.) shows it. When `company` is a
   * corrected trading name, this is the name an earlier sync may have stored.
   */
  listingName: z.string().trim().max(200).optional(),
  /** How COA chose `company`: the listing as-is, the listing checked against the domain, or derived. */
  companySource: z.enum(['listing', 'listing+domain', 'derived']).optional(),
  /** COA could not settle the name with confidence; a human should look. */
  companyFlagged: z.boolean().optional(),
  /**
   * Opt-in for correcting an EXISTING lead's company (see planCompanyChange). Off by
   * default: the scheduled sync never sends it, so it never rewrites a stored name.
   */
  applyCompany: z.boolean().optional(),
  /** Report what this sync would change and write nothing. */
  dryRun: z.boolean().optional(),
});

export type InboundPipelineLeadInput = z.infer<typeof inboundPipelineLeadSchema>;

type PipelineLeadStatus =
  | 'NEW'
  | 'CONTACTED'
  | 'QUALIFIED'
  | 'NEGOTIATING'
  | 'UNQUALIFIED'
  | 'CONVERTED'
  | 'LOST';

export interface InboundPipelineLeadOutput {
  readonly leadId: string;
  readonly tenantId: string;
  /** True when this call created the Lead; false when it already existed. */
  readonly created: boolean;
  readonly previousStatus: PipelineLeadStatus;
  readonly status: PipelineLeadStatus;
  /** True when at least one status transition was applied. */
  readonly changed: boolean;
  /**
   * True when COA reported the lead as won (status CONVERTED) but the CRM lead
   * is not CONVERTED: the sync caps at NEGOTIATING and tags `coa-won`; a human
   * converts it. Always present so a COA-side consumer can rely on it.
   */
  readonly conversionPending: boolean;
  /**
   * True when COA reported the lead qualified (or further) but the CRM's own
   * qualification rule (minimum score) refused it: the sync stops at CONTACTED,
   * tags `coa-qualified` and notes the refusal. Always present.
   */
  readonly qualificationPending: boolean;
  /**
   * Present only when the stored company is the untouched listing name and `company`
   * differs from it. `applied` is false unless `applyCompany` was sent and the
   * compare-and-set write found the listing name still in place.
   */
  readonly companyChange?: CompanyChangeResult;
  /**
   * Present (true) only on a `dryRun` answer. Nothing was written: `created` means the
   * sync WOULD create the lead (and `leadId` is then ''), `status` is the current one,
   * `changed` is false, and `companyChange.applied` is false.
   */
  readonly dryRun?: true;
  /**
   * Dry run only: true when a real run with this payload would write `companyChange`,
   * meaning a correction is planned AND `applyCompany` was sent.
   */
  readonly wouldApplyCompany?: boolean;
}

/** A company correction on an existing lead: from the listing name to the trading name. */
export interface CompanyChange {
  readonly from: string;
  readonly to: string;
}

export interface CompanyChangeResult extends CompanyChange {
  readonly applied: boolean;
}

/**
 * Decide whether an existing lead's company is the untouched listing name that the
 * incoming trading name should replace. A stored name that differs from the listing
 * name was edited by someone, so it is never overwritten. No listing name, no change.
 */
export function planCompanyChange(
  storedCompany: string | null | undefined,
  input: Pick<InboundPipelineLeadInput, 'company' | 'listingName'>
): CompanyChange | null {
  const listingName = input.listingName;
  const next = input.company;
  if (!listingName || !next || storedCompany == null) return null;
  if (storedCompany.trim() !== listingName) return null;
  // COA made no correction (company is the listing name), so a stored name that differs
  // only by stray whitespace is not a rename.
  if (storedCompany.trim() === next) return null;
  return { from: storedCompany, to: next };
}

// ============================================================================
// Helpers
// ============================================================================

const SUPPORT_EVENT_TYPE = 'portal_support_request';
const SUBMISSION_TAG_PREFIX = 'submission:';
const PORTAL_TAG = 'portal-discover';
const BOOKING_TAG = 'portal-call-booking';
const BOOKING_EXTERNAL_ID_PREFIX = 'booking:';

const COA_PIPELINE_TAG = 'coa-pipeline';
const COA_LEAD_TAG_PREFIX = 'coa-lead:';
const COA_SYNC_USER = 'System (COA sync)';
const COA_WON_TAG = 'coa-won';
const COA_QUALIFIED_TAG = 'coa-qualified';

/** Forward-only rank. LOST / CONVERTED are terminal for the pipeline route. */
const PIPELINE_RANK: Record<string, number> = {
  NEW: 0,
  UNQUALIFIED: 0,
  CONTACTED: 1,
  QUALIFIED: 2,
  NEGOTIATING: 3,
  CONVERTED: 4,
};

/**
 * The funnel ladder walked one valid LeadService transition at a time. It stops
 * at NEGOTIATING on purpose: CONVERTED is never applied by the sync (see
 * `planPipelineSteps`).
 */
const PIPELINE_LADDER: readonly PipelineLeadStatus[] = ['CONTACTED', 'QUALIFIED', 'NEGOTIATING'];

/**
 * The status the sync walks toward. A lead that replied is qualified here as an inbound reply,
 * whatever the AI score, so a reply stage lifts the target to at least QUALIFIED.
 */
function effectivePipelineTarget(input: InboundPipelineLeadInput): PipelineLeadStatus {
  if (!isCoaReplyStage(input.coaStage) || input.status === 'LOST') return input.status;
  const rank = PIPELINE_RANK[input.status === 'CONVERTED' ? 'NEGOTIATING' : input.status] ?? 0;
  return rank < (PIPELINE_RANK.QUALIFIED as number) ? 'QUALIFIED' : input.status;
}

/**
 * Decide the ordered list of statuses to move through. Empty = no change.
 * Never resurrects CONVERTED/LOST and never downgrades. A COA win (target
 * CONVERTED) is capped at NEGOTIATING: converting runs a workflow that creates
 * or links a Contact and emits LeadConvertedEvent, which a status walk through
 * changeLeadStatus would skip, leaving a converted lead with no Contact.
 */
function planPipelineSteps(current: string, target: PipelineLeadStatus): PipelineLeadStatus[] {
  if (current === 'CONVERTED' || current === 'LOST') return [];
  if (target === 'LOST') return ['LOST'];
  const cappedTarget = target === 'CONVERTED' ? 'NEGOTIATING' : target;
  const currentRank = PIPELINE_RANK[current];
  const targetRank = PIPELINE_RANK[cappedTarget];
  if (currentRank === undefined || targetRank === undefined) return [];
  if (targetRank <= currentRank) return [];
  return PIPELINE_LADDER.filter((s) => {
    const r = PIPELINE_RANK[s] as number;
    return r > currentRank && r <= targetRank;
  });
}

function assertAuthorised(ctx: Context): void {
  const secret = process.env.PORTAL_INTERNAL_SECRET?.trim();
  if (!secret || secret.length < 16) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'PORTAL_INTERNAL_SECRET not configured (require 16+ chars)',
    });
  }

  const headerValue =
    ctx.req?.headers.get('Authorization') ?? ctx.req?.headers.get('authorization');
  if (!headerValue) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Missing Authorization header' });
  }

  const parts = headerValue.split(' ');
  if (
    parts.length !== 2 ||
    parts[0]?.toLowerCase() !== 'bearer' ||
    !secretsMatch(parts[1], secret)
  ) {
    throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Invalid bearer token' });
  }
}

/** Constant-time compare; hashing first makes both buffers the same length. */
function secretsMatch(candidate: string | undefined, secret: string): boolean {
  const a = createHash('sha256')
    .update(candidate ?? '')
    .digest();
  const b = createHash('sha256').update(secret).digest();
  return timingSafeEqual(a, b);
}

/**
 * Queue a lead's AI work (scoring, qualification, next best action) without holding up the
 * inbound call: these leads were never scored before (owner complaint 2026-11-12). Detached and
 * best-effort; the enqueue never throws, and this catch only covers an unexpected rejection.
 */
function queueInboundLeadAi(
  ctx: InboundContext,
  tenantId: string,
  leadId: string,
  correlationId: string
): void {
  enqueueLeadAiById(ctx.prismaWithTenant, restrictionReader(ctx), {
    leadId,
    tenantId,
    correlationId,
  }).catch((error: unknown) => {
    console.warn('[inbound] lead AI enqueue failed', {
      leadId,
      error: error instanceof Error ? error.name : 'unknown',
    });
  });
}

function getInboundBinding(): { tenantId: string; ownerId: string } {
  const tenantId = process.env.LEANGENCY_TENANT_ID?.trim();
  const ownerId = process.env.LEANGENCY_SYSTEM_USER_ID?.trim();
  if (!tenantId || !ownerId) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'LEANGENCY_TENANT_ID / LEANGENCY_SYSTEM_USER_ID not configured',
    });
  }
  return { tenantId, ownerId };
}

/** An inbound call's context: the tenant it is bound to and a client scoped to that tenant. */
type InboundContext = Context & {
  inbound: { tenantId: string; ownerId: string };
  prismaWithTenant: PrismaClient;
};

/**
 * Every inbound route: check the shared bearer first, then bind the call to its tenant and give
 * it a client scoped to that tenant with a service tenant context (no user session). Every
 * model query of the call then carries the tenant filter and sets the RLS tenant, as a user's
 * request does (#1302); the raw SQL below still filters by tenantId itself.
 */
const inboundProcedure = serviceProcedure(assertAuthorised).use(({ ctx, next }) => {
  const inbound = getInboundBinding();
  const prismaWithTenant = createTenantScopedPrisma(
    ctx.prisma,
    serviceTenantContext(inbound.tenantId)
  );
  return next({ ctx: { ...ctx, inbound, prismaWithTenant } });
});

function getLeadService(ctx: Context) {
  if (!ctx.services?.lead) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Lead service not available',
    });
  }
  return ctx.services.lead;
}

/**
 * Persist the raw submission (payload + attribution) as a NOTE LeadActivity so
 * repeat submissions leave a trace. Best-effort: the lead is already safe, so a
 * failure is logged, never thrown.
 */
async function recordSubmission(
  ctx: InboundContext,
  input: InboundLeadInput,
  leadId: string,
  tenantId: string,
  repeat: boolean
): Promise<void> {
  try {
    await ctx.prismaWithTenant.leadActivity.create({
      data: {
        type: 'NOTE',
        title: repeat
          ? `Repeat portal submission ${input.submissionId}`
          : `Portal submission ${input.submissionId}`,
        description: repeat
          ? 'Submission from an email that already had a lead'
          : 'Original portal /discover submission',
        timestamp: new Date(),
        userName: 'System (portal)',
        leadId,
        tenantId,
        metadata: {
          source: 'portal-discover-submission',
          submissionId: input.submissionId,
          repeat,
          ...(input.submissionPayload ? { submissionPayload: input.submissionPayload } : {}),
          ...(input.attribution ? { attribution: input.attribution } : {}),
        } as Prisma.InputJsonObject,
      },
    });
  } catch (err) {
    console.warn('[inbound.createLead] submission record failed:', {
      leadId,
      submissionId: input.submissionId,
      error: err instanceof Error ? err.message : err,
    });
  }
}

// ============================================================================
// Router
// ============================================================================

// ============================================================================
// Internal helper — upsert a Lead by email for inbound routes
// ============================================================================

/**
 * Parse a 'YYYY-MM-DD' date string and a 'HH:MM' time string into a UTC Date.
 * Treats the combined value as a UTC wall-clock time (the portal always sends UTC).
 */
function parseCallDateTime(callDate: string, callTime: string): Date {
  const iso = `${callDate}T${callTime}:00.000Z`;
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: `Invalid callDate/callTime: '${callDate}' / '${callTime}'. Expected YYYY-MM-DD and HH:MM.`,
    });
  }
  return new Date(ts);
}

/**
 * Upsert a Lead by email for an inbound booking.
 * Returns `{ leadId, leadCreated }`.
 */
async function upsertLeadByEmail(
  ctx: InboundContext,
  input: {
    email: string;
    firstName?: string;
    lastName?: string;
    company?: string;
    phone?: string;
    location?: string;
    website?: string;
    tags: string[];
    /** The booking or pipeline lead this call is about, and the tag that marks a lead it made. */
    origin: { id: string; tag: string };
    ownerId: string;
    tenantId: string;
    /** Source stamped on a NEWLY created lead. Defaults to 'WEBSITE'. */
    source?: 'WEBSITE' | 'EMAIL';
  }
): Promise<{ leadId: string; leadCreated: boolean; existingCompany?: string | null }> {
  const leadService = getLeadService(ctx);
  // The Email value object stores addresses trimmed and lowercased, so a
  // lookup with the caller's casing ('Sam@x.com') would miss the stored
  // 'sam@x.com', createLead would then refuse it as a duplicate, and the
  // race lookup below would miss it again: a failed merge, not a merge.
  const email = input.email.trim().toLowerCase();

  // Fast path: lead already exists?
  const existing = await ctx.prismaWithTenant.lead.findFirst({
    where: { tenantId: input.tenantId, email },
    select: { id: true, company: true, phone: true, tags: true },
  });
  const phoneSource = { tenantId: input.tenantId, sourceId: input.origin.id };
  if (existing) {
    if (Array.isArray(existing.tags) && existing.tags.includes(input.origin.tag)) {
      await noteUnreadPhoneOnRetry(
        ctx.prismaWithTenant,
        { ...phoneSource, leadId: existing.id, savedPhone: existing.phone },
        input.phone
      );
    }
    return { leadId: existing.id, leadCreated: false, existingCompany: existing.company };
  }

  const { phone, unread } = readEnquiryPhone(input.phone);
  const result = await leadService.createLead({
    email,
    firstName: input.firstName,
    lastName: input.lastName,
    company: input.company,
    phone,
    source: input.source ?? 'WEBSITE',
    location: input.location,
    website: input.website,
    tags: input.tags,
    ownerId: input.ownerId,
    tenantId: input.tenantId,
  });

  if (result.isFailure) {
    const { message } = result.error;
    // Any failure may be a race: another request created the lead between the
    // check above and createLead. That shows up as the service's duplicate
    // refusal, or as a persistence failure when the unique index rejects the
    // insert. Re-read before deciding what this failure means.
    const raceExisting = await ctx.prismaWithTenant.lead.findFirst({
      where: { tenantId: input.tenantId, email },
      select: { id: true, company: true },
    });
    if (raceExisting) {
      return {
        leadId: raceExisting.id,
        leadCreated: false,
        existingCompany: raceExisting.company,
      };
    }
    // No lead exists, so the failure is real. An infrastructure failure is the
    // server's, and retryable: a 4xx would make a server-to-server caller drop
    // it for good. Only a genuine input or domain refusal is the caller's.
    const code = (result.error as { code?: string }).code;
    if (code === 'PERSISTENCE_ERROR' || code === 'EXTERNAL_SERVICE_ERROR') {
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message, cause: result.error });
    }
    throw new TRPCError({ code: 'BAD_REQUEST', message });
  }

  const leadId = result.value.id.value;
  await noteUnreadPhone(ctx.prismaWithTenant, { ...phoneSource, leadId }, unread);
  return { leadId, leadCreated: true };
}

/**
 * Read the existing lead's status and add any missing COA tags (best-effort,
 * logged on failure). Returns the lead's current status.
 */
async function mergeCoaTags(
  ctx: InboundContext,
  leadId: string,
  tenantId: string,
  coaTags: string[],
  coaLeadId: string
): Promise<PipelineLeadStatus> {
  const existing = await ctx.prismaWithTenant.lead.findFirst({
    where: { id: leadId, tenantId },
    select: { id: true, status: true, tags: true },
  });
  const have: string[] = Array.isArray(existing?.tags) ? (existing.tags as string[]) : [];
  await appendMissingTags(ctx, leadId, tenantId, have, coaTags, coaLeadId);
  return (existing?.status as PipelineLeadStatus | undefined) ?? 'NEW';
}

/**
 * Append the tags not in `have` (best-effort, logged on failure) with the
 * tenant-scoped, de-duplicating UPDATE.
 */
async function appendMissingTags(
  ctx: InboundContext,
  leadId: string,
  tenantId: string,
  have: string[],
  tags: string[],
  coaLeadId: string
): Promise<void> {
  const missing = tags.filter((t) => !have.includes(t));
  if (missing.length > 0) {
    try {
      // Idempotent at write time: the `missing` list was decided from a read
      // that a concurrent sync may already have outdated, and Prisma's `push`
      // never dedupes, so two syncs would store the same tag twice. Merge the
      // distinct values inside one UPDATE (order-preserving) instead. Scoped by
      // id AND tenant on the same client every other query in this router uses.
      await ctx.prismaWithTenant.$executeRaw`
        UPDATE "leads"
        SET "tags" = ARRAY(
          SELECT u.tag
          FROM unnest("tags" || ${missing}::text[]) WITH ORDINALITY AS u(tag, ord)
          GROUP BY u.tag
          ORDER BY MIN(u.ord)
        )
        WHERE "id" = ${leadId} AND "tenantId" = ${tenantId}
      `;
    } catch (err) {
      console.warn('[inbound.syncPipelineLead] tag merge failed:', {
        leadId,
        coaLeadId,
        error: err instanceof Error ? err.message : err,
      });
    }
  }
}

/** What the sync did to the lead's outreach slug; null when COA sent none. */
interface OutreachSlugChange {
  readonly slug: string;
  readonly changed: boolean;
  /** The slug before this call; only meaningful when `changed`. */
  readonly previous: string | null;
}

/**
 * The event time that versions a slug write: COA's `stageChangedAt` as a UTC ISO
 * string, or null when it is missing or not a valid date. A null version may only
 * fill a NULL slug, never replace a stored one.
 */
export function outreachSlugEventTime(stageChangedAt: unknown): string | null {
  if (typeof stageChangedAt !== 'string' || stageChangedAt === '') return null;
  const time = new Date(stageChangedAt);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

/**
 * Set the lead's outreach slug in one tenant-scoped statement that also returns the
 * previous value (no row back = nothing written). The write is versioned by the COA
 * event time (`outreachSlugEventAt`), compared in the same UPDATE: it lands when the
 * stored slug is NULL, or when this event is newer than the one that wrote the stored
 * slug. A retry of an older event therefore never puts back a slug a newer event set,
 * whether or not the older event's audit note was saved, and an event without a usable
 * time only fills a NULL slug. Raw SQL like the tag merge: the domain Lead does not
 * carry the slug. A failure is a retryable 500, so COA resends rather than losing it.
 */
async function applyOutreachSlug(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string
): Promise<OutreachSlugChange | null> {
  const slug = input.outreachSlug;
  if (slug === undefined) return null;
  const eventAt = outreachSlugEventTime(input.stageChangedAt);
  try {
    const rows = await ctx.prismaWithTenant.$queryRaw<Array<{ previous: string | null }>>`
      UPDATE "leads" AS l
      SET "outreachSlug" = ${slug},
        "outreachSlugEventAt" = (${eventAt}::timestamptz AT TIME ZONE 'UTC'),
        "updatedAt" = NOW()
      FROM (
        SELECT "id", "outreachSlug" AS previous FROM "leads"
        WHERE "id" = ${leadId} AND "tenantId" = ${tenantId}
        FOR UPDATE
      ) AS old
      WHERE l."id" = old."id"
        AND (l."outreachSlug" IS NULL
          OR (${eventAt}::timestamptz IS NOT NULL
            AND (l."outreachSlugEventAt" IS NULL
              OR l."outreachSlugEventAt" < (${eventAt}::timestamptz AT TIME ZONE 'UTC'))))
      RETURNING old.previous
    `;
    const row = rows[0];
    // A newer event with the same slug moves the version on without changing the slug.
    return row && row.previous !== slug
      ? { slug, changed: true, previous: row.previous }
      : { slug, changed: false, previous: slug };
  } catch (err) {
    console.error('[inbound.syncPipelineLead] outreach slug write failed:', {
      leadId,
      coaLeadId: input.coaLeadId,
      error: err instanceof Error ? err.message : err,
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Lead outreach slug could not be saved',
      cause: err,
    });
  }
}

/** Audit metadata for the slug: what was sent, whether it changed, and from what. */
function outreachSlugMetadata(change: OutreachSlugChange | null): Prisma.InputJsonObject {
  if (!change) return {};
  return change.changed
    ? {
        outreachSlug: change.slug,
        outreachSlugChanged: true,
        previousOutreachSlug: change.previous,
      }
    : { outreachSlug: change.slug, outreachSlugChanged: false };
}

/**
 * Correct an existing lead's company from the listing name to the trading name, only
 * when the caller opted in (`applyCompany`). The write is a tenant-scoped
 * compare-and-set on the stored listing name, so a name someone edits between the
 * read and the write is never overwritten (`applied: false`). A failure is a
 * retryable 500, like the slug write.
 */
async function applyCompanyChange(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  change: CompanyChange | null
): Promise<CompanyChangeResult | null> {
  if (!change) return null;
  if (input.applyCompany !== true) return { ...change, applied: false };
  try {
    // The rename and its note commit together: neither can exist without the other,
    // so a later failure in the sync can never leave an untraced rename.
    const applied = await ctx.prismaWithTenant.$transaction(async (tx) => {
      const { count } = await tx.lead.updateMany({
        where: { id: leadId, tenantId, company: change.from },
        data: { company: change.to },
      });
      if (count !== 1) return false;
      await tx.leadActivity.create({
        data: companyCorrectionNote(input, leadId, tenantId, { ...change, applied: true }),
      });
      return true;
    });
    return { ...change, applied };
  } catch (err) {
    console.error('[inbound.syncPipelineLead] company correction failed:', {
      leadId,
      coaLeadId: input.coaLeadId,
      error: err instanceof Error ? err.message : err,
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Lead company could not be corrected',
      cause: err,
    });
  }
}

/** Audit metadata for the company: how COA chose it, and any correction considered. */
function companyMetadata(
  input: InboundPipelineLeadInput,
  change: CompanyChangeResult | null
): Prisma.InputJsonObject {
  return {
    ...(input.listingName === undefined ? {} : { listingName: input.listingName }),
    ...(input.companySource === undefined ? {} : { companySource: input.companySource }),
    ...(input.companyFlagged === undefined ? {} : { companyFlagged: input.companyFlagged }),
    ...(change
      ? {
          companyChange: { from: change.from, to: change.to, applied: change.applied },
        }
      : {}),
  };
}

/** True when COA reported a win the CRM has not converted (the sync never does). */
function isConversionPending(requested: PipelineLeadStatus, status: PipelineLeadStatus): boolean {
  return requested === 'CONVERTED' && status !== 'CONVERTED';
}

/**
 * Tag a COA win `coa-won` so a human converts it in the CRM. Skipped when the
 * lead is already CONVERTED. Same idempotent, tenant-scoped append as the COA
 * tags; reads the current tags so a lead already carrying it is not rewritten.
 */
async function tagCoaWon(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  status: PipelineLeadStatus
): Promise<void> {
  if (input.status !== 'CONVERTED' || status === 'CONVERTED') return;
  await appendCoaTag(ctx, input, leadId, tenantId, COA_WON_TAG);
}

/** Tag a lead COA reported qualified that the CRM score gate refused. */
async function tagCoaQualified(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  refusal: QualificationRefusal | null
): Promise<void> {
  if (!refusal) return;
  await appendCoaTag(ctx, input, leadId, tenantId, COA_QUALIFIED_TAG);
}

async function appendCoaTag(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  tag: string
): Promise<void> {
  const lead = await ctx.prismaWithTenant.lead.findFirst({
    where: { id: leadId, tenantId },
    select: { tags: true },
  });
  const have: string[] = Array.isArray(lead?.tags) ? (lead.tags as string[]) : [];
  await appendMissingTags(ctx, leadId, tenantId, have, [tag], input.coaLeadId);
}

function describePipelineSync(
  input: InboundPipelineLeadInput,
  from: PipelineLeadStatus,
  to: PipelineLeadStatus,
  refusal: QualificationRefusal | null
): { title: string; description: string } {
  return describePipelineSyncCopy({
    firstName: input.firstName,
    lastName: input.lastName,
    company: input.company,
    email: input.email,
    coaStage: input.coaStage,
    stageChangedAt: input.stageChangedAt,
    from,
    to,
    conversionPending: isConversionPending(input.status, to),
    refusal,
    wonTag: COA_WON_TAG,
    qualifiedTag: COA_QUALIFIED_TAG,
  });
}

/** The note is dated when COA moved the lead, never in the future. */
function pipelineSyncEventTime(stageChangedAt: string): Date {
  const now = new Date();
  const at = new Date(stageChangedAt);
  return Number.isNaN(at.getTime()) || at > now ? now : at;
}

/** Audit NOTE + idempotency marker for a COA pipeline sync. Best-effort. */
async function recordPipelineSync(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  from: PipelineLeadStatus,
  to: PipelineLeadStatus,
  syncKey: string,
  refusal: QualificationRefusal | null,
  slugChange: OutreachSlugChange | null,
  companyChange: CompanyChangeResult | null
): Promise<void> {
  try {
    // Existence check + insert must be atomic per syncKey: two concurrent
    // requests both pass the early `prior` lookup, so serialise them on a
    // transaction-scoped advisory lock (released at commit) and re-check on
    // `tx`. Only the marker is locked (short, no external calls); the status
    // walk stays outside because its compare-and-set writes refuse stale
    // moves, so a duplicated walk is a harmless no-op.
    await ctx.prismaWithTenant.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${syncKey}, 0))`;
      const existing = await tx.leadActivity.findFirst({
        where: { leadId, tenantId, metadata: { path: ['syncKey'], equals: syncKey } },
        select: { id: true },
      });
      if (existing) return;
      const copy = describePipelineSync(input, from, to, refusal);
      await tx.leadActivity.create({
        data: {
          type: 'NOTE',
          title: copy.title,
          description: copy.description,
          timestamp: pipelineSyncEventTime(input.stageChangedAt),
          userName: COA_SYNC_USER,
          leadId,
          tenantId,
          metadata: {
            source: 'coa-pipeline-sync',
            coaLeadId: input.coaLeadId,
            coaStage: input.coaStage,
            status: input.status,
            stageChangedAt: input.stageChangedAt,
            fromStatus: from,
            toStatus: to,
            ...(isConversionPending(input.status, to)
              ? { coaWon: true, conversionPending: true, appliedStatus: to }
              : {}),
            ...(refusal
              ? {
                  qualificationPending: true,
                  ...(refusal.score !== undefined ? { qualificationScore: refusal.score } : {}),
                  ...(refusal.minScore !== undefined
                    ? { qualificationMinScore: refusal.minScore }
                    : {}),
                }
              : {}),
            ...outreachSlugMetadata(slugChange),
            ...companyMetadata(input, companyChange),
            syncKey,
          } as Prisma.InputJsonObject,
        },
      });
    });
  } catch (err) {
    console.warn('[inbound.syncPipelineLead] audit note failed:', {
      leadId,
      syncKey,
      error: err instanceof Error ? err.message : err,
    });
  }
}

/**
 * The NOTE written in the same transaction as a company rename, so every rename has
 * its own trace whatever happens to the rest of the sync (repeat, concurrent copy,
 * a later retryable failure).
 */
function companyCorrectionNote(
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  change: CompanyChangeResult
): Prisma.LeadActivityUncheckedCreateInput {
  return {
    type: 'NOTE',
    title: 'Company name corrected from COA',
    description: `Company changed from "${change.from}" (the listing name) to "${change.to}".`,
    timestamp: new Date(),
    userName: COA_SYNC_USER,
    leadId,
    tenantId,
    metadata: {
      source: 'coa-company-correction',
      coaLeadId: input.coaLeadId,
      ...companyMetadata(input, change),
    } as Prisma.InputJsonObject,
  };
}

/**
 * `dryRun: true`: one tenant-scoped read, no writes. Reports whether the lead exists
 * and the company correction a real run would consider. The status walk is not
 * simulated (it depends on the qualification rule and concurrent writers).
 */
async function previewPipelineSync(
  ctx: InboundContext,
  input: InboundPipelineLeadInput,
  tenantId: string
): Promise<InboundPipelineLeadOutput> {
  const lead = await ctx.prismaWithTenant.lead.findFirst({
    where: { tenantId, email: input.email.trim().toLowerCase() },
    select: { id: true, company: true, status: true },
  });
  const status = (lead?.status as PipelineLeadStatus | undefined) ?? 'NEW';
  const change = lead ? planCompanyChange(lead.company, input) : null;
  return {
    dryRun: true,
    leadId: lead?.id ?? '',
    tenantId,
    created: !lead,
    previousStatus: status,
    status,
    changed: false,
    conversionPending: false,
    qualificationPending: false,
    ...(change ? { companyChange: { ...change, applied: false } } : {}),
    // Only a planned correction can be written; with none, the opt-in changes nothing.
    wouldApplyCompany: change !== null && input.applyCompany === true,
  };
}

/**
 * Re-read the lead's status after a refused step. A throwing re-read is an
 * infrastructure failure: log the cause and surface a retryable 500 rather
 * than letting a raw error escape.
 */
async function rereadStatusAfterFailure(
  ctx: InboundContext,
  leadId: string,
  tenantId: string,
  step: PipelineLeadStatus,
  stepError: { message: string }
): Promise<{ status: string } | null> {
  try {
    return await ctx.prismaWithTenant.lead.findFirst({
      where: { id: leadId, tenantId },
      select: { status: true },
    });
  } catch (err) {
    console.error('[inbound.syncPipelineLead] status re-read failed:', {
      leadId,
      step,
      stepError: stepError.message,
      error: err instanceof Error ? err.message : err,
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Lead status could not be confirmed after a failed update',
      cause: err,
    });
  }
}

/** Why the CRM refused to qualify a lead COA reported as qualified. */
interface QualificationRefusal {
  readonly score?: number;
  readonly minScore?: number;
}

/**
 * The real qualify operation refused on the minimum-score rule. Detected by the
 * error's `reason` discriminator (LeadScoreBelowMinimumError, code
 * VALIDATION_ERROR), never by its message.
 */
function asScoreRefusal(error: unknown): QualificationRefusal | null {
  const e = error as { reason?: unknown; score?: unknown; minScore?: unknown } | null;
  if (e?.reason !== 'LEAD_SCORE_BELOW_MINIMUM') return null;
  return {
    score: typeof e.score === 'number' ? e.score : undefined,
    minScore: typeof e.minScore === 'number' ? e.minScore : undefined,
  };
}

interface PipelineWalk {
  readonly status: PipelineLeadStatus;
  readonly moved: boolean;
  readonly refusal: QualificationRefusal | null;
}

/**
 * Apply one ladder step. QUALIFIED goes through the real qualify operation (it
 * enforces the minimum score, emits LeadQualifiedEvent and compare-and-sets the
 * status); every other step is a plain status change.
 */
function applyPipelineStep(
  leadService: ReturnType<typeof getLeadService>,
  leadId: string,
  step: PipelineLeadStatus,
  input: InboundPipelineLeadInput
) {
  if (step !== 'QUALIFIED') return leadService.changeLeadStatus(leadId, step, COA_SYNC_USER);
  // A reply stage is an inbound reply, which the AI score does not block. Any other COA
  // stage (COA's own QUALIFIED is a pre-contact audit verdict) qualifies only automatically,
  // so the minimum score applies.
  if (isCoaReplyStage(input.coaStage)) {
    return leadService.qualifyLead(
      leadId,
      COA_SYNC_USER,
      `replied (COA stage ${input.coaStage.trim().toUpperCase()})`,
      { basis: 'INBOUND_REPLY' }
    );
  }
  return leadService.qualifyLead(
    leadId,
    COA_SYNC_USER,
    `COA lead ${input.coaLeadId} reached ${input.coaStage} at ${input.stageChangedAt}`,
    { basis: 'AUTOMATIC' }
  );
}

/**
 * Forward-only walk. A score refusal of the QUALIFIED step stops the walk where
 * it is (no later step, no direct status set); a concurrent move re-reads and
 * replans; anything else surfaces as before.
 */
async function walkPipeline(
  ctx: InboundContext,
  leadService: ReturnType<typeof getLeadService>,
  input: InboundPipelineLeadInput,
  leadId: string,
  tenantId: string,
  currentStatus: PipelineLeadStatus
): Promise<PipelineWalk> {
  let pending = planPipelineSteps(currentStatus, effectivePipelineTarget(input));
  let status: PipelineLeadStatus = currentStatus;
  let moved = false;
  let replans = 0;
  while (pending.length > 0) {
    const step = pending[0] as PipelineLeadStatus;
    const result = await applyPipelineStep(leadService, leadId, step, input);
    if (result.isFailure) {
      const refusal = step === 'QUALIFIED' ? asScoreRefusal(result.error) : null;
      if (refusal) return { status, moved, refusal };
      // A concurrent sync of the same lead may have moved it first, which
      // turns this step into an invalid transition or a compare-and-set
      // conflict. Re-read: if the lead moved, replan from where it is now.
      const now = await rereadStatusAfterFailure(ctx, leadId, tenantId, step, result.error);
      if (now && now.status !== status && replans < 3) {
        replans += 1;
        status = now.status as PipelineLeadStatus;
        pending = planPipelineSteps(now.status, effectivePipelineTarget(input));
        continue;
      }
      throwStepFailure(leadId, step, result.error);
    }
    status = step;
    moved = true;
    pending = pending.slice(1);
  }
  return { status, moved, refusal: null };
}

/**
 * A refusal the lead's own movement cannot explain. Infrastructure failures are
 * retryable server errors (COA must not treat them as permanent); only a
 * refused transition is a client error.
 */
function throwStepFailure(
  leadId: string,
  step: PipelineLeadStatus,
  error: { code?: string; message: string }
): never {
  if (error.code === 'PERSISTENCE_ERROR' || error.code === 'EXTERNAL_SERVICE_ERROR') {
    console.error('[inbound.syncPipelineLead] status update failed:', {
      leadId,
      step,
      error: error.message,
    });
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: error.message });
  }
  throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
}

/**
 * Writes the call task or the meeting of a booking. A failure is logged here and sent back
 * without its details, so that the booking is sent again.
 */
async function saveBooking<T>(
  what: string,
  submissionId: string,
  write: () => Promise<T>
): Promise<T> {
  try {
    return await write();
  } catch (err) {
    console.error(`[inbound.logCallBooking] ${what} not saved:`, {
      submissionId,
      error: err instanceof Error ? err.message : err,
    });
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The booking could not be saved. Send it again.',
    });
  }
}

/** One booked call as its meeting and history entry need it. */
interface BookedCall {
  readonly input: InboundCallBookingInput;
  readonly displayName: string;
  readonly tenantId: string;
  readonly ownerId: string;
  readonly leadId: string;
  readonly taskId: string;
  readonly meetingId: string;
  readonly historyId: string;
}

/** Whether an earlier send of this booking was answered with "slot taken". */
async function slotWasTaken(prisma: PrismaClient, call: BookedCall): Promise<boolean> {
  const answered = await prisma.leadActivity.findFirst({
    where: { tenantId: call.tenantId, id: call.historyId },
    select: { metadata: true },
  });
  const metadata = answered?.metadata as { noMeeting?: string } | null | undefined;
  return metadata?.noMeeting === 'slot_taken';
}

/** Saves the meeting once. False when the slot was refused: the owner already has a meeting then. */
async function saveMeeting(
  prisma: PrismaClient,
  call: BookedCall,
  slot: { startTime: Date; endTime: Date }
): Promise<boolean> {
  const { input, tenantId, meetingId } = call;
  const { count } = await saveBooking('meeting', input.submissionId, () =>
    prisma.appointment.createMany({
      skipDuplicates: true,
      data: {
        id: meetingId,
        title: `Discovery call — ${call.displayName}`,
        description: input.notes ?? null,
        notes: input.notes ?? null,
        ...slot,
        appointmentType: 'CALL',
        status: 'SCHEDULED',
        tenantId,
        organizerId: call.ownerId,
        externalCalendarId: `${BOOKING_EXTERNAL_ID_PREFIX}${input.submissionId}`,
      },
    })
  );
  if (count > 0) return true;
  const stored = await prisma.appointment.findFirst({
    where: { tenantId, id: meetingId },
    select: { id: true },
  });
  return stored !== null;
}

/** The call task's words: the call itself, or a request to rebook when it reached us late. */
function callTaskText(input: InboundCallBookingInput, displayName: string, late: boolean) {
  const notes = input.notes ? `\n\n${input.notes}` : '';
  if (late) {
    return {
      title: `Rebook discovery call — ${displayName} (${input.callDate} ${input.callTime} UTC)`,
      description: `This call was booked for ${input.callDate} at ${input.callTime} UTC but reached us late. Contact them to rebook.${notes}`,
    };
  }
  return {
    title: `Discovery call — ${displayName}`,
    description: `Scheduled discovery call with ${displayName}${notes}`,
  };
}

/** Logs a refused slot and tells the owner in the call task that no meeting was created. */
async function reportSlotTaken(
  prisma: PrismaClient,
  call: BookedCall,
  taskTitle: string
): Promise<void> {
  const { input, tenantId, leadId, taskId, displayName } = call;
  console.warn('[inbound.logCallBooking] no meeting: the slot overlaps another one', {
    leadId,
    submissionId: input.submissionId,
  });
  const notes = input.notes ? `\n\n${input.notes}` : '';
  // Only the task as it was written before: one the owner has edited since stays as it is.
  await saveBooking('call task', input.submissionId, () =>
    prisma.task.updateMany({
      where: { tenantId, id: taskId, title: taskTitle },
      data: {
        title: `Call without a meeting, slot taken — ${displayName}`,
        description: `They booked a call for ${input.callDate} at ${input.callTime} UTC, but you already have a meeting then, so none was created. Contact them to agree a time.${notes}`,
        // They are waiting for a time now, not on the day of the call.
        dueDate: new Date(),
      },
    })
  );
}

/**
 * Tells the owner in the app that a booked call has no meeting, because the customer may believe
 * it is confirmed. It has the id of the task, so a repeat adds no second one, and it points at the
 * lead, so an erasure of the customer's data finds it.
 */
async function alertOwner(
  prisma: PrismaClient,
  call: BookedCall,
  noMeeting: InboundCallBookingOutput['noMeeting']
): Promise<void> {
  if (!noMeeting) return;
  const { input, tenantId, ownerId, leadId, taskId, displayName } = call;
  const why =
    noMeeting === 'slot_taken' ? 'you already have a meeting then' : 'the booking reached us late';
  await bestEffort('alert', { leadId, submissionId: input.submissionId }, () =>
    prisma.notification.createMany({
      skipDuplicates: true,
      data: {
        id: taskId,
        tenantId,
        recipientId: ownerId,
        channel: 'IN_APP',
        subject: `Booked call without a meeting — ${displayName}`,
        body: `They booked a call for ${input.callDate} at ${input.callTime} UTC, but ${why}. Contact them to agree a time.`,
        priority: 'HIGH',
        status: 'PENDING',
        category: 'ALERTS',
        sourceType: 'lead',
        sourceId: leadId,
        metadata: { notificationType: 'task_assigned', actionUrl: `/leads/${leadId}` },
      },
    })
  );
}

/** The history entry of a booking, which says so when the slot was taken. */
function bookingHistory(call: BookedCall, noMeeting: InboundCallBookingOutput['noMeeting']) {
  const { input, displayName, meetingId } = call;
  const durationMinutes = input.durationMinutes ?? 30;
  const text =
    noMeeting === 'slot_taken'
      ? {
          title: `Call requested, slot taken — ${displayName}`,
          description: `Call requested for ${input.callDate} at ${input.callTime} UTC. No meeting was created: the owner already has one then.`,
        }
      : {
          title: `Discovery call booked — ${displayName}`,
          description: `Discovery call booked for ${input.callDate} at ${input.callTime} UTC (${durationMinutes} min)`,
        };
  return {
    ...text,
    id: call.historyId,
    type: 'MEETING' as const,
    timestamp: new Date(),
    userName: 'System (portal)',
    leadId: call.leadId,
    tenantId: call.tenantId,
    metadata: {
      source: 'discovery-call-booking',
      submissionId: input.submissionId,
      callDate: input.callDate,
      callTime: input.callTime,
      durationMinutes,
      ...(input.notes ? { notes: input.notes } : {}),
      ...(noMeeting ? { noMeeting } : { appointmentId: meetingId }),
      taskId: call.taskId,
    },
  };
}

/** The history entry or alert of a booking: a failed write is logged and never fails it. */
async function bestEffort(
  what: string,
  ids: { leadId: string; submissionId: string },
  write: () => Promise<unknown>
): Promise<void> {
  try {
    await write();
  } catch (err) {
    console.warn(`[inbound.logCallBooking] ${what} create failed:`, {
      ...ids,
      error: err instanceof Error ? err.message : err,
    });
  }
}

export const inboundRouter = createTRPCRouter({
  /**
   * Create a Lead from a portal /discover submission.
   *
   * Behaviour:
   *   - 401 UNAUTHORIZED  — missing or wrong bearer
   *   - 500 INTERNAL      — env not configured (secret / tenant / user / service)
   *   - 200               — created (returns leadId, created: true)
   *   - 200               — idempotent retry with same submissionId
   *                          returns existing leadId, created: false
   *
   * The portal stores the returned `leadId` on its Supabase
   * `discover_submissions.crm_lead_id` column for downstream correlation.
   */
  createLead: inboundProcedure
    .input(inboundLeadSchema)
    .mutation(async ({ ctx, input }): Promise<InboundLeadOutput> => {
      const { tenantId, ownerId } = ctx.inbound;
      const leadService = getLeadService(ctx);

      // The inbox event is stored before any processing (one per submission id).
      const now = new Date();
      const enquiry = {
        tenantId,
        submissionId: input.submissionId,
        receivedAt: receivedAtOf(input.submissionPayload, now),
        actor: normaliseActor(input.actorClass, input.actorReason),
      };
      await recordEnquiry(ctx.prismaWithTenant, enquiry);
      const sourceTimeKnown = hasSourceTime(input.submissionPayload, now);
      const startTimer = (leadId: string) =>
        startReplyTimer(ctx.prismaWithTenant, { ...enquiry, ownerId, leadId });

      // Idempotency: check for an existing Lead with the same email + the
      // submissionId tag. We use the email index first (cheap) and fall
      // through to tag match. (LeadService.createLead also rejects
      // duplicate emails, so this guards against accidental dedupe loss.)
      const submissionTag = `${SUBMISSION_TAG_PREFIX}${input.submissionId}`;
      try {
        const existing = await ctx.prismaWithTenant.lead.findFirst({
          where: {
            tenantId,
            email: input.email,
            tags: { has: submissionTag },
          },
          select: { id: true, phone: true },
        });
        if (existing) {
          await noteUnreadPhoneOnRetry(
            ctx.prismaWithTenant,
            {
              leadId: existing.id,
              tenantId,
              sourceId: input.submissionId,
              savedPhone: existing.phone,
            },
            input.phone
          );
          // Same submission again: fills a lead stored before the columns, never moves a value.
          await stampLead(ctx.prismaWithTenant, existing.id, tenantId, enquiry, {
            existingLead: true,
            sourceTimeKnown,
            sameSubmission: true,
          });
          await startTimer(existing.id);
          return {
            leadId: existing.id,
            tenantId,
            submissionId: input.submissionId,
            created: false,
          };
        }
      } catch (e) {
        // If the dedup query fails (e.g. tags isn't a string[] yet),
        // fall through to LeadService which has its own email-dedup.
        console.warn('[inbound] dedup lookup failed:', e instanceof Error ? e.message : e);
      }

      const tags = [PORTAL_TAG, submissionTag, ...(input.extraTags ?? [])];

      const { phone, unread } = readEnquiryPhone(input.phone);
      const result = await leadService.createLead({
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        company: input.company,
        phone,
        source: 'WEBSITE',
        location: input.location,
        website: input.website,
        tags,
        ownerId,
        tenantId,
      });

      if (result.isFailure) {
        // If LeadService rejected for duplicate email, return the existing
        // lead (best-effort lookup). Otherwise surface as BAD_REQUEST.
        const message = result.error.message;
        if (/already exists/i.test(message)) {
          const existing = await ctx.prismaWithTenant.lead.findFirst({
            where: { tenantId, email: input.email },
            select: { id: true },
          });
          if (existing) {
            await recordSubmission(ctx, input, existing.id, tenantId, true);
            // A duplicate email is ANOTHER enquiry: the older lead keeps its own received time
            // and class (its creating call, or a replay of that submission, stamps them).
            await startTimer(existing.id);
            return {
              leadId: existing.id,
              tenantId,
              submissionId: input.submissionId,
              created: false,
            };
          }
        }
        throw new TRPCError({ code: 'BAD_REQUEST', message });
      }

      await stampLead(ctx.prismaWithTenant, result.value.id.value, tenantId, enquiry);
      await noteUnreadPhone(
        ctx.prismaWithTenant,
        { leadId: result.value.id.value, tenantId, sourceId: input.submissionId },
        unread
      );
      await startTimer(result.value.id.value);

      queueInboundLeadAi(
        ctx,
        tenantId,
        result.value.id.value,
        `portal-lead-${result.value.id.value}`
      );

      if (input.submissionPayload || input.attribution) {
        await recordSubmission(ctx, input, result.value.id.value, tenantId, false);
      }

      return {
        leadId: result.value.id.value,
        tenantId,
        submissionId: input.submissionId,
        created: true,
      };
    }),

  /**
   * Log a discovery-call booking from the leangency portal.
   *
   * Behaviour:
   *   - 401 UNAUTHORIZED — missing or wrong bearer
   *   - 500 INTERNAL     — env not configured (secret / tenant / user / service)
   *   - 400 BAD_REQUEST  — invalid callDate/callTime or domain validation failure
   *   - 500              — the appointment or its task could not be saved: send it again
   *   - 200              — lead upserted, appointment + task + activity attached
   *                         (appointmentId null for a call that reached us late, or whose
   *                         slot overlaps another meeting of the owner; noMeeting says which)
   *   - 200              — the same submissionId again returns the same ids and noMeeting
   *
   * Idempotency: the appointment, task and activity ids are derived from the booking, and a
   * row that is already there is skipped. So a second send, even at the same moment, adds
   * nothing, and a send after a failure adds only what is missing. Bookings stored before
   * that are found by Appointment.externalCalendarId (`booking:<submissionId>`).
   */
  logCallBooking: inboundProcedure
    .input(inboundCallBookingSchema)
    .mutation(async ({ ctx, input }): Promise<InboundCallBookingOutput> => {
      const { tenantId, ownerId } = ctx.inbound;

      // --- Step 2: compute call start/end -----------------------------------------
      const durationMs = (input.durationMinutes ?? 30) * 60 * 1000;
      const startTime = parseCallDateTime(input.callDate, input.callTime);
      const endTime = new Date(startTime.getTime() + durationMs);

      // A booking is an enquiry: its one inbox event is stored before any processing.
      const enquiry = {
        tenantId,
        submissionId: input.submissionId,
        receivedAt: receivedAtOf({ receivedAt: input.receivedAt }),
      };
      await recordEnquiry(ctx.prismaWithTenant, enquiry);

      // --- Step 3: upsert Lead by email -------------------------------------------
      const bookingTag = `booking:${input.submissionId}`;
      const tags = [PORTAL_TAG, BOOKING_TAG, bookingTag, ...(input.extraTags ?? [])];

      const { leadId, leadCreated } = await upsertLeadByEmail(ctx, {
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        company: input.company,
        phone: input.phone,
        location: input.location,
        website: input.website,
        tags,
        origin: { id: input.submissionId, tag: bookingTag },
        ownerId,
        tenantId,
      });
      if (leadCreated) queueInboundLeadAi(ctx, tenantId, leadId, `call-booking-${leadId}`);
      // Runs on a retry too, so an event left waiting by an earlier failure is finished.
      await startReplyTimer(ctx.prismaWithTenant, { ...enquiry, ownerId, leadId });

      // --- Step 4: idempotency — check if appointment already exists ---------------
      const externalId = `${BOOKING_EXTERNAL_ID_PREFIX}${input.submissionId}`;
      const existingAppointment = await ctx.prismaWithTenant.appointment.findFirst({
        where: { tenantId, externalCalendarId: externalId },
        select: {
          id: true,
        },
      });

      const bookedIds = bookingIds(tenantId, input.submissionId);
      if (existingAppointment && existingAppointment.id !== bookedIds.meeting) {
        // Stored before the ids were derived: its task can only be found by title.
        const existingTask = await ctx.prismaWithTenant.task.findFirst({
          where: {
            tenantId,
            leadId,
            title: {
              startsWith: 'Discovery call —',
            },
          },
          select: { id: true },
        });

        return {
          leadId,
          tenantId,
          submissionId: input.submissionId,
          leadCreated: false,
          appointmentId: existingAppointment.id,
          taskId: existingTask?.id ?? null,
        };
      }

      // --- Steps 5–7: appointment, task and history entry ---------------------------
      const displayName =
        [input.firstName, input.lastName].filter(Boolean).join(' ').trim() || input.email;

      // A booking re-sent after its time had passed is our delay: no meeting is put in the
      // past (nor marked as a no-show), the owner is asked to rebook. A booking that already
      // has its meeting or its call task was on time, however late this send is.
      const past = !existingAppointment && startTime.getTime() < Date.now();
      const late =
        past &&
        !(await ctx.prismaWithTenant.task.findFirst({
          where: { tenantId, id: bookedIds.callTask },
          select: { id: true },
        }));

      // Step 5: Create reminder Task, first: it must be there even when the meeting cannot be saved.
      // A failure here or in step 6 is thrown, so the booking is sent again.
      const taskId = late ? rebookTaskId(tenantId, input.submissionId) : bookedIds.callTask;
      const taskData = {
        id: taskId,
        ...callTaskText(input, displayName, late),
        dueDate: late ? new Date() : startTime,
        priority: 'HIGH' as const,
        status: 'PENDING' as const,
        tenantId,
        ownerId,
        leadId,
      };
      await saveBooking('call task', input.submissionId, () =>
        ctx.prismaWithTenant.task.createMany({ data: taskData, skipDuplicates: true })
      );

      // Step 6: Create Appointment. The slot can also be refused because the owner already has a
      // meeting then. Sending it again would not help, so the call keeps its task and no meeting,
      // and the task, the history and the answer say so.
      const booked: BookedCall = {
        input,
        displayName,
        tenantId,
        ownerId,
        leadId,
        taskId,
        meetingId: bookedIds.meeting,
        historyId: bookedIds.history,
      };
      let noMeeting: InboundCallBookingOutput['noMeeting'];
      // A repeat answers like the first send: a slot that was taken stays without a meeting, also
      // when it has become free or has passed since, because they were told to agree a time.
      if (!existingAppointment && (await slotWasTaken(ctx.prismaWithTenant, booked))) {
        noMeeting = 'slot_taken';
      } else if (past) {
        noMeeting = 'late';
      } else if (!(await saveMeeting(ctx.prismaWithTenant, booked, { startTime, endTime }))) {
        noMeeting = 'slot_taken';
        await reportSlotTaken(ctx.prismaWithTenant, booked, taskData.title);
      }
      await alertOwner(ctx.prismaWithTenant, booked, noMeeting);
      const appointmentId = noMeeting ? null : bookedIds.meeting;

      // Step 7: Create LeadActivity
      const saveHistory = () =>
        ctx.prismaWithTenant.leadActivity.createMany({
          data: bookingHistory(booked, noMeeting),
          skipDuplicates: true,
        });
      // A repeat reads a taken slot from this entry, so that one has to be saved.
      if (noMeeting === 'slot_taken') {
        await saveBooking('history', input.submissionId, saveHistory);
      } else {
        await bestEffort('LeadActivity', { leadId, submissionId: input.submissionId }, saveHistory);
      }

      return {
        leadId,
        tenantId,
        submissionId: input.submissionId,
        leadCreated,
        appointmentId,
        ...(noMeeting ? { noMeeting } : {}),
        taskId,
      };
    }),

  /**
   * Create a support Ticket from a portal client problem/change report.
   *
   * Behaviour:
   *   - 401 UNAUTHORIZED — missing or wrong bearer
   *   - 500 INTERNAL     — env not configured (secret / tenant / user / service)
   *   - 200              — ticket created (`created: true`)
   *   - 200              — repeat `requestId` returns the existing ticket (`created: false`)
   *
   * Idempotency: the creating SYSTEM_EVENT TicketActivity stores
   * `systemEventData.requestId`; Ticket has no external-id column.
   */
  logSupportTicket: inboundProcedure
    .input(inboundSupportTicketSchema)
    .mutation(async ({ ctx, input }): Promise<InboundSupportTicketOutput> => {
      const { tenantId } = ctx.inbound;
      const ticketService = ctx.services?.ticket;
      if (!ticketService) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Ticket service not available',
        });
      }

      // Serialize per requestId: without the lock two concurrent retries both miss the lookup
      // and create duplicate tickets. The ticket and its marker are written on the SAME
      // transaction client, so they commit or roll back together; the lock is released at
      // commit. A marker failure therefore rethrows (rolling the ticket back) instead of
      // leaving a ticket with no marker for the next retry to duplicate.
      const lockKey = `support:${input.requestId}`;
      return ctx.prismaWithTenant.$transaction(
        async (tx): Promise<InboundSupportTicketOutput> => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;

          const prior = await tx.ticketActivity.findFirst({
            where: {
              tenantId,
              systemEventType: SUPPORT_EVENT_TYPE,
              systemEventData: { path: ['requestId'], equals: input.requestId },
            },
            select: { ticketId: true },
          });
          if (prior) {
            return { ticketId: prior.ticketId, created: false } as InboundSupportTicketOutput;
          }

          const defaultSla = await tx.sLAPolicy.findFirst({
            where: { tenantId, isDefault: true },
            select: { id: true },
          });
          const contactName =
            [input.firstName, input.lastName].filter(Boolean).join(' ').trim() || input.email;

          let ticket: { id: string };
          try {
            ticket = await ticketService.create(
              {
                subject: input.subject.slice(0, 200),
                description: input.message,
                priority: input.category === 'bug' ? 'HIGH' : 'MEDIUM',
                contactName: contactName.slice(0, 100),
                contactEmail: input.email,
                slaPolicyId: defaultSla?.id,
                tenantId,
              },
              tx
            );
          } catch (err) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: err instanceof Error ? err.message : 'Failed to create ticket',
            });
          }

          try {
            await tx.ticketActivity.create({
              data: {
                ticketId: ticket.id,
                tenantId,
                type: 'SYSTEM_EVENT',
                content: `Portal support request ${input.requestId}`,
                authorName: 'System (portal)',
                authorRole: 'System',
                channel: 'PORTAL',
                systemEventType: SUPPORT_EVENT_TYPE,
                systemEventData: {
                  requestId: input.requestId,
                  ...(input.category ? { category: input.category } : {}),
                  ...(input.company ? { tenantSlug: input.company } : {}),
                  ...(input.source ? { source: input.source } : {}),
                  ...(input.extraTags ? { tags: input.extraTags } : {}),
                },
              },
            });
          } catch (err) {
            // Without this marker a retry would create a duplicate ticket, so the ticket
            // must not survive on its own: rethrow and let the transaction roll back.
            console.error('[inbound.logSupportTicket] idempotency marker failed:', {
              ticketId: ticket.id,
              requestId: input.requestId,
              error: err instanceof Error ? err.message : err,
            });
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to record the support request; please retry',
            });
          }

          return { ticketId: ticket.id, created: true };
        },
        { maxWait: 10_000, timeout: 30_000 }
      );
    }),

  /**
   * Sync a COA (outbound prospecting) lead into the CRM funnel.
   *
   * Behaviour:
   *   - 401 UNAUTHORIZED — missing or wrong bearer
   *   - 500 INTERNAL     — env not configured (secret / tenant / user / service)
   *   - 400 BAD_REQUEST  — LeadService refused a status step (invalid transition)
   *   - 500 INTERNAL     — persistence/infrastructure failure (retryable)
   *   - QUALIFIED is reached via LeadService.qualifyLead (minimum-score rule,
   *     LeadQualifiedEvent, compare-and-set). A score refusal stops the walk at
   *     CONTACTED, tags `coa-qualified`, notes it, and reports `qualificationPending`.
   *   - 200              — lead upserted by (tenant, email); status moved forward
   *                         only, never to CONVERTED (a COA win stops at NEGOTIATING,
   *                         is tagged `coa-won`, and reports `conversionPending`);
   *                         `changed` says whether anything moved.
   *
   * Idempotency: the audit NOTE LeadActivity carries metadata.syncKey
   * `coa-sync:<coaLeadId>:<coaStage>:<status>`. A repeat of that key returns early with
   * changed:false before any status call. Tags and the audit note are
   * best-effort (logged, not thrown).
   *
   * Outreach slug: when `outreachSlug` is sent it is written (tenant-scoped) if
   * the stored one is NULL or was written by an older event (`outreachSlugEventAt`,
   * from stageChangedAt), and the audit note records it. A retry of an older event
   * cannot revert a newer slug. A failed write is a retryable 500. Absent = untouched.
   *
   * Company (trading-name fix): `listingName`, `companySource` and `companyFlagged` go
   * into the audit note. An EXISTING lead's company is replaced by `company` only when
   * the request sends `applyCompany: true` AND the stored company is still exactly the
   * listing name (a tenant-scoped compare-and-set). A name a user edited is never
   * overwritten. `companyChange` in the answer says what was considered and whether it
   * was applied.
   *
   * `dryRun: true` writes nothing: one tenant-scoped read, answered with `dryRun: true`,
   * `created` = would create, the current status, the `companyChange` a real run would
   * consider (applied false) and `wouldApplyCompany`. The status walk is not simulated.
   */
  syncPipelineLead: inboundProcedure
    .input(inboundPipelineLeadSchema)
    .mutation(async ({ ctx, input }): Promise<InboundPipelineLeadOutput> => {
      const { tenantId, ownerId } = ctx.inbound;
      if (input.dryRun === true) return previewPipelineSync(ctx, input, tenantId);
      const leadService = getLeadService(ctx);

      const coaLeadTag = `${COA_LEAD_TAG_PREFIX}${input.coaLeadId}`;
      const coaTags = [COA_PIPELINE_TAG, coaLeadTag];

      // --- Step 1: upsert by (tenant, email) ---------------------------------
      const { leadId, leadCreated, existingCompany } = await upsertLeadByEmail(ctx, {
        email: input.email,
        firstName: input.firstName,
        lastName: input.lastName,
        company: input.company,
        phone: input.phone,
        location: input.location,
        website: input.website,
        tags: coaTags,
        origin: { id: input.coaLeadId, tag: coaLeadTag },
        ownerId,
        tenantId,
        source: 'EMAIL',
      });

      let currentStatus: PipelineLeadStatus = 'NEW';
      if (!leadCreated) {
        currentStatus = await mergeCoaTags(ctx, leadId, tenantId, coaTags, input.coaLeadId);
      }

      // --- Step 3: idempotency ------------------------------------------------
      // coaStage is in the key: MEETING_BOOKED and a later PROPOSAL_READY both map to
      // NEGOTIATING, and the second must still get its own audit note.
      // stageChangedAt is in it too: COA sends the time of the latest event INTO
      // the stage, so a retry of the same entry is still deduplicated, while a
      // lead that genuinely re-enters the stage later (after being reopened)
      // gets a new transition instead of being suppressed for ever.
      // The key uses the REQUESTED status, not the capped one: it names COA's
      // event (a retry sends the identical payload, so it dedupes identically),
      // and keying on the capped value would collide a won event with a genuine
      // NEGOTIATING entry made at the same stage and time.
      const syncKey = `coa-sync:${input.coaLeadId}:${input.coaStage}:${input.status}:${input.stageChangedAt}`;
      const prior = await ctx.prismaWithTenant.leadActivity.findFirst({
        where: { leadId, tenantId, metadata: { path: ['syncKey'], equals: syncKey } },
        select: { id: true, metadata: true },
      });
      // Versioned by the event time, so a repeat or a late retry can only fill a NULL
      // slug and never put back one a newer event set. No new audit note is written
      // for a repeat.
      const slugChange = await applyOutreachSlug(ctx, input, leadId, tenantId);
      // Like the slug, the company correction runs before the repeat check: a
      // backfill resends payloads COA already synced, and must still correct them.
      // A new lead was created with the trading name, so only an existing one is
      // considered.
      const companyChange = leadCreated
        ? null
        : await applyCompanyChange(
            ctx,
            input,
            leadId,
            tenantId,
            planCompanyChange(existingCompany, input)
          );
      // A rename lands together with its own note (applyCompanyChange): a later step
      // (status walk, tagging) can still fail with a retryable 500, and the retry then
      // plans nothing, because the stored name is no longer the listing name.
      const companyField = companyChange ? { companyChange } : {};
      // The last contact (MVP-010), forward-only and before the repeat check, like the slug.
      await applyLastContact(ctx.prismaWithTenant, input, leadId, tenantId);
      // The lead's AI work (scoring, qualification, next best action), from the lead as now
      // stored, so a corrected company is what the agents read. Fire-and-forget; a re-sync of
      // a lead whose fields have not changed queues nothing (deterministic job ids).
      queueInboundLeadAi(ctx, tenantId, leadId, `coa-sync-${leadId}`);
      if (prior) {
        const priorMeta = prior.metadata as { qualificationPending?: unknown } | null;
        return {
          leadId,
          tenantId,
          created: leadCreated,
          previousStatus: currentStatus,
          status: currentStatus,
          changed: false,
          conversionPending: isConversionPending(input.status, currentStatus),
          qualificationPending: priorMeta?.qualificationPending === true,
          ...companyField,
        };
      }

      // --- Step 2: forward-only walk through LeadService ----------------------
      const { status, moved, refusal } = await walkPipeline(
        ctx,
        leadService,
        input,
        leadId,
        tenantId,
        currentStatus
      );

      await tagCoaWon(ctx, input, leadId, tenantId, status);
      await tagCoaQualified(ctx, input, leadId, tenantId, refusal);

      // Always record THIS request's audit note and syncKey marker so a retry of
      // the same key short-circuits, even when another writer did the moving or
      // the qualification was refused; recordPipelineSync is idempotent per
      // syncKey because the early `prior` lookup above skips a repeat.
      await recordPipelineSync(
        ctx,
        input,
        leadId,
        tenantId,
        currentStatus,
        status,
        syncKey,
        refusal,
        slugChange,
        companyChange
      );

      return {
        leadId,
        tenantId,
        created: leadCreated,
        previousStatus: currentStatus,
        status,
        changed: moved,
        conversionPending: isConversionPending(input.status, status),
        qualificationPending: refusal !== null,
        ...companyField,
      };
    }),
});
