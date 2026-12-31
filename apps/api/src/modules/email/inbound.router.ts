/**
 * Inbound Email Router
 *
 * Handles email CRUD operations using Prisma persistence.
 * Inbound webhooks parse emails via InboundEmailParser from @intelliflow/adapters.
 * Outbound mail (sendEmail, forward) leaves through the sender's own mailbox
 * via dispatchUserMail (PG-207, ADR-085).
 *
 * @module api/modules/email
 * @task IFC-173 - Inbound email parsing endpoint
 * @task PG-141 - Email compose & history page (UI type contracts)
 * @task PG-084 - Full email client integration (OAuth, real send/receive)
 * @task PG-207 - Email settings, user mailboxes and bounce handling
 * @artifact apps/api/src/modules/email/inbound.router.ts
 */

import { Prisma, emailDraftRuleWhere } from '@intelliflow/db';
import { findUnfilledPlaceholders, withoutDesignHeader } from '@intelliflow/domain';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { timingSafeEqual } from 'node:crypto';
import {
  canonicalJsonStringify,
  computeInboundEmailWebhookSignature,
  INBOUND_EMAIL_SIGNATURE_HEADER,
} from './inbound-webhook-signature';
import {
  assertEmailVerified,
  createTRPCRouter,
  publicProcedure,
  tenantProcedure,
  verifiedTenantProcedure,
} from '../../trpc';
import { MarkAsReadInputSchema, GetUnreadCountsInputSchema } from '@intelliflow/validators';
import { sendUserEmailInputSchema, type SendUserEmailResultDto } from '@intelliflow/validators';
// Import from adapters - using any cast for module resolution compatibility
import * as adapters from '@intelliflow/adapters';
import {
  emailAttachmentStorage,
  emailRuntimeDeps,
  ownMail,
  emailViewerOf,
  visibleMail,
  type EmailRouterCtx,
} from './email-access';
import { createTenantWhereClause } from '../../security/tenant-context';
import { sanitizeEmailHtml } from './email-html-sanitizer';
import { dispatchUserMail } from './mailbox-sender';
import { directionOf } from './email-direction';
import { htmlToText } from './photo-signature';
import { forwardsUnsentAuroraDraft, sendComposedEmail } from '../contact/reply-draft-compose';
import { assertNoGaps, replyDraftIdOf } from '../contact/reply-draft.router';
import { isUnsentAuroraDraft } from './aurora-draft';
const InboundEmailParser = (adapters as any).InboundEmailParser;

/**
 * PG-207 (ADR-085): user mail (sendEmail, forward) leaves only through the
 * user's own mailbox via dispatchUserMail. The old module-level outbound
 * service — which fell back to the mock provider in production and recorded
 * SENT for mail that never left — is gone.
 */
const SENT_FOLDER_STATUSES = ['SENT', 'DELIVERED', 'OPENED', 'CLICKED', 'BOUNCED', 'FAILED'];
/** Lifetime of a signed attachment download link. */
const ATTACHMENT_LINK_SECONDS = 300;
/** How much of a stored mail is read for the few words a list shows. */
const PREVIEW_SOURCE_LENGTH = 20_000;

// ============================================================================
// Input Schemas
// ============================================================================

const InboundEmailWebhookSchema = z.object({
  // SendGrid format
  headers: z.string().optional(),
  dkim: z.string().optional(),
  to: z.string().optional(),
  html: z.string().optional(),
  from: z.string().optional(),
  text: z.string().optional(),
  sender_ip: z.string().optional(),
  spam_report: z.string().optional(),
  envelope: z.string().optional(),
  attachments: z.string().optional(),
  subject: z.string().optional(),
  spam_score: z.string().optional(),
  charsets: z.string().optional(),
  SPF: z.string().optional(),

  // Raw email format (alternative)
  rawEmail: z.string().optional(),

  // Provider identification
  provider: z.enum(['sendgrid', 'mailgun', 'postmark', 'raw']).optional(),
});

const ProcessEmailInputSchema = z.object({
  emailId: z.string(),
  action: z.enum(['archive', 'spam', 'delete', 'permanentDelete', 'forward']),
  forwardTo: z.email().optional(),
});

const EXCLUDABLE_FOLDERS = ['drafts', 'trash', 'spam'] as const;

const ListEmailsInputSchema = z.object({
  folder: z.string().optional(),
  label: z.string().optional(),
  search: z.string().optional(),
  status: z
    .enum(['PENDING', 'SENT', 'DELIVERED', 'OPENED', 'CLICKED', 'BOUNCED', 'FAILED'])
    .optional(),
  caseId: z.string().optional(),
  threadId: z.string().optional(),
  contactId: z.string().optional(),
  /** PG-084: only the mail logged to this lead (email_records.metadata.leadId; no column). */
  leadId: z.string().min(1).max(64).optional(),
  /**
   * PG-084: folders whose mail is left out, by the database, before the page is cut. A lead's or a
   * contact's history asks for drafts, trash and spam; archived mail stays. `total` and `hasMore`
   * count only the rows that are returned.
   */
  excludeFolders: z.array(z.enum(EXCLUDABLE_FOLDERS)).max(EXCLUDABLE_FOLDERS.length).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  /**
   * PG-084: the next page of a lead's or contact's history (with excludeFolders), as the
   * `nextCursor` of the page before: strictly behind this (createdAt, id) in the newest-first
   * order. A cursor, not an offset, so mail that left the list meanwhile (moved to Trash) cannot
   * make the next page skip mail nobody has seen.
   */
  before: z.object({ createdAt: z.string().datetime(), id: z.string().min(1).max(64) }).optional(),
});

// ============================================================================
// Response Types
// ============================================================================

export interface ParsedEmailResponse {
  id: string;
  from: {
    address: string;
    name?: string;
  };
  to: Array<{
    address: string;
    name?: string;
  }>;
  cc?: Array<{
    address: string;
    name?: string;
  }>;
  subject: string;
  textBody?: string;
  htmlBody?: string;
  attachments: Array<{
    id: string;
    filename: string;
    contentType: string;
    size: number;
    /** An inline image (shown in the body through its `cid:`), not a file to list. */
    isInline: boolean;
    contentId: string | null;
    /** True when the file is fetched from the mail provider on demand (not stored in Aurora). */
    onDemand: boolean;
  }>;
  threadId?: string;
  /** PG-084: the lead timeline entry this mail was logged as (Log to contact, sync, Compose). */
  leadActivityId?: string;
  /** PG-084: which way the mail went, by the rule "Log to contact" uses (never guessed from To). */
  direction: 'inbound' | 'outbound';
  isReply: boolean;
  isForward: boolean;
  isDraft: boolean;
  /** Owner 25/12: a reply Aurora drafted, so Compose lets no gap in it go out. */
  isAuroraReply: boolean;
  /** Sent in the workspace's design: only a draft that came from an AI reply, not every agent's. */
  hasReplyDesign: boolean;
  /** Only ever set for the owner's own draft, in `getEmail`. */
  bcc?: ReturnType<typeof parseRecipients>;
  spamScore?: number;
  receivedAt: string;
  status: string;
  isRead: boolean;
  readAt: string | null;
  labels: string[];
  /** PG-207: how many recipients of a sent email bounced ("Partly bounced" when > 0 and not BOUNCED). */
  bouncedRecipientCount: number;
}

