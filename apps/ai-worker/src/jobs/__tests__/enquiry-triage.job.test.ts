import { describe, it, expect, vi, beforeEach } from 'vitest';

const { db, triageEnquiryMail, writeIfQueuedAddressStillClear, queuedAddressBlocked } = vi.hoisted(
  () => ({
    db: {
      emailRecord: { findFirst: vi.fn(), updateMany: vi.fn() },
      $transaction: vi.fn(),
    },
    triageEnquiryMail: vi.fn(),
    writeIfQueuedAddressStillClear: vi.fn(),
    queuedAddressBlocked: vi.fn(),
  })
);
vi.mock('@intelliflow/db', () => ({ prisma: db }));
vi.mock('../../chains/enquiry-triage.chain.js', () => ({
  triageEnquiryMail,
  ENQUIRY_TRIAGE_MODEL_VERSION: 'enquiry-triage-v1',
}));
vi.mock('../../lib/data-request-guard', () => ({
  writeIfQueuedAddressStillClear,
  queuedAddressBlocked,
}));

import { processEnquiryTriageJob, EnquiryTriageJobDataSchema } from '../enquiry-triage.job';

const record = {
  id: 'rec-1',
  tenantId: 'tenant-a',
  triageStatus: 'PENDING',
  fromEmail: 'sam@example.invalid',
  subject: 'Rewire quote',
  body: 'I need my kitchen rewired. Call 07700 900123.',
  metadata: { fromName: 'Sam Rowe' },
};
const noDetails = {
  work: null,
  address: null,
  postcode: null,
  when: null,
  budget: null,
  phone: null,
};

function job(attemptsMade = 0, attempts = 2) {
  return {
    data: { tenantId: 'tenant-a', emailRecordId: 'rec-1' },
    attemptsMade,
    opts: { attempts },
  } as never;
}

