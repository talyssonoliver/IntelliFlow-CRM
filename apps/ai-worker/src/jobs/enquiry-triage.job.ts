/**
 * IFC-333 — Enquiry triage job handler.
 *
 * Consumes `AI_ENQUIRY_TRIAGE`. The API's mail sync stores an inbound mail from an unknown sender
 * with triageStatus PENDING and queues one job per record. This reads the mail with the triage chain
 * and writes the reading on the same email record:
 *   - CLASSIFIED: a confident class (and, for a new enquiry, the verified job details);
 *   - NEEDS_LOOK: the model was unsure, failed, or the monthly AI budget is reached. No class is
 *     kept and nothing is guessed; a person looks at it.
 * It creates no lead: the API turns a new_enquiry into a lead (mail-sync-triage.ts), through the
 * lead use case, so domain events and the one-lead-per-sender rule hold.
 *
 * Tenant scoped on every read and write. The write runs under the sender's address lock and is
 * refused when the address was restricted or erased while the model ran.
 */
import type { Job } from 'bullmq';
import { z } from 'zod';
import pino from 'pino';
import { prisma } from '@intelliflow/db';
import { recordIdSchema } from '@intelliflow/validators/record-id';
import { prefilterMail, settleClassification, type TriageClass } from '@intelliflow/domain';
import { triageEnquiryMail } from '../chains/enquiry-triage.chain.js';
import { queuedAddressBlocked, writeIfQueuedAddressStillClear } from '../lib/data-request-guard';

const logger = pino({ name: 'enquiry-triage-job', level: process.env['LOG_LEVEL'] ?? 'info' });

export const EnquiryTriageJobDataSchema = z.object({
  tenantId: recordIdSchema,
  emailRecordId: z.string().min(1),
  _otelCarrier: z.record(z.string(), z.string()).optional(),
});
export type EnquiryTriageJobData = z.infer<typeof EnquiryTriageJobDataSchema>;

export type EnquiryTriageJobResult =
  | { skipped: true }
  | { status: 'CLASSIFIED'; triageClass: TriageClass }
  | { status: 'NEEDS_LOOK' };

const PREFILTER_VERSION = 'prefilter-v1';

type Written = Record<string, unknown>;

export async function processEnquiryTriageJob(
  job: Job<EnquiryTriageJobData>
): Promise<EnquiryTriageJobResult> {
  const { tenantId, emailRecordId } = EnquiryTriageJobDataSchema.parse(job.data);

  const record = await prisma.emailRecord.findFirst({
    where: { id: emailRecordId, tenantId },
    select: {
      id: true,
      tenantId: true,
      triageStatus: true,
      fromEmail: true,
      subject: true,
      body: true,
      metadata: true,
    },
  });
  // Gone, another tenant's, or already read (a retried or duplicate job): nothing to do.
  if (!record || record.triageStatus !== 'PENDING') return { skipped: true };

  const store = async (
    data: Written,
    outcome: EnquiryTriageJobResult
  ): Promise<EnquiryTriageJobResult> => {
    const result = await writeIfQueuedAddressStillClear(
      prisma as never,
      { tenantId, email: record.fromEmail },
      async (tx) =>
        // Only while still PENDING: a person's overrule or a second job is never overwritten.
        (tx as unknown as typeof prisma).emailRecord.updateMany({
          where: { id: record.id, tenantId, triageStatus: 'PENDING' },
          data: { ...data, triagedAt: new Date() } as never,
        })
    );
    if (!result.written) {
      logger.info({ emailRecordId, tenantId }, 'enquiry-triage skipped: data subject request');
      return { skipped: true };
    }
    return outcome;
  };

  const lookInstead = (reason: string, confidence: number | null = null) =>
    store(
      {
        triageStatus: 'NEEDS_LOOK',
        triageClass: null,
        triageConfidence: confidence,
        triageReason: reason,
        triageModel: null,
        triageExtracted: null,
      },
      { status: 'NEEDS_LOOK' }
    );

  // Obvious non-enquiries never reach the model.
  const hit = prefilterMail({ subject: record.subject, body: record.body });
  if (hit) {
    return store(
      {
        triageStatus: 'CLASSIFIED',
        triageClass: hit.triageClass,
        triageConfidence: 1,
        triageReason: hit.reason,
        triageModel: PREFILTER_VERSION,
        triageExtracted: null,
      },
      { status: 'CLASSIFIED', triageClass: hit.triageClass }
    );
  }

  // A person whose data is restricted or erased is never read by the model. The mail leaves the
  // queue for a person (no personal data is written, so no address lock is needed).
  if (await queuedAddressBlocked(prisma as never, tenantId, record.fromEmail)) {
    await prisma.emailRecord.updateMany({
      where: { id: record.id, tenantId, triageStatus: 'PENDING' },
      data: {
        triageStatus: 'NEEDS_LOOK',
        triageClass: null,
        triageConfidence: null,
        triageReason: 'sender-restricted',
        triageModel: null,
        triagedAt: new Date(),
      },
    });
    logger.info({ emailRecordId, tenantId }, 'enquiry-triage skipped: sender is restricted');
    return { status: 'NEEDS_LOOK' };
  }

  const fromName = (record.metadata as { fromName?: unknown } | null)?.fromName;
  const result = await triageEnquiryMail({
    tenantId,
    fromAddress: record.fromEmail,
    fromName: typeof fromName === 'string' ? fromName : null,
    subject: record.subject,
    body: record.body,
  });

  if (!result.success) {
    // A model error may pass: BullMQ retries it. On the last attempt, or for an answer that will
    // not improve (invalid output, budget reached), the mail is listed for a person.
    const attempts = job.opts?.attempts ?? 1;
    if (result.reason === 'model-error' && job.attemptsMade + 1 < attempts) {
      throw new Error(`enquiry-triage ${result.reason}`);
    }
    return lookInstead(result.reason);
  }

  const { reading } = result;
  const settled = settleClassification(reading);
  if (settled.outcome === 'needs_look') return lookInstead(reading.reason, reading.confidence);
  return store(
    {
      triageStatus: 'CLASSIFIED',
      triageClass: settled.triageClass,
      triageConfidence: reading.confidence,
      triageReason: reading.reason,
      triageModel: reading.modelVersion,
      triageExtracted: settled.triageClass === 'new_enquiry' ? reading.extraction : null,
    },
    { status: 'CLASSIFIED', triageClass: settled.triageClass }
  );
}
