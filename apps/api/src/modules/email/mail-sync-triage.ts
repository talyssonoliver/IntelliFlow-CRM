/**
 * IFC-333: enquiry triage in the mail sync (split out of the sync engine, outlook-inbox-sync.ts, to
 * keep it within its size limit).
 *
 * Before: a first mail from a person who is not yet a lead or contact became a lead at once
 * (mail-sync-enquiry.ts), so a supplier, a spam sender or an existing customer's new address became
 * a lead and no job detail was read. Now, with triage wired (production deps):
 *   1. The sync stores such a mail on its own, with no lead, as triageStatus PENDING, and queues one
 *      AI_ENQUIRY_TRIAGE job per record (deterministic job id: a retried sync never queues it twice).
 *      The cheap header guard (mail-sync-automated.ts) already ran; obvious non-enquiries (auto-
 *      replies, bounces, newsletters) are settled here without a job (prefilterMail).
 *   2. The AI worker reads the mail and stores class, confidence, reason, model version and the
 *      verified job details on the record (apps/ai-worker/src/jobs/enquiry-triage.job.ts).
 *   3. `settleTriagedEnquiries`, run once per sync tick, turns a new_enquiry (the model's, or a
 *      person's overrule) into a lead through the same lead use case as before (one lead per
 *      sender), fills the lead from the verified details, links the source email to it and queues
 *      the lead's AI scoring and reply draft. supplier, spam_automated and existing_customer create
 *      nothing and stay listed for a person to overrule (email-triage.router.ts).
 *   4. A mail still PENDING after STALE_PENDING_MS (the enqueue failed, or the worker was down) is
 *      queued again.
 */
import { PhoneNumber, prefilterMail, type VerifiedExtraction } from '@intelliflow/domain';
import { createEnquiryLead, type CreateLead, type EnquiryMailbox } from './mail-sync-enquiry';
import { logOnLead } from './mail-sync-links';
import { normaliseActor } from '../inbound/enquiry-actor';
import { stampLead } from '../inbound/enquiry-intake';
import { queueEnquiryLeadScoring, type QueueLeadAi } from './mail-sync-enquiry-scoring';
import { queueReplyDraftForSyncedMail } from './mail-sync-reply-draft';
import type { SyncedMessage } from './mail-sync-reader';

export const PREFILTER_VERSION = 'prefilter-v1';
/** A mail waiting this long for its reading is queued again. */
export const STALE_PENDING_MS = 10 * 60_000;
/** New enquiries settled into leads per tick, and stale mails re-queued per tick. */
const MAX_SETTLE_ROUNDS = 10;
export const SETTLE_PER_TICK = 20;
export const REQUEUE_PER_TICK = 50;

export interface TriageRef {
  recordId: string;
  tenantId: string;
  /**
   * Set when a stale mail is queued again: its own job id, so a failed or stuck job BullMQ still
   * holds under the first id (kept for days) cannot turn the new add into a no-op.
   */
  requeueEpoch?: number;
}

/** The job id of a triage job: one per record, and one per re-queue window. */
export function triageJobId(ref: TriageRef): string {
  const base = `enquiry-triage-${ref.recordId}`;
  return ref.requeueEpoch === undefined ? base : `${base}-r${ref.requeueEpoch}`;
}

/** Queues the triage job for a stored mail (production: enqueueEnquiryTriage). Must be idempotent per record. */
export type QueueTriage = (ref: TriageRef) => Promise<void>;

export interface TriageDeps {
  queueTriage: QueueTriage;
}

