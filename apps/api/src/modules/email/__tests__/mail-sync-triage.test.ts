/**
 * IFC-333: the triage side of the mail sync: what a stored mail starts with, the stale sweep and the
 * settling of classified new enquiries into leads.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initialTriage,
  settleTriagedEnquiries,
  enquiryDetailsNote,
  fillLeadFromEnquiry,
  senderIsAbroad,
  queueTriageDetached,
  STALE_PENDING_MS,
  triageJobId,
  enqueueEnquiryTriage,
  type SettleDeps,
} from '../mail-sync-triage';

vi.mock('../mail-sync-reply-draft', () => ({
  queueReplyDraftForSyncedMail: vi.fn(async () => true),
}));
import { queueReplyDraftForSyncedMail } from '../mail-sync-reply-draft';

const NOW = new Date('2026-12-12T12:00:00.000Z');
const TENANT = '00000000-0000-4000-a000-000000000001';

describe('initialTriage', () => {
  it('queues a job for an ordinary mail', () => {
    const t = initialTriage({ subject: 'Rewire quote' }, 'Please quote', NOW);
    expect(t.needsJob).toBe(true);
    expect(t.data).toEqual({ triageStatus: 'PENDING', triagedAt: NOW });
  });

  it('settles an auto-reply with the pre-filter and queues no job', () => {
    const t = initialTriage({ subject: 'Automatic reply: Rewire quote' }, 'away', NOW);
    expect(t.needsJob).toBe(false);
    expect(t.data).toMatchObject({
      triageStatus: 'CLASSIFIED',
      triageClass: 'spam_automated',
      triageModel: 'prefilter-v1',
      triageConfidence: 1,
    });
  });
});

describe('queueTriageDetached', () => {
  it('never throws when the enqueue fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const queueTriage = vi.fn(async () => {
      throw new Error('redis down');
    });
    queueTriageDetached({ queueTriage }, { recordId: 'r1', tenantId: TENANT });
    await new Promise((r) => setTimeout(r, 0));
    expect(queueTriage).toHaveBeenCalledWith({ recordId: 'r1', tenantId: TENANT });
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('does nothing without triage', () => {
    expect(() =>
      queueTriageDetached(undefined, { recordId: 'r1', tenantId: TENANT })
    ).not.toThrow();
  });
});

describe('enquiryDetailsNote', () => {
  it('lists only the fields that were read', () => {
    expect(enquiryDetailsNote({ work: 'rewire', phone: '07700 900123' })).toBe(
      'Read from the enquiry email:\nWork: rewire\nPhone: 07700 900123'
    );
  });
  it('is null when nothing was read', () => {
    expect(enquiryDetailsNote({})).toBeNull();
  });
});

describe('fillLeadFromEnquiry', () => {
  const SENDER = 'sam@example.invalid';

  it('writes each lead field only while it is empty, scoped to the tenant', async () => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await fillLeadFromEnquiry(
      { lead: { updateMany } },
      TENANT,
      'lead-1',
      {
        phone: '07700 900123',
        address: '14 Mill Lane',
        postcode: 'SW1A 1AA',
        work: 'rewire',
        budget: '3,500',
        when: 'March',
      },
      SENDER
    );
    const calls = updateMany.mock.calls as unknown as Array<[{ where: any; data: any }]>;
    expect(calls.map(([a]) => a.data)).toEqual([
      { phone: '+447700900123' },
      { location: '14 Mill Lane, SW1A 1AA' },
      { need: 'rewire' },
      { budget: '3,500' },
    ]);
    for (const [a] of calls) {
      expect(a.where).toMatchObject({ id: 'lead-1', tenantId: TENANT });
      const column = Object.keys(a.data)[0]!;
      expect(a.where[column]).toBeNull();
    }
  });

  it.each(['7700 900123', '0970 123 4567', '07700 900123 or 020 7946 0000'])(
    'leaves the phone empty when it says %s, and the note keeps those words',
    async (phone) => {
      const updateMany = vi.fn();
      await fillLeadFromEnquiry({ lead: { updateMany } }, TENANT, 'lead-1', { phone }, SENDER);
      expect(updateMany).not.toHaveBeenCalled();
      expect(enquiryDetailsNote({ phone })).toBe(`Read from the enquiry email:\nPhone: ${phone}`);
    }
  );

  it('writes nothing for fields that were not read', async () => {
    const updateMany = vi.fn();
    await fillLeadFromEnquiry({ lead: { updateMany } }, TENANT, 'lead-1', {}, SENDER);
    expect(updateMany).not.toHaveBeenCalled();
  });

  // The domain endings below matter, so the names are made up; the numbers are not checked against
  // any real line. (011) 3456-7890 and 01 20 45 67 89 read as a Leeds and a Bolton number.
  it.each([
    ['(011) 3456-7890', 'ze@zz-made-up-loja.com.br'],
    ['01 20 45 67 89', 'claire@zz-made-up-atelier.fr'],
    ['07700 900123', 'anna@zz-made-up-buero.de'],
  ])(
    'leaves the phone empty when %s comes from %s, and the note keeps it',
    async (phone, sender) => {
      const updateMany = vi.fn();
      await fillLeadFromEnquiry({ lead: { updateMany } }, TENANT, 'lead-1', { phone }, sender);
      expect(updateMany).not.toHaveBeenCalled();
      expect(enquiryDetailsNote({ phone })).toBe(`Read from the enquiry email:\nPhone: ${phone}`);
    }
  );

  it.each([
    ['07700 900123', 'sam@zz-made-up-plumbing.co.uk', '+447700900123'],
    ['020 7946 0000', 'sam@zz-made-up-plumbing.com', '+442079460000'],
    ['020 7946 0000', 'sam@zz-made-up-plumbing.io', '+442079460000'],
    ['020 7946 0000', 'Sam@ZZ-Made-Up-Plumbing.UK', '+442079460000'],
    ['+44 7700 900123', 'anna@zz-made-up-buero.de', '+447700900123'],
    ['0044 7700 900123', 'ze@zz-made-up-loja.com.br', '+447700900123'],
    ['+49 30 1234 5678', 'anna@zz-made-up-buero.de', '+493012345678'],
  ])('saves %s from %s as %s', async (phone, sender, saved) => {
    const updateMany = vi.fn(async () => ({ count: 1 }));
    await fillLeadFromEnquiry({ lead: { updateMany } }, TENANT, 'lead-1', { phone }, sender);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { id: 'lead-1', tenantId: TENANT, phone: null },
      data: { phone: saved },
    });
  });
});

describe('senderIsAbroad', () => {
  it.each([
    ['anna@zz-made-up-buero.de', true],
    ['ze@zz-made-up-loja.com.br', true],
    ['claire@zz-made-up-atelier.fr.', true],
    ['sam@zz-made-up-plumbing.co.uk', false],
    ['sam@zz-made-up-plumbing.com', false],
    ['sam@zz-made-up-plumbing.io', false],
    ['sam@zz-made-up-plumbing.eu', false],
    ['sam@zz-made-up-plumbing.gg', false],
    ['sam@zz-made-up-plumbing.co', false],
    ['sam@example.invalid', false],
    ['not an address', false],
  ])('%s: %s', (email, abroad) => {
    expect(senderIsAbroad(email)).toBe(abroad);
  });
});

function record(over: Record<string, unknown> = {}) {
  return {
    id: 'rec-1',
    tenantId: TENANT,
    mailboxId: 'mbx-1',
    fromEmail: 'sam@example.invalid',
    toEmail: 'me@shop.example.invalid',
    subject: 'Rewire quote',
    createdAt: new Date('2026-12-12T09:00:00.000Z'),
    isRead: false,
    triageExtracted: { work: 'kitchen rewire', phone: '07700 900123', postcode: 'SW1A 1AA' },
    metadata: { fromName: 'Sam Rowe', conversationId: 'conv-1' },
    ...over,
  };
}

/** The statement that links the mail to its lead: its SQL text and its bound values. */
function linkStatement(prisma: any): { sql: string; values: unknown[] } {
  const call = prisma.$executeRaw.mock.calls.find((c: any[]) =>
    String(c[0].join('?')).includes('"triageLeadId" = ')
  );
  return { sql: String(call[0].join('?')), values: call.slice(1) };
}