// ============================================================================
// Helpers: Map Prisma EmailRecord to ParsedEmailResponse
// ============================================================================

export function mapEmailRecord(record: any): ParsedEmailResponse {
  const metadata = (record.metadata as Record<string, any>) ?? {};
  // Mail synced or imported from a provider keeps its text in body (its HTML, if any, is bodyHtml):
  // an address like <ada@example.invalid> in that text is not markup.
  const textInBody = metadata.source === 'outlook-sync' || metadata.source === 'coa-import';
  const isHtml =
    metadata.isHtml ??
    (!textInBody && typeof record.body === 'string' && /<[a-z][\s\S]*>/i.test(record.body));
  // A synced mail keeps the provider's HTML in bodyHtml (and its text in body); older mail and mail
  // composed here keep HTML in body. Either way it is sanitised again on the way out.
  const html = sanitizeEmailHtml(record.bodyHtml ?? (isHtml ? record.body : null));
  return {
    id: record.id,
    from: { address: record.fromEmail, name: metadata.fromName },
    to: parseRecipients(record.toEmail),
    cc: record.ccEmails ? parseRecipients(record.ccEmails) : undefined,
    subject: record.subject,
    // HTML kept in body is never shown as text, even when it sanitises to nothing.
    textBody: isHtml && !record.bodyHtml ? undefined : record.body,
    htmlBody: html ?? undefined,
    attachments: (record.attachments ?? []).map((a: any) => ({
      id: a.id,
      filename: a.fileName,
      contentType: a.fileType,
      size: a.fileSize,
      isInline: a.isInline === true,
      contentId: a.contentId ?? null,
      onDemand: Boolean(a.providerAttachmentId),
    })),
    threadId: metadata.threadId,
    leadActivityId:
      typeof metadata.leadActivityId === 'string' ? metadata.leadActivityId : undefined,
    direction: directionOf(record),
    isReply: !!metadata.isReply,
    isForward: !!metadata.isForward,
    isDraft: !!metadata.isDraft,
    isAuroraReply: isUnsentAuroraDraft(record),
    hasReplyDesign: isUnsentAuroraDraft(record) && replyDraftIdOf(metadata) !== null,
    spamScore: metadata.spamScore,
    receivedAt: (record.sentAt ?? record.createdAt).toISOString(),
    status: record.status,
    isRead: record.isRead ?? false,
    readAt: record.readAt ? record.readAt.toISOString() : null,
    labels: Array.isArray(metadata.labels) ? metadata.labels : [],
    bouncedRecipientCount: Array.isArray(metadata.bouncedRecipients)
      ? metadata.bouncedRecipients.length
      : 0,
  };
}

function parseRecipients(str: string): Array<{ address: string; name?: string }> {
  return str
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((address) => ({ address }));
}

// ============================================================================
// Helpers: Build listEmails where-clause filters
// ============================================================================

/**
 * One page of mail plus its total, limited to what the caller may read (register #64).
 *
 * A lead or contact page runs in ONE repeatable-read transaction: the caller's access to that lead
 * (and contact) is checked with the transaction's own client, and the page and the total are read
 * in the same snapshot, so a reassignment before or during the read cannot leak the old owner
 * anything. Every row of such a page is logged to that person, so once the caller may open them
 * the only per-row rule left is the draft rule, which goes into the page and the count as a plain
 * predicate: no id list, no cap, so the total and hasMore count every qualifying mail.
 * Out of scope in that snapshot, the page is empty.
 */
async function readVisiblePage(
  ctx: unknown,
  where: any,
  input: {
    leadId?: string;
    contactId?: string;
    limit: number;
    offset: number;
    before?: { createdAt: string; id: string };
  },
  /** A history page: cursor-paged, one extra row read to know whether more follows. */
  history = false
): Promise<[any[], number]> {
  const prisma = (ctx as any).prisma;
  // The history cursor: strictly behind (createdAt, id) in the (createdAt desc, id desc) order.
  const behind = input.before
    ? (() => {
        const at = new Date(input.before.createdAt);
        return {
          OR: [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: input.before.id } }],
        };
      })()
    : null;
  const page = (db: any, scoped: any): Promise<[any[], number]> =>
    Promise.all([
      db.emailRecord.findMany({
        where: history && behind ? { ...scoped, AND: [...scoped.AND, behind] } : scoped,
        include: { attachments: true },
        // id breaks ties: mail sync stores the provider's receive time, so two mails can share one
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: input.limit + (history ? 1 : 0),
        ...(history ? {} : { skip: input.offset }),
      }),
      db.emailRecord.count({ where: scoped }),
    ]);

  if (!input.leadId && !input.contactId) {
    const visible = await visibleMail(ctx);
    return page(prisma, { ...where, AND: [...(where.AND ?? []), visible] });
  }

  const tenant = (ctx as any).tenant;
  return prisma.$transaction(
    async (tx: any): Promise<[any[], number]> => {
      // The caller's own scope, read in the page's snapshot: a lead or contact of a colleague (or
      // another tenant) opens nothing, whatever mail was linked to it meanwhile.
      if (input.leadId) {
        const lead = await tx.lead.findFirst({
          where: createTenantWhereClause(tenant, { id: input.leadId }),
          select: { id: true },
        });
        if (!lead) return [[], 0];
      }
      if (input.contactId) {
        const contact = await tx.contact.findFirst({
          where: createTenantWhereClause(tenant, { id: input.contactId }),
          select: { id: true },
        });
        if (!contact) return [[], 0];
      }
      const draftRule = emailDraftRuleWhere(emailViewerOf(ctx).userId);
      return page(tx, { ...where, AND: [...(where.AND ?? []), draftRule] });
    },
    { isolationLevel: 'RepeatableRead' }
  );
}

function applyFolderFilter(where: any, folder: string, userId: string): void {
  const folderLower = folder.toLowerCase();
  if (folderLower === 'sent') {
    where.userId = userId;
    // PG-207: bounced and failed sends stay visible in Sent (with a status badge).
    where.status = { in: SENT_FOLDER_STATUSES };
  } else if (folderLower === 'drafts') {
    // A draft is private to the person writing it.
    where.userId = userId;
    where.metadata = { path: ['isDraft'], equals: true };
  } else if (folderLower === 'spam') {
    where.metadata = { path: ['isSpam'], equals: true };
  } else if (folderLower === 'trash') {
    where.metadata = { path: ['isTrashed'], equals: true };
  } else if (folderLower === 'archive') {
    where.metadata = { path: ['isArchived'], equals: true };
  }
  // 'inbox' needs no DB-level filter; app-layer filtering below
  // excludes archived, trashed, spam, and draft emails
}

