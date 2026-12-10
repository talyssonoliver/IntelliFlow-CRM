import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
import { MailboxTransportError } from '@intelliflow/adapters';
import { prismaMock, createTestContext, createAdminContext, TEST_UUIDS } from '../../../test/setup';

const quota = vi.hoisted(() => ({ release: vi.fn(), reserveQuota: vi.fn() }));
vi.mock('../../../shared/quota-guard', () => ({ reserveQuota: quota.reserveQuota }));

const transport = vi.hoisted(() => ({ send: vi.fn(), claim: vi.fn() }));
vi.mock('../mailbox-transport', () => ({
  sendThroughMailbox: transport.send,
  claimSendSlot: transport.claim,
}));

const audit = vi.hoisted(() => ({ logAction: vi.fn() }));
vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: () => ({ logAction: audit.logAction }),
}));

import { dispatchUserMail, emailSendErrorFromCause } from '../mailbox-sender';
import { smtpAccountFields, smtpEndpointFields } from '@intelliflow/validators';
import { MAILBOX_KINDS } from '@intelliflow/domain';

const tenantId = TEST_UUIDS.tenant;
const NOW = new Date(Date.UTC(2026, 9, 20, 12));
const secret = 'x'.repeat(20);

const ownMailbox = {
  id: 'mb-own',
  tenantId,
  scope: 'USER',
  userId: TEST_UUIDS.user1,
  kind: 'SMTP',
  status: 'ACTIVE',
  fromAddress: 'me@mail.example.com',
  fromName: 'Me',
  ...smtpEndpointFields('smtp.mail.example.com', 587, 'STARTTLS'),
  ...smtpAccountFields('me@mail.example.com', secret),
  refreshToken: null,
  tokenVersion: 0,
};
const tenantMailbox = {
  ...ownMailbox,
  id: 'mb-team',
  scope: 'TENANT',
  userId: null,
  fromAddress: 'team@mail.example.com',
};

const storage = { downloadEmailAttachment: vi.fn() };
const deps = () => ({ transports: {} as never, storage, now: () => NOW });
const input = { to: ['A@example.invalid'], subject: 'Hello', htmlBody: '<p>Hi</p>' };

function errorOf(promise: Promise<unknown>) {
  return promise.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as TRPCError
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  quota.reserveQuota.mockResolvedValue(quota.release);
  transport.claim.mockResolvedValue(undefined);
  transport.send.mockResolvedValue({
    provider: 'SMTP',
    providerMessageId: '<srv@x>',
    rejected: [],
  });
  (prismaMock.tenantEmailSettings.findUnique as any).mockResolvedValue(null);
  (prismaMock.emailMailbox.findMany as any).mockResolvedValue([ownMailbox]);
  (prismaMock.emailSuppression.findMany as any).mockResolvedValue([]);
  (prismaMock.emailSuppression.upsert as any).mockResolvedValue({});
  (prismaMock.$transaction as any).mockImplementation(async (fn: any) => fn(prismaMock));
  (prismaMock.emailRecord.create as any).mockImplementation(async ({ data }: any) => ({
    id: 'rec-1',
    ...data,
  }));
  (prismaMock.emailRecord.update as any).mockResolvedValue({});
  (prismaMock.emailMailbox.updateMany as any).mockResolvedValue({ count: 1 });
  (prismaMock.emailAttachment.createMany as any).mockResolvedValue({ count: 1 });
  storage.downloadEmailAttachment.mockResolvedValue(Buffer.from('pdf'));
  audit.logAction.mockResolvedValue('audit-1');
});

