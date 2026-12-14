/**
 * Customer feedback surveys: create, send, look up and answer (MVP-012).
 *
 * Plain functions over a Prisma client and an email sender, so the staff router, the two automatic
 * triggers and the public answer router share one implementation. Tenant scope:
 *   - create/queue take the tenant id from the signed-in request (or the record being closed),
 *     never from a body, and every query carries it;
 *   - the public lookup and answer find the row by the token's hash alone, and take the tenant from
 *     that row. Nothing the visitor sends can name a tenant.
 */
import {
  MockNotificationServiceAdapter,
  PrismaProcessingRestrictionRepository,
} from '@intelliflow/adapters';
import type { PrismaClient } from '@intelliflow/db';
import { ERASED_EMAIL_DOMAIN, normalizeSubjectEmail, type SurveyType } from '@intelliflow/domain';
import { createTenantWhereClause, type TenantContext } from '../../security/tenant-context';
import { requiredProdEnv } from '@intelliflow/validators/required-url';
import { buildSurveyEmail } from './survey-email';
import {
  isValidSurveyScore,
  sentimentForScore,
  SENDABLE_SURVEY_TYPES,
  type SendableSurveyType,
} from './survey-scoring';
import {
  generateSurveyToken,
  hashSurveyToken,
  SURVEY_TOKEN_PATTERN,
  surveyTokenExpiry,
} from './survey-token';

export type SurveyDb = Pick<
  PrismaClient,
  | 'feedbackSurvey'
  | 'feedbackSurveySetting'
  | 'feedbackSurveyOptOut'
  | 'contact'
  | 'tenant'
  | 'opportunity'
  | 'ticket'
  | 'processingRestriction'
  | '$transaction'
>;

export interface SurveyEmailSender {
  sendEmail(options: {
    to: string[];
    subject: string;
    htmlBody?: string;
    textBody?: string;
    replyTo?: string;
  }): Promise<{ isFailure: boolean; error?: unknown }>;
}

export type SurveyTrigger = 'MANUAL' | 'DEAL_WON' | 'TICKET_RESOLVED';

/** At most one automatic survey per contact in this many days. */
export const SURVEY_THROTTLE_DAYS = 30;
const MS_PER_DAY = 86_400_000;
export const COMMENT_MAX_LENGTH = 2000;
/** The claim transaction only waits on the per-contact lock. */
const SEND_TRANSACTION = { timeout: 15_000, maxWait: 10_000 } as const;
/**
 * A claimed survey that the provider has not confirmed counts against the throttle only this long.
 * After it the claim is stale (a crash between the two steps) and no longer counts. It is never
 * expired: if the email did go out, its link keeps working until its own expiry.
 */
export const SURVEY_CLAIM_MS = 10 * 60_000;

export interface CreateSurveyInput {
  tenantId: string;
  contactId: string;
  surveyType: SendableSurveyType;
  trigger: SurveyTrigger;
  sentById?: string;
  replyTo?: string;
  ticketId?: string;
  dealId?: string;
  /** Automatic surveys: at most one per contact per SURVEY_THROTTLE_DAYS, claimed atomically. */
  throttle?: boolean;
  /**
   * The signed-in staff member's access scope. A manual send sets it, so a regular user can only
   * survey contacts the contact router would show them. The automatic triggers act for the system
   * on the deal's or ticket's own contact and leave it out.
   */
  scope?: TenantContext;
}

export type CreateSurveyResult =
  | { ok: true; surveyId: string; delivered: boolean }
  | {
      ok: false;
      reason:
        | 'contact_not_found'
        | 'no_email'
        | 'restricted'
        | 'throttled'
        | 'unsubscribed'
        | 'email_not_configured';
    };

/**
 * The container falls back to a mock mail adapter when no provider is configured. It records the
 * message in memory and reports success, so it must never count as a delivery.
 */
export function isMockEmailSender(sender: SurveyEmailSender): boolean {
  return sender instanceof MockNotificationServiceAdapter;
}

/** An address erased under a data request: its survey links must never take an answer again. */
function isErasedAddress(email: string | null | undefined): boolean {
  return !!email && email.toLowerCase().endsWith(`@${ERASED_EMAIL_DOMAIN}`);
}

