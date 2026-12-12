/**
 * emailTriage: the "not an enquiry" and "needs a look" lists, the one-click overrule and a lead's
 * source email. Tenant scoped, with the mail visibility policy ANDed in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';

vi.mock('../email-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../email-access')>()),
  visibleMail: vi.fn(async () => ({ VISIBLE: true })),
  ownMail: vi.fn(() => ({ OWN: true })),
}));
import { emailTriageRouter, toTriageDto } from '../email-triage.router';

const tenantId = TEST_UUIDS.tenant;
const EMAIL = 'clh0000000000000000000e01';
const LEAD = 'clh0000000000000000000l01';
const caller = () => emailTriageRouter.createCaller(createTestContext() as never);

function row(over: Record<string, unknown> = {}) {
  return {
    id: EMAIL,
    fromEmail: 'sales@supplier.example.invalid',
    subject: 'Pipe fittings offer',
    body: 'Hello\n\n  we sell   pipes',
    createdAt: new Date('2026-12-11T10:00:00Z'),
    triageClass: 'supplier',
    triageOverrideClass: null,
    triageConfidence: 0.91,
    triageReason: 'sells goods to the business',
    triageModel: 'enquiry-triage-v1',
    triageLeadId: null,
    metadata: { fromName: 'Pipes Ltd' },
    ...over,
  };
}

beforeEach(() => vi.clearAllMocks());

describe('emailTriage.list', () => {
  it('lists the not-an-enquiry bucket for this tenant, with visibility ANDed in', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([row()]);
    const out = await caller().list({ bucket: 'not_enquiry' });
    const args = (prismaMock.emailRecord.findMany as any).mock.calls[0][0];
    expect(args.where.AND[0]).toEqual({ tenantId });
    expect(args.where.AND[1]).toEqual({ VISIBLE: true });
    expect(args.where.AND[2]).toMatchObject({ triageStatus: 'CLASSIFIED' });
    expect(out.items[0]).toMatchObject({
      id: EMAIL,
      fromName: 'Pipes Ltd',
      snippet: 'Hello we sell pipes',
      triageClass: 'supplier',
      overrideClass: null,
      confidence: 0.91,
      modelVersion: 'enquiry-triage-v1',
    });
  });

  it('lists the needs-a-look bucket by status', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([
      row({ triageClass: null, triageConfidence: 0.4 }),
    ]);
    const out = await caller().list({ bucket: 'needs_look', limit: 10 });
    const args = (prismaMock.emailRecord.findMany as any).mock.calls[0][0];
    expect(args.where.AND[2]).toEqual({ triageStatus: 'NEEDS_LOOK' });
    expect(args.take).toBe(11);
    expect(out.items[0]!.triageClass).toBeNull();
  });

  it('rejects an unknown bucket', async () => {
    await expect(caller().list({ bucket: 'all' as never })).rejects.toBeTruthy();
  });
});

describe('emailTriage.counts', () => {
  it('counts both lists for this tenant', async () => {
    (prismaMock.emailRecord.count as any).mockResolvedValueOnce(4).mockResolvedValueOnce(2);
    expect(await caller().counts()).toEqual({ notEnquiry: 4, needsLook: 2 });
    expect((prismaMock.emailRecord.count as any).mock.calls[0][0].where.AND[0]).toEqual({
      tenantId,
    });
  });
});

describe('emailTriage.list paging', () => {
  const ids = [
    'clh0000000000000000000e01',
    'clh0000000000000000000e02',
    'clh0000000000000000000e03',
  ];

  it('asks for one more than a page and returns the extra one as the next cursor', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue(ids.map((id) => row({ id })));
    const out = await caller().list({ bucket: 'needs_look', limit: 2 });
    const args = (prismaMock.emailRecord.findMany as any).mock.calls[0][0];
    expect(args.take).toBe(3);
    expect(args.cursor).toBeUndefined();
    expect(out.items.map((i) => i.id)).toEqual([ids[0], ids[1]]);
    expect(out.nextCursor).toBe(ids[2]);
  });

  it('has no next cursor on the last page', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([row({ id: ids[2] })]);
    const out = await caller().list({ bucket: 'needs_look', limit: 2, cursor: ids[2] });
    const args = (prismaMock.emailRecord.findMany as any).mock.calls[0][0];
    expect(args.cursor).toEqual({ id: ids[2] });
    expect(out.nextCursor).toBeNull();
    expect(out.items).toHaveLength(1);
  });

  it('keeps the tenant and visibility filters on a later page', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
    await caller().list({ bucket: 'not_enquiry', cursor: ids[1] });
    const args = (prismaMock.emailRecord.findMany as any).mock.calls[0][0];
    expect(args.where.AND[0]).toEqual({ tenantId });
    expect(args.where.AND[1]).toEqual({ VISIBLE: true });
  });
});

describe('emailTriage.overrule', () => {
  it("stores the person's class with who and when, on mail of this tenant in their own or the company mailbox", async () => {
    (prismaMock.emailRecord.updateMany as any).mockResolvedValue({ count: 1 });
    const out = await caller().overrule({ emailId: EMAIL, triageClass: 'new_enquiry' });
    expect(out).toEqual({ emailId: EMAIL, triageClass: 'new_enquiry' });
    const args = (prismaMock.emailRecord.updateMany as any).mock.calls[0][0];
    expect(args.where.AND[0]).toEqual({ id: EMAIL, tenantId });
    // A write is authorised by own mail, not by what the caller can merely read.
    expect(args.where.AND[1]).toEqual({ OWN: true });
    expect(JSON.stringify(args.where)).not.toContain('VISIBLE');
    expect(args.data).toMatchObject({
      triageOverrideClass: 'new_enquiry',
      triageStatus: 'CLASSIFIED',
      triageOverriddenBy: expect.any(String),
      triageOverriddenAt: expect.any(Date),
    });
  });

  it('answers not found for mail that is not theirs or not yet read', async () => {
    (prismaMock.emailRecord.updateMany as any).mockResolvedValue({ count: 0 });
    await expect(
      caller().overrule({ emailId: EMAIL, triageClass: 'supplier' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('rejects a class that does not exist', async () => {
    await expect(
      caller().overrule({ emailId: EMAIL, triageClass: 'lead' as never })
    ).rejects.toBeTruthy();
  });
});

describe('emailTriage.forLead', () => {
  it('returns the source email and what was read from it', async () => {
    (prismaMock.lead.findFirst as any).mockResolvedValue({ id: LEAD });
    (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
      ...row({ triageClass: 'new_enquiry', triageLeadId: LEAD }),
      triageExtracted: { work: 'kitchen rewire', phone: '07700 900123', budget: null },
    });
    const out = await caller().forLead({ leadId: LEAD });
    expect(out?.mail.leadId).toBe(LEAD);
    expect(out?.details).toEqual({
      work: 'kitchen rewire',
      address: null,
      postcode: null,
      when: null,
      budget: null,
      phone: '07700 900123',
    });
    const args = (prismaMock.emailRecord.findFirst as any).mock.calls[0][0];
    expect(args.where.AND[0]).toEqual({ tenantId, triageLeadId: LEAD });
  });

  it('is null for a lead that did not come from a triaged email', async () => {
    (prismaMock.lead.findFirst as any).mockResolvedValue({ id: LEAD });
    (prismaMock.emailRecord.findFirst as any).mockResolvedValue(null);
    expect(await caller().forLead({ leadId: LEAD })).toBeNull();
  });

  it('answers not found for a lead of another tenant, and reads no mail', async () => {
    (prismaMock.lead.findFirst as any).mockResolvedValue(null);
    await expect(caller().forLead({ leadId: LEAD })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(prismaMock.emailRecord.findFirst).not.toHaveBeenCalled();
  });
});

describe('toTriageDto', () => {
  it('treats an unknown stored class as none', () => {
    expect(toTriageDto(row({ triageClass: 'weird' }) as never).triageClass).toBeNull();
  });
});
