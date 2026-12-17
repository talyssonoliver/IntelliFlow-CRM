/**
 * IFC-333: with triage wired, the first mail from an unknown sender is stored with no lead, waits for
 * the AI reading and queues one triage job; obvious non-enquiries are settled without a job. Without
 * triage the sync behaves as before (a lead at once).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const tokens = vi.hoisted(() => ({
  getOAuthAccess: vi.fn(),
  hasOAuthClient: vi.fn((..._args: unknown[]) => true),
}));
vi.mock('../mailbox-transport', () => ({
  getOAuthAccess: tokens.getOAuthAccess,
  hasOAuthClient: tokens.hasOAuthClient,
  oauthClientEnvNames: () => [],
}));

import { runInboxSync, enquiryTriageEnabled } from '../outlook-inbox-sync';
import { MAX_ENQUIRIES_PER_RUN } from '../mail-sync-enquiry';
import { mail, round, setup } from './inbox-sync-harness';

function triageSetup(options: Parameters<typeof setup>[0] = {}) {
  const own = { accountAddress: 'me@shop.example.invalid', fromAddress: 'me@shop.example.invalid' };
  const harness = setup({ ...options, mailbox: { ...own, ...options.mailbox } });
  const prisma = harness.prisma as any;
  prisma.contact.findFirst = vi.fn(async () => null);
  prisma.emailMailbox.findMany = vi.fn(async () => [{ ...own }]);
  prisma.dsarRequest = { findFirst: vi.fn(async () => null) };
  prisma.leadNote = { create: vi.fn(async () => ({})) };
  prisma.lead.findFirst = vi.fn(async () => null);
  prisma.emailRecord.findMany = vi.fn(async () => []);
  prisma.emailRecord.updateMany = vi.fn(async () => ({ count: 0 }));
  const createLead = vi.fn(async () => ({ isFailure: false, value: { id: { value: 'lead-1' } } }));
  const queueTriage = vi.fn(async (_ref: unknown) => undefined);
  harness.deps.createLead = createLead as never;
  harness.deps.triage = { queueTriage };
  return { ...harness, prisma, createLead, queueTriage };
}

const stored = (prisma: any) => prisma.emailRecord.create.mock.calls.map((c: any[]) => c[0].data);

describe('mail sync with enquiry triage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    tokens.getOAuthAccess.mockResolvedValue({ accessToken: 'access-for-tests', tokenVersion: 0 });
    tokens.hasOAuthClient.mockReturnValue(true);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it("stores an unknown sender's mail as PENDING with no lead, and queues one job", async () => {
    const { deps, prisma, createLead, queueTriage } = triageSetup({
      rounds: [
        round({ messages: [mail({ subject: 'Boiler quote', bodyText: 'Can you quote?' })] }),
      ],
    });
    const report = await runInboxSync(deps);
    expect(createLead).not.toHaveBeenCalled();
    expect(stored(prisma)).toHaveLength(1);
    expect(stored(prisma)[0]).toMatchObject({ triageStatus: 'PENDING', contactId: null });
    expect(stored(prisma)[0].metadata.leadId).toBeUndefined();
    await new Promise((r) => setTimeout(r, 0));
    expect(queueTriage).toHaveBeenCalledTimes(1);
    expect(queueTriage).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: 'rec-1', tenantId: expect.any(String) })
    );
    expect(report).toMatchObject({ stored: 1, triaged: 1 });
  });

  it('settles an auto-reply with the pre-filter: classified spam/automated, no job', async () => {
    const { deps, prisma, queueTriage } = triageSetup({
      rounds: [round({ messages: [mail({ subject: 'Automatic reply: Boiler quote' })] })],
    });
    await runInboxSync(deps);
    expect(stored(prisma)[0]).toMatchObject({
      triageStatus: 'CLASSIFIED',
      triageClass: 'spam_automated',
      triageModel: 'prefilter-v1',
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(queueTriage).not.toHaveBeenCalled();
  });

  it('still stores the mail when the enqueue fails', async () => {
    const { deps, queueTriage } = triageSetup({
      rounds: [round({ messages: [mail()] })],
    });
    queueTriage.mockRejectedValue(new Error('redis down'));
    const report = await runInboxSync(deps);
    expect(report).toMatchObject({ stored: 1 });
  });

  it("stores nothing for the header-guard's machine mail (no-reply sender), triage or not", async () => {
    const { deps, prisma } = triageSetup({
      rounds: [round({ messages: [mail({ fromAddress: 'no-reply@example.invalid' })] })],
    });
    await runInboxSync(deps);
    expect(stored(prisma)).toHaveLength(0);
  });

  it('holds the rest of a backlog for the next run once the cap of triaged mails is reached', async () => {
    const messages = Array.from({ length: MAX_ENQUIRIES_PER_RUN + 3 }, (_, i) =>
      mail({
        providerMessageId: `graph-${i}`,
        internetMessageId: `<m${i}@mail.example.invalid>`,
        fromAddress: `person${i}@example.invalid`,
      })
    );
    const { deps, prisma } = triageSetup({ rounds: [round({ messages })] });
    const report = await runInboxSync(deps);
    expect(stored(prisma)).toHaveLength(MAX_ENQUIRIES_PER_RUN);
    expect(report.leadsCapped).toBe(3);
  });

  it('keeps the old behaviour without triage: a lead at once', async () => {
    const { deps, createLead } = triageSetup({ rounds: [round({ messages: [mail()] })] });
    delete (deps as { triage?: unknown }).triage;
    await runInboxSync(deps);
    expect(createLead).toHaveBeenCalledTimes(1);
  });

  it('settles classified enquiries at the end of the tick (the stale sweep and the lead step)', async () => {
    const { deps, prisma } = triageSetup({ rounds: [round({ messages: [] })] });
    await runInboxSync(deps);
    const wheres = prisma.emailRecord.findMany.mock.calls.map(
      (c: any[]) => c[0].where.triageStatus
    );
    expect(wheres).toEqual(expect.arrayContaining(['PENDING', 'CLASSIFIED']));
  });

  it('is on unless EMAIL_ENQUIRY_TRIAGE=off', () => {
    expect(enquiryTriageEnabled({})).toBe(true);
    expect(enquiryTriageEnabled({ EMAIL_ENQUIRY_TRIAGE: 'off' })).toBe(false);
    expect(enquiryTriageEnabled({ EMAIL_ENQUIRY_TRIAGE: ' OFF ' })).toBe(false);
    expect(enquiryTriageEnabled({ EMAIL_ENQUIRY_TRIAGE: 'on' })).toBe(true);
  });
});