/** The metadata flag each excludable folder is made of. */
const FOLDER_FLAG: Record<(typeof EXCLUDABLE_FOLDERS)[number], string> = {
  drafts: 'isDraft',
  trash: 'isTrashed',
  spam: 'isSpam',
};

/**
 * Leaves the given folders out in the query itself. A flag counts as not set when its key is
 * missing or false: Prisma's JSON path NOT drops rows whose key is missing (SQL NULL), so this is
 * said in positive terms (AnyNull matches a missing key and a null metadata column).
 */
function applyExcludeFolders(
  where: any,
  folders: ReadonlyArray<(typeof EXCLUDABLE_FOLDERS)[number]>
): void {
  for (const folder of new Set(folders)) {
    const flag = FOLDER_FLAG[folder];
    where.AND = [
      ...(where.AND ?? []),
      {
        OR: [
          { metadata: { path: [flag], equals: Prisma.AnyNull } },
          { metadata: { path: [flag], equals: false } },
        ],
      },
    ];
  }
}

function applyLabelFilter(where: any, label: string): void {
  const labelCondition = {
    metadata: { path: ['labels'], array_contains: [label] },
  };
  // Combine with existing metadata filter (from folder) via AND
  if (where.metadata) {
    const folderCondition = { metadata: where.metadata };
    delete where.metadata;
    where.AND = [...(where.AND ?? []), folderCondition, labelCondition];
  } else {
    where.AND = [...(where.AND ?? []), labelCondition];
  }
}

// ============================================================================
// Security: Inbound webhook signature verification (SEC-004)
// ============================================================================
//
// SEC-004 (High, unauthenticated-webhook-spoofing): `webhook` below is a
// publicProcedure — reachable by anyone on the internet — that previously
// persisted any caller-supplied payload as a `DELIVERED` email into whichever
// tenant's domain matched the `to` address (routing is now by mailbox, see `resolveMailboxForInboundEmail`
// / `storeEmail`). That let an unauthenticated party forge inbox content for a
// known tenant (internal-phishing / inbox-flooding). We now require every
// inbound-webhook call to carry an HMAC-SHA256 signature computed with a
// shared secret, verified BEFORE any parsing or persistence occurs, and we
// fail CLOSED (reject) whenever the secret is unconfigured, the header is
// absent, or the signature does not match.

// The signing algorithm lives in ./inbound-webhook-signature (no tRPC/Prisma
// imports) so the E2E spec can sign live requests with the same code.
export { canonicalJsonStringify, computeInboundEmailWebhookSignature };

/**
 * Verify the `x-inbound-email-signature` header against an HMAC-SHA256 of the
 * canonical (key-sorted) JSON body, keyed by `INBOUND_EMAIL_WEBHOOK_SECRET`.
 *
 * Fail-closed: returns false (never throws) for every unverifiable case —
 * missing secret, missing header, malformed hex, or length/content mismatch —
 * so the caller can uniformly reject with 401 UNAUTHORIZED.
 */
function verifyInboundEmailWebhookSignature(
  input: z.infer<typeof InboundEmailWebhookSchema>,
  req: Request | undefined
): boolean {
  const secret = process.env.INBOUND_EMAIL_WEBHOOK_SECRET;
  if (!secret) return false;

  const signature = req?.headers?.get?.(INBOUND_EMAIL_SIGNATURE_HEADER);
  if (!signature) return false;

  const expectedHex = computeInboundEmailWebhookSignature(input, secret);

  try {
    const providedBuf = Buffer.from(signature, 'hex');
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    // timingSafeEqual throws on length mismatch — guard explicitly so a
    // short/malformed header can't short-circuit into a thrown error path.
    return providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);
  } catch {
    return false;
  }
}

/** PG-084: one page of a lead's or contact's history, with the cursor on its last row. */
function historyPage(emails: any[], total: number, more: boolean) {
  const last = emails[emails.length - 1];
  return {
    emails: emails.map(mapEmailRecord),
    total,
    hasMore: more,
    nextCursor:
      more && last ? { createdAt: new Date(last.createdAt).toISOString(), id: last.id } : null,
  };
}

// ============================================================================
// Router Implementation
// ============================================================================

const parser = new InboundEmailParser();