function harness(over: Partial<SettleDeps> = {}) {
  const prisma: any = {
    emailRecord: {
      findMany: vi.fn(async (args: any) =>
        args.where.triageStatus === 'PENDING' ? [] : [record()]
      ),
      findFirst: vi.fn(async () => ({ id: 'rec-1' })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    emailMailbox: {
      findFirst: vi.fn(async () => ({
        id: 'mbx-1',
        tenantId: TENANT,
        userId: 'user-1',
        accountAddress: 'me@shop.example.invalid',
        fromAddress: 'me@shop.example.invalid',
      })),
      findMany: vi.fn(async () => []),
    },
    lead: { findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 1 })) },
    leadNote: { create: vi.fn(async () => ({})) },
    leadActivity: { create: vi.fn(async () => ({})) },
    dsarRequest: { findFirst: vi.fn(async () => null) },
    domainEvent: { findFirst: vi.fn(async () => null) },
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async (work: any) => work(prisma)),
  };
  const createLead = vi.fn(async () => ({ isFailure: false, value: { id: { value: 'lead-1' } } }));
  const queueLeadAi = vi.fn(async () => undefined);
  const queueTriage = vi.fn(async () => undefined);
  const deps: SettleDeps = {
    prisma,
    createLead: createLead as never,
    queueLeadAi,
    triage: { queueTriage },
    isRestricted: vi.fn(async () => false),
    now: () => NOW,
    ...over,
  };
  return { prisma, deps, createLead, queueLeadAi, queueTriage };
}

