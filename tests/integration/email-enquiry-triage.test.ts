/**
 * IFC-333 enquiry triage on a real database: the sync stores an unknown sender's mail with no lead
 * (PENDING), and `settleTriagedEnquiries` turns a classified new enquiry into one lead (through the
 * same lead-creating callback as the sync), links the source email, fills the lead from the verified
 * details and stamps the received time, all tenant scoped. Supplier and spam mail make no lead.
 * The model is not involved: the worker's result is written onto the record the way the job writes it
 * (the job and chain are unit tested with the model boundary mocked). Never calls a paid model.
 *
 * Skips cleanly when DATABASE_URL is not set, and refuses to run unless it is a localhost database.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import {
  storeSyncedMessage,
  type InboxSyncDeps,
} from '../../apps/api/src/modules/email/outlook-inbox-sync';
import { settleTriagedEnquiries } from '../../apps/api/src/modules/email/mail-sync-triage';
import type { CreateLead } from '../../apps/api/src/modules/email/mail-sync-enquiry';
import type { SyncedMessage } from '../../apps/api/src/modules/email/mail-sync-reader';

const DB_URL = process.env.DATABASE_URL;
const isLocal = !!DB_URL && /@(localhost|127\.0\.0\.1)(:\d+)?\//.test(DB_URL);
const describeDb = DB_URL && isLocal ? describe : describe.skip;
// Never used to sign in anywhere: the mailbox only needs to exist.
const PLACEHOLDER = 'x'.repeat(12);

describeDb('enquiry triage on a database', () => {
  const run = randomUUID().slice(0, 8);
  const tenantA = `triage-a-${run}`;
  const tenantB = `triage-b-${run}`;
  let prisma: PrismaClient;
  let userA: string;
  let mailboxA: Record<string, unknown>;
  let seq = 0;
  let enquiryMsg: SyncedMessage;

  const queued: Array<{ recordId: string; tenantId: string }> = [];
  const queueTriage = vi.fn(async (ref: { recordId: string; tenantId: string }) => {
    queued.push(ref);
  });
  const queueLeadAi = vi.fn(async () => undefined);

  // The lead use case's job here: one row through the transaction it is given.
  const createLead: CreateLead = async (props, tx) => {
    const lead = await (tx as PrismaClient).lead.create({
      data: {
        email: props.email,
        firstName: props.firstName ?? null,
        lastName: props.lastName ?? null,
        source: 'EMAIL',
        ownerId: props.ownerId,
        tenantId: props.tenantId,
      },
    });
    return { isFailure: false, value: { id: { value: lead.id } } };
  };

  const deps = (): InboxSyncDeps => ({
    prisma,
    transports: {} as never,
    isRestricted: async () => false,
    now: () => new Date('2026-12-12T12:00:00.000Z'),
    createLead,
    queueLeadAi,
    triage: { queueTriage },
  });

  const message = (from: string, subject: string, body: string): SyncedMessage => ({
    providerMessageId: `pm-${run}-${seq++}`,
    internetMessageId: `<m${seq}-${run}@mail.example.invalid>`,
    conversationId: `conv-${run}-${seq}`,
    subject,
    fromAddress: from,
    fromName: 'Sam Rowe',
    to: [`me@${run}.example.invalid`],
    cc: [],
    receivedAt: new Date('2026-12-12T09:00:00.000Z'),
    isRead: false,
    bodyText: body,
  });

  const store = (msg: SyncedMessage) =>
    storeSyncedMessage(deps(), mailboxA as never, msg, 'inbox', 'MICROSOFT', { leadsCreated: 0 });

  const recordOf = (msg: SyncedMessage) =>
    prisma.emailRecord.findFirstOrThrow({
      where: { tenantId: tenantA, providerMessageId: msg.providerMessageId },
    });

  const classify = (id: string, data: Record<string, unknown>) =>
    prisma.emailRecord.update({
      where: { id },
      data: { triageStatus: 'CLASSIFIED', triagedAt: new Date(), ...data } as never,
    });

  const settle = () =>
    settleTriagedEnquiries({
      prisma,
      createLead,
      queueLeadAi,
      triage: { queueTriage },
      isRestricted: async () => false,
      now: () => new Date('2026-12-12T12:00:00.000Z'),
    });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    for (const id of [tenantA, tenantB]) {
      await prisma.tenant.create({ data: { id, name: id, slug: id } });
    }
    userA = (
      await prisma.user.create({
        data: { email: `owner-${run}@example.invalid`, name: 'Owner', tenantId: tenantA } as never,
      })
    ).id;
    const row = await prisma.emailMailbox.create({
      data: {
        tenantId: tenantA,
        scope: 'USER',
        userId: userA,
        kind: 'MICROSOFT',
        status: 'ACTIVE',
        fromAddress: `me@${run}.example.invalid`,
        accountAddress: `me@${run}.example.invalid`,
        refreshToken: PLACEHOLDER,
      },
    });
    mailboxA = row as unknown as Record<string, unknown>;
  });

  afterAll(async () => {
    for (const id of [tenantA, tenantB]) {
      await prisma.emailRecord.deleteMany({ where: { tenantId: id } });
      await prisma.leadActivity.deleteMany({ where: { tenantId: id } });
      await prisma.leadNote.deleteMany({ where: { tenantId: id } });
      await prisma.lead.deleteMany({ where: { tenantId: id } });
      await prisma.emailMailbox.deleteMany({ where: { tenantId: id } });
      await prisma.user.deleteMany({ where: { tenantId: id } });
      await prisma.tenant.deleteMany({ where: { id } });
    }
    await prisma.$disconnect();
  });

  it('stores an unknown sender with no lead and waits for the reading', async () => {
    const msg = message(
      `sam-${run}@customer.example.invalid`,
      'Kitchen rewire',
      'I need my kitchen rewired at 14 Mill Lane, SW1A 1AA. Ring me on 07700 900123.'
    );
    enquiryMsg = msg;
    expect(await store(msg)).toBe('stored');
    const record = await recordOf(msg);
    expect(record.triageStatus).toBe('PENDING');
    expect(record.triageLeadId).toBeNull();
    expect(queued).toContainEqual({ recordId: record.id, tenantId: tenantA });
    expect(await prisma.lead.count({ where: { tenantId: tenantA } })).toBe(0);
  });

  it('settles a pre-filtered auto-reply without a job, and makes no lead', async () => {
    const before = queued.length;
    const msg = message(
      `away-${run}@person.example.invalid`,
      'Automatic reply: quote',
      'Out until Monday.'
    );
    await store(msg);
    const record = await recordOf(msg);
    expect(record).toMatchObject({
      triageStatus: 'CLASSIFIED',
      triageClass: 'spam_automated',
      triageModel: 'prefilter-v1',
    });
    expect(queued).toHaveLength(before);
  });

  it('makes one lead from a classified new enquiry, linked and filled, and none from a supplier', async () => {
    const enquiry = await recordOf(enquiryMsg);
    await classify(enquiry.id, {
      triageClass: 'new_enquiry',
      triageConfidence: 0.93,
      triageReason: 'asks for electrical work',
      triageModel: 'enquiry-triage-v1',
      triageExtracted: {
        work: 'kitchen rewire',
        address: '14 Mill Lane',
        postcode: 'SW1A 1AA',
        when: null,
        budget: null,
        phone: '07700 900123',
      },
    });
    const supplierMsg = message(
      `sales-${run}@supplier.example.invalid`,
      'Pipe offer',
      'We sell pipes.'
    );
    await store(supplierMsg);
    const supplier = await recordOf(supplierMsg);
    await classify(supplier.id, {
      triageClass: 'supplier',
      triageConfidence: 0.9,
      triageReason: 'sells goods',
    });

    const report = await settle();
    expect(report).toMatchObject({ leadsCreated: 1, linked: 1 });

    const leads = await prisma.lead.findMany({ where: { tenantId: tenantA } });
    expect(leads).toHaveLength(1);
    const lead = leads[0]!;
    expect(lead).toMatchObject({
      email: enquiry.fromEmail,
      source: 'EMAIL',
      ownerId: userA,
      phone: '+447700900123',
      location: '14 Mill Lane, SW1A 1AA',
      need: 'kitchen rewire',
      actorClass: 'likely_human',
    });
    expect(lead.receivedAt?.toISOString()).toBe('2026-12-12T09:00:00.000Z');

    const linked = await prisma.emailRecord.findUniqueOrThrow({ where: { id: enquiry.id } });
    expect(linked.triageLeadId).toBe(lead.id);
    expect((linked.metadata as { leadId?: string }).leadId).toBe(lead.id);
    expect(await prisma.leadActivity.count({ where: { leadId: lead.id, tenantId: tenantA } })).toBe(
      1
    );
    expect(await prisma.leadNote.count({ where: { leadId: lead.id } })).toBe(2); // first note + details

    // The supplier's mail stays unlinked and no lead exists for it.
    const supplierAfter = await prisma.emailRecord.findUniqueOrThrow({
      where: { id: supplier.id },
    });
    expect(supplierAfter.triageLeadId).toBeNull();
    expect(
      await prisma.lead.count({ where: { tenantId: tenantA, email: supplier.fromEmail } })
    ).toBe(0);
    expect(queueLeadAi).toHaveBeenCalledWith(
      expect.objectContaining({ leadId: lead.id, tenantId: tenantA })
    );
  });

  it('is repeatable: settling again adds nothing, and an overrule to new_enquiry makes the lead', async () => {
    const again = await settle();
    expect(again.leadsCreated).toBe(0);
    expect(await prisma.lead.count({ where: { tenantId: tenantA } })).toBe(1);

    const supplier = await prisma.emailRecord.findFirstOrThrow({
      where: { tenantId: tenantA, triageClass: 'supplier' },
    });
    await prisma.emailRecord.update({
      where: { id: supplier.id },
      data: {
        triageOverrideClass: 'new_enquiry',
        triageOverriddenBy: userA,
        triageOverriddenAt: new Date(),
      },
    });
    const overruled = await settle();
    expect(overruled.leadsCreated).toBe(1);
    expect(await prisma.lead.count({ where: { tenantId: tenantA } })).toBe(2);
    // The model's own class is kept next to the person's.
    const kept = await prisma.emailRecord.findUniqueOrThrow({ where: { id: supplier.id } });
    expect(kept).toMatchObject({ triageClass: 'supplier', triageOverrideClass: 'new_enquiry' });
  });

  it('clears what was read from a mail when its lead is deleted, so nothing dangles or comes back', async () => {
    // Own mail, own lead: earlier tests leave several linked records in this tenant (the
    // overruled supplier is linked without an extraction), so no "any linked record" lookup.
    const msg = message(
      `gone-${run}@customer.example.invalid`,
      'Boiler service',
      'Please service my boiler at 3 Elm Road, SW1A 2AA.'
    );
    await store(msg);
    const own = await recordOf(msg);
    await classify(own.id, {
      triageClass: 'new_enquiry',
      triageConfidence: 0.92,
      triageReason: 'asks for a boiler service',
      triageModel: 'enquiry-triage-v1',
      triageExtracted: {
        work: 'boiler service',
        address: '3 Elm Road',
        postcode: 'SW1A 2AA',
        when: null,
        budget: null,
        phone: null,
      },
    });
    await settle();
    const linked = await prisma.emailRecord.findUniqueOrThrow({ where: { id: own.id } });
    expect(linked.triageLeadId).not.toBeNull();
    expect(linked.triageExtracted).not.toBeNull();
    await prisma.lead.delete({ where: { id: linked.triageLeadId! } });
    const after = await prisma.emailRecord.findUniqueOrThrow({ where: { id: linked.id } });
    expect(after).toMatchObject({
      triageStatus: null,
      triageClass: null,
      triageExtracted: null,
      triageReason: null,
      triageLeadId: null,
    });
    // Not triaged any more: settling does not make the lead again.
    const before = await prisma.lead.count({ where: { tenantId: tenantA } });
    await settle();
    expect(await prisma.lead.count({ where: { tenantId: tenantA } })).toBe(before);
  });

  it.each([
    [
      'leaves the phone empty when it cannot be read, and the note keeps it',
      '7700 900123',
      null,
      null,
    ],
    [
      'does not overwrite a phone that a person entered',
      '07700 900123',
      '+442079460000',
      '+442079460000',
    ],
  ])('%s', async (_name, sent, entered, saved) => {
    const from = `phone-${seq}-${run}@customer.example.invalid`;
    const msg = message(from, 'Gate repair', `My gate is broken. Ring ${sent}.`);
    await store(msg);
    const own = await recordOf(msg);
    await classify(own.id, {
      triageClass: 'new_enquiry',
      triageConfidence: 0.92,
      triageReason: 'asks for a repair',
      triageModel: 'enquiry-triage-v1',
      triageExtracted: { work: 'gate repair', phone: sent },
    });
    if (entered) {
      await prisma.lead.create({
        data: { email: from, phone: entered, source: 'WEBSITE', ownerId: userA, tenantId: tenantA },
      });
    }
    await settle();

    const lead = await prisma.lead.findFirstOrThrow({ where: { tenantId: tenantA, email: from } });
    expect(lead).toMatchObject({ phone: saved, need: 'gate repair' });
    const notes = await prisma.leadNote.findMany({ where: { tenantId: tenantA, leadId: lead.id } });
    expect(notes.map((n) => n.content).join('\n')).toContain(`Phone: ${sent}`);
  });

  it('keeps a metadata update made while the lead was being created (atomic merge)', async () => {
    const msg = message(
      `late-${run}@sender.example.invalid`,
      'Fence repair',
      'Need a fence fixed.'
    );
    await store(msg);
    const rec = await recordOf(msg);
    await classify(rec.id, {
      triageClass: 'new_enquiry',
      triageConfidence: 0.9,
      triageReason: 'asks for work',
      triageModel: 'enquiry-triage-v1',
    });
    const racing = async (...args: Parameters<typeof createLead>) => {
      // Another writer adds a key after the settle step read the record, before it links.
      await prisma.$executeRaw`
        UPDATE email_records
        SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('readLater', 'kept'::text)
        WHERE id = ${rec.id}`;
      return createLead(...args);
    };
    await settleTriagedEnquiries({
      prisma,
      createLead: racing as never,
      queueLeadAi,
      triage: { queueTriage },
      isRestricted: async () => false,
      now: () => new Date('2026-12-12T12:00:00.000Z'),
    });
    const after = await prisma.emailRecord.findUniqueOrThrow({ where: { id: rec.id } });
    expect(after.triageLeadId).not.toBeNull();
    expect(after.metadata).toMatchObject({
      leadId: after.triageLeadId,
      readLater: 'kept',
      fromName: 'Sam Rowe',
    });
  });

  it('never reaches across tenants', async () => {
    const other = await prisma.emailRecord.create({
      data: {
        subject: 'Other tenant enquiry',
        body: 'Hello',
        fromEmail: `x-${run}@other.example.invalid`,
        toEmail: 'me@other.example.invalid',
        tenantId: tenantB,
        triageStatus: 'CLASSIFIED',
        triageClass: 'new_enquiry',
        triageConfidence: 0.9,
        // A mailbox of tenant A: tenant B's record must not be settled onto it.
        mailboxId: mailboxA['id'] as string,
      },
    });
    await settle();
    expect(await prisma.lead.count({ where: { tenantId: tenantA, email: other.fromEmail } })).toBe(
      0
    );
    expect(await prisma.lead.count({ where: { tenantId: tenantB } })).toBe(0);
    expect(
      (await prisma.emailRecord.findUniqueOrThrow({ where: { id: other.id } })).triageLeadId
    ).toBeNull();
  });
});