export const inboundEmailRouter = createTRPCRouter({
  /**
   * Webhook endpoint for receiving inbound emails
   * This is a public endpoint that email providers call
   */
  webhook: publicProcedure
    .input(InboundEmailWebhookSchema)
    .mutation(
      async ({ input, ctx }): Promise<{ success: boolean; emailId: string; stored: boolean }> => {
        // SEC-004: fail-closed signature check runs BEFORE the try/catch below
        // (which rewraps errors as INTERNAL_SERVER_ERROR) so an unauthenticated
        // or forged request surfaces as 401 UNAUTHORIZED and is never parsed or
        // persisted.
        if (!verifyInboundEmailWebhookSignature(input, ctx.req)) {
          throw new TRPCError({
            code: 'UNAUTHORIZED',
            message: 'Invalid or missing inbound email webhook signature',
          });
        }

        try {
          let rawEmail: string;

          // Handle different provider formats
          if (input.rawEmail) {
            rawEmail = input.rawEmail;
          } else if (input.provider === 'sendgrid' || input.headers) {
            rawEmail = reconstructSendGridEmail(input);
          } else if (input.provider === 'mailgun') {
            rawEmail = input.rawEmail || '';
          } else {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Unable to parse email format',
            });
          }

          // Parse the email
          const parsed = parser.parse(rawEmail);

          // Check for spam
          if (parsed.spamScore && parsed.spamScore >= 70) {
            console.warn('Spam email detected', {
              emailId: parsed.id,
              spamScore: parsed.spamScore,
              from: parsed.headers.from.address,
            });
            return { success: true, emailId: parsed.id, stored: false };
          }

          // Store email in the tenant of the mailbox it was sent to
          const stored = await storeEmail(parsed, ctx, input.envelope);

          // Mail with no single mailbox is acknowledged, so the provider doesn't retry it, and dropped.
          if (!stored) return { success: true, emailId: parsed.id, stored: false };

          // Process attachments
          if (parsed.attachments.length > 0) {
            await processAttachments(stored.emailId, stored.tenantId, parsed.attachments, ctx);
          }

          return { success: true, emailId: stored.emailId, stored: true };
        } catch (error) {
          console.error('Failed to process inbound email', error);
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'Failed to process inbound email',
            cause: error,
          });
        }
      }
    ),

  /**
   * Get parsed email by ID
   */
  getEmail: tenantProcedure
    .input(z.object({ emailId: z.string() }))
    .query(async ({ input, ctx }): Promise<ParsedEmailResponse | null> => {
      // Register #64: personal mail is private; see packages/db/src/email-visibility.ts.
      const visible = await visibleMail(ctx, [input.emailId]);
      const record = await (ctx as any).prisma.emailRecord.findFirst({
        where: {
          id: input.emailId,
          tenantId: (ctx as any).tenant.tenantId,
          AND: [visible],
        },
        include: { attachments: true },
      });
      if (!record) return null;
      const email = mapEmailRecord(record);
      if (!email.isDraft) return email;
      // A draft is private to the person writing it, and they need all of it back.
      if (record.userId !== (ctx as any).user.userId) return null;
      return {
        ...email,
        bcc: record.bccEmails ? parseRecipients(record.bccEmails) : undefined,
      };
    }),

  /**
   * List emails with folder/search/status filtering
   */
  listEmails: tenantProcedure.input(ListEmailsInputSchema).query(
    async ({
      input,
      ctx,
    }): Promise<{
      emails: ParsedEmailResponse[];
      total: number;
      hasMore: boolean;
      /** PG-084: where the next page of a lead's or contact's history starts; null at the end. */
      nextCursor?: { createdAt: string; id: string } | null;
    }> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const where: any = { tenantId };

      // Filter by status
      if (input.status) {
        where.status = input.status;
      }

      // Filter by folder via metadata
      if (input.folder) {
        applyFolderFilter(where, input.folder, (ctx as any).user.userId);
      }

      // Filter by label in metadata.labels array
      if (input.label) {
        applyLabelFilter(where, input.label);
      }

      // Search by subject or body
      if (input.search) {
        where.OR = [
          { subject: { contains: input.search, mode: 'insensitive' } },
          { fromEmail: { contains: input.search, mode: 'insensitive' } },
          { toEmail: { contains: input.search, mode: 'insensitive' } },
        ];
      }

      // Filter by case/thread/contact
      if (input.caseId) where.dealId = input.caseId;
      if (input.contactId) where.contactId = input.contactId;
      if (input.threadId) where.metadata = { path: ['threadId'], equals: input.threadId };

      // PG-084: a lead has no email_records column; mail is linked to it by metadata.leadId (what
      // "Log to contact" and the sent-reply link write). The lead must be the caller's tenant's, so
      // another tenant's lead id reads nothing. Kept in AND so it never replaces a thread filter.
      if (input.leadId) {
        where.AND = [
          ...(where.AND ?? []),
          { metadata: { path: ['leadId'], equals: input.leadId } },
        ];
      }

      // PG-084: drafts, trash and spam are left out before the page is cut, so the page, the total,
      // hasMore and the cursor all count the same rows (a page of only drafts cannot hide older mail).
      if (input.excludeFolders?.length) applyExcludeFolders(where, input.excludeFolders);

      // Register #64: the rows AND the total only count mail this user may read.
      const history = Boolean(input.excludeFolders?.length);
      const [read, total] = await readVisiblePage(ctx, where, input, history);
      const emails = history ? read.slice(0, input.limit) : read;

      // PG-084: with excludeFolders the database has already left those out and archived mail stays,
      // so the page is returned as read and paged by a cursor on its last row (one extra row was
      // read to know whether more follows).
      if (history) return historyPage(emails, total, read.length > input.limit);

      // For inbox: exclude archived, trashed, spam, and draft emails in app layer
      // (Prisma JSON path NOT filters have SQL NULL issues with missing keys)
      const isInbox = !input.folder || input.folder.toLowerCase() === 'inbox';
      const filtered = isInbox
        ? emails.filter((e: any) => {
            const meta = (e.metadata as Record<string, any>) ?? {};
            return !meta.isArchived && !meta.isTrashed && !meta.isSpam && !meta.isDraft;
          })
        : emails;

      return {
        emails: filtered.map(mapEmailRecord),
        total: isInbox ? filtered.length : total,
        hasMore: isInbox ? false : input.offset + emails.length < total,
      };
    }
  ),

  /**
   * Process an email (archive, spam, delete, forward)
   */
  processEmail: tenantProcedure
    .input(ProcessEmailInputSchema)
    .mutation(async ({ input, ctx }): Promise<{ success: boolean }> => {
      const { emailId, action, forwardTo } = input;
      const tenantId = (ctx as any).tenant.tenantId;

      // Verify email belongs to tenant
      const existing = await (ctx as any).prisma.emailRecord.findFirst({
        where: { id: emailId, tenantId, AND: [await ownMail(ctx)] },
      });
      // Only the shared inbox (inbound mail has no owner) or the caller's own mail
      // (#962): another member's sent mail and drafts are not theirs to move,
      // delete or forward.
      if (!existing || (existing.userId && existing.userId !== (ctx as any).user.userId)) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Email not found' });
      }

      const currentMeta = (existing.metadata as Record<string, any>) ?? {};

      switch (action) {
        case 'archive':
          await (ctx as any).prisma.emailRecord.update({
            where: { id: emailId },
            data: {
              metadata: {
                ...currentMeta,
                isArchived: true,
                isTrashed: false,
                isSpam: false,
                isDraft: false,
              },
            },
          });
          break;
        case 'spam':
          await (ctx as any).prisma.emailRecord.update({
            where: { id: emailId },
            data: {
              metadata: {
                ...currentMeta,
                isSpam: true,
                isArchived: false,
                isTrashed: false,
                isDraft: false,
              },
            },
          });
          break;
        case 'delete':
          await (ctx as any).prisma.emailRecord.update({
            where: { id: emailId },
            data: {
              metadata: {
                ...currentMeta,
                isTrashed: true,
                isArchived: false,
                isSpam: false,
                isDraft: false,
              },
            },
          });
          break;
        case 'permanentDelete':
          await (ctx as any).prisma.emailRecord.delete({
            where: { id: emailId },
          });
          break;
        case 'forward': {
          if (!forwardTo) {
            throw new TRPCError({ code: 'BAD_REQUEST', message: 'Forward address required' });
          }
          // PG-207: a forward is user mail — verified sender, metered, sent from the
          // sender's own mailbox through the single send path (never the mock).
          assertEmailVerified(ctx as never);
          // An unsent reply Aurora drafted: forwarding it is one more way to send it with gaps.
          if (isUnsentAuroraDraft(existing)) {
            assertNoGaps(findUnfilledPlaceholders(existing.subject, existing.body));
          }
          await dispatchUserMail(
            ctx as unknown as EmailRouterCtx,
            sendUserEmailInputSchema.parse({
              to: [forwardTo],
              subject: `Fwd: ${existing.subject}`,
              htmlBody: existing.body,
              // IFC-315: forwarding an existing email is a service action, not marketing, and
              // this action has no way to ask the user, so it names its purpose explicitly.
              purpose: 'SERVICE',
            }),
            emailRuntimeDeps(ctx as unknown as EmailRouterCtx),
            { metadata: { isForward: true, originalEmailId: emailId } }
          );
          break;
        }
      }

      return { success: true };
    }),

  /**
   * Get email thread by thread ID (grouped by subject/metadata)
   */
  getThread: tenantProcedure
    .input(
      z.object({
        threadId: z.string(),
        limit: z.number().int().min(1).max(50).default(20),
      })
    )
    .query(
      async ({
        input,
        ctx,
      }): Promise<{
        threadId: string;
        subject: string;
        emails: ParsedEmailResponse[];
        participantCount: number;
      }> => {
        const tenantId = (ctx as any).tenant.tenantId;
        const userId = (ctx as any).user?.userId;

        // Query emails belonging to this thread via metadata. A reply still being written is
        // not part of the conversation: it opens in Compose, and only for whoever is writing it.
        const visible = await visibleMail(ctx);
        const threadEmails = await (ctx as any).prisma.emailRecord.findMany({
          where: {
            tenantId,
            AND: [
              visible,
              { metadata: { path: ['threadId'], equals: input.threadId } },
              {
                OR: [
                  { metadata: { path: ['isDraft'], equals: Prisma.AnyNull } },
                  { metadata: { path: ['isDraft'], equals: false } },
                ],
              },
            ],
          },
          include: { attachments: true },
          orderBy: { createdAt: 'asc' },
          take: input.limit,
        });
        let emails = threadEmails.filter((email: any) => !email.metadata?.isDraft);

        // Fallback: if no emails found by threadId, try looking up by email ID
        // This handles emails that don't have metadata.threadId set
        if (emails.length === 0) {
          const single = await (ctx as any).prisma.emailRecord.findFirst({
            where: { id: input.threadId, tenantId, AND: [visible] },
            include: { attachments: true },
          });
          if (single && (!single.metadata?.isDraft || single.userId === userId)) {
            emails = [single];
          }
        }

        // Collect unique participants
        const participants = new Set<string>();
        for (const email of emails) {
          participants.add(email.fromEmail);
          parseRecipients(email.toEmail).forEach((r) => participants.add(r.address));
          if (email.ccEmails) {
            parseRecipients(email.ccEmails).forEach((r) => participants.add(r.address));
          }
        }

        return {
          threadId: input.threadId,
          subject: emails[0]?.subject ?? '',
          emails: emails.map(mapEmailRecord),
          participantCount: participants.size,
        };
      }
    ),

  /**
   * Download attachment metadata
   */
  getAttachment: tenantProcedure
    .input(
      z.object({
        emailId: z.string(),
        attachmentId: z.string(),
      })
    )
    .query(
      async ({
        input,
        ctx,
      }): Promise<{
        filename: string;
        contentType: string;
        size: number;
        downloadUrl: string;
      } | null> => {
        const tenantId = (ctx as any).tenant.tenantId;

        // Single query: verify tenant ownership via tenantId on the attachment row
        // (EmailAttachment.tenantId is set at write time to match EmailRecord.tenantId)
        // An attachment is as private as its mail (register #64): the same query, through the
        // mail's visibility, so a file of mail the caller cannot read is not found.
        const attachment = await (ctx as any).prisma.emailAttachment.findFirst({
          where: {
            id: input.attachmentId,
            emailId: input.emailId,
            tenantId,
            email: { is: { AND: [await visibleMail(ctx, [input.emailId])] } },
          },
        });
        if (!attachment) return null;

        // Attachments sent from compose (PG-207) are private storage keys under the
        // tenant: they are served through a short-lived signed link.
        const storage = emailAttachmentStorage(ctx as unknown as EmailRouterCtx);
        const fileUrl: string | null = attachment.fileUrl;
        const downloadUrl =
          storage && fileUrl?.startsWith(`${tenantId}/`)
            ? await storage.emailAttachmentDownloadUrl(tenantId, fileUrl, ATTACHMENT_LINK_SECONDS)
            : fileUrl || `/api/email/attachments/${attachment.id}`;
        return {
          filename: attachment.fileName,
          contentType: attachment.fileType,
          size: attachment.fileSize,
          downloadUrl,
        };
      }
    ),

  /**
   * Send an email from the sender's own mailbox (PG-207, ADR-085).
   * Resolution, suppression, quota, attachments, MIME and the send itself are
   * `dispatchUserMail`; refusals carry `data.emailSendError` for compose.
   */
  // SECURITY (2026-06-16): email-verified users only, so IntelliFlow is never a spam relay.
  sendEmail: verifiedTenantProcedure
    .input(sendUserEmailInputSchema)
    .mutation(async ({ input, ctx }): Promise<SendUserEmailResultDto> => {
      const c = ctx as unknown as EmailRouterCtx;
      return sendComposedEmail(c, input, emailRuntimeDeps(c)); // MVP-012: links a drafted reply
    }),

  /**
   * Save email draft
   * Persists draft to EmailRecord with isDraft metadata flag.
   */
  saveDraft: tenantProcedure
    .input(
      z.object({
        id: z.string().optional(),
        to: z.array(z.email()).optional(),
        cc: z.array(z.email()).optional(),
        bcc: z.array(z.email()).optional(),
        subject: z.string().optional(),
        htmlBody: z.string().optional(),
        textBody: z.string().optional(),
        threadId: z.string().optional(),
        /** An agent wrote it, so its gaps must be filled before it is sent. Never taken off again. */
        aiDrafted: z.literal(true).optional(),
        /** The email a new draft forwards: a forward of Aurora's unsent words is Aurora's too. */
        forwardOfId: z.string().min(1).max(64).optional(),
      })
    )
    .mutation(async ({ input, ctx }): Promise<{ id: string; status: 'DRAFT' }> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const userId = (ctx as any).user.userId;

      if (input.id) {
        // Update existing draft
        const existing = await (ctx as any).prisma.emailRecord.findFirst({
          where: { id: input.id, tenantId },
        });
        // Only your own draft: never someone else's, or an email already sent.
        if (!existing || existing.userId !== userId || !existing.metadata?.isDraft) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Draft not found' });
        }

        await (ctx as any).prisma.emailRecord.update({
          where: { id: input.id },
          data: {
            subject: input.subject ?? existing.subject,
            body: input.htmlBody ?? existing.body,
            toEmail: input.to?.join(', ') ?? existing.toEmail,
            ccEmails: input.cc?.join(', ') ?? existing.ccEmails,
            bccEmails: input.bcc?.join(', ') ?? existing.bccEmails,
            metadata: {
              ...existing.metadata,
              isDraft: true,
              isHtml: true,
              textBody: input.textBody,
              threadId: input.threadId ?? existing.metadata?.threadId,
            },
          },
        });

        return { id: input.id, status: 'DRAFT' };
      }

      const aiDrafted =
        input.aiDrafted ||
        (!!input.forwardOfId &&
          (await forwardsUnsentAuroraDraft(ctx as unknown as EmailRouterCtx, input.forwardOfId)));

      // Create new draft
      const record = await (ctx as any).prisma.emailRecord.create({
        data: {
          subject: input.subject ?? '(No subject)',
          body: input.htmlBody ?? '',
          fromEmail: (ctx as any).user.email ?? 'noreply@intelliflow.com',
          toEmail: input.to?.join(', ') ?? '',
          ccEmails: input.cc?.join(', ') ?? null,
          bccEmails: input.bcc?.join(', ') ?? null,
          status: 'PENDING',
          tenantId,
          userId,
          metadata: {
            isDraft: true,
            isHtml: true,
            textBody: input.textBody,
            threadId: input.threadId,
            ...(aiDrafted ? { aiDrafted: true } : {}),
          },
        },
      });

      return { id: record.id, status: 'DRAFT' };
    }),

  /**
   * List email templates from database
   */
  listTemplates: tenantProcedure
    .input(
      z.object({
        category: z.string().optional(),
        search: z.string().optional(),
      })
    )
    .query(
      async ({
        input,
        ctx,
      }): Promise<
        Array<{
          id: string;
          name: string;
          subject: string;
          body: string;
          category: string;
          variables: string[];
        }>
      > => {
        const tenantId = (ctx as any).tenant.tenantId;
        const where: any = { tenantId, isActive: true };

        if (input.category) where.category = input.category;
        if (input.search) {
          where.OR = [
            { name: { contains: input.search, mode: 'insensitive' } },
            { subject: { contains: input.search, mode: 'insensitive' } },
          ];
        }

        const templates = await (ctx as any).prisma.emailTemplate.findMany({
          where,
          orderBy: { name: 'asc' },
        });

        return templates.map((t: any) => ({
          id: t.id,
          name: t.name,
          subject: t.subject,
          body: t.body,
          category: t.category,
          variables: Array.isArray(t.variables) ? t.variables : [],
        }));
      }
    ),

  /**
   * Mark email(s) as read
   * Marks a single email or all emails in a thread as read
   */
  markAsRead: tenantProcedure
    .input(MarkAsReadInputSchema)
    .mutation(async ({ input, ctx }): Promise<{ success: boolean }> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const prisma = (ctx as any).prisma;
      const now = new Date();
      const visible = await ownMail(ctx);

      if (input.threadId) {
        // Mark all emails in thread as read via metadata threadId
        await prisma.emailRecord.updateMany({
          where: {
            tenantId,
            AND: [visible],
            metadata: { path: ['threadId'], equals: input.threadId },
            isRead: false,
          },
          data: { isRead: true, readAt: now },
        });
      } else {
        await prisma.emailRecord.updateMany({
          where: { tenantId, AND: [visible], id: input.emailId, isRead: false },
          data: { isRead: true, readAt: now },
        });
      }
      return { success: true };
    }),

  markAsUnread: tenantProcedure
    .input(z.object({ emailId: z.string(), threadId: z.string().optional() }))
    .mutation(async ({ input, ctx }): Promise<{ success: boolean }> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const prisma = (ctx as any).prisma;
      const visible = await ownMail(ctx);

      if (input.threadId) {
        await prisma.emailRecord.updateMany({
          where: {
            tenantId,
            AND: [visible],
            metadata: { path: ['threadId'], equals: input.threadId },
            isRead: true,
          },
          data: { isRead: false, readAt: null },
        });
      } else {
        await prisma.emailRecord.updateMany({
          where: { tenantId, AND: [visible], id: input.emailId, isRead: true },
          data: { isRead: false, readAt: null },
        });
      }
      return { success: true };
    }),

  /**
   * Set labels on an email
   * Replaces the labels array in metadata
   */
  setLabels: tenantProcedure
    .input(
      z.object({
        emailId: z.string(),
        labels: z.array(z.string()),
      })
    )
    .mutation(async ({ input, ctx }): Promise<{ success: boolean }> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const prisma = (ctx as any).prisma;

      const existing = await prisma.emailRecord.findFirst({
        where: { id: input.emailId, tenantId, AND: [await ownMail(ctx)] },
      });
      if (!existing) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Email not found' });
      }

      const currentMeta = (existing.metadata as Record<string, any>) ?? {};
      await prisma.emailRecord.update({
        where: { id: input.emailId },
        data: {
          metadata: { ...currentMeta, labels: input.labels },
        },
      });

      return { success: true };
    }),

  /**
   * Get unread counts per folder
   * Returns a map of folder name → unread count
   */
  getUnreadCounts: tenantProcedure
    .input(GetUnreadCountsInputSchema)
    .query(async ({ input, ctx }): Promise<Record<string, number>> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const prisma = (ctx as any).prisma;
      const folders = input?.folders ?? ['inbox', 'sent', 'drafts', 'trash', 'spam'];

      const result: Record<string, number> = {};
      for (const folder of folders) result[folder] = 0;
      const visible = await visibleMail(ctx);

      const countQueries = folders.map(async (folder) => {
        const where: any = { tenantId, isRead: false, AND: [visible] };
        const folderLower = folder.toLowerCase();
        if (folderLower === 'sent') {
          where.userId = (ctx as any).user?.userId;
          where.status = { in: SENT_FOLDER_STATUSES };
        } else if (folderLower === 'drafts') {
          where.userId = (ctx as any).user?.userId;
          where.metadata = { path: ['isDraft'], equals: true };
        } else if (folderLower === 'spam') {
          where.metadata = { path: ['isSpam'], equals: true };
        } else if (folderLower === 'trash') {
          where.metadata = { path: ['isTrashed'], equals: true };
        }

        // Inbox: exclude archived/trashed/spam/draft. Computed as two DB-side
        // counts instead of loading every unread row into memory and filtering
        // in-app:
        //   inbox unread = (all unread) − (unread flagged archived/trashed/spam/draft)
        // We use POSITIVE `equals: true` filters (not `not: true`) because Prisma's
        // JSON-path negation treats a MISSING key as SQL NULL and would wrongly drop
        // rows. The flags are always written as booleans (see folder mutations
        // above), so `equals: true` is an exact mirror of the previous
        // `!meta.isArchived && …` truthiness test.
        if (folderLower === 'inbox') {
          const [totalUnread, flaggedUnread] = await Promise.all([
            prisma.emailRecord.count({ where }),
            prisma.emailRecord.count({
              where: {
                ...where,
                OR: [
                  { metadata: { path: ['isArchived'], equals: true } },
                  { metadata: { path: ['isTrashed'], equals: true } },
                  { metadata: { path: ['isSpam'], equals: true } },
                  { metadata: { path: ['isDraft'], equals: true } },
                ],
              },
            }),
          ]);
          return { folder, count: totalUnread - flaggedUnread };
        }

        return { folder, count: await prisma.emailRecord.count({ where }) };
      });

      const counts = await Promise.all(countQueries);
      for (const { folder, count } of counts) {
        result[folder] = count;
      }
      return result;
    }),

  /**
   * Look up a CRM entity (contact, lead, or account) by email address.
   * Used by the email hover card to show sender/recipient profile previews.
   * Returns the first match found in order: contact → lead → null.
   */
  lookupByEmail: tenantProcedure.input(z.object({ email: z.string().email() })).query(
    async ({
      input,
      ctx,
    }): Promise<{
      type: 'contact' | 'lead';
      id: string;
      name: string;
      email: string;
      title?: string | null;
      phone?: string | null;
      status: string;
      company?: string | null;
      avatarUrl?: string | null;
    } | null> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const prisma = (ctx as any).prisma;

      // 1. Check contacts first
      const contact = await prisma.contact.findFirst({
        where: { tenantId, email: input.email },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          title: true,
          phone: true,
          status: true,
          avatarUrl: true,
          account: { select: { name: true } },
        },
      });

      if (contact) {
        return {
          type: 'contact',
          id: contact.id,
          name: `${contact.firstName} ${contact.lastName}`.trim(),
          email: contact.email,
          title: contact.title,
          phone: contact.phone,
          status: contact.status,
          company: contact.account?.name ?? null,
          avatarUrl: contact.avatarUrl ?? null,
        };
      }

      // 2. Check leads
      const lead = await prisma.lead.findFirst({
        where: { tenantId, email: input.email },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          title: true,
          phone: true,
          status: true,
          company: true,
        },
      });

      if (lead) {
        return {
          type: 'lead',
          id: lead.id,
          name: `${lead.firstName} ${lead.lastName}`.trim(),
          email: lead.email,
          title: lead.title,
          phone: lead.phone,
          status: lead.status,
          company: lead.company,
          avatarUrl: null,
        };
      }

      return null;
    }
  ),

  /**
   * Get email storage usage for the current tenant
   * Sums email body sizes (via SQL octet_length) and attachment file sizes
   * Returns usage in bytes and the plan-tier limit
   */
  getStorageUsage: tenantProcedure.query(
    async ({
      ctx,
    }): Promise<{
      usedBytes: number;
      limitBytes: number;
      planTier: string;
    }> => {
      const tenantId = (ctx as any).tenant.tenantId;
      const prisma = (ctx as any).prisma;

      // Storage limits per plan tier (in bytes)
      const STORAGE_LIMITS: Record<string, number> = {
        // Portal-sourced free tier (ADR-070): no outbound email or AI, but inbound mail
        // still occupies storage. Explicit so it never inherits a paid allowance.
        PARTNER_FREE: 1 * 1024 * 1024 * 1024, // 1 GB
        STARTER: 5 * 1024 * 1024 * 1024, // 5 GB
        PROFESSIONAL: 25 * 1024 * 1024 * 1024, // 25 GB
        ENTERPRISE: 100 * 1024 * 1024 * 1024, // 100 GB
        CUSTOM: 100 * 1024 * 1024 * 1024, // 100 GB default
      };

      // 1. Sum email body sizes using SQL octet_length
      const bodyResult: Array<{ total: bigint | null }> = await prisma.$queryRaw`
        SELECT COALESCE(SUM(octet_length(body)), 0) AS total
        FROM email_records
        WHERE "tenantId" = ${tenantId}
      `;
      const bodyBytes = Number(bodyResult[0]?.total ?? 0);

      // 2. Sum attachment file sizes via Prisma aggregate
      const attachmentResult = await prisma.emailAttachment.aggregate({
        where: { tenantId },
        _sum: { fileSize: true },
      });
      const attachmentBytes = attachmentResult._sum.fileSize ?? 0;

      const usedBytes = bodyBytes + attachmentBytes;

      // 3. Plan tier lives on Tenant (ADR-070); Workspace is deprecated.
      const tenantRow = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true },
      });
      const planTier: string = tenantRow?.plan ?? 'STARTER';

      const limitBytes = STORAGE_LIMITS[planTier] ?? STORAGE_LIMITS.STARTER;

      return { usedBytes, limitBytes, planTier };
    }
  ),

  /**
   * Get recent messages involving a specific email address for the hover card.
   * Searches both sender (fromEmail) and recipient (toEmail) fields.
   * Returns the latest 3 emails involving that address.
   */
  getRelatedMessages: tenantProcedure
    .input(z.object({ email: z.string().email(), limit: z.number().min(1).max(5).default(3) }))
    .query(
      async ({
        input,
        ctx,
      }): Promise<
        Array<{
          id: string;
          subject: string;
          receivedAt: string;
          preview: string;
        }>
      > => {
        const tenantId = (ctx as any).tenant.tenantId;
        const prisma = (ctx as any).prisma;

        const emails = await prisma.emailRecord.findMany({
          where: {
            tenantId,
            AND: [await visibleMail(ctx)],
            OR: [
              { fromEmail: input.email },
              { toEmail: { contains: input.email, mode: 'insensitive' } },
            ],
          },
          select: {
            id: true,
            subject: true,
            body: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
          take: input.limit,
        });

        return emails.map((e: any) => {
          // The first words as text, read from the start of the body only: a mail can be 2 MB.
          const bodyText =
            typeof e.body === 'string'
              ? htmlToText(withoutDesignHeader(e.body).slice(0, PREVIEW_SOURCE_LENGTH), {
                  links: false,
                })
                  .replaceAll(/\n+/g, ' ')
                  .slice(0, 60)
              : '';
          return {
            id: e.id,
            subject: e.subject ?? '(No subject)',
            receivedAt: e.createdAt.toISOString(),
            preview: bodyText || '(No preview)',
          };
        });
      }
    ),

  /**
   * Search contacts for recipient autocomplete
   * Queries the Contact table by name or email
   */
  searchContacts: tenantProcedure
    .input(
      z.object({
        query: z.string(),
        limit: z.number().default(5),
      })
    )
    .query(
      async ({
        input,
        ctx,
      }): Promise<
        Array<{
          id: string;
          firstName: string;
          lastName: string;
          email: string;
          company: string | null;
        }>
      > => {
        if (!input.query || input.query.length < 2) return [];

        // SEC-001 (ENG-OPS-002.R01): scope by tenantId — without it, any
        // authenticated user could enumerate contacts across ALL tenants.
        // Same pattern as every other procedure in this router.
        const tenantId = (ctx as any).tenant.tenantId;

        const contacts = await (ctx as any).prisma.contact.findMany({
          where: {
            tenantId,
            OR: [
              { firstName: { contains: input.query, mode: 'insensitive' } },
              { lastName: { contains: input.query, mode: 'insensitive' } },
              { email: { contains: input.query, mode: 'insensitive' } },
            ],
          },
          select: { id: true, firstName: true, lastName: true, email: true, company: true },
          take: input.limit,
          orderBy: { firstName: 'asc' },
        });

        return contacts;
      }
    ),
});