describe('settleTriagedEnquiries', () => {
  beforeEach(() => vi.clearAllMocks());

  it('asks only for classified new enquiries without a lead, by the effective class', async () => {
    const { deps, prisma } = harness();
    await settleTriagedEnquiries(deps);
    const where = prisma.emailRecord.findMany.mock.calls.find(
      (c: any[]) => c[0].where.triageStatus === 'CLASSIFIED'
    )[0].where;
    expect(where).toEqual({
      triageStatus: 'CLASSIFIED',
      triageLeadId: null,
      OR: [
        { triageOverrideClass: 'new_enquiry' },
        { triageOverrideClass: null, triageClass: 'new_enquiry' },
      ],
    });
  });

  it('makes the lead, links the email, fills the fields and queues scoring and the draft', async () => {
    const { deps, prisma, createLead, queueLeadAi } = harness();
    const report = await settleTriagedEnquiries(deps);
    expect(report).toMatchObject({ leadsCreated: 1, linked: 1, refused: 0 });
    expect(createLead).toHaveBeenCalledWith(
      expect.objectContaining({
        email: 'sam@example.invalid',
        source: 'EMAIL',
        ownerId: 'user-1',
        tenantId: TENANT,
        firstName: 'Sam',
        lastName: 'Rowe',
      }),
      prisma
    );
    // The email record is linked to the lead, under its tenant, only while not yet linked.
    const link = linkStatement(prisma);
    expect(link.values).toEqual(['lead-1', 'lead-1', 'rec-1', TENANT]);
    expect(link.sql).toContain('"tenantId" = ');
    expect(link.sql).toContain('"triageLeadId" IS NULL');
    expect(prisma.leadActivity.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          leadId: 'lead-1',
          metadata: expect.objectContaining({ emailRecordId: 'rec-1' }),
        }),
      })
    );
    const phone = prisma.lead.updateMany.mock.calls.find((c: any[]) => 'phone' in c[0].data);
    expect(phone[0]).toEqual({
      where: { id: 'lead-1', tenantId: TENANT, phone: null },
      data: { phone: '+447700900123' },
    });
    expect(prisma.leadNote.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        leadId: 'lead-1',
        content: expect.stringContaining('Work: kitchen rewire'),
      }),
    });
    expect(queueLeadAi).toHaveBeenCalledWith(
      expect.objectContaining({ leadId: 'lead-1', tenantId: TENANT })
    );
    expect(queueReplyDraftForSyncedMail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ tenantId: TENANT }),
      expect.objectContaining({ conversationId: 'conv-1' }),
      'inbox',
      { contactId: null, leadId: 'lead-1' },
      'rec-1'
    );
  });

  it('saves a 0-number as +44 on the lead and keeps it as typed in the note', async () => {
    const { deps, prisma } = harness();
    prisma.emailRecord.findMany.mockImplementation(async (args: any) =>
      args.where.triageStatus === 'PENDING'
        ? []
        : [record({ triageExtracted: { work: 'kitchen rewire', phone: '(07700) 900-123' } })]
    );
    await settleTriagedEnquiries(deps);
    const phone = prisma.lead.updateMany.mock.calls.find((c: any[]) => 'phone' in c[0].data);
    expect(phone[0]).toEqual({
      where: { id: 'lead-1', tenantId: TENANT, phone: null },
      data: { phone: '+447700900123' },
    });
    // The lead also gets its "Email enquiry: <subject>" note; this is the details note.
    expect(prisma.leadNote.create).toHaveBeenCalledWith({
      data: {
        leadId: 'lead-1',
        tenantId: TENANT,
        author: 'System',
        content: 'Read from the enquiry email:\nWork: kitchen rewire\nPhone: (07700) 900-123',
      },
    });
  });

  it("reads the sender's address: a national number from a .de address stays in the note only", async () => {
    const { deps, prisma } = harness();
    prisma.emailRecord.findMany.mockImplementation(async (args: any) =>
      args.where.triageStatus === 'PENDING'
        ? []
        : [record({ fromEmail: 'anna@zz-made-up-buero.de' })]
    );
    await settleTriagedEnquiries(deps);
    expect(prisma.lead.updateMany.mock.calls.some((c: any[]) => 'phone' in c[0].data)).toBe(false);
    expect(prisma.leadNote.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: expect.stringContaining('Phone: 07700 900123') }),
    });
  });

  it('stamps the lead with the mail time and a likely-human class when the lead is new', async () => {
    const { deps, prisma } = harness();
    await settleTriagedEnquiries(deps);
    const stamp = prisma.lead.updateMany.mock.calls.find((c: any[]) => 'actorClass' in c[0].data);
    expect(stamp[0]).toMatchObject({
      where: { id: 'lead-1', tenantId: TENANT, receivedAt: null, actorClass: null },
      data: { receivedAt: new Date('2026-12-12T09:00:00.000Z'), actorClass: 'likely_human' },
    });
  });

  it('does not stamp or refill a lead that existed before (a repeated sender)', async () => {
    const { deps, prisma, createLead } = harness();
    prisma.lead.findFirst.mockResolvedValue({ id: 'lead-9' });
    const report = await settleTriagedEnquiries(deps);
    expect(createLead).not.toHaveBeenCalled(); // createEnquiryLead reuses the existing lead
    expect(report.linked).toBe(1);
    expect(prisma.lead.updateMany.mock.calls.some((c: any[]) => 'actorClass' in c[0].data)).toBe(
      false
    );
  });

  it('counts a lead as created only when the sender had none before', async () => {
    const { deps, prisma } = harness();
    prisma.lead.findFirst.mockResolvedValue({ id: 'lead-9' });
    const report = await settleTriagedEnquiries(deps);
    expect(report).toMatchObject({ linked: 1, leadsCreated: 0 });
  });

  it('stamps the lead inside the linking transaction, so a failed stamp is retried with the link', async () => {
    const { deps, prisma } = harness();
    const order: string[] = [];
    prisma.$transaction.mockImplementation(async (work: any) => {
      order.push('begin');
      const out = await work(prisma);
      order.push('commit');
      return out;
    });
    prisma.lead.updateMany.mockImplementation(async (args: any) => {
      if ('actorClass' in args.data) order.push('stamp');
      return { count: 1 };
    });
    prisma.$executeRaw.mockImplementation(async (strings: any) => {
      if (String(strings.join('?')).includes('"triageLeadId" = ')) order.push('link');
      return 1;
    });
    await settleTriagedEnquiries(deps);
    const link = order.indexOf('link');
    expect(link).toBeGreaterThan(-1);
    expect(order.indexOf('stamp', link)).toBeGreaterThan(link);
    expect(order.indexOf('stamp', link)).toBeLessThan(order.indexOf('commit', link));
  });

  it('makes no lead when a person overruled the class after the batch was read', async () => {
    const { deps, prisma, createLead } = harness();
    prisma.emailRecord.findFirst.mockResolvedValue(null);
    const report = await settleTriagedEnquiries(deps);
    expect(prisma.emailRecord.findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'rec-1', tenantId: TENANT, triageStatus: 'CLASSIFIED' }),
      select: { id: true },
    });
    expect(createLead).not.toHaveBeenCalled();
    expect(report.leadsCreated).toBe(0);
  });

  it('links in one atomic statement that merges the lead id into the metadata as it is now', async () => {
    const { deps, prisma } = harness();
    await settleTriagedEnquiries(deps);
    const link = linkStatement(prisma);
    // merged inside the database, never read, changed and written back by the settle step
    expect(link.sql).toContain("jsonb_build_object('leadId'");
    expect(link.sql).toMatch(/\)\s*\|\|\s*jsonb_build_object/);
    expect(link.sql).toContain("'{}'::jsonb");
    expect(
      prisma.emailRecord.updateMany.mock.calls.some((c: any[]) => 'triageLeadId' in c[0].data)
    ).toBe(false);
    // only while still an unlinked, classified new enquiry
    expect(link.sql).toContain(`"triageStatus" = 'CLASSIFIED'`);
    expect(link.sql).toContain('"triageLeadId" IS NULL');
    expect(link.sql).toContain(`"triageOverrideClass" = 'new_enquiry'`);
    expect(link.sql).toContain(`"triageOverrideClass" IS NULL AND "triageClass" = 'new_enquiry'`);
  });

  it('writes nothing more when the mail was no longer linkable', async () => {
    const { deps, prisma, queueLeadAi } = harness();
    prisma.$executeRaw.mockImplementation(async (strings: any) =>
      String(strings.join('?')).includes('"triageLeadId" = ') ? 0 : 1
    );
    const report = await settleTriagedEnquiries(deps);
    expect(report.linked).toBe(0);
    expect(prisma.leadActivity.create).not.toHaveBeenCalled();
    expect(queueLeadAi).not.toHaveBeenCalled();
  });

  it('lists the mail for a person when the lead use case refuses it', async () => {
    const { deps, prisma, createLead } = harness();
    createLead.mockResolvedValue({ isFailure: true } as never);
    const report = await settleTriagedEnquiries(deps);
    expect(report).toMatchObject({ refused: 1, leadsCreated: 0 });
    expect(prisma.emailRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 'rec-1', tenantId: TENANT, triageLeadId: null },
      data: { triageStatus: 'NEEDS_LOOK', triageReason: 'lead-refused' },
    });
  });

  it('makes no lead for a sender with a processing restriction, and lists the mail for a person', async () => {
    const { deps, prisma, createLead } = harness({ isRestricted: vi.fn(async () => true) });
    const report = await settleTriagedEnquiries(deps);
    expect(createLead).not.toHaveBeenCalled();
    expect(report.leadsCreated).toBe(0);
    expect(prisma.emailRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 'rec-1', tenantId: TENANT, triageLeadId: null, triageStatus: 'CLASSIFIED' },
      data: { triageStatus: 'NEEDS_LOOK', triageReason: 'sender-restricted' },
    });
  });

  it('lists a mail for a person when its mailbox has no owner to assign the lead to', async () => {
    const { deps, prisma, createLead } = harness();
    prisma.emailMailbox.findFirst.mockResolvedValue({
      id: 'mbx-1',
      tenantId: TENANT,
      userId: null,
    });
    await settleTriagedEnquiries(deps);
    expect(createLead).not.toHaveBeenCalled();
    expect(prisma.emailRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { triageStatus: 'NEEDS_LOOK', triageReason: 'no-mailbox-owner' },
      })
    );
  });

  it('settles a valid mail behind more ineligible mail than one batch holds', async () => {
    const { deps, prisma, createLead } = harness();
    const status = new Map<string, string>();
    const rows = [
      ...Array.from({ length: 25 }, (_, i) =>
        record({ id: `bad-${i}`, mailboxId: 'mbx-bad', createdAt: new Date(2026, 11, 1, 0, i) })
      ),
      record({ id: 'good', createdAt: new Date(2026, 11, 2) }),
    ];
    for (const r of rows) status.set(r.id, 'CLASSIFIED');
    prisma.emailRecord.findMany.mockImplementation(async (args: any) =>
      args.where.triageStatus === 'PENDING'
        ? []
        : rows.filter((r) => status.get(r.id) === 'CLASSIFIED').slice(0, args.take)
    );
    prisma.emailRecord.updateMany.mockImplementation(async (args: any) => {
      if (args.data.triageStatus) status.set(args.where.id, args.data.triageStatus);
      return { count: 1 };
    });
    // The link is one raw statement: values are (lead id, lead id, record id, tenant id).
    prisma.$executeRaw.mockImplementation(async (strings: any, ...values: unknown[]) => {
      if (!String(strings.join('?')).includes('"triageLeadId" = ')) return 1;
      if (status.get(values[2] as string) !== 'CLASSIFIED') return 0;
      status.set(values[2] as string, 'LINKED');
      return 1;
    });
    prisma.emailMailbox.findFirst.mockImplementation(async (args: any) => ({
      id: args.where.id,
      tenantId: TENANT,
      userId: args.where.id === 'mbx-bad' ? null : 'user-1',
      accountAddress: 'me@shop.example.invalid',
      fromAddress: 'me@shop.example.invalid',
    }));
    const report = await settleTriagedEnquiries(deps);
    expect(report.parked).toBe(25);
    expect(createLead).toHaveBeenCalledTimes(1);
    expect(status.get('good')).toBe('LINKED');
  });

  it('does nothing without the lead use case', async () => {
    const { deps, prisma } = harness({ createLead: undefined });
    expect(await settleTriagedEnquiries(deps)).toMatchObject({ leadsCreated: 0, requeued: 0 });
    expect(prisma.emailRecord.findMany).not.toHaveBeenCalled();
  });

  it('keeps going after one record fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { deps, prisma } = harness();
    prisma.emailRecord.findMany.mockImplementation(async (args: any) =>
      args.where.triageStatus === 'PENDING' ? [] : [record({ id: 'bad' }), record({ id: 'good' })]
    );
    prisma.emailMailbox.findFirst.mockRejectedValueOnce(new Error('db blip')).mockResolvedValue({
      id: 'mbx-1',
      tenantId: TENANT,
      userId: 'user-1',
      accountAddress: 'a@x.invalid',
      fromAddress: 'a@x.invalid',
    });
    const report = await settleTriagedEnquiries(deps);
    expect(report.linked).toBe(1);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('queues a stale pending mail again and restarts its clock', async () => {
    const { deps, prisma, queueTriage } = harness();
    prisma.emailRecord.findMany.mockImplementation(async (args: any) =>
      args.where.triageStatus === 'PENDING' ? [{ id: 'old', tenantId: TENANT }] : []
    );
    const report = await settleTriagedEnquiries(deps);
    const stale = prisma.emailRecord.findMany.mock.calls[0][0].where;
    expect(stale.triagedAt.lt).toEqual(new Date(NOW.getTime() - STALE_PENDING_MS));
    expect(queueTriage).toHaveBeenCalledWith({
      recordId: 'old',
      tenantId: TENANT,
      requeueEpoch: Math.floor(NOW.getTime() / STALE_PENDING_MS),
    });
    expect(prisma.emailRecord.updateMany).toHaveBeenCalledWith({
      where: { id: 'old', tenantId: TENANT, triageStatus: 'PENDING' },
      data: { triagedAt: NOW },
    });
    expect(report.requeued).toBe(1);
  });
});

