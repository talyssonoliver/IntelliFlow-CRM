/**
 * Inbound Email Router Tests
 *
 * Tests for inbound email webhook handling - IFC-144
 *
 * Tests cover:
 * - Webhook endpoint receiving emails from SendGrid/Mailgun/Postmark
 * - Email parsing and validation
 * - Spam detection
 * - Idempotency handling
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Prisma } from '@intelliflow/db';
import {
  createPublicContext,
  createTestContext,
  prismaMock,
  TEST_UUIDS,
} from '../../../test/setup';

// Mock the InboundEmailParser from adapters - preserve other exports via importOriginal
vi.mock('@intelliflow/adapters', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...(actual as object),
    InboundEmailParser: class MockInboundEmailParser {
      parse(_rawEmail: string) {
        return {
          id: 'parsed-email-123',
          headers: {
            messageId: '<msg-123@example.com>',
            from: { address: 'sender@example.com', name: 'Sender Name' },
            to: [{ address: 'inbox@intelliflow.com', name: '' }],
            subject: 'Test Email Subject',
            date: new Date().toISOString(),
          },
          textBody: 'Test email body text',
          htmlBody: '<p>Test email body</p>',
          attachments: [],
          threadId: null,
          isReply: false,
          isForward: false,
          spamScore: 10, // Low spam score
        };
      }
    },
  };
});

// PG-207: forwards go through the single send path; stub it and the runtime deps here
// (dispatchUserMail itself is covered by mailbox-sender.test.ts).
const dispatch = vi.hoisted(() => vi.fn());
const attachmentStorage = vi.hoisted(() => ({ emailAttachmentDownloadUrl: vi.fn() }));
vi.mock('../mailbox-sender', () => ({ dispatchUserMail: dispatch }));
vi.mock('../email-access', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  emailRuntimeDeps: () => ({ transports: {}, storage: {} }),
  emailAttachmentStorage: () => attachmentStorage,
}));

// Import after mock is set up
import { buildDesignedEmail } from '../designed-reply';
import { inboundEmailRouter, computeInboundEmailWebhookSignature } from '../inbound.router';

// Mail in these tests is addressed to a connected mailbox, so the webhook stores it.
const INBOX_MAILBOX = {
  id: 'mb-inbox',
  tenantId: 'tenant-inbox',
  kind: 'GMAIL',
  accountAddress: 'inbox@intelliflow.com',
};

describe('Inbound Email Router', () => {
  // SEC-004: the webhook now requires a valid HMAC signature. Sign each call
  // with a test secret and inject it as the x-inbound-email-signature header,
  // reusing the router's own signer so sign/verify logic can't drift.
  const INBOUND_WEBHOOK_TEST_SECRET = 'inbound-webhook-test-secret';
  let inboundSecretBackup: string | undefined;

  function callWebhook(payload: Record<string, unknown>) {
    const signature = computeInboundEmailWebhookSignature(
      payload as never,
      INBOUND_WEBHOOK_TEST_SECRET
    );
    const caller = inboundEmailRouter.createCaller(
      createPublicContext({
        req: { headers: { 'x-inbound-email-signature': signature } } as never,
      })
    );
    return caller.webhook(payload as never);
  }

  // Authenticated caller for protected endpoints
  const protectedCaller = inboundEmailRouter.createCaller(createTestContext());

  beforeEach(() => {
    vi.clearAllMocks();
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([INBOX_MAILBOX]);
    // The insert succeeds unless a test says otherwise; a failed insert now fails the call.
    (prismaMock.emailRecord.create as any).mockResolvedValue({ id: 'stored-email-id' });
    inboundSecretBackup = process.env.INBOUND_EMAIL_WEBHOOK_SECRET;
    process.env.INBOUND_EMAIL_WEBHOOK_SECRET = INBOUND_WEBHOOK_TEST_SECRET;
  });

  afterEach(() => {
    if (inboundSecretBackup === undefined) {
      delete process.env.INBOUND_EMAIL_WEBHOOK_SECRET;
    } else {
      process.env.INBOUND_EMAIL_WEBHOOK_SECRET = inboundSecretBackup;
    }
  });

  describe('webhook', () => {
    describe('SendGrid format', () => {
      it('should accept valid SendGrid webhook payload', async () => {
        const payload = {
          from: 'sender@example.com',
          to: 'inbox@intelliflow.com',
          subject: 'Test Email',
          text: 'Hello World',
          headers: 'From: sender@example.com\r\nTo: inbox@intelliflow.com\r\nSubject: Test Email',
          provider: 'sendgrid' as const,
        };

        const result = await callWebhook(payload);

        expect(result.success).toBe(true);
        expect(result.emailId).toBeDefined();
        expect(result.emailId).toBe('stored-email-id'); // the stored record's id
      });

      it('should accept SendGrid payload without explicit provider', async () => {
        const payload = {
          from: 'sender@example.com',
          to: 'inbox@intelliflow.com',
          subject: 'Test Email',
          text: 'Hello World',
          headers: 'From: sender@example.com\r\nTo: inbox@intelliflow.com',
        };

        const result = await callWebhook(payload);

        expect(result.success).toBe(true);
        expect(result.emailId).toBeDefined();
      });

      it('should handle SendGrid payload with HTML body', async () => {
        const payload = {
          from: 'sender@example.com',
          to: 'inbox@intelliflow.com',
          subject: 'HTML Test',
          html: '<h1>Hello</h1><p>World</p>',
          headers: 'Content-Type: text/html',
          provider: 'sendgrid' as const,
        };

        const result = await callWebhook(payload);

        expect(result.success).toBe(true);
      });
    });

    describe('Raw email format', () => {
      it('should accept raw email payload', async () => {
        const rawEmail = `From: sender@example.com
To: inbox@intelliflow.com
Subject: Test Email
Content-Type: text/plain

Hello World`;

        const payload = {
          rawEmail,
          provider: 'raw' as const,
        };

        const result = await callWebhook(payload);

        expect(result.success).toBe(true);
        expect(result.emailId).toBeDefined();
      });
    });

    describe('Error handling', () => {
      it('should reject payload with no recognizable format', async () => {
        const payload = {
          // No rawEmail, no headers, no recognized provider
          someOtherField: 'value',
        };

        // Router wraps the error in INTERNAL_SERVER_ERROR when re-throwing
        await expect(callWebhook(payload as any)).rejects.toThrow();
      });
    });

    describe('Spam filtering', () => {
      it('should accept emails with spam score in payload', async () => {
        const payload = {
          from: 'sender@example.com',
          to: 'inbox@intelliflow.com',
          subject: 'Test Email with Spam Score',
          text: 'Normal email content',
          spam_score: '2.5',
          headers: 'From: sender@example.com',
          provider: 'sendgrid' as const,
        };

        // Should process successfully
        const result = await callWebhook(payload);

        expect(result.success).toBe(true);
        expect(result.emailId).toBeDefined();
      });
    });
  });

  describe('getEmail', () => {
    it('should return null for non-existent email', async () => {
      const result = await protectedCaller.getEmail({ emailId: 'non-existent-id' });

      expect(result).toBeNull();
    });
  });

  describe('listEmails', () => {
    it('should return empty list when no emails exist', async () => {
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);

      const result = await protectedCaller.listEmails({
        limit: 20,
        offset: 0,
      });

      expect(result.emails).toEqual([]);
      expect(result.total).toBe(0);
      expect(result.hasMore).toBe(false);
    });

    it('should support pagination parameters', async () => {
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);

      const result = await protectedCaller.listEmails({
        limit: 10,
        offset: 5,
      });

      expect(result).toBeDefined();
    });
  });

  describe('listEmails by lead or contact (PG-084)', () => {
    beforeEach(() => {
      (prismaMock.$transaction as any).mockImplementation((fn: any) => fn(prismaMock));
    });

    const whereOfLastFind = () =>
      (prismaMock.emailRecord.findMany as any).mock.calls.at(-1)[0].where;

    it('lists only the mail logged to a lead of the caller tenant', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);

      await protectedCaller.listEmails({ leadId: 'lead-1', limit: 20, offset: 0 });

      // The lead is looked up inside the tenant before any mail is read.
      expect((prismaMock.lead.findFirst as any).mock.calls.at(-1)[0].where).toMatchObject({
        id: 'lead-1',
        tenantId: TEST_UUIDS.tenant,
      });
      const where = whereOfLastFind();
      expect(where.tenantId).toBe(TEST_UUIDS.tenant);
      expect(where.AND).toContainEqual({ metadata: { path: ['leadId'], equals: 'lead-1' } });
    });

    it('reads the lead check, the page and the total in ONE repeatable-read snapshot', async () => {
      const tx = {
        $queryRaw: vi.fn().mockResolvedValue([]),
        lead: { findFirst: vi.fn().mockResolvedValue({ id: 'lead-1' }) },
        emailRecord: {
          findMany: vi.fn().mockResolvedValue([]),
          count: vi.fn().mockResolvedValue(0),
        },
      };
      (prismaMock.$transaction as any).mockImplementation((fn: any, opts: any) => {
        (tx as any).opts = opts;
        return fn(tx);
      });
      (prismaMock.lead.findFirst as any).mockClear();
      (prismaMock.$queryRaw as any).mockClear();
      (prismaMock.emailRecord.findMany as any).mockClear();

      await protectedCaller.listEmails({ leadId: 'lead-1', limit: 20, offset: 0 });

      expect((tx as any).opts).toEqual({ isolationLevel: 'RepeatableRead' });
      // Nothing outside the transaction checked the lead or read the mail.
      expect(prismaMock.lead.findFirst).not.toHaveBeenCalled();
      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
      expect(tx.lead.findFirst).toHaveBeenCalledTimes(1);
      expect(tx.emailRecord.findMany).toHaveBeenCalledTimes(1);
      expect(tx.emailRecord.count).toHaveBeenCalledTimes(1);
      // No id list is looked up for a history page, so nothing can cap it.
      expect(tx.$queryRaw).not.toHaveBeenCalled();
    });

    it('a lead reassigned before the read opens nothing, even for mail in the company mailbox', async () => {
      // In the page's snapshot the lead is Carol's: the owner-scoped lookup finds nothing.
      (prismaMock.lead.findFirst as any).mockResolvedValue(null);
      (prismaMock.emailRecord.findMany as any).mockClear();
      (prismaMock.emailRecord.count as any).mockClear();
      // A company-mailbox mail linked to that lead would match the page filter if it were read.
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([{ id: 'company-mail' }]);

      const result = await protectedCaller.listEmails({ leadId: 'lead-1', limit: 20, offset: 0 });

      expect(result).toEqual({ emails: [], total: 0, hasMore: false });
      expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
      expect(prismaMock.emailRecord.count).not.toHaveBeenCalled();
    });

    it('a history page carries only the draft rule: no id list, so no cap on the page or the total', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);
      (prismaMock.$queryRaw as any).mockClear();

      await protectedCaller.listEmails({ leadId: 'lead-1', limit: 20, offset: 0 });

      expect(prismaMock.$queryRaw).not.toHaveBeenCalled();
      const where = whereOfLastFind();
      expect(JSON.stringify(where)).not.toContain('"in":[');
      expect(where.AND).toContainEqual({
        OR: [
          { metadata: { path: ['isDraft'], equals: Prisma.AnyNull } },
          { metadata: { path: ['isDraft'], equals: false } },
          { userId: TEST_UUIDS.user1 },
        ],
      });
      expect((prismaMock.emailRecord.count as any).mock.calls.at(-1)[0].where).toBe(where);
    });

    it('counts every qualifying mail of a history: 5001 rows give total 5001 and hasMore on page one', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
      (prismaMock.emailRecord.findMany as any).mockResolvedValue(
        Array.from({ length: 51 }, (_, n) => ({
          id: `m${n}`,
          createdAt: new Date(Date.UTC(2026, 11, 1, 0, 0, 59 - n)),
          subject: 's',
          body: 'b',
          fromEmail: 'a@example.invalid',
          toEmail: 'b@example.invalid',
          status: 'SENT',
          userId: 'u1',
          sentAt: null,
          attachments: [],
          metadata: {},
        }))
      );
      (prismaMock.emailRecord.count as any).mockResolvedValue(5001);

      const first = await protectedCaller.listEmails({
        leadId: 'lead-1',
        excludeFolders: ['drafts'],
        limit: 50,
        offset: 0,
      });
      expect(first.total).toBe(5001);
      expect(first.hasMore).toBe(true);
    });

    it('orders a history by time, then by id, so mails with the same time page in one fixed order', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
      (prismaMock.emailRecord.findMany as any).mockClear();
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);

      await protectedCaller.listEmails({ leadId: 'lead-1', limit: 1, offset: 1 });

      expect((prismaMock.emailRecord.findMany as any).mock.calls.at(-1)[0].orderBy).toEqual([
        { createdAt: 'desc' },
        { id: 'desc' },
      ]);
    });

    it('checks a contact page in the snapshot too, and returns nothing for a contact out of scope', async () => {
      (prismaMock.contact.findFirst as any).mockResolvedValue(null);
      (prismaMock.emailRecord.findMany as any).mockClear();

      const result = await protectedCaller.listEmails({
        contactId: 'contact-1',
        limit: 20,
        offset: 0,
      });

      expect((prismaMock.contact.findFirst as any).mock.calls.at(-1)[0].where).toMatchObject({
        id: 'contact-1',
        tenantId: TEST_UUIDS.tenant,
        ownerId: TEST_UUIDS.user1,
      });
      expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(result).toEqual({ emails: [], total: 0, hasMore: false });
      expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
    });

    it('needs no transaction for a list that is not a lead or contact page', async () => {
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);
      (prismaMock.$transaction as any).mockClear();
      await protectedCaller.listEmails({ limit: 20, offset: 0 });
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
    });

    it('looks the lead up with the caller owner scope, so a rep cannot group mail under a lead they cannot open', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue(null);
      (prismaMock.emailRecord.findMany as any).mockClear();

      const result = await protectedCaller.listEmails({
        leadId: 'lead-of-a-colleague',
        limit: 20,
        offset: 0,
      });

      const where = (prismaMock.lead.findFirst as any).mock.calls.at(-1)[0].where;
      expect(where).toMatchObject({
        id: 'lead-of-a-colleague',
        tenantId: TEST_UUIDS.tenant,
        ownerId: TEST_UUIDS.user1,
      });
      expect(result).toEqual({ emails: [], total: 0, hasMore: false });
      expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
    });

    it('returns nothing, and reads no mail, for a lead outside the tenant', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue(null);
      (prismaMock.emailRecord.findMany as any).mockClear();

      const result = await protectedCaller.listEmails({
        leadId: 'lead-other',
        limit: 20,
        offset: 0,
      });

      expect(result).toEqual({ emails: [], total: 0, hasMore: false });
      expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
    });

    it('keeps a thread filter next to the lead filter', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);

      await protectedCaller.listEmails({ leadId: 'lead-1', threadId: 't-1', limit: 20, offset: 0 });

      const where = whereOfLastFind();
      expect(where.metadata).toEqual({ path: ['threadId'], equals: 't-1' });
      expect(where.AND).toContainEqual({ metadata: { path: ['leadId'], equals: 'lead-1' } });
    });

    it('hands on the timeline entry a logged mail is linked to', async () => {
      (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
      const record = (id: string, metadata: unknown) => ({
        id,
        subject: 's',
        body: 'b',
        fromEmail: 'a@example.invalid',
        toEmail: 'b@example.invalid',
        status: 'SENT',
        createdAt: new Date('2026-12-01T09:00:00Z'),
        sentAt: new Date('2026-12-01T09:00:00Z'),
        attachments: [],
        metadata,
      });
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([
        record('with', { leadId: 'lead-1', leadActivityId: 'act-9' }),
        record('without', { leadId: 'lead-1' }),
      ]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(2);

      const { emails } = await protectedCaller.listEmails({
        leadId: 'lead-1',
        limit: 20,
        offset: 0,
      });

      expect(emails.map((e) => e.leadActivityId)).toEqual(['act-9', undefined]);
    });

    describe('history of a lead or contact', () => {
      const record = (id: string, extra: Record<string, unknown> = {}) => ({
        id,
        subject: id,
        body: 'b',
        fromEmail: 'a@example.invalid',
        toEmail: 'b@example.invalid',
        status: 'SENT',
        userId: 'u1',
        createdAt: new Date('2026-12-01T09:00:00Z'),
        sentAt: new Date('2026-12-01T09:00:00Z'),
        attachments: [],
        metadata: {},
        ...extra,
      });

      const EXCLUDED = ['drafts', 'trash', 'spam'] as const;

      // A flag is "not set" when the key is missing or false. Prisma's JSON path NOT drops rows
      // whose key is missing (SQL NULL), so the filter must say it in positive terms.
      const notSet = (flag: string) => ({
        OR: [
          { metadata: { path: [flag], equals: Prisma.AnyNull } },
          { metadata: { path: [flag], equals: false } },
        ],
      });

      it('asks the database to leave out drafts, trash and spam, and keeps archived mail', async () => {
        (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
        (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
        (prismaMock.emailRecord.count as any).mockResolvedValue(0);

        await protectedCaller.listEmails({
          leadId: 'lead-1',
          excludeFolders: [...EXCLUDED],
          limit: 20,
          offset: 0,
        });

        const where = whereOfLastFind();
        expect(where.AND).toEqual(
          expect.arrayContaining([notSet('isDraft'), notSet('isTrashed'), notSet('isSpam')])
        );
        // Archived mail stays on the person: nothing asks for it to be left out.
        expect(JSON.stringify(where)).not.toContain('isArchived');
        // The same where counts the rows, so total, hasMore and the cursor agree with the page.
        expect((prismaMock.emailRecord.count as any).mock.calls.at(-1)[0].where).toBe(where);
      });

      it('keeps the tenant, the lead and the visibility rule next to the exclusion', async () => {
        (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
        (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
        (prismaMock.emailRecord.count as any).mockResolvedValue(0);

        await protectedCaller.listEmails({
          leadId: 'lead-1',
          excludeFolders: ['trash'],
          limit: 20,
          offset: 0,
        });

        const where = whereOfLastFind();
        expect(where.tenantId).toBe(TEST_UUIDS.tenant);
        expect(where.AND).toContainEqual({ metadata: { path: ['leadId'], equals: 'lead-1' } });
        expect(where.AND).toContainEqual(notSet('isTrashed'));
        expect(where.AND).not.toContainEqual(notSet('isSpam'));
        expect(where.AND!.length).toBeGreaterThanOrEqual(3);
      });

      describe('a first page that is all drafts and spam', () => {
        // The rows the database holds for the lead, newest first: 25 drafts and spam, then mail.
        const NOW = Date.parse('2026-12-01T12:00:00Z');
        const rowsInDb = [
          ...Array.from({ length: 15 }, (_, i) =>
            record(`draft-${i}`, { metadata: { leadId: 'lead-1', isDraft: true } })
          ),
          ...Array.from({ length: 10 }, (_, i) =>
            record(`spam-${i}`, { metadata: { leadId: 'lead-1', isSpam: true } })
          ),
          record('real-1', { metadata: { leadId: 'lead-1' } }),
          record('real-2', { metadata: { leadId: 'lead-1', isArchived: true } }),
          record('real-3', { metadata: { leadId: 'lead-1', isDraft: false } }),
        ].map((r, i) => ({ ...r, createdAt: new Date(NOW - i * 1000) }));

        // Evaluates the clauses this query is made of; the tenant and visibility ones are not
        // under test here and pass.
        const matches = (row: any, clause: any): boolean => {
          if (clause.OR) return clause.OR.some((c: any) => matches(row, c));
          if (clause.AND) return clause.AND.every((c: any) => matches(row, c));
          const m = clause.metadata;
          if (m?.path) {
            const value = row.metadata?.[m.path[0]];
            if (m.equals === Prisma.AnyNull) return value === undefined || value === null;
            return value === m.equals;
          }
          // The history cursor: strictly behind (createdAt, id) in the newest-first order.
          if (clause.createdAt !== undefined) {
            const at = row.createdAt.getTime();
            const c = clause.createdAt;
            if (c instanceof Date) return at === c.getTime() && row.id < clause.id.lt;
            return at < c.lt.getTime();
          }
          return true;
        };
        const readFromDb = (where: any) => rowsInDb.filter((row) => matches(row, where));

        beforeEach(() => {
          (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
          (prismaMock.emailRecord.findMany as any).mockImplementation(
            async ({ where, skip = 0, take }: any) =>
              readFromDb(where).slice(skip, take === undefined ? undefined : skip + take)
          );
          (prismaMock.emailRecord.count as any).mockImplementation(
            async ({ where }: any) => readFromDb(where).length
          );
        });

        it('returns the real mail that lies further back', async () => {
          const result = await protectedCaller.listEmails({
            leadId: 'lead-1',
            excludeFolders: [...EXCLUDED],
            limit: 20,
            offset: 0,
          });

          expect(result.emails.map((e) => e.id)).toEqual(['real-1', 'real-2', 'real-3']);
          expect(result.total).toBe(3);
          expect(result.hasMore).toBe(false);
        });

        it('pages by a cursor on the last row returned: hasMore and nextCursor count only those', async () => {
          const first = await protectedCaller.listEmails({
            leadId: 'lead-1',
            excludeFolders: [...EXCLUDED],
            limit: 2,
            offset: 0,
          });
          expect(first.emails.map((e) => e.id)).toEqual(['real-1', 'real-2']);
          expect(first).toMatchObject({ total: 3, hasMore: true });
          expect(first.nextCursor).toEqual({
            createdAt: rowsInDb.find((r) => r.id === 'real-2')!.createdAt.toISOString(),
            id: 'real-2',
          });

          const second = await protectedCaller.listEmails({
            leadId: 'lead-1',
            excludeFolders: [...EXCLUDED],
            limit: 2,
            offset: 0,
            before: first.nextCursor!,
          });
          expect(second.emails.map((e) => e.id)).toEqual(['real-3']);
          expect(second).toMatchObject({ total: 3, hasMore: false, nextCursor: null });
        });

        it('moving a seen email to Trash between two pages skips nothing', async () => {
          const first = await protectedCaller.listEmails({
            leadId: 'lead-1',
            excludeFolders: [...EXCLUDED],
            limit: 1,
            offset: 0,
          });
          expect(first.emails.map((e) => e.id)).toEqual(['real-1']);
          // The caller trashes the mail it just saw, before asking for the next page. An offset of
          // 1 would now skip real-2 (the first of the remaining rows); the cursor does not.
          const seen = rowsInDb.find((r) => r.id === 'real-1')!;
          seen.metadata = { ...seen.metadata, isTrashed: true };
          try {
            const second = await protectedCaller.listEmails({
              leadId: 'lead-1',
              excludeFolders: [...EXCLUDED],
              limit: 1,
              offset: 1,
              before: first.nextCursor!,
            });
            expect(second.emails.map((e) => e.id)).toEqual(['real-2']);
          } finally {
            seen.metadata = { leadId: 'lead-1' };
          }
        });
      });

      it('says whether there is more and where the next page starts, from the last row returned', async () => {
        (prismaMock.contact.findFirst as any).mockResolvedValue({ id: 'c-1' });
        // limit 2 + the one extra row read to know that more follows.
        (prismaMock.emailRecord.findMany as any).mockResolvedValue([
          record('a'),
          record('b'),
          record('c'),
        ]);
        (prismaMock.emailRecord.count as any).mockResolvedValue(7);

        const result = await protectedCaller.listEmails({
          contactId: 'c-1',
          excludeFolders: [...EXCLUDED],
          limit: 2,
          offset: 0,
        });

        expect((prismaMock.emailRecord.findMany as any).mock.calls.at(-1)[0]).toMatchObject({
          take: 3,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        });
        expect((prismaMock.emailRecord.findMany as any).mock.calls.at(-1)[0].skip).toBeUndefined();
        expect(result.emails.map((e) => e.id)).toEqual(['a', 'b']);
        expect(result.hasMore).toBe(true);
        expect(result.nextCursor).toEqual({ createdAt: '2026-12-01T09:00:00.000Z', id: 'b' });
      });

      it('reports no more, and a null cursor, on the last page', async () => {
        (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
        (prismaMock.emailRecord.findMany as any).mockResolvedValue([record('a')]);
        (prismaMock.emailRecord.count as any).mockResolvedValue(1);

        const result = await protectedCaller.listEmails({
          leadId: 'lead-1',
          excludeFolders: [...EXCLUDED],
          limit: 20,
          offset: 0,
        });

        expect(result).toMatchObject({ hasMore: false, nextCursor: null });
      });

      it('tells which way each mail went, from the record itself', async () => {
        (prismaMock.lead.findFirst as any).mockResolvedValue({ id: 'lead-1' });
        (prismaMock.emailRecord.findMany as any).mockResolvedValue([
          record('out'),
          record('in', { status: 'DELIVERED', userId: null }),
          // A delivered mail that names the lead in To is still received when the CRM did not send it.
          record('synced', { status: 'DELIVERED', userId: 'u1', metadata: { folder: 'inbox' } }),
        ]);
        (prismaMock.emailRecord.count as any).mockResolvedValue(3);

        const { emails } = await protectedCaller.listEmails({
          leadId: 'lead-1',
          limit: 20,
          offset: 0,
        });

        expect(emails.map((e) => e.direction)).toEqual(['outbound', 'inbound', 'inbound']);
      });
    });

    it('lists a contact mail through contactId, still inside the tenant', async () => {
      (prismaMock.contact.findFirst as any).mockResolvedValue({ id: 'contact-1' });
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);
      (prismaMock.emailRecord.count as any).mockResolvedValue(0);

      await protectedCaller.listEmails({ contactId: 'contact-1', limit: 20, offset: 0 });

      expect(whereOfLastFind()).toMatchObject({
        tenantId: TEST_UUIDS.tenant,
        contactId: 'contact-1',
      });
    });
  });

  describe('processEmail', () => {
    const mockExistingEmail = {
      id: 'test-email-123',
      tenantId: TEST_UUIDS.tenant,
      messageId: '<msg-123@example.com>',
      fromEmail: 'sender@example.com',
      toEmail: 'inbox@intelliflow.com',
      subject: 'Test',
      body: '<p>original</p>',
      textBody: 'test',
      htmlBody: null,
      status: 'received',
      metadata: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    it.each(['archive', 'spam', 'delete', 'permanentDelete'] as const)(
      'refuses to %s another member’s mail (NOT_FOUND, nothing changed) — #962',
      async (action) => {
        (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
          ...mockExistingEmail,
          userId: 'someone-else',
        });
        await expect(
          protectedCaller.processEmail({ emailId: 'test-email-123', action })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(prismaMock.emailRecord.update).not.toHaveBeenCalled();
        expect(prismaMock.emailRecord.delete).not.toHaveBeenCalled();
      }
    );

    it('still lets anyone in the tenant act on shared inbound mail (no owner)', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
        ...mockExistingEmail,
        userId: null,
      });
      (prismaMock.emailRecord.update as any).mockResolvedValue(mockExistingEmail);
      await expect(
        protectedCaller.processEmail({ emailId: 'test-email-123', action: 'archive' })
      ).resolves.toEqual({ success: true });
    });

    it('should handle archive action', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);
      (prismaMock.emailRecord.update as any).mockResolvedValue({
        ...mockExistingEmail,
        metadata: { archived: true },
      });

      const result = await protectedCaller.processEmail({
        emailId: 'test-email-123',
        action: 'archive',
      });

      expect(result.success).toBe(true);
    });

    it('should handle spam action', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);
      (prismaMock.emailRecord.update as any).mockResolvedValue({
        ...mockExistingEmail,
        metadata: { spam: true },
      });

      const result = await protectedCaller.processEmail({
        emailId: 'test-email-123',
        action: 'spam',
      });

      expect(result.success).toBe(true);
    });

    it('should handle delete action', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);
      (prismaMock.emailRecord.delete as any).mockResolvedValue(mockExistingEmail);

      const result = await protectedCaller.processEmail({
        emailId: 'test-email-123',
        action: 'delete',
      });

      expect(result.success).toBe(true);
    });

    it('should require forwardTo for forward action', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);

      await expect(
        protectedCaller.processEmail({
          emailId: 'test-email-123',
          action: 'forward',
          // Missing forwardTo
        })
      ).rejects.toThrow('Forward address required');
    });

    it('should accept forward action with valid email', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);
      (prismaMock.emailRecord.create as any).mockResolvedValue({
        ...mockExistingEmail,
        id: 'forward-record-id',
      });
      (prismaMock.emailRecord.update as any).mockResolvedValue({
        ...mockExistingEmail,
        metadata: { forwarded: true },
      });

      dispatch.mockResolvedValue({ id: 'forward-record-id', status: 'SENT', skipped: [] });

      const result = await protectedCaller.processEmail({
        emailId: 'test-email-123',
        action: 'forward',
        forwardTo: 'recipient@example.com',
      });

      expect(result.success).toBe(true);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const [, sent, , options] = dispatch.mock.calls[0];
      expect(sent).toMatchObject({
        to: ['recipient@example.com'],
        htmlBody: mockExistingEmail.body,
      });
      expect(sent.subject).toBe(`Fwd: ${mockExistingEmail.subject}`);
      expect(options).toEqual({ metadata: { isForward: true, originalEmailId: 'test-email-123' } });
    });

    it('refuses to forward an unsent Aurora reply with a gap; other mail with brackets goes out (owner 25/12)', async () => {
      const body = '<p>Our number is [COMPANY NUMBER].</p>';
      const forward = () =>
        protectedCaller.processEmail({
          emailId: 'test-email-123',
          action: 'forward',
          forwardTo: 'recipient@example.com',
        });
      dispatch.mockResolvedValue({ id: 'forward-record-id', status: 'SENT', skipped: [] });

      (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
        ...mockExistingEmail,
        body,
        status: 'PENDING',
        userId: TEST_UUIDS.user1,
        metadata: { isDraft: true, replyDraftId: 'draft-1' },
      });
      await expect(forward()).rejects.toThrow('UNFILLED_PLACEHOLDERS');
      expect(dispatch).not.toHaveBeenCalled();

      // The enquiry itself is stamped with the draft's id too: it is the customer's own text.
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
        ...mockExistingEmail,
        body,
        userId: null,
        metadata: { replyDraftId: 'draft-1' },
      });
      await forward();
      expect(dispatch).toHaveBeenCalledTimes(1);
    });

    it('forwards as a service email, so a recipient who objected to marketing is not refused (IFC-315)', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);
      dispatch.mockResolvedValue({ id: 'forward-record-id', status: 'SENT', skipped: [] });

      await protectedCaller.processEmail({
        emailId: 'test-email-123',
        action: 'forward',
        forwardTo: 'objected@example.invalid',
      });

      // The forward action cannot ask the user for a purpose, so it names SERVICE itself:
      // dispatchUserMail only refuses (PURPOSE_REQUIRED) mail that names none.
      const [, sent] = dispatch.mock.calls[0];
      expect(sent).toMatchObject({ to: ['objected@example.invalid'], purpose: 'SERVICE' });
    });

    it("never forwards another member's own mail (sent mail, drafts)", async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
        ...mockExistingEmail,
        userId: TEST_UUIDS.user2,
      });
      await expect(
        protectedCaller.processEmail({
          emailId: 'test-email-123',
          action: 'forward',
          forwardTo: 'r@example.invalid',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(dispatch).not.toHaveBeenCalled();
    });

    it('refuses a forward from an unverified sender before sending', async () => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(mockExistingEmail);
      const ctx = createTestContext();
      const unverified = inboundEmailRouter.createCaller({
        ...ctx,
        user: { ...(ctx as any).user, emailVerified: false },
      } as never);

      await expect(
        unverified.processEmail({
          emailId: 'test-email-123',
          action: 'forward',
          forwardTo: 'r@example.invalid',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  describe('getThread', () => {
    it('should return thread with empty emails for new thread', async () => {
      (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);

      const result = await protectedCaller.getThread({
        threadId: 'test-thread-123',
        limit: 20,
      });

      expect(result.threadId).toBe('test-thread-123');
      expect(result.emails).toEqual([]);
      expect(result.participantCount).toBe(0);
    });
  });

  describe('getAttachment', () => {
    it('should return null for non-existent attachment', async () => {
      (prismaMock.emailAttachment.findFirst as any).mockResolvedValue(null);

      const result = await protectedCaller.getAttachment({
        emailId: 'test-email-123',
        attachmentId: 'test-attachment-123',
      });

      expect(result).toBeNull();
    });

    it('should issue only ONE query (emailAttachment.findFirst with tenantId) — NP-046', async () => {
      (prismaMock.emailAttachment.findFirst as any).mockResolvedValue({
        id: 'att-1',
        emailId: 'test-email-123',
        fileName: 'file.pdf',
        fileType: 'application/pdf',
        fileSize: 1024,
        fileUrl: 'https://storage.example.com/file.pdf',
      });

      const result = await protectedCaller.getAttachment({
        emailId: 'test-email-123',
        attachmentId: 'att-1',
      });

      // Verify a single attachment query (not two sequential queries)
      expect(prismaMock.emailAttachment.findFirst).toHaveBeenCalledTimes(1);
      expect(prismaMock.emailAttachment.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: 'att-1',
            emailId: 'test-email-123',
          }),
        })
      );
      // emailRecord.findFirst should NOT be called separately
      expect(prismaMock.emailRecord.findFirst).not.toHaveBeenCalled();

      expect(result).not.toBeNull();
      expect(result?.filename).toBe('file.pdf');
    });

    it('serves an attachment sent from compose through a short-lived signed link (PG-207)', async () => {
      const storagePath = `${TEST_UUIDS.tenant}/u-report.pdf`;
      (prismaMock.emailAttachment.findFirst as any).mockResolvedValue({
        id: 'att-2',
        emailId: 'test-email-123',
        fileName: 'report.pdf',
        fileType: 'application/pdf',
        fileSize: 10,
        fileUrl: storagePath,
      });
      attachmentStorage.emailAttachmentDownloadUrl.mockResolvedValue(
        'https://storage.example.invalid/signed/report.pdf'
      );
      const result = await protectedCaller.getAttachment({
        emailId: 'test-email-123',
        attachmentId: 'att-2',
      });
      expect(attachmentStorage.emailAttachmentDownloadUrl).toHaveBeenCalledWith(
        TEST_UUIDS.tenant,
        storagePath,
        300
      );
      expect(result?.downloadUrl).toBe('https://storage.example.invalid/signed/report.pdf');
    });
  });
});

describe('markAsRead', () => {
  const caller = inboundEmailRouter.createCaller(createTestContext());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('marks a single email as read by emailId', async () => {
    (prismaMock.emailRecord.updateMany as any).mockResolvedValue({ count: 1 });

    const result = await caller.markAsRead({
      emailId: 'test-email-123',
    });

    expect(result.success).toBe(true);
    expect(prismaMock.emailRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'test-email-123', isRead: false }),
        data: expect.objectContaining({ isRead: true }),
      })
    );
  });

  it('marks all emails in thread as read when threadId provided', async () => {
    (prismaMock.emailRecord.updateMany as any).mockResolvedValue({ count: 3 });

    const result = await caller.markAsRead({
      emailId: 'test-email-123',
      threadId: 'thread-abc',
    });

    expect(result.success).toBe(true);
    expect(prismaMock.emailRecord.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ isRead: false }),
        data: expect.objectContaining({ isRead: true }),
      })
    );
  });

  it('returns { success: true } on success', async () => {
    (prismaMock.emailRecord.updateMany as any).mockResolvedValue({ count: 0 });

    const result = await caller.markAsRead({ emailId: 'any-id' });
    expect(result).toEqual({ success: true });
  });
});

describe('getUnreadCounts', () => {
  const caller = inboundEmailRouter.createCaller(createTestContext());

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Inbox is now computed as two DB counts (total unread − flagged unread)
  // instead of loading every unread row and filtering in-app. Route each
  // count() call to a value by inspecting its `where`, so assertions don't
  // depend on Promise.all execution order.
  function mockCounts(values: {
    inboxTotal?: number;
    inboxFlagged?: number;
    sent?: number;
    drafts?: number;
    trash?: number;
    spam?: number;
  }) {
    (prismaMock.emailRecord.count as any).mockImplementation((args: any) => {
      const where = args?.where ?? {};
      if (Array.isArray(where.OR)) return Promise.resolve(values.inboxFlagged ?? 0);
      const path = where.metadata?.path?.[0];
      if (path === 'isDraft') return Promise.resolve(values.drafts ?? 0);
      if (path === 'isSpam') return Promise.resolve(values.spam ?? 0);
      if (path === 'isTrashed') return Promise.resolve(values.trash ?? 0);
      if (where.status) return Promise.resolve(values.sent ?? 0);
      return Promise.resolve(values.inboxTotal ?? 0); // plain {tenantId, isRead:false}
    });
  }

  it('returns zero counts for all folders when no unread emails', async () => {
    mockCounts({});

    const result = await caller.getUnreadCounts({});

    expect(result).toMatchObject({
      inbox: 0,
      sent: 0,
      drafts: 0,
      trash: 0,
      spam: 0,
    });
    // Inbox must no longer load rows into memory.
    expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
  });

  it('returns actual counts for each folder', async () => {
    // inbox = 5 unread total − 0 flagged = 5
    mockCounts({ inboxTotal: 5, inboxFlagged: 0, sent: 2, drafts: 1, trash: 0, spam: 0 });

    const result = await caller.getUnreadCounts({
      folders: ['inbox', 'sent', 'drafts', 'trash', 'spam'],
    });

    expect(result.inbox).toBe(5);
    expect(result.sent).toBe(2);
    expect(result.drafts).toBe(1);
    expect(result.trash).toBe(0);
    expect(result.spam).toBe(0);
  });

  it('subtracts flagged (archived/trashed/spam/draft) unread from the inbox total', async () => {
    // 10 unread, 3 of them flagged archived/trashed/spam/draft → inbox shows 7
    mockCounts({ inboxTotal: 10, inboxFlagged: 3 });

    const result = await caller.getUnreadCounts({ folders: ['inbox'] });

    expect(result.inbox).toBe(7);
    expect(prismaMock.emailRecord.findMany).not.toHaveBeenCalled();
  });

  it('inbox flagged subtraction uses positive equals:true JSON filters (missing-key safe)', async () => {
    mockCounts({ inboxTotal: 0, inboxFlagged: 0 });

    await caller.getUnreadCounts({ folders: ['inbox'] });

    const flaggedCall = (prismaMock.emailRecord.count as any).mock.calls.find((c: any[]) =>
      Array.isArray(c[0]?.where?.OR)
    );
    expect(flaggedCall?.[0].where.OR).toEqual([
      { metadata: { path: ['isArchived'], equals: true } },
      { metadata: { path: ['isTrashed'], equals: true } },
      { metadata: { path: ['isSpam'], equals: true } },
      { metadata: { path: ['isDraft'], equals: true } },
    ]);
  });
});

describe('Inbound Email Router - Integration with AppRouter', () => {
  it('should be accessible via appRouter.email namespace', async () => {
    // Dynamic import to avoid circular dependencies
    const { appRouter } = await import('../../../router.js');

    // Verify the email router is properly integrated
    expect(appRouter._def.record.email).toBeDefined();
  });
});

describe('getRelatedMessages', () => {
  it('strips HTML tags from body to produce a plain-text preview', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([
      {
        id: 'email-abc',
        subject: 'Hello',
        body: '<p>Hello <strong>world</strong></p>',
        createdAt: new Date('2025-01-01T00:00:00Z'),
      },
    ]);

    const caller = inboundEmailRouter.createCaller(createTestContext());
    const result = await caller.getRelatedMessages({ email: 'test@example.com' });

    expect(result).toHaveLength(1);
    expect(result[0].preview).toBe('Hello world');
    expect(result[0].subject).toBe('Hello');
    expect(result[0].receivedAt).toBe('2025-01-01T00:00:00.000Z');
  });

  it('starts a preview with the message: no design, no picture code, words kept apart', async () => {
    const { html } = buildDesignedEmail(
      `<img alt="${'x'.repeat(600)}" src="https://images.example.com/a.png"><p>Hi Sam,</p><p>Friday works.</p>`,
      { workspaceName: 'Fences Ltd', signatureHtml: '<p>Taly</p>' }
    );
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([
      { id: 'e-1', subject: 'Re', body: html, createdAt: new Date('2025-01-01T00:00:00Z') },
    ]);
    const caller = inboundEmailRouter.createCaller(createTestContext());
    const [mail] = await caller.getRelatedMessages({ email: 'test@example.com' });
    expect(mail!.preview.replace(/ +/g, ' ')).toBe('Hi Sam, Friday works. Taly');
  });

  it('returns "(No preview)" when body is absent', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([
      {
        id: 'email-xyz',
        subject: 'Empty',
        body: null,
        createdAt: new Date('2025-01-02T00:00:00Z'),
      },
    ]);

    const caller = inboundEmailRouter.createCaller(createTestContext());
    const result = await caller.getRelatedMessages({ email: 'other@example.com' });

    expect(result[0].preview).toBe('(No preview)');
  });

  it('returns empty array when no matching emails exist', async () => {
    (prismaMock.emailRecord.findMany as any).mockResolvedValue([]);

    const caller = inboundEmailRouter.createCaller(createTestContext());
    const result = await caller.getRelatedMessages({ email: 'nobody@example.com' });

    expect(result).toEqual([]);
  });

  // SEC-001 (ENG-OPS-002.R01): searchContacts must scope by tenantId so an
  // authenticated user of one tenant cannot enumerate another tenant's contacts.
  describe('searchContacts — tenant isolation (SEC-001)', () => {
    it('scopes the contact query to the caller tenantId', async () => {
      (prismaMock.contact.findMany as any).mockResolvedValue([]);

      const caller = inboundEmailRouter.createCaller(createTestContext());
      await caller.searchContacts({ query: 'ali' });

      // Regression guard: the where clause MUST include the caller's tenantId.
      // Before the fix the query had no tenantId → cross-tenant leak.
      expect(prismaMock.contact.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ tenantId: TEST_UUIDS.tenant }),
        })
      );
    });

    it('returns [] for short queries without hitting the database', async () => {
      (prismaMock.contact.findMany as any).mockClear();
      (prismaMock.contact.findMany as any).mockResolvedValue([]);

      const caller = inboundEmailRouter.createCaller(createTestContext());
      const result = await caller.searchContacts({ query: 'a' });

      expect(result).toEqual([]);
      expect(prismaMock.contact.findMany).not.toHaveBeenCalled();
    });
  });
});