// ============================================================================
// Helper Functions
// ============================================================================

function reconstructSendGridEmail(input: z.infer<typeof InboundEmailWebhookSchema>): string {
  const lines: string[] = [];

  if (input.headers) {
    lines.push(input.headers);
  } else {
    if (input.from) lines.push(`From: ${input.from}`);
    if (input.to) lines.push(`To: ${input.to}`);
    if (input.subject) lines.push(`Subject: ${input.subject}`);
    if (input.dkim) lines.push(`DKIM-Signature: ${input.dkim}`);
    if (input.SPF) lines.push(`Received-SPF: ${input.SPF}`);
    lines.push(`Content-Type: text/plain; charset=utf-8`);
  }

  lines.push('');

  if (input.text) {
    lines.push(input.text);
  } else if (input.html) {
    lines.push(input.html);
  }

  return lines.join('\r\n');
}

/** Where an inbound email belongs, decided only by the connected mailboxes. */
export type InboundMailboxMatch =
  | { kind: 'matched'; tenantId: string; mailboxId: string }
  | { kind: 'unmatched' }
  | { kind: 'ambiguous' };

/** Recipient addresses, trimmed and lower-cased, in order, without repeats. */
function normaliseRecipients(toAddresses: string[]): string[] {
  const out: string[] = [];
  for (const raw of toAddresses) {
    const address = (raw ?? '').trim().toLowerCase();
    const at = address.indexOf('@');
    if (at <= 0 || at !== address.lastIndexOf('@') || at === address.length - 1) continue;
    if (!out.includes(address)) out.push(address);
  }
  return out;
}

