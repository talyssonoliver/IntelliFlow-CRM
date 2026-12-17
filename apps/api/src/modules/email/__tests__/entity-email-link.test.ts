/**
 * PG-084: mail sent from Compose opened on a lead's or a contact's page is linked to them, so it
 * shows on that page's email list. Linking is the same path as "Log to contact" (linkParty) and
 * never fails a send that went out.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';
import { linkSentToEntity } from '../entity-email-link';

const LEAD = TEST_UUIDS.lead1;
const CONTACT = TEST_UUIDS.contact1;
const ADDRESS = 'robert@handyman.example.invalid';
const message = { to: [ADDRESS], subject: 'Fence quote: Thursday' };
const sent = { id: 'email-7', status: 'SENT' as const, skipped: [] as string[], rejected: [] };

const restrictions = { status: vi.fn(async () => ({ restricted: false })) };
const ctx = () => {
  const base = createTestContext() as any;
  return {
    ...base,
    adapters: { ...base.adapters, processingRestrictionRepository: restrictions },
  } as never;
};

beforeEach(() => {
  vi.clearAllMocks();
  restrictions.status.mockResolvedValue({ restricted: false });
  (prismaMock.lead.findFirst as any).mockResolvedValue({ id: LEAD, email: ADDRESS });
  (prismaMock.contact.findFirst as any).mockResolvedValue({ id: CONTACT, email: ADDRESS });
  // The sent email, as linking re-reads it under its row lock.
  (prismaMock.emailRecord.findFirst as any).mockResolvedValue({ contactId: null, metadata: {} });
  (prismaMock.$transaction as any).mockImplementation(async (fn: any) => fn(prismaMock));
  (prismaMock.leadActivity.create as any).mockResolvedValue({ id: 'act-1' });
});

describe('linkSentToEntity (PG-084)', () => {
  it('links mail sent to the lead to the lead, found inside the tenant', async () => {
    await linkSentToEntity(ctx(), { leadId: LEAD }, message, sent);

    expect((prismaMock.lead.findFirst as any).mock.calls[0][0].where).toMatchObject({
      id: LEAD,
      tenantId: TEST_UUIDS.tenant,
    });
    expect((prismaMock.leadActivity.create as any).mock.calls[0][0].data).toMatchObject({
      type: 'EMAIL',
      title: 'Fence quote: Thursday',
      leadId: LEAD,
      tenantId: TEST_UUIDS.tenant,
      metadata: { emailRecordId: 'email-7', source: 'compose' },
    });
    expect((prismaMock.emailRecord.update as any).mock.calls[0][0].data.metadata).toMatchObject({
      leadId: LEAD,
      leadActivityId: 'act-1',
    });
  });

  it('dates the timeline entry with when the mail was sent, not when it was linked', async () => {
    const sentAt = new Date('2026-12-14T09:00:00.000Z');
    (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
      contactId: null,
      metadata: {},
      sentAt,
      createdAt: new Date('2026-12-14T08:59:58.000Z'),
    });
    await linkSentToEntity(ctx(), { leadId: LEAD }, message, sent);
    expect((prismaMock.leadActivity.create as any).mock.calls[0][0].data.timestamp).toEqual(sentAt);
  });

  it('falls back to the mail created time when it has no sent time yet', async () => {
    const createdAt = new Date('2026-12-14T08:59:58.000Z');
    (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
      contactId: null,
      metadata: {},
      sentAt: null,
      createdAt,
    });
    await linkSentToEntity(ctx(), { leadId: LEAD }, message, sent);
    expect((prismaMock.leadActivity.create as any).mock.calls[0][0].data.timestamp).toEqual(
      createdAt
    );
  });

  it('links mail sent to the contact through the contact id', async () => {
    await linkSentToEntity(ctx(), { contactId: CONTACT }, message, sent);

    expect((prismaMock.contact.findFirst as any).mock.calls[0][0].where).toMatchObject({
      id: CONTACT,
      tenantId: TEST_UUIDS.tenant,
    });
    expect((prismaMock.emailRecord.update as any).mock.calls[0][0].data).toEqual({
      contactId: CONTACT,
    });
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('matches the recipient on the address whatever its case, in to, cc or bcc', async () => {
    await linkSentToEntity(
      ctx(),
      { leadId: LEAD },
      { ...message, to: ['someone@other.example.invalid'], cc: [` ${ADDRESS.toUpperCase()} `] },
      sent
    );
    expect(prismaMock.leadActivity.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'the recipient was changed to someone else',
      { ...message, to: ['x@other.example.invalid'] },
      sent,
    ],
    ['the person was skipped by the send', message, { ...sent, skipped: [ADDRESS] }],
    ['the server refused the person', message, { ...sent, rejected: [ADDRESS] }],
    [
      'the person objected to marketing and the mail went only to the other recipient',
      { ...message, to: [ADDRESS, 'second@other.example.invalid'] },
      { ...sent, objected: [ADDRESS.toUpperCase()] },
    ],
    ['the send did not go out', message, { ...sent, status: 'FAILED' as const }],
  ])('links nothing when %s', async (_name, msg, result) => {
    await linkSentToEntity(ctx(), { leadId: LEAD }, msg as never, result as never);
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.update).not.toHaveBeenCalled();
  });

  it('links nothing for a lead or contact that is not in the tenant, or has no address', async () => {
    (prismaMock.lead.findFirst as any).mockResolvedValueOnce(null);
    await linkSentToEntity(ctx(), { leadId: 'lead-of-another-tenant' }, message, sent);
    (prismaMock.contact.findFirst as any).mockResolvedValueOnce({ id: CONTACT, email: '' });
    await linkSentToEntity(ctx(), { contactId: CONTACT }, message, sent);
    expect(prismaMock.emailRecord.update).not.toHaveBeenCalled();
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('links nobody who asked for their data not to be processed', async () => {
    restrictions.status.mockResolvedValue({ restricted: true });
    await linkSentToEntity(ctx(), { leadId: LEAD }, message, sent);
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('does nothing when no lead or contact was named', async () => {
    await linkSentToEntity(ctx(), {}, message, sent);
    expect(prismaMock.lead.findFirst).not.toHaveBeenCalled();
    expect(prismaMock.contact.findFirst).not.toHaveBeenCalled();
  });

  it('never throws when linking fails: the mail has gone', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (prismaMock.$transaction as any).mockRejectedValue(new Error('db down'));
    await expect(linkSentToEntity(ctx(), { leadId: LEAD }, message, sent)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith('[entity-email] sent mail not linked', expect.anything());
    warn.mockRestore();
  });
});