describe('processEnquiryTriageJob', () => {
  let written: Array<Record<string, unknown>>;
  beforeEach(() => {
    vi.clearAllMocks();
    written = [];
    db.emailRecord.findFirst.mockResolvedValue(record);
    queuedAddressBlocked.mockResolvedValue(false);
    // The guarded write runs the callback with a transaction client whose updateMany records the data.
    writeIfQueuedAddressStillClear.mockImplementation(async (_p, _job, write) => {
      const tx = {
        emailRecord: {
          updateMany: vi.fn(async (args: { data: Record<string, unknown> }) => {
            written.push(args.data);
            return { count: 1 };
          }),
        },
      };
      return { written: true, value: await write(tx) };
    });
  });

  it('validates its payload', () => {
    expect(EnquiryTriageJobDataSchema.safeParse({ tenantId: 'tenant-a' }).success).toBe(false);
  });

  it('classifies a confident reading and stores it, tenant scoped', async () => {
    triageEnquiryMail.mockResolvedValue({
      success: true,
      reading: {
        triageClass: 'new_enquiry',
        confidence: 0.92,
        reason: 'asks for a quote',
        extraction: { ...noDetails, work: 'kitchen rewire', phone: '07700 900123' },
        modelVersion: 'enquiry-triage-v1',
      },
    });
    const result = await processEnquiryTriageJob(job());
    expect(result).toEqual({ status: 'CLASSIFIED', triageClass: 'new_enquiry' });
    expect(db.emailRecord.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rec-1', tenantId: 'tenant-a' } })
    );
    expect(triageEnquiryMail).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        fromAddress: 'sam@example.invalid',
        fromName: 'Sam Rowe',
      })
    );
    expect(written[0]).toMatchObject({
      triageStatus: 'CLASSIFIED',
      triageClass: 'new_enquiry',
      triageConfidence: 0.92,
      triageReason: 'asks for a quote',
      triageModel: 'enquiry-triage-v1',
      triageExtracted: { work: 'kitchen rewire', phone: '07700 900123' },
    });
  });

  it('lists a low-confidence reading for a person, with no class', async () => {
    triageEnquiryMail.mockResolvedValue({
      success: true,
      reading: {
        triageClass: 'new_enquiry',
        confidence: 0.4,
        reason: 'unclear',
        extraction: noDetails,
        modelVersion: 'enquiry-triage-v1',
      },
    });
    expect(await processEnquiryTriageJob(job())).toEqual({ status: 'NEEDS_LOOK' });
    expect(written[0]).toMatchObject({
      triageStatus: 'NEEDS_LOOK',
      triageClass: null,
      triageConfidence: 0.4,
    });
    expect(written[0]!['triageExtracted']).toBeNull();
  });

  it('settles an obvious non-enquiry without calling the model', async () => {
    db.emailRecord.findFirst.mockResolvedValue({
      ...record,
      subject: 'Automatic reply: Rewire quote',
    });
    const result = await processEnquiryTriageJob(job());
    expect(result).toEqual({ status: 'CLASSIFIED', triageClass: 'spam_automated' });
    expect(triageEnquiryMail).not.toHaveBeenCalled();
    expect(written[0]).toMatchObject({
      triageModel: 'prefilter-v1',
      triageClass: 'spam_automated',
    });
  });

  it("does nothing for a record that is gone, another tenant's, or no longer pending", async () => {
    db.emailRecord.findFirst.mockResolvedValueOnce(null);
    expect(await processEnquiryTriageJob(job())).toEqual({ skipped: true });
    db.emailRecord.findFirst.mockResolvedValueOnce({ ...record, triageStatus: 'CLASSIFIED' });
    expect(await processEnquiryTriageJob(job())).toEqual({ skipped: true });
    expect(triageEnquiryMail).not.toHaveBeenCalled();
  });

  it('lists the mail for a person when the model gives no usable answer', async () => {
    triageEnquiryMail.mockResolvedValue({ success: false, reason: 'invalid-output' });
    expect(await processEnquiryTriageJob(job())).toEqual({ status: 'NEEDS_LOOK' });
    expect(written[0]).toMatchObject({
      triageStatus: 'NEEDS_LOOK',
      triageReason: 'invalid-output',
    });
  });

  it('lists it at once when the monthly AI budget is reached, with no retry', async () => {
    triageEnquiryMail.mockResolvedValue({ success: false, reason: 'monthly-budget' });
    expect(await processEnquiryTriageJob(job())).toEqual({ status: 'NEEDS_LOOK' });
    expect(written[0]).toMatchObject({ triageReason: 'monthly-budget' });
  });

  it('retries a model error while attempts remain, and lists the mail on the last one', async () => {
    triageEnquiryMail.mockResolvedValue({ success: false, reason: 'model-error' });
    await expect(processEnquiryTriageJob(job(0, 2))).rejects.toThrow(/model-error/);
    expect(written).toHaveLength(0);
    expect(await processEnquiryTriageJob(job(1, 2))).toEqual({ status: 'NEEDS_LOOK' });
    expect(written[0]).toMatchObject({ triageReason: 'model-error' });
  });

  it('writes nothing for an address with a data request that arrived meanwhile', async () => {
    triageEnquiryMail.mockResolvedValue({
      success: true,
      reading: {
        triageClass: 'supplier',
        confidence: 0.9,
        reason: 'sells pipes',
        extraction: noDetails,
        modelVersion: 'enquiry-triage-v1',
      },
    });
    writeIfQueuedAddressStillClear.mockResolvedValueOnce({ written: false, reason: 'RESTRICTED' });
    expect(await processEnquiryTriageJob(job())).toEqual({ skipped: true });
  });

  it('never sends a restricted or erased sender to the model, and takes the mail off the queue', async () => {
    queuedAddressBlocked.mockResolvedValue(true);
    db.emailRecord.updateMany.mockResolvedValue({ count: 1 });
    const result = await processEnquiryTriageJob(job());
    expect(result).toEqual({ status: 'NEEDS_LOOK' });
    expect(triageEnquiryMail).not.toHaveBeenCalled();
    expect(db.emailRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'rec-1', tenantId: 'tenant-a', triageStatus: 'PENDING' },
        data: expect.objectContaining({
          triageStatus: 'NEEDS_LOOK',
          triageReason: 'sender-restricted',
        }),
      })
    );
  });
});