/** Mailbox kinds whose address the provider proved at connect (OAuth sign-in). */
const ROUTABLE_MAILBOX_KINDS = ['GMAIL', 'MICROSOFT', 'ZOHO'] as const;

/**
 * Find the mailbox an inbound email was sent to.
 *
 * Only an exact recipient match counts, and only against the account address of
 * an ACTIVE mailbox whose provider proved who owns it (Google, Microsoft or Zoho
 * sign-in). An SMTP mailbox's address is typed in and not proven, so it never
 * routes: otherwise anyone could claim another customer's address and receive,
 * or block, their mail. The recipient's domain, other users' addresses and the
 * sender are never used. When recipients match mailboxes in more than one
 * tenant, or one address is connected twice, the answer is `ambiguous` and
 * nothing is stored. A database error is thrown, so the provider retries
 * instead of losing mail.
 */
export async function resolveMailboxForInboundEmail(
  toAddresses: string[],
  prisma: any
): Promise<InboundMailboxMatch> {
  const recipients = normaliseRecipients(toAddresses);
  if (recipients.length === 0) return { kind: 'unmatched' };

  const mailboxes: Array<{ id: string; tenantId: string; accountAddress: string | null }> =
    await prisma.emailMailbox.findMany({
      where: {
        status: 'ACTIVE',
        kind: { in: [...ROUTABLE_MAILBOX_KINDS] },
        accountAddress: { in: recipients, mode: 'insensitive' },
      },
      select: { id: true, tenantId: true, accountAddress: true },
    });

  if (mailboxes.length === 0) return { kind: 'unmatched' };
  if (new Set(mailboxes.map((m) => m.tenantId)).size > 1) return { kind: 'ambiguous' };

  // One tenant: the first recipient that is a mailbox decides which one.
  for (const recipient of recipients) {
    const hits = mailboxes.filter((m) => (m.accountAddress ?? '').toLowerCase() === recipient);
    if (hits.length > 1) return { kind: 'ambiguous' };
    if (hits.length === 1) {
      return { kind: 'matched', tenantId: hits[0].tenantId, mailboxId: hits[0].id };
    }
  }
  return { kind: 'unmatched' };
}