/**
 * A data subject who asked for processing to be restricted (or an erased record) gets no survey.
 * The same register the scoring, drafting and duplicate checks read. A failed check counts as
 * restricted: an email cannot be recalled, so the survey waits rather than risk it.
 */
async function isProcessingRestricted(db: SurveyDb, tenantId: string, email: string) {
  try {
    const restrictions = new PrismaProcessingRestrictionRepository(db as never);
    return (await restrictions.status(tenantId, email)).restricted;
  } catch (err) {
    console.warn('[feedback-survey] Restriction check failed; survey not sent', err);
    return true;
  }
}

function surveyLink(token: string, unsubscribe = false): string {
  const appUrl = requiredProdEnv('APP_URL', process.env.APP_URL, 'http://localhost:3000');
  const base = `${appUrl.endsWith('/') ? appUrl.slice(0, -1) : appUrl}/feedback/${token}`;
  return unsubscribe ? `${base}?unsubscribe=1` : base;
}

/** An address that used the unsubscribe link gets no survey from this tenant, manual or automatic. */
async function hasUnsubscribed(
  db: Pick<PrismaClient, 'feedbackSurveyOptOut'>,
  tenantId: string,
  email: string
): Promise<boolean> {
  const row = await db.feedbackSurveyOptOut.findFirst({
    where: { tenantId, email: normalizeSubjectEmail(email) },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Creates the survey row (token hash and expiry only) and emails the link.
 *
 * Two steps. First one short transaction, under a per-contact lock, checks the opt-out and the
 * throttle and commits the row as a CLAIM (PENDING with sendingAt, no sentAt): a link that was
 * emailed always resolves, and nothing counts as sent yet. Then the opt-out is read again, the
 * email goes out, and only after the provider accepts is the row SENT. An unsubscribe takes no lock
 * and is never held behind a send. */
export async function createAndSendSurvey(
  db: SurveyDb,
  sender: SurveyEmailSender,
  input: CreateSurveyInput,
  now: Date = new Date()
): Promise<CreateSurveyResult> {
  if (isMockEmailSender(sender)) return { ok: false, reason: 'email_not_configured' };

  const contactWhere = input.scope
    ? { ...createTenantWhereClause(input.scope, { id: input.contactId }), tenantId: input.tenantId }
    : { id: input.contactId, tenantId: input.tenantId };
  const contact = await db.contact.findFirst({
    where: contactWhere,
    select: { id: true, email: true, firstName: true, lastName: true, accountId: true },
  });
  if (!contact) return { ok: false, reason: 'contact_not_found' };
  if (!contact.email) return { ok: false, reason: 'no_email' };
  const email = contact.email;
  if (await isProcessingRestricted(db, input.tenantId, email)) {
    return { ok: false, reason: 'restricted' };
  }

  const tenant = await db.tenant.findUnique({
    where: { id: input.tenantId },
    select: { name: true },
  });

  const token = generateSurveyToken();
  const unsubscribeToken = generateSurveyToken();
  const contactLock = `feedback-survey:${input.tenantId}:contact:${contact.id}`;

  // Built before anything is written: a link that cannot be built (APP_URL missing in production)
  // must fail here, not after a row was committed.
  const message = buildSurveyEmail({
    companyName: tenant?.name ?? 'us',
    surveyType: input.surveyType,
    link: surveyLink(token),
    unsubscribeLink: surveyLink(unsubscribeToken, true),
    replyTo: input.replyTo,
    recipientEmail: email,
  });

  const claim = await db.$transaction(async (tx) => {
    // Only sends to one contact share this lock. An unsubscribe takes no lock at all.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${contactLock}, 0))`;
    if (await hasUnsubscribed(tx, input.tenantId, email)) return 'unsubscribed' as const;
    // Two triggers at the same moment (a ticket closed while a deal is won, two bulk calls) queue
    // on the lock, so the second sees the first's committed claim and is throttled.
    if (input.throttle && (await hasRecentSurvey(tx, input.tenantId, contact.id, now))) {
      return 'throttled' as const;
    }
    // CLAIMED, not SENT: still PENDING with no sentAt, so reports and the 30-day throttle do not
    // count it as a delivered survey until the provider accepts the message.
    return tx.feedbackSurvey.create({
      data: {
        tenantId: input.tenantId,
        type: input.surveyType,
        contactId: contact.id,
        contactName: `${contact.firstName} ${contact.lastName}`.trim(),
        contactEmail: email,
        accountId: contact.accountId ?? null,
        ticketId: input.ticketId ?? null,
        dealId: input.dealId ?? null,
        trigger: input.trigger,
        sentById: input.sentById ?? null,
        status: 'PENDING',
        sendingAt: now,
        tokenHash: hashSurveyToken(token),
        unsubscribeTokenHash: hashSurveyToken(unsubscribeToken),
        tokenExpiresAt: surveyTokenExpiry(now),
      },
      select: { id: true },
    });
  }, SEND_TRANSACTION);
  if (claim === 'unsubscribed' || claim === 'throttled') return { ok: false, reason: claim };

  const outcome = await handOff(db, sender, {
    claimId: claim.id,
    tenantId: input.tenantId,
    email,
    message,
    now,
  });
  if (outcome === 'unsubscribed') return { ok: false, reason: 'unsubscribed' };
  if (outcome === 'failed') {
    console.warn('[feedback-survey] Survey email was not sent', { trigger: input.trigger });
  }
  return { ok: true, surveyId: claim.id, delivered: outcome === 'sent' };
}

/** Only a row still in the claimed state: never one that was answered or already confirmed. */
function stillClaimed(id: string, tenantId: string) {
  return { id, tenantId, status: 'PENDING' as const, tokenUsedAt: null, sendingAt: { not: null } };
}

const CONFIRM_ATTEMPTS = 3;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The hand-off to the mail provider. The opt-out is read again just before the provider is called
 * (an unsubscribe that committed after the claim cancels the send). It is saved at once and never
 * waits on a send: an unsubscribe takes no lock, so one that lands after this check can still be
 * followed by one email, and the next send is refused.
 *
 * Once the provider accepts, the confirm write is retried in fresh statements. A claim that is
 * never confirmed is not swept: its link keeps working until its own expiry. A refusal releases the
 * claim with a compare-and-set on the claimed state, so an answer that arrived meanwhile (the
 * provider delivered, then reported a timeout) is never overwritten, and a survey that has been
 * answered is reported as delivered.
 */
async function handOff(
  db: SurveyDb,
  sender: SurveyEmailSender,
  args: {
    claimId: string;
    tenantId: string;
    email: string;
    message: Parameters<SurveyEmailSender['sendEmail']>[0];
    now: Date;
  }
): Promise<'sent' | 'failed' | 'unsubscribed'> {
  const { claimId, tenantId, now } = args;
  const release = () =>
    db.feedbackSurvey.updateMany({
      where: stillClaimed(claimId, tenantId),
      data: { sendingAt: null, tokenExpiresAt: now },
    });
  // Nothing was attempted yet: if the opt-out read fails, free the claim (so the next trigger is
  // not blocked) and let the error out; the send stays blocked.
  let optedOut: boolean;
  try {
    optedOut = await hasUnsubscribed(db, tenantId, args.email);
  } catch (err) {
    await release().catch(() => undefined);
    throw err;
  }
  if (optedOut) {
    await release().catch(() => undefined);
    return 'unsubscribed';
  }
  let accepted: boolean;
  try {
    accepted = !(await sender.sendEmail(args.message)).isFailure;
  } catch {
    accepted = false;
  }
  if (accepted) {
    // Its own write, first: from here the contact is throttled for 30 days whatever happens next.
    await retryWrite('record acceptance', () =>
      db.feedbackSurvey.updateMany({
        where: { id: claimId, tenantId },
        data: { providerAcceptedAt: now },
      })
    );
    await retryWrite('confirm', () =>
      db.feedbackSurvey.updateMany({
        where: stillClaimed(claimId, tenantId),
        data: { status: 'SENT', sentAt: now },
      })
    );
    return 'sent';
  }
  // The raw token is never logged.
  const released = await release().catch(() => ({ count: 1 }));
  if (released.count === 0 && (await wasAnswered(db, claimId, tenantId))) return 'sent';
  return 'failed';
}

/** A write after the provider accepted: retried in fresh statements, since the email is already out. */
async function retryWrite(what: string, write: () => Promise<unknown>) {
  for (let attempt = 1; attempt <= CONFIRM_ATTEMPTS; attempt++) {
    try {
      await write();
      return;
    } catch (err) {
      console.warn(`[feedback-survey] Could not ${what} for an accepted survey`, {
        attempt,
        error: err instanceof Error ? err.name : 'unknown',
      });
      if (attempt < CONFIRM_ATTEMPTS) await wait(25 * attempt);
    }
  }
}

async function wasAnswered(db: SurveyDb, id: string, tenantId: string): Promise<boolean> {
  const answered = await db.feedbackSurvey
    .count({ where: { id, tenantId, tokenUsedAt: { not: null } } })
    .catch(() => 0);
  return answered > 0;
}

// --- Automatic triggers ------------------------------------------------------

export type QueueReason =
  | 'queued'
  | 'disabled'
  | 'throttled'
  | 'not_sent'
  | 'no_contact'
  | 'no_sender'
  | 'restricted'
  | 'unsubscribed'
  | 'error';

const AUTO_TYPE: Record<'DEAL_WON' | 'TICKET_RESOLVED', SendableSurveyType> = {
  DEAL_WON: 'NPS',
  TICKET_RESOLVED: 'CSAT',
};

/** Owner ruling: automatic surveys are off until a tenant enables them; no settings row means off. */
export async function loadSurveySettings(db: SurveyDb, tenantId: string) {
  const row = await db.feedbackSurveySetting.findUnique({ where: { tenantId } });
  return {
    autoSendOnDealWon: row?.autoSendOnDealWon ?? false,
    autoSendOnTicketResolved: row?.autoSendOnTicketResolved ?? false,
  };
}

export async function hasRecentSurvey(
  db: Pick<PrismaClient, 'feedbackSurvey'>,
  tenantId: string,
  contactId: string,
  now: Date = new Date()
): Promise<boolean> {
  const since = new Date(now.getTime() - SURVEY_THROTTLE_DAYS * MS_PER_DAY);
  // A confirmed send counts (sentAt is set only after the provider accepted it). A claim still in
  // flight counts too, for SURVEY_CLAIM_MS, so two simultaneous triggers send one survey.
  const claimSince = new Date(now.getTime() - SURVEY_CLAIM_MS);
  const count = await db.feedbackSurvey.count({
    where: {
      tenantId,
      contactId,
      OR: [
        { sentAt: { gte: since } },
        // Accepted by the provider, even if the confirm write never landed: counts for the full window.
        { providerAcceptedAt: { gte: since } },
        { status: 'PENDING', sendingAt: { gte: claimSince } },
      ],
    },
  });
  return count > 0;
}

export interface QueueAutoSurveyInput {
  tenantId: string;
  trigger: 'DEAL_WON' | 'TICKET_RESOLVED';
  contactId: string | null | undefined;
  ticketId?: string;
  dealId?: string;
}

/**
 * Queues the automatic survey for a closed-won deal or a resolved/closed ticket: respects the tenant
 * switch (default OFF) and sends at most one survey per contact per 30 days. Never throws: a survey
 * must not undo the deal or ticket change that triggered it.
 */
export async function queueAutoSurvey(
  db: SurveyDb,
  sender: SurveyEmailSender | undefined,
  input: QueueAutoSurveyInput,
  now: Date = new Date()
): Promise<QueueReason> {
  try {
    if (!input.contactId) return 'no_contact';
    if (!sender) return 'no_sender';
    const settings = await loadSurveySettings(db, input.tenantId);
    const enabled =
      input.trigger === 'DEAL_WON' ? settings.autoSendOnDealWon : settings.autoSendOnTicketResolved;
    if (!enabled) return 'disabled';
    const result = await createAndSendSurvey(
      db,
      sender,
      {
        tenantId: input.tenantId,
        contactId: input.contactId,
        surveyType: AUTO_TYPE[input.trigger],
        trigger: input.trigger,
        ticketId: input.ticketId,
        dealId: input.dealId,
        throttle: true,
      },
      now
    );
    if (!result.ok) {
      if (result.reason === 'email_not_configured') return 'no_sender';
      if (
        result.reason === 'restricted' ||
        result.reason === 'throttled' ||
        result.reason === 'unsubscribed'
      ) {
        return result.reason;
      }
      return 'no_contact';
    }
    return result.delivered ? 'queued' : 'not_sent';
  } catch (error) {
    console.error('[feedback-survey] Automatic survey failed', {
      trigger: input.trigger,
      error: error instanceof Error ? error.name : 'unknown',
    });
    return 'error';
  }
}

/** Deal moved to CLOSED_WON: survey the deal's contact (only while it is still won and not deleted). */
export async function queueSurveyForWonDeal(
  db: SurveyDb,
  sender: SurveyEmailSender | undefined,
  tenantId: string,
  opportunityId: string
): Promise<QueueReason> {
  try {
    const deal = await db.opportunity.findFirst({
      // Only a deal that is still won and not deleted: a bulk move can be raced by a delete.
      where: { id: opportunityId, tenantId, deletedAt: null, stage: 'CLOSED_WON' },
      select: { id: true, contactId: true },
    });
    if (!deal) return 'no_contact';
    return await queueAutoSurvey(db, sender, {
      tenantId,
      trigger: 'DEAL_WON',
      contactId: deal.contactId,
      dealId: deal.id,
    });
  } catch {
    return 'error';
  }
}

/** Ticket resolved or closed: survey the ticket's contact (found by id, else by the ticket's email). */
export async function queueSurveyForResolvedTicket(
  db: SurveyDb,
  sender: SurveyEmailSender | undefined,
  tenantId: string,
  ticketId: string
): Promise<QueueReason> {
  try {
    const ticket = await db.ticket.findFirst({
      where: { id: ticketId, tenantId },
      select: { id: true, contactId: true, contactEmail: true },
    });
    if (!ticket) return 'no_contact';
    let contactId = ticket.contactId;
    if (!contactId && ticket.contactEmail) {
      const byEmail = await db.contact.findFirst({
        where: { tenantId, email: ticket.contactEmail },
        select: { id: true },
      });
      contactId = byEmail?.id ?? null;
    }
    return await queueAutoSurvey(db, sender, {
      tenantId,
      trigger: 'TICKET_RESOLVED',
      contactId,
      ticketId: ticket.id,
    });
  } catch {
    return 'error';
  }
}

// --- Public answer -----------------------------------------------------------

export type PublicSurveyLookup =
  | { status: 'ok'; surveyType: SendableSurveyType; companyName: string }
  | { status: 'invalid' | 'expired' | 'used' };

/** SENT, or claimed for a send and not yet confirmed: the emailed link must resolve either way. */
function isLive(row: { status: string; sendingAt?: Date | null }): boolean {
  return row.status === 'SENT' || (row.status === 'PENDING' && !!row.sendingAt);
}

function isSendable(type: string): type is SendableSurveyType {
  return (SENDABLE_SURVEY_TYPES as readonly string[]).includes(type);
}

/** Looks a token up for the answer page. Unknown tokens and unsent rows both read as invalid. */
export async function lookupPublicSurvey(
  db: SurveyDb,
  token: string,
  now: Date = new Date()
): Promise<PublicSurveyLookup> {
  const row = await db.feedbackSurvey.findUnique({
    where: { tokenHash: hashSurveyToken(token) },
    select: {
      type: true,
      status: true,
      tokenExpiresAt: true,
      tokenUsedAt: true,
      tenantId: true,
      contactEmail: true,
      sendingAt: true,
    },
  });
  if (!row || !isSendable(row.type) || isErasedAddress(row.contactEmail)) {
    return { status: 'invalid' };
  }
  if (row.tokenUsedAt || row.status === 'RESPONDED') return { status: 'used' };
  if (!isLive(row)) return { status: 'invalid' };
  if (!row.tokenExpiresAt || row.tokenExpiresAt.getTime() <= now.getTime()) {
    return { status: 'expired' };
  }
  const tenant = await db.tenant.findUnique({
    where: { id: row.tenantId },
    select: { name: true },
  });
  return { status: 'ok', surveyType: row.type, companyName: tenant?.name ?? 'this company' };
}

export type SubmitSurveyResult =
  | { status: 'ok' }
  | { status: 'invalid' | 'expired' | 'used' | 'bad_score' };

/** Control characters other than newline and tab never reach the database or the staff screen. */
export function cleanComment(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = Array.from(raw)
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    })
    .join('')
    .trim();
  return cleaned ? cleaned.slice(0, COMMENT_MAX_LENGTH) : null;
}

/**
 * Stores the answer and uses the token up in one conditional update, so two simultaneous submits of
 * one link cannot both win. Tenant, contact and account come from the stored row.
 */
export async function submitPublicSurvey(
  db: SurveyDb,
  input: { token: string; score: number; comment?: string },
  now: Date = new Date()
): Promise<SubmitSurveyResult> {
  const tokenHash = hashSurveyToken(input.token);
  const row = await db.feedbackSurvey.findUnique({
    where: { tokenHash },
    select: {
      id: true,
      tenantId: true,
      type: true,
      status: true,
      tokenExpiresAt: true,
      contactEmail: true,
      sendingAt: true,
      sentAt: true,
    },
  });
  // An erased person's survey takes no answer: the erasure also clears the token hashes.
  if (!row || !isSendable(row.type) || isErasedAddress(row.contactEmail)) {
    return { status: 'invalid' };
  }
  if (row.status === 'RESPONDED') return { status: 'used' };
  if (!isLive(row)) return { status: 'invalid' };
  if (!row.tokenExpiresAt || row.tokenExpiresAt.getTime() <= now.getTime()) {
    return { status: 'expired' };
  }
  if (!isValidSurveyScore(row.type, input.score)) return { status: 'bad_score' };

  const updated = await db.feedbackSurvey.updateMany({
    where: {
      id: row.id,
      tenantId: row.tenantId,
      tokenHash,
      tokenUsedAt: null,
      OR: [{ status: 'SENT' }, { status: 'PENDING', sendingAt: { not: null } }],
      tokenExpiresAt: { gt: now },
      NOT: { contactEmail: { endsWith: `@${ERASED_EMAIL_DOMAIN}` } },
    },
    data: {
      score: input.score,
      comment: cleanComment(input.comment),
      sentiment: sentimentForScore(row.type as SurveyType, input.score),
      status: 'RESPONDED',
      respondedAt: now,
      tokenUsedAt: now,
      // An answer on a claimed link (the provider delivered it before the hand-off was confirmed)
      // still counts as a sent survey in the response rate.
      sentAt: row.sentAt ?? row.sendingAt ?? now,
    },
  });
  return updated.count === 1 ? { status: 'ok' } : { status: 'used' };
}

// --- Unsubscribe -------------------------------------------------------------

export type UnsubscribeResult = { status: 'ok' | 'invalid' };

/**
 * The unsubscribe link in a survey email: finds the survey by the hash of its own token (so the
 * tenant and address come from the stored row, never from the visitor) and records the address as
 * opted out for that tenant. Repeating it changes nothing. The link has no expiry: an old email
 * must still work.
 */
export async function unsubscribeFromSurveys(
  db: SurveyDb,
  token: string
): Promise<UnsubscribeResult> {
  if (!SURVEY_TOKEN_PATTERN.test(token)) return { status: 'invalid' };
  const row = await db.feedbackSurvey.findUnique({
    where: { unsubscribeTokenHash: hashSurveyToken(token) },
    select: { tenantId: true, contactEmail: true },
  });
  if (!row?.contactEmail) return { status: 'invalid' };
  if (isErasedAddress(row.contactEmail)) return { status: 'invalid' };
  const email = normalizeSubjectEmail(row.contactEmail);
  // Saved at once: no lock and no wait on a send in flight. The upsert is idempotent on the unique
  // (tenant, address) key, and every send re-reads the opt-out just before the provider call.
  await db.feedbackSurveyOptOut.upsert({
    where: { tenantId_email: { tenantId: row.tenantId, email } },
    create: { tenantId: row.tenantId, email },
    update: {},
  });
  return { status: 'ok' };
}