/** The triage fields a new record of an unknown sender's mail starts with, and whether a job is needed. */
export function initialTriage(
  message: Pick<SyncedMessage, 'subject'>,
  body: string,
  now: Date
): { data: Record<string, unknown>; needsJob: boolean } {
  const hit = prefilterMail({ subject: message.subject, body });
  if (hit) {
    return {
      needsJob: false,
      data: {
        triageStatus: 'CLASSIFIED',
        triageClass: hit.triageClass,
        triageConfidence: 1,
        triageReason: hit.reason,
        triageModel: PREFILTER_VERSION,
        triagedAt: now,
      },
    };
  }
  // triagedAt on a PENDING mail is when it was last queued: the stale sweep counts from it.
  return { needsJob: true, data: { triageStatus: 'PENDING', triagedAt: now } };
}

/** Best-effort and detached: a missing queue never breaks a sync; the stale sweep queues it again. */
export function queueTriageDetached(triage: TriageDeps | undefined, ref: TriageRef): void {
  if (!triage) return;
  void Promise.resolve()
    .then(() => triage.queueTriage(ref))
    .catch((error: unknown) =>
      console.warn('[email-sync] enquiry triage enqueue failed', {
        recordId: ref.recordId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    );
}

/** Production wiring: one job per record on the triage queue. */
export const enqueueEnquiryTriage: QueueTriage = async (ref) => {
  const [{ enqueueOneShot }, { QUEUE_NAMES, DEFAULT_QUEUE_CONFIGS }] = await Promise.all([
    import('../../lib/queue-producer.js'),
    import('@intelliflow/platform/queues/types'),
  ]);
  await enqueueOneShot(
    QUEUE_NAMES.AI_ENQUIRY_TRIAGE,
    'triage',
    { tenantId: ref.tenantId, emailRecordId: ref.recordId },
    {
      // The queue's own retry and backoff (BullMQ alone would try once), then this record's id.
      ...DEFAULT_QUEUE_CONFIGS[QUEUE_NAMES.AI_ENQUIRY_TRIAGE]?.defaultJobOptions,
      jobId: triageJobId(ref),
    }
  );
};

// ---------------------------------------------------------------------------------------------
// Settling a classified mail
// ---------------------------------------------------------------------------------------------

export interface SettleDeps {
  prisma: any;
  createLead?: CreateLead | undefined;
  queueLeadAi?: QueueLeadAi | undefined;
  triage?: TriageDeps | undefined;
  isRestricted: (tenantId: string, email: string) => Promise<boolean>;
  now: () => Date;
}

export interface SettleReport {
  leadsCreated: number;
  linked: number;
  requeued: number;
  refused: number;
  /** Mail listed for a person because it cannot become a lead (no owner, restricted sender). */
  parked?: number;
}

interface PendingRecord {
  id: string;
  tenantId: string;
  mailboxId: string | null;
  fromEmail: string;
  toEmail: string;
  subject: string;
  createdAt: Date;
  isRead: boolean;
  triageExtracted: unknown;
  metadata: unknown;
}

const RECORD_SELECT = {
  id: true,
  tenantId: true,
  mailboxId: true,
  fromEmail: true,
  toEmail: true,
  subject: true,
  createdAt: true,
  isRead: true,
  triageExtracted: true,
  metadata: true,
} as const;

function detailsOf(value: unknown): Partial<VerifiedExtraction> {
  if (!value || typeof value !== 'object') return {};
  const out: Partial<VerifiedExtraction> = {};
  for (const key of ['work', 'address', 'postcode', 'when', 'budget', 'phone'] as const) {
    const v = (value as Record<string, unknown>)[key];
    if (typeof v === 'string' && v.trim() !== '') out[key] = v.trim();
  }
  return out;
}

/** The note a lead keeps of what the email said: only fields that were read, in the sender's words. */
export function enquiryDetailsNote(details: Partial<VerifiedExtraction>): string | null {
  const rows: Array<[string, string | null | undefined]> = [
    ['Work', details.work],
    ['Address', details.address],
    ['Postcode', details.postcode],
    ['When', details.when],
    ['Budget', details.budget],
    ['Phone', details.phone],
  ];
  const lines = rows.filter((r): r is [string, string] => !!r[1]).map(([k, v]) => `${k}: ${v}`);
  return lines.length > 0 ? `Read from the enquiry email:\n${lines.join('\n')}` : null;
}

/**
 * Endings that are two letters but say nothing about another country: the UK's own, the Channel
 * Islands and the Isle of Man (all on +44), the EU, and country endings sold as general names.
 */
const NOT_A_COUNTRY_SIGN = new Set([
  'uk',
  'gb',
  'gg',
  'je',
  'im',
  'eu',
  'io',
  'co',
  'ai',
  'me',
  'tv',
  'cc',
  'fm',
]);

/** True when the address ends in another country's two-letter domain: anna@firma.de, ze@loja.com.br. */
export function senderIsAbroad(email: string): boolean {
  const ending = /\.([a-z]+)\.?$/i.exec(email.trim())?.[1]?.toLowerCase() ?? '';
  return ending.length === 2 && !NOT_A_COUNTRY_SIGN.has(ending);
}

/**
 * The phone to save from an enquiry email, in E.164, or null.
 *
 * A number written with a national 0 (no + and no 00) is read as a UK number, and some foreign
 * numbers look exactly like one: (011) 3456-7890, a Sao Paulo landline, reads as a Leeds number, and
 * 01 20 45 67 89 (Paris) as a Bolton one. So such a number is saved only when the sender's address
 * does not end in another country's domain. Numbers with + or 00 say their country and are read as
 * written. Two limits, on purpose: a foreign sender with a .com (or other general) address can still
 * be misread, and a UK customer writing from a foreign domain gets no phone on the lead; a person
 * reads it from the details note, which keeps it in the sender's words.
 */
export function enquiryPhoneToSave(
  phone: string | null | undefined,
  senderEmail: string
): string | null {
  const read = PhoneNumber.create(phone);
  if (read.isFailure) return null;
  const digits = (phone ?? '').replaceAll(/[^\d+]/g, '');
  const national = digits.startsWith('0') && !digits.startsWith('00');
  return national && senderIsAbroad(senderEmail) ? null : read.value.value;
}

/**
 * Puts the read details on the lead, each only while the lead's own field is still empty (a person's
 * entry or an earlier mail is never overwritten): phone, location (address and postcode), need
 * (the work), budget. "When" is kept in the lead's details note, not in `timeline` (a banded value).
 * The phone is saved as the shared rule reads it, and a national one only from a sender who is not
 * plainly abroad (enquiryPhoneToSave). Otherwise the field stays empty: the details note has the
 * number in the sender's words.
 */
export async function fillLeadFromEnquiry(
  db: any,
  tenantId: string,
  leadId: string,
  details: Partial<VerifiedExtraction>,
  senderEmail: string
): Promise<void> {
  const location = [details.address, details.postcode].filter(Boolean).join(', ') || null;
  const fields: Array<[string, string | null | undefined]> = [
    ['phone', enquiryPhoneToSave(details.phone, senderEmail)],
    ['location', location],
    ['need', details.work],
    ['budget', details.budget],
  ];
  for (const [column, value] of fields) {
    if (!value) continue;
    await db.lead.updateMany({
      where: { id: leadId, tenantId, [column]: null },
      data: { [column]: value },
    });
  }
}

function messageOf(record: PendingRecord): SyncedMessage {
  const meta = (record.metadata as Record<string, unknown> | null) ?? {};
  const fromName = typeof meta['fromName'] === 'string' ? (meta['fromName'] as string) : null;
  const conversationId =
    typeof meta['conversationId'] === 'string' ? (meta['conversationId'] as string) : null;
  return {
    providerMessageId: record.id,
    internetMessageId: null,
    conversationId,
    subject: record.subject,
    fromAddress: record.fromEmail,
    fromName,
    to: [record.toEmail],
    cc: [],
    receivedAt: record.createdAt,
    isRead: record.isRead,
    bodyText: '',
  };
}

/** The mail's effective class: a person's overrule wins over the model's. */
const NEW_ENQUIRY_WHERE = {
  triageStatus: 'CLASSIFIED',
  triageLeadId: null,
  OR: [
    { triageOverrideClass: 'new_enquiry' },
    { triageOverrideClass: null, triageClass: 'new_enquiry' },
  ],
};

async function settleOne(
  deps: SettleDeps,
  record: PendingRecord,
  report: SettleReport
): Promise<'parked' | 'done'> {
  const { tenantId } = record;
  // Mail that cannot become a lead is listed for a person with its reason, so it leaves this
  // queue and never holds a place in the batch (it could starve every later mail).
  const park = async (reason: string): Promise<'parked'> => {
    await deps.prisma.emailRecord.updateMany({
      where: { id: record.id, tenantId, triageLeadId: null, triageStatus: 'CLASSIFIED' },
      data: { triageStatus: 'NEEDS_LOOK', triageReason: reason },
    });
    report.parked = (report.parked ?? 0) + 1;
    return 'parked';
  };
  const mailbox: (EnquiryMailbox & { id: string }) | null = record.mailboxId
    ? await deps.prisma.emailMailbox.findFirst({
        where: { id: record.mailboxId, tenantId },
        select: { id: true, tenantId: true, userId: true, accountAddress: true, fromAddress: true },
      })
    : null;
  // No mailbox owner to assign the lead to.
  if (!mailbox?.userId) return park('no-mailbox-owner');
  if (await deps.isRestricted(tenantId, record.fromEmail)) return park('sender-restricted');

  // A person may have overruled the class since the batch was read: the lead is only made for mail
  // that is still a new enquiry, checked again just before it is made.
  const stillEnquiry = await deps.prisma.emailRecord.findFirst({
    where: { id: record.id, tenantId, ...NEW_ENQUIRY_WHERE },
    select: { id: true },
  });
  if (!stillEnquiry) return 'done';

  const message = messageOf(record);
  const existed = !!(await deps.prisma.lead.findFirst({
    where: {
      tenantId,
      email: { equals: record.fromEmail.trim().toLowerCase(), mode: 'insensitive' },
    },
    select: { id: true },
  }));
  const leadId = await createEnquiryLead(
    { prisma: deps.prisma, createLead: deps.createLead },
    mailbox,
    message
  );
  if (!leadId) {
    // The lead use case refused the mail as data, or the sender was erased: list it for a person.
    await deps.prisma.emailRecord.updateMany({
      where: { id: record.id, tenantId, triageLeadId: null },
      data: { triageStatus: 'NEEDS_LOOK', triageReason: 'lead-refused' },
    });
    report.refused += 1;
    return 'done';
  }
  const details = detailsOf(record.triageExtracted);
  const note = enquiryDetailsNote(details);
  const linked: boolean = await deps.prisma.$transaction(async (tx: any) => {
    // Only the call that links the record writes the rest: a repeated settle adds nothing twice.
    // One atomic statement: the lead id is merged into the metadata as it is in the database now
    // (a read, change and write would drop an update made in between), and only while the mail is
    // still an unlinked, classified new enquiry (the same predicates as NEW_ENQUIRY_WHERE).
    const linkedRows: number = await tx.$executeRaw`
      UPDATE email_records
      SET "triageLeadId" = ${leadId},
        metadata = (CASE WHEN jsonb_typeof(metadata) = 'object' THEN metadata ELSE '{}'::jsonb END)
          || jsonb_build_object('leadId', ${leadId}::text)
      WHERE id = ${record.id} AND "tenantId" = ${tenantId}
        AND "triageStatus" = 'CLASSIFIED' AND "triageLeadId" IS NULL
        AND ("triageOverrideClass" = 'new_enquiry'
          OR ("triageOverrideClass" IS NULL AND "triageClass" = 'new_enquiry'))`;
    if (linkedRows === 0) return false;
    await logOnLead({ prisma: tx }, mailbox, message, leadId, record.id, 'inbox');
    await fillLeadFromEnquiry(tx, tenantId, leadId, details, record.fromEmail);
    if (note) {
      await tx.leadNote.create({
        data: { leadId, tenantId, author: 'System', content: note },
      });
    }
    // The source's own time and who made it, once, as the website intake does. Inside the
    // transaction, so a retry cannot find the mail linked and the lead unstamped.
    await stampLead(
      tx,
      leadId,
      tenantId,
      {
        receivedAt: record.createdAt,
        actor: normaliseActor('likely_human', 'email-triage:new_enquiry'),
      },
      { existingLead: existed }
    );
    return true;
  });
  if (!linked) return 'done';
  report.linked += 1;
  if (!existed) report.leadsCreated += 1;
  queueEnquiryLeadScoring(deps.queueLeadAi, {
    leadId,
    tenantId,
    providerMessageId: record.id,
  });
  await queueReplyDraftForSyncedMail(
    { prisma: deps.prisma },
    mailbox,
    message,
    'inbox',
    { contactId: null, leadId },
    record.id
  );
  return 'done';
}

/** Queue PENDING mail the worker has not answered for a while again; returns how many. */
async function requeueStale(
  deps: SettleDeps,
  triage: TriageDeps,
  staleBefore: Date
): Promise<number> {
  const stale: Array<{ id: string; tenantId: string }> = await deps.prisma.emailRecord.findMany({
    where: { triageStatus: 'PENDING', triagedAt: { lt: staleBefore } },
    orderBy: { triagedAt: 'asc' },
    take: REQUEUE_PER_TICK,
    select: { id: true, tenantId: true },
  });
  let requeued = 0;
  for (const row of stale) {
    try {
      await triage.queueTriage({
        recordId: row.id,
        tenantId: row.tenantId,
        requeueEpoch: Math.floor(deps.now().getTime() / STALE_PENDING_MS),
      });
      // Counted from now again: not queued on every tick while the worker is slow.
      await deps.prisma.emailRecord.updateMany({
        where: { id: row.id, tenantId: row.tenantId, triageStatus: 'PENDING' },
        data: { triagedAt: deps.now() },
      });
      requeued += 1;
    } catch (error) {
      console.warn('[email-sync] enquiry triage requeue failed', {
        recordId: row.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return requeued;
}

/** One batch of classified new enquiries; returns how many were parked for a person. */
async function settleRound(deps: SettleDeps, report: SettleReport): Promise<number> {
  const ready: PendingRecord[] = await deps.prisma.emailRecord.findMany({
    where: NEW_ENQUIRY_WHERE,
    orderBy: { createdAt: 'asc' },
    take: SETTLE_PER_TICK,
    select: RECORD_SELECT,
  });
  let parked = 0;
  for (const record of ready) {
    try {
      if ((await settleOne(deps, record, report)) === 'parked') parked += 1;
    } catch (error) {
      console.warn('[email-sync] enquiry settle failed', {
        recordId: record.id,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  }
  return parked;
}

/**
 * One tick's settling: queue stale PENDING mail again, then turn classified new enquiries into
 * leads. Never throws for one bad record: it is logged and the rest go on.
 */
export async function settleTriagedEnquiries(deps: SettleDeps): Promise<SettleReport> {
  const report: SettleReport = { leadsCreated: 0, linked: 0, requeued: 0, refused: 0 };
  if (!deps.createLead) return report;
  const staleBefore = new Date(deps.now().getTime() - STALE_PENDING_MS);

  if (deps.triage) report.requeued = await requeueStale(deps, deps.triage, staleBefore);

  // Parked mail leaves the query, so go on while a round parked something: the valid mail behind
  // a run of ineligible mail is reached in the same tick.
  for (let round = 0; round < MAX_SETTLE_ROUNDS; round += 1) {
    if ((await settleRound(deps, report)) === 0) break;
  }
  return report;
}