/**
 * Who the mail was delivered to. The provider's delivery envelope is part of the
 * signed payload and is the only place a Bcc recipient appears, so it decides
 * when present. Without one (a raw submission) the To and Cc headers are used.
 */
export function deliveryRecipients(parsed: any, envelope: string | undefined): string[] {
  if (envelope) {
    try {
      const to = (JSON.parse(envelope) as { to?: unknown }).to;
      const list = Array.isArray(to) ? to : [to];
      const addresses = list.filter((a): a is string => typeof a === 'string');
      if (addresses.length > 0) return addresses;
    } catch {
      // Not JSON: fall back to the headers below.
    }
  }
  const header = (key: 'to' | 'cc') =>
    ((parsed.headers?.[key] ?? []) as Array<{ address?: string }>).map((r) => r.address ?? '');
  return [...header('to'), ...header('cc')];
}
/**
 * Store parsed inbound email in the tenant of the mailbox it was sent to.
 * Returns the record id and tenant for the attachments, or null when the mail
 * has no single mailbox to belong to: it is then not stored at all.
 */
async function storeEmail(
  parsed: any,
  ctx: unknown,
  envelope?: string
): Promise<{ emailId: string; tenantId: string } | null> {
  const prisma = (ctx as any).prisma;
  if (!prisma) {
    console.warn('[inbound] mail not stored: no database client', { emailId: parsed.id });
    return null;
  }

  const toAddresses = (parsed.headers?.to ?? []).map((r: any) => r.address as string);
  const recipients = deliveryRecipients(parsed, envelope);
  const match = await resolveMailboxForInboundEmail(recipients, prisma);
  if (match.kind !== 'matched') {
    // No addresses in the log: the count is enough to tell a stray mail from a misconfiguration.
    console.warn('[inbound] mail not stored', {
      reason: match.kind,
      emailId: parsed.id,
      recipients: recipients.length,
    });
    return null;
  }
  const { tenantId, mailboxId } = match;

  try {
    const record = await prisma.emailRecord.create({
      data: {
        subject: parsed.headers?.subject ?? '(No subject)',
        body: parsed.body?.html ?? parsed.body?.text ?? '',
        fromEmail: parsed.headers?.from?.address ?? 'unknown@unknown.com',
        toEmail: toAddresses.join(', '),
        ccEmails: (parsed.headers?.cc ?? []).map((r: any) => r.address).join(', ') || null,
        status: 'DELIVERED',
        tenantId,
        mailboxId,
        metadata: {
          threadId: parsed.threadId,
          isReply: parsed.isReply,
          isForward: parsed.isForward,
          spamScore: parsed.spamScore,
          messageId: parsed.id,
          inReplyTo: parsed.headers?.inReplyTo,
          references: parsed.headers?.references,
          isHtml: !!parsed.body?.html,
        },
      },
    });
    return { emailId: record.id, tenantId };
  } catch (error) {
    // Fail the call: the provider retries, rather than being told the mail was kept.
    console.error('Failed to store email in database', error);
    throw error;
  }
}

/**
 * Store email attachments to the database
 */
async function processAttachments(
  emailId: string,
  tenantId: string,
  attachments: any[],
  ctx: unknown
): Promise<void> {
  const prisma = (ctx as any).prisma;
  if (!prisma) {
    console.warn('processAttachments: No Prisma client. Attachments not persisted.');
    return;
  }

  try {
    await prisma.emailAttachment.createMany({
      data: attachments.map((attachment: any) => {
        // Use stored path/URL if available; otherwise construct a download path
        // so callers always receive a non-empty URL that resolves to this attachment.
        const storedUrl: string =
          attachment.storagePath ||
          attachment.fileUrl ||
          `/api/email/attachments/${encodeURIComponent(emailId)}/${encodeURIComponent(attachment.filename ?? 'unnamed')}`;

        return {
          emailId,
          tenantId,
          fileName: attachment.filename ?? 'unnamed',
          fileSize: attachment.size ?? 0,
          fileType: attachment.contentType ?? 'application/octet-stream',
          fileUrl: storedUrl,
        };
      }),
    });
  } catch (error) {
    console.error('Failed to store attachments', error);
  }
}

export type InboundEmailRouter = typeof inboundEmailRouter;