describe('marketing objections (IFC-315, UK GDPR Art 21(3))', () => {
  const objections = { marketingBlocked: vi.fn() };
  const marketingDeps = () => ({ ...deps(), objections });
  const marketing = {
    ...input,
    purpose: 'MARKETING' as const,
    to: ['ok@example.invalid', 'Objected@example.invalid'],
    cc: ['c@example.invalid'],
  };

  beforeEach(() => {
    objections.marketingBlocked.mockResolvedValue(new Set(['objected@example.invalid']));
  });

  it('never checks objections for mail marked SERVICE, which still reaches the person', async () => {
    const result = await dispatchUserMail(
      createTestContext() as never,
      { ...marketing, purpose: 'SERVICE' },
      marketingDeps()
    );
    expect(objections.marketingBlocked).not.toHaveBeenCalled();
    expect(result.objected).toBeUndefined();
    expect(transport.send.mock.calls[0][3].to).toContain('Objected@example.invalid');
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created.metadata.purpose).toBe('SERVICE');
  });

  it('refuses unlabelled mail to someone who objected, sending nothing (PURPOSE_REQUIRED)', async () => {
    const error = await errorOf(
      dispatchUserMail(
        createTestContext() as never,
        { ...marketing, purpose: undefined },
        marketingDeps()
      )
    );
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(emailSendErrorFromCause(error.cause)).toEqual({
      code: 'PURPOSE_REQUIRED',
      mailboxErrorCode: null,
      skipped: ['objected@example.invalid'],
    });
    expect(transport.send).not.toHaveBeenCalled();
    expect(quota.reserveQuota).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
  });

  it('applies the same rule to a send-only Gmail mailbox: no purpose, nothing sent (#1177)', async () => {
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([
      {
        ...ownMailbox,
        kind: 'GMAIL',
        smtpHost: null,
        smtpPassword: null,
        refreshToken: secret,
        fromAddress: 'me@gmail.example.invalid',
      },
    ]);

    const error = await errorOf(
      dispatchUserMail(
        createTestContext() as never,
        { ...marketing, purpose: undefined },
        marketingDeps()
      )
    );

    expect(emailSendErrorFromCause(error.cause)?.code).toBe('PURPOSE_REQUIRED');
    expect(transport.send).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
  });

  it('sends unlabelled mail as before when nobody objected', async () => {
    objections.marketingBlocked.mockResolvedValue(new Set());
    const result = await dispatchUserMail(
      createTestContext() as never,
      { ...marketing, purpose: undefined },
      marketingDeps()
    );
    expect(result).toMatchObject({ status: 'SENT' });
    expect(objections.marketingBlocked).toHaveBeenCalledTimes(1);
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created.metadata.purpose).toBeUndefined();
  });

  it('fails closed for unlabelled mail too when the objection check cannot be read', async () => {
    objections.marketingBlocked.mockRejectedValue(new Error('db down'));
    await expect(
      dispatchUserMail(
        createTestContext() as never,
        { ...marketing, purpose: undefined },
        marketingDeps()
      )
    ).rejects.toThrow('db down');
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('drops a recipient who objected, sends to the rest and records it', async () => {
    const result = await dispatchUserMail(createTestContext() as never, marketing, marketingDeps());

    expect(objections.marketingBlocked).toHaveBeenCalledTimes(1);
    expect(objections.marketingBlocked).toHaveBeenCalledWith(tenantId, [
      'ok@example.invalid',
      'objected@example.invalid',
      'c@example.invalid',
    ]);
    expect(result).toMatchObject({
      status: 'SENT',
      skipped: [],
      objected: ['objected@example.invalid'],
    });
    expect(transport.send.mock.calls[0][3].to).toEqual(['ok@example.invalid', 'c@example.invalid']);
    expect(quota.reserveQuota).toHaveBeenCalledWith(
      expect.anything(),
      tenantId,
      'emailsPerMonth',
      2
    );
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created.toEmail).toBe('ok@example.invalid');
    expect(created.metadata).toMatchObject({
      purpose: 'MARKETING',
      objectedRecipients: ['objected@example.invalid'],
    });
  });

  it('audits each withheld send with counts only, never an address', async () => {
    await dispatchUserMail(createTestContext() as never, marketing, marketingDeps());

    expect(audit.logAction).toHaveBeenCalledTimes(1);
    const [action, resource, , auditTenant, options] = audit.logAction.mock.calls[0];
    expect([action, resource, auditTenant]).toEqual(['CREATE', 'email_message', tenantId]);
    expect(options).toMatchObject({
      actorId: TEST_UUIDS.user1,
      eventType: 'EmailMarketingObjectionApplied',
      actionReason: 'MARKETING_OBJECTION',
      afterState: { purpose: 'MARKETING', objectedRecipients: 1, sentRecipients: 2 },
    });
    expect(JSON.stringify(options)).not.toMatch(/@/);
  });

  it('sends nothing (ALL_OBJECTED, no quota, no record) when everyone left objected', async () => {
    (prismaMock.emailSuppression.findMany as any).mockResolvedValue([
      { email: 'c@example.invalid' },
    ]);
    objections.marketingBlocked.mockResolvedValue(
      new Set(['ok@example.invalid', 'objected@example.invalid'])
    );
    const error = await errorOf(
      dispatchUserMail(createTestContext() as never, marketing, marketingDeps())
    );
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(emailSendErrorFromCause(error.cause)).toEqual({
      code: 'ALL_OBJECTED',
      mailboxErrorCode: null,
      skipped: ['c@example.invalid', 'ok@example.invalid', 'objected@example.invalid'],
    });
    expect(objections.marketingBlocked).toHaveBeenCalledWith(tenantId, [
      'ok@example.invalid',
      'objected@example.invalid',
    ]);
    expect(quota.reserveQuota).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
    expect(audit.logAction).toHaveBeenCalledTimes(1);
  });

  it('records nothing extra and audits nothing when no recipient objected', async () => {
    objections.marketingBlocked.mockResolvedValue(new Set());
    const result = await dispatchUserMail(createTestContext() as never, marketing, marketingDeps());
    expect(result.objected).toBeUndefined();
    expect(audit.logAction).not.toHaveBeenCalled();
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created.metadata.purpose).toBe('MARKETING');
    expect(created.metadata.objectedRecipients).toBeUndefined();
  });

  it('fails closed: no send when the objection check cannot be read', async () => {
    objections.marketingBlocked.mockRejectedValue(new Error('db down'));
    await expect(
      dispatchUserMail(createTestContext() as never, marketing, marketingDeps())
    ).rejects.toThrow('db down');
    expect(transport.send).not.toHaveBeenCalled();
    expect(quota.reserveQuota).not.toHaveBeenCalled();
  });

  it('reads the container’s restriction repository when none is injected', async () => {
    const ctx = createTestContext() as any;
    ctx.adapters.processingRestrictionRepository.marketingBlocked.mockResolvedValue(
      new Set(['objected@example.invalid'])
    );
    const result = await dispatchUserMail(ctx, marketing, deps());
    expect(result.objected).toEqual(['objected@example.invalid']);
    expect(ctx.adapters.processingRestrictionRepository.marketingBlocked).toHaveBeenCalledWith(
      tenantId,
      ['ok@example.invalid', 'objected@example.invalid', 'c@example.invalid']
    );
  });
});