describe('triage job ids', () => {
  it('uses one id per record first, and a different id for each re-queue window', () => {
    const first = triageJobId({ recordId: 'r1', tenantId: TENANT });
    const again = triageJobId({ recordId: 'r1', tenantId: TENANT, requeueEpoch: 7 });
    const later = triageJobId({ recordId: 'r1', tenantId: TENANT, requeueEpoch: 8 });
    expect(first).toBe('enquiry-triage-r1');
    expect(new Set([first, again, later]).size).toBe(3);
  });

  it('adds the job to the triage queue under that id, so a held failed job cannot block it', async () => {
    const enqueueOneShot = vi.fn(async () => undefined);
    vi.resetModules();
    vi.doMock('../../../lib/queue-producer', () => ({ enqueueOneShot }));
    const mod = await import('../mail-sync-triage.js');
    await mod.enqueueEnquiryTriage({ recordId: 'r1', tenantId: TENANT, requeueEpoch: 7 });
    expect(enqueueOneShot).toHaveBeenCalledWith(
      'ai-enquiry-triage',
      'triage',
      { tenantId: TENANT, emailRecordId: 'r1' },
      expect.objectContaining({ jobId: 'enquiry-triage-r1-r7' })
    );
    // Retries and backoff come from the queue's own defaults, not from BullMQ's single attempt.
    const options = (enqueueOneShot.mock.calls[0] as unknown[])[3] as {
      attempts: number;
      backoff: object;
    };
    expect(options.attempts).toBeGreaterThan(1);
    expect(options.backoff).toMatchObject({ type: 'exponential' });
    vi.doUnmock('../../../lib/queue-producer');
  });
});