describe('dispatchUserMail', () => {
  it('reads settings, mailboxes and suppressions with one query each (NF-001)', async () => {
    await dispatchUserMail(
      createTestContext() as never,
      { ...input, cc: ['c@example.invalid'], bcc: ['d@example.invalid'] },
      deps()
    );
    expect(prismaMock.tenantEmailSettings.findUnique).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailMailbox.findMany).toHaveBeenCalledTimes(1);
    expect(prismaMock.emailSuppression.findMany).toHaveBeenCalledTimes(1);
  });

  it('sends through the sender’s own mailbox and records SENT with the message ids', async () => {
    const ctx = createTestContext();
    await expect(dispatchUserMail(ctx as never, input, deps())).resolves.toEqual({
      id: 'rec-1',
      status: 'SENT',
      skipped: [],
      rejected: [],
    });
    expect(prismaMock.emailMailbox.findMany).toHaveBeenCalledWith({
      where: { tenantId, OR: [{ scope: 'USER', userId: TEST_UUIDS.user1 }, { scope: 'TENANT' }] },
    });
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created).toMatchObject({
      tenantId,
      userId: TEST_UUIDS.user1,
      mailboxId: 'mb-own',
      fromEmail: 'me@mail.example.com',
      toEmail: 'A@example.invalid',
      status: 'PENDING',
    });
    const [, mailbox, , envelope, raw] = transport.send.mock.calls[0];
    expect(mailbox.id).toBe('mb-own');
    expect(envelope).toEqual({ from: 'me@mail.example.com', to: ['A@example.invalid'] });
    const text = (raw as Buffer).toString('utf8');
    expect(text).toMatch(/X-IntelliFlow-Record: rec-1/i);
    const update = (prismaMock.emailRecord.update as any).mock.calls[0][0];
    expect(update.where).toEqual({ id: 'rec-1', tenantId });
    expect(update.data).toMatchObject({
      status: 'SENT',
      sentAt: NOW,
      provider: 'SMTP',
      providerMessageId: '<srv@x>',
    });
    expect(update.data.messageIdHeader).toMatch(/^<rec-1\.[0-9a-f]{16}@mail\.example\.com>$/);
    expect(quota.release).not.toHaveBeenCalled();
  });

  it('sends exactly the caller’s HTML (no signature appended) with the tenant reply-to', async () => {
    (prismaMock.tenantEmailSettings.findUnique as any).mockResolvedValue({
      replyToAddress: 'replies@example.invalid',
    });
    await dispatchUserMail(
      createTestContext() as never,
      { ...input, htmlBody: '<p>exact body</p>' },
      deps()
    );
    const text = (transport.send.mock.calls[0][4] as Buffer).toString('utf8');
    expect(text).toContain('<p>exact body</p>');
    expect(text).toMatch(/^Reply-To: replies@example\.invalid/m);
  });

  it('refuses with NO_MAILBOX (no record, no quota) when the user has none and fallback is off', async () => {
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([tenantMailbox]);
    const error = await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(emailSendErrorFromCause(error.cause)).toEqual({
      code: 'NO_MAILBOX',
      mailboxErrorCode: null,
      skipped: [],
    });
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
    expect(quota.reserveQuota).not.toHaveBeenCalled();
  });

  it('uses the company mailbox when the user has none and fallback is on', async () => {
    (prismaMock.tenantEmailSettings.findUnique as any).mockResolvedValue({
      allowTenantMailboxFallback: true,
    });
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([tenantMailbox]);
    await dispatchUserMail(createTestContext() as never, input, deps());
    expect(transport.send.mock.calls[0][1].id).toBe('mb-team');
    expect((prismaMock.emailRecord.create as any).mock.calls[0][0].data.userId).toBe(
      TEST_UUIDS.user1
    );
  });

  it('lets an admin use the company mailbox even with fallback off', async () => {
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([tenantMailbox]);
    await dispatchUserMail(createAdminContext() as never, input, deps());
    expect(transport.send.mock.calls[0][1].id).toBe('mb-team');
  });

  it('refuses with MAILBOX_ERROR when the own mailbox is broken (never falls back)', async () => {
    (prismaMock.tenantEmailSettings.findUnique as any).mockResolvedValue({
      allowTenantMailboxFallback: true,
    });
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([
      { ...ownMailbox, status: 'ERROR' },
      tenantMailbox,
    ]);
    const error = await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    expect(emailSendErrorFromCause(error.cause)?.code).toBe('MAILBOX_ERROR');
    expect(transport.send).not.toHaveBeenCalled();
  });

  it('skips suppressed recipients, reserves quota only for the rest and reports them', async () => {
    (prismaMock.emailSuppression.findMany as any).mockResolvedValue([
      { email: 'gone@example.invalid' },
    ]);
    const result = await dispatchUserMail(
      createTestContext() as never,
      { ...input, to: ['ok@example.invalid', 'Gone@example.invalid'], cc: ['c@example.invalid'] },
      deps()
    );
    expect(result.skipped).toEqual(['gone@example.invalid']);
    expect(prismaMock.emailSuppression.findMany).toHaveBeenCalledWith({
      where: {
        tenantId,
        email: { in: ['ok@example.invalid', 'gone@example.invalid', 'c@example.invalid'] },
      },
      select: { email: true },
    });
    expect(quota.reserveQuota).toHaveBeenCalledWith(
      expect.anything(),
      tenantId,
      'emailsPerMonth',
      2
    );
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created.toEmail).toBe('ok@example.invalid');
    expect(created.metadata.skippedRecipients).toEqual(['gone@example.invalid']);
  });

  it('sends nothing (ALL_SUPPRESSED, no quota, no record) when every recipient is suppressed', async () => {
    (prismaMock.emailSuppression.findMany as any).mockResolvedValue([
      { email: 'a@example.invalid' },
    ]);
    const error = await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    expect(emailSendErrorFromCause(error.cause)).toEqual({
      code: 'ALL_SUPPRESSED',
      mailboxErrorCode: null,
      skipped: ['a@example.invalid'],
    });
    expect(quota.reserveQuota).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
  });

  it('records FAILED with a code, releases quota and never retries elsewhere when the transport fails', async () => {
    transport.send.mockRejectedValue(new MailboxTransportError('REJECTED'));
    const error = await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    expect(error.code).toBe('BAD_GATEWAY');
    expect(emailSendErrorFromCause(error.cause)).toEqual({
      code: 'SEND_FAILED',
      mailboxErrorCode: 'REJECTED',
      skipped: [],
    });
    expect(transport.send).toHaveBeenCalledTimes(1);
    const update = (prismaMock.emailRecord.update as any).mock.calls[0][0];
    expect(update.data.status).toBe('FAILED');
    expect(update.data.metadata.sendErrorCode).toBe('REJECTED');
    expect(quota.release).toHaveBeenCalledTimes(1);
  });

  it('marks the mailbox ERROR on an authentication failure', async () => {
    transport.send.mockRejectedValue(new MailboxTransportError('AUTH_FAILED'));
    await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    // Only the credentials that failed: a save meanwhile moved tokenVersion on.
    expect(prismaMock.emailMailbox.updateMany).toHaveBeenCalledWith({
      where: { id: 'mb-own', tenantId, tokenVersion: 0 },
      data: { status: 'ERROR', lastErrorCode: 'AUTH_FAILED' },
    });
  });

  it('releases quota when the hourly cap is reached (RATE_LIMITED, no record)', async () => {
    transport.claim.mockRejectedValue(new MailboxTransportError('RATE_LIMITED'));
    const error = await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    expect(emailSendErrorFromCause(error.cause)?.mailboxErrorCode).toBe('RATE_LIMITED');
    expect(quota.reserveQuota).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
  });

  it('keeps the charge and never records FAILED when the send succeeded but the update threw', async () => {
    (prismaMock.emailRecord.update as any).mockRejectedValueOnce(new Error('db blip'));
    await expect(dispatchUserMail(createTestContext() as never, input, deps())).rejects.toThrow(
      'db blip'
    );
    expect(quota.release).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.update).toHaveBeenCalledTimes(1);
  });

  it('records recipients the server refused, gives back their quota and reports them', async () => {
    transport.send.mockResolvedValue({
      provider: 'SMTP',
      providerMessageId: '<srv@x>',
      rejected: ['b@example.invalid'],
    });
    const result = await dispatchUserMail(
      createTestContext() as never,
      { ...input, to: ['a@example.invalid', 'B@example.invalid'] },
      deps()
    );
    expect(result).toMatchObject({ status: 'SENT', rejected: ['B@example.invalid'] });
    expect(quota.release).toHaveBeenCalledWith(1);
    const update = (prismaMock.emailRecord.update as any).mock.calls[0][0].data;
    expect(update.status).toBe('SENT');
    expect(update.metadata).toMatchObject({
      rejectedRecipients: ['b@example.invalid'],
      bouncedRecipients: ['b@example.invalid'],
      hardBouncedRecipients: ['b@example.invalid'],
    });
  });

  it('records a temporary refusal as bounced but never as a hard bounce', async () => {
    transport.send.mockResolvedValue({
      provider: 'SMTP',
      providerMessageId: '<srv@x>',
      rejected: ['b@example.invalid'],
      rejectedTemporarily: ['b@example.invalid'],
    });
    await dispatchUserMail(
      createTestContext() as never,
      { ...input, to: ['a@example.invalid', 'b@example.invalid'] },
      deps()
    );
    const update = (prismaMock.emailRecord.update as any).mock.calls[0][0].data;
    expect(update.metadata).toMatchObject({
      rejectedRecipients: ['b@example.invalid'],
      bouncedRecipients: ['b@example.invalid'],
      hardBouncedRecipients: [],
    });
    // Codex pre-ship MEDIUM: a 4xx refusal never suppresses the address.
    expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
  });

  describe('a permanent (5xx) SMTP refusal applies the hard-bounce rule (codex pre-ship MEDIUM)', () => {
    beforeEach(() => {
      transport.send.mockResolvedValue({
        provider: 'SMTP',
        providerMessageId: '<srv@x>',
        rejected: ['b@example.invalid', 'c@example.invalid'],
        rejectedTemporarily: ['c@example.invalid'],
      });
    });
    const send = () =>
      dispatchUserMail(
        createTestContext() as never,
        { ...input, to: ['a@example.invalid', 'B@example.invalid', 'c@example.invalid'] },
        deps()
      );

    it('stores SENT first, then suppresses only the permanently refused address (default SUPPRESS)', async () => {
      await expect(send()).resolves.toMatchObject({ status: 'SENT' });
      expect(prismaMock.emailRecord.update).toHaveBeenCalledTimes(1);
      expect((prismaMock.emailRecord.update as any).mock.invocationCallOrder[0]).toBeLessThan(
        (prismaMock.emailSuppression.upsert as any).mock.invocationCallOrder[0]
      );
      // The accepted delivery is never tied to the suppression write (codex HIGH).
      expect(prismaMock.$transaction).not.toHaveBeenCalled();
      expect(prismaMock.emailSuppression.upsert).toHaveBeenCalledTimes(1);
      expect(prismaMock.emailSuppression.upsert).toHaveBeenCalledWith({
        where: { tenantId_email: { tenantId, email: 'b@example.invalid' } },
        create: {
          tenantId,
          email: 'b@example.invalid',
          reason: 'HARD_BOUNCE',
          source: 'SMTP',
          emailRecordId: 'rec-1',
        },
        update: {},
      });
    });

    it('records the hard bounce but suppresses nothing when hardBounceAction is NONE', async () => {
      (prismaMock.tenantEmailSettings.findUnique as any).mockResolvedValue({
        tenantId,
        hardBounceAction: 'NONE',
      });
      await send();
      const update = (prismaMock.emailRecord.update as any).mock.calls[0][0].data;
      expect(update.metadata.hardBouncedRecipients).toEqual(['b@example.invalid']);
      expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
    });

    it('a failed suppression write never undoes or fails the accepted send (codex HIGH)', async () => {
      (prismaMock.emailSuppression.upsert as any).mockRejectedValue(
        Object.assign(new Error('db down'), { code: 'P1001' })
      );
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(send()).resolves.toMatchObject({ id: 'rec-1', status: 'SENT' });
      const update = (prismaMock.emailRecord.update as any).mock.calls[0][0].data;
      expect(update).toMatchObject({ status: 'SENT', messageIdHeader: expect.any(String) });
      expect(update.metadata.hardBouncedRecipients).toEqual(['b@example.invalid']);
      // Delivered: only the refused two come back, and nothing is FAILED.
      expect(quota.release).toHaveBeenCalledTimes(1);
      expect(quota.release).toHaveBeenCalledWith(2);
      expect(errors).toHaveBeenCalledWith('[email] smtp refusal suppression failed', {
        recordId: 'rec-1',
        recipients: 1,
        code: 'P1001',
      });
      errors.mockRestore();
    });
  });

  describe('every recipient refused (EENVELOPE, codex MEDIUM)', () => {
    const refusedAll = (temporary: string[]) =>
      new MailboxTransportError('REJECTED', {
        rejected: ['a@example.invalid', 'b@example.invalid'],
        temporary,
      });
    const send = () =>
      dispatchUserMail(
        createTestContext() as never,
        { ...input, to: ['A@example.invalid', 'b@example.invalid'] },
        deps()
      );

    it('records FAILED with the bounces, suppresses the permanent refusals and releases all quota', async () => {
      transport.send.mockRejectedValue(refusedAll([]));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await expect(errorOf(send())).resolves.toMatchObject({ code: 'BAD_GATEWAY' });
      errors.mockRestore();
      const update = (prismaMock.emailRecord.update as any).mock.calls[0][0].data;
      expect(update.status).toBe('FAILED');
      expect(update.metadata).toMatchObject({
        sendErrorCode: 'REJECTED',
        rejectedRecipients: ['a@example.invalid', 'b@example.invalid'],
        bouncedRecipients: ['a@example.invalid', 'b@example.invalid'],
        hardBouncedRecipients: ['a@example.invalid', 'b@example.invalid'],
      });
      expect(
        (prismaMock.emailSuppression.upsert as any).mock.calls.map((c: any) => c[0].create)
      ).toEqual([
        expect.objectContaining({
          email: 'a@example.invalid',
          source: 'SMTP',
          reason: 'HARD_BOUNCE',
        }),
        expect.objectContaining({
          email: 'b@example.invalid',
          source: 'SMTP',
          reason: 'HARD_BOUNCE',
        }),
      ]);
      // Nothing was sent: the whole reservation comes back.
      expect(quota.release).toHaveBeenCalledWith();
    });

    it('a temporary (4xx) refusal of everyone is recorded but suppresses nothing', async () => {
      transport.send.mockRejectedValue(refusedAll(['a@example.invalid', 'b@example.invalid']));
      const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await errorOf(send());
      errors.mockRestore();
      const update = (prismaMock.emailRecord.update as any).mock.calls[0][0].data;
      expect(update.metadata.hardBouncedRecipients).toEqual([]);
      expect(prismaMock.emailSuppression.upsert).not.toHaveBeenCalled();
    });
  });

  it('releases quota if creating the record fails', async () => {
    (prismaMock.emailRecord.create as any).mockRejectedValue(new Error('db down'));
    await expect(dispatchUserMail(createTestContext() as never, input, deps())).rejects.toThrow(
      'db down'
    );
    expect(quota.release).toHaveBeenCalledTimes(1);
  });

  it('attaches stored files of the tenant and fails the send when one cannot be read', async () => {
    const attachment = {
      storagePath: `${tenantId}/u-report.pdf`,
      fileName: 'report.pdf',
      contentType: 'application/pdf',
      size: 3,
    };
    await dispatchUserMail(
      createTestContext() as never,
      { ...input, attachments: [attachment] },
      deps()
    );
    expect(storage.downloadEmailAttachment).toHaveBeenCalledWith(tenantId, attachment.storagePath);
    expect((transport.send.mock.calls[0][4] as Buffer).toString('utf8')).toContain('report.pdf');
    expect(prismaMock.emailAttachment.createMany).toHaveBeenCalledWith({
      data: [
        {
          emailId: 'rec-1',
          tenantId,
          fileName: 'report.pdf',
          fileSize: 3,
          fileType: 'application/pdf',
          fileUrl: attachment.storagePath,
        },
      ],
    });

    vi.clearAllMocks();
    quota.reserveQuota.mockResolvedValue(quota.release);
    transport.claim.mockResolvedValue(undefined);
    storage.downloadEmailAttachment.mockRejectedValue(new Error('missing'));
    const error = await errorOf(
      dispatchUserMail(
        createTestContext() as never,
        { ...input, attachments: [attachment] },
        deps()
      )
    );
    expect(emailSendErrorFromCause(error.cause)?.mailboxErrorCode).toBe('ATTACHMENT_UNAVAILABLE');
    expect(transport.send).not.toHaveBeenCalled();
    expect(quota.release).toHaveBeenCalledTimes(1);
  });

  it('records each attachment at its stored size, not the size the client declared', async () => {
    storage.downloadEmailAttachment.mockResolvedValue(Buffer.from('0123456789'));
    await dispatchUserMail(
      createTestContext() as never,
      {
        ...input,
        attachments: [
          {
            storagePath: `${tenantId}/u-report.pdf`,
            fileName: 'report.pdf',
            contentType: 'application/pdf',
            size: 0,
          },
        ],
      },
      deps()
    );
    const rows = (prismaMock.emailAttachment.createMany as any).mock.calls[0][0].data;
    expect(rows[0].fileSize).toBe(10);
  });

  it('refuses attachments whose stored bytes exceed 25 MB in total (declared sizes are client input)', async () => {
    const small = (name: string) => ({
      storagePath: `${tenantId}/u-${name}`,
      fileName: name,
      contentType: 'application/pdf',
      size: 1,
    });
    storage.downloadEmailAttachment.mockResolvedValue(Buffer.alloc(13 * 1024 * 1024));
    const error = await errorOf(
      dispatchUserMail(
        createTestContext() as never,
        { ...input, attachments: [small('a.pdf'), small('b.pdf')] },
        deps()
      )
    );
    expect(emailSendErrorFromCause(error.cause)?.mailboxErrorCode).toBe('ATTACHMENT_UNAVAILABLE');
    expect(transport.send).not.toHaveBeenCalled();
    expect(quota.release).toHaveBeenCalledTimes(1);
  });

  it('keeps Bcc in the MIME for OAuth mailboxes and out of it for SMTP', async () => {
    await dispatchUserMail(
      createTestContext() as never,
      { ...input, bcc: ['b@example.invalid'] },
      deps()
    );
    expect((transport.send.mock.calls[0][4] as Buffer).toString('utf8')).not.toMatch(/^Bcc:/m);
    expect(transport.send.mock.calls[0][3].to).toContain('b@example.invalid');

    transport.send.mockClear();
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([
      { ...ownMailbox, kind: 'GMAIL', refreshToken: secret },
    ]);
    transport.send.mockResolvedValue({ provider: 'GMAIL', providerMessageId: 'gm', rejected: [] });
    await dispatchUserMail(
      createTestContext() as never,
      { ...input, bcc: ['b@example.invalid'] },
      deps()
    );
    expect((transport.send.mock.calls[0][4] as Buffer).toString('utf8')).toMatch(
      /^Bcc: b@example\.invalid/m
    );
  });

  it('never logs the mailbox secret on failure', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    transport.send.mockRejectedValue(new MailboxTransportError('AUTH_FAILED'));
    await errorOf(dispatchUserMail(createTestContext() as never, input, deps()));
    for (const call of spy.mock.calls) expect(JSON.stringify(call)).not.toContain(secret);
    spy.mockRestore();
  });
});

describe('emailSendErrorFromCause', () => {
  it('returns null for anything that is not a send error', () => {
    expect(emailSendErrorFromCause(undefined)).toBeNull();
    expect(emailSendErrorFromCause(new Error('x'))).toBeNull();
    expect(emailSendErrorFromCause({ emailSendError: 'OTHER' })).toBeNull();
  });
});

describe('mailbox-sender.refuses-rul018-tagged-mail (RUL-018 V8, channel_not_allowed)', () => {
  const oauth = { smtpHost: null, smtpPassword: null, refreshToken: secret };
  const mailboxFor = (kind: string) => ({
    ...ownMailbox,
    kind,
    ...(kind === 'SMTP' ? {} : oauth),
  });

  const send = (options: unknown) =>
    dispatchUserMail(
      createTestContext() as never,
      { ...input, purpose: 'SERVICE' },
      deps(),
      options as never
    );

  async function expectRefused(options: unknown) {
    const error = await errorOf(send(options));
    expect(error.code).toBe('PRECONDITION_FAILED');
    expect(error.message).toMatch(/^channel_not_allowed:/);
    expect(prismaMock.emailMailbox.findMany).not.toHaveBeenCalled();
    expect(transport.claim).not.toHaveBeenCalled();
    expect(quota.reserveQuota).not.toHaveBeenCalled();
    expect(prismaMock.emailRecord.create).not.toHaveBeenCalled();
    expect(transport.send).not.toHaveBeenCalled();
  }

  describe.each(MAILBOX_KINDS)('%s mailbox', (kind) => {
    beforeEach(() => {
      (prismaMock.emailMailbox.findMany as any).mockResolvedValue([mailboxFor(kind)]);
    });

    it('refuses a rul018 tag', async () => {
      await expectRefused({ rul018: true });
    });

    it('still sends the same mail without the tag', async () => {
      await expect(send({})).resolves.toMatchObject({ status: 'SENT' });
      expect(transport.send).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses a rul018 tag on the company mailbox fallback', async () => {
    (prismaMock.emailMailbox.findMany as any).mockResolvedValue([tenantMailbox]);
    await expectRefused({ rul018: { operationId: 'CLS-02.01.02.03' } });
  });

  it.each([
    ['false', { rul018: false }],
    ['undefined', { rul018: undefined }],
    ['another spelling', { RUL018: true }],
    ['beside allowed metadata', { metadata: { source: 'ai-reply' }, rul018: true }],
    ['inside the metadata', { metadata: { rul018: true } }],
    ['an unlisted option', { priority: 'high' }],
    ['an unlisted metadata key', { metadata: { templateId: 'PORTAL-WEEKLY-DIGEST-v1' } }],
    ['an inherited tag', Object.create({ rul018: true })],
    ['null options', null],
    ['a string for options', 'rul018'],
    ['null metadata', { metadata: null }],
    ['an array for metadata', { metadata: ['rul018'] }],
    ['an empty array for metadata', { metadata: [] }],
    ['an empty array for options', []],
  ])('refuses %s', async (_name, options) => {
    await expectRefused(options);
  });

  it('accepts every listed metadata key', async () => {
    const metadata = {
      replyDraftId: 'd-1',
      replyDraftAttempt: 'a-1',
      source: 'ai-reply',
      isForward: true,
      originalEmailId: 'e-1',
    };
    await expect(send({ metadata })).resolves.toMatchObject({ status: 'SENT' });
    const created = (prismaMock.emailRecord.create as any).mock.calls[0][0].data;
    expect(created.metadata).toMatchObject(metadata);
  });
});
