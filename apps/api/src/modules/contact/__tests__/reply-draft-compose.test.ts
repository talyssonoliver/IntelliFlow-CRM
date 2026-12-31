/**
 * MVP-012: a reply drafted by Aurora, edited in Compose and sent from there, lands on the lead's
 * Emails tab like one sent with Send (codex). The send itself is unchanged.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';

const dispatch = vi.hoisted(() => vi.fn());
vi.mock('../../email/mailbox-sender', () => ({ dispatchUserMail: dispatch }));

import { sendComposedEmail } from '../reply-draft-compose';
import { replyDraftRouter } from '../reply-draft.router';

const LEAD = TEST_UUIDS.lead1;
const message = {
  to: ['robert@handyman.example.invalid'],
  // The user changed the subject in Compose (the AI draft said 'Re: Fence repair quote').
  subject: 'Fence quote: Thursday 10am',
  htmlBody: '<p>Thursday works, edited.</p>',
};
const SIGNATURE = '<p>Sam [he], Fences Ltd</p>';
const restrictions = { status: vi.fn(async () => ({ restricted: false })) };
const deps = { transports: {} as never, storage: {} as never };
const ctx = () => {
  const base = createTestContext() as any;
  return {
    ...base,
    adapters: { ...base.adapters, processingRestrictionRepository: restrictions },
  } as never;
};

beforeEach(() => {
  vi.clearAllMocks();
  (prismaMock.tenant.findUnique as any).mockResolvedValue({ name: 'Fences Ltd' });
  (prismaMock.emailSignature.findMany as any).mockResolvedValue([
    { id: 's-me', scope: 'USER', html: SIGNATURE, isDefault: true },
  ]);
  dispatch.mockResolvedValue({ id: 'email-7', status: 'SENT', skipped: [] });
  // The Compose draft came from an AI draft (Edit).
  (prismaMock.emailRecord.findFirst as any).mockImplementation(async ({ where }: any) => {
    if (where.id === 'compose-1') return { metadata: { isDraft: true, replyDraftId: 'draft-l1' } };
    if (where.id === 'compose-other') return { metadata: { isDraft: true } };
    // The sent email, as linking re-reads it under its row lock.
    if (where.id?.startsWith('email-')) return { contactId: null, metadata: {} };
    return null;
  });
  (prismaMock.contactReplyDraft.findFirst as any).mockResolvedValue({
    id: 'draft-l1',
    tenantId: TEST_UUIDS.tenant,
    contactId: null,
    leadId: LEAD,
    status: 'EDITED',
    draftSubject: 'Re: Fence repair quote',
    draftBody: 'Thursday works.',
    contact: null,
    lead: { email: 'robert@handyman.example.invalid' },
  });
  (prismaMock.lead.findFirst as any).mockResolvedValue({ id: LEAD });
  (prismaMock.$transaction as any).mockImplementation(async (fn: any) => fn(prismaMock));
  (prismaMock.leadActivity.create as any).mockResolvedValue({ id: 'act-1' });
});

describe('sendComposedEmail (MVP-012)', () => {
  it('refuses an edited Aurora reply that still has a gap, never an ordinary email (owner 25/12)', async () => {
    const gap = { ...message, htmlBody: '<p>Our number is [COMPANY NUMBER].</p>' };
    await expect(sendComposedEmail(ctx(), { ...gap, draftId: 'compose-1' }, deps)).rejects.toThrow(
      'UNFILLED_PLACEHOLDERS'
    );
    expect(dispatch).not.toHaveBeenCalled();
    await sendComposedEmail(ctx(), gap, deps);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('finds a gap between angle brackets in a mail sent as text alone', async () => {
    const text = { to: message.to, subject: 'Hi', textBody: 'Write to <info@[YOUR DOMAIN]>.' };
    await expect(
      sendComposedEmail(ctx(), { ...text, draftId: 'compose-1' } as never, deps)
    ).rejects.toThrow('UNFILLED_PLACEHOLDERS');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('looks a forwarded email up only among the mail its sender may read', async () => {
    (prismaMock.emailRecord.findFirst as any).mockResolvedValue(null);
    const gap = { ...message, htmlBody: '<p>[COMPANY NUMBER]</p>' };
    await expect(sendComposedEmail(ctx(), { ...gap, forwardOfId: 'e-1' }, deps)).rejects.toThrow(
      'SOURCE_NOT_FOUND'
    );
    const { where } = (prismaMock.emailRecord.findFirst as any).mock.calls[0][0];
    expect(where).toMatchObject({ id: 'e-1', tenantId: TEST_UUIDS.tenant });
    expect(JSON.stringify(where.AND)).toContain(TEST_UUIDS.user1);
  });

  it('checks the forwarded email too when the forward was saved as the person\u2019s own draft', async () => {
    (prismaMock.emailRecord.findFirst as any).mockImplementation(async ({ where }: any) =>
      where.id === 'd-1'
        ? { metadata: { isDraft: true } }
        : { status: 'PENDING', userId: 'u', metadata: { replyDraftId: 'draft-l1' } }
    );
    const gap = { ...message, htmlBody: '<p>Our number is [COMPANY NUMBER].</p>' };
    await expect(
      sendComposedEmail(ctx(), { ...gap, draftId: 'd-1', forwardOfId: 'e-1' }, deps)
    ).rejects.toThrow('UNFILLED_PLACEHOLDERS');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['a draft that is gone', { draftId: 'removed-1' }, null, 'SOURCE_NOT_FOUND'],
    [
      'an email an agent drafted',
      { draftId: 'd-1' },
      { metadata: { aiDrafted: true } },
      'UNFILLED_PLACEHOLDERS',
    ],
    ['the user\u2019s own draft', { draftId: 'd-1' }, { metadata: { isDraft: true } }, null],
    [
      'a forward of an Aurora reply in the bin',
      { forwardOfId: 'e-1' },
      { status: 'PENDING', userId: 'u', metadata: { isTrashed: true, replyDraftId: 'draft-l1' } },
      'UNFILLED_PLACEHOLDERS',
    ],
    [
      'a forward of an email that cannot be found',
      { forwardOfId: 'e-1' },
      null,
      'SOURCE_NOT_FOUND',
    ],
    [
      'a forward of the enquiry itself, stamped with the reply drafted to it',
      { forwardOfId: 'e-1' },
      { status: 'DELIVERED', userId: null, metadata: { replyDraftId: 'draft-l1' } },
      null,
    ],
    [
      'a forward of a reply already sent',
      { forwardOfId: 'e-1' },
      { status: 'SENT', userId: 'u', metadata: { replyDraftId: 'draft-l1' } },
      null,
    ],
  ])('with a gap still in the text: %s', async (_case, ref, record, refusal) => {
    (prismaMock.emailRecord.findFirst as any).mockImplementation(async ({ where }: any) => {
      expect(where.tenantId).toBe(TEST_UUIDS.tenant);
      return record;
    });
    const gap = { ...message, htmlBody: '<p>Our number is [COMPANY NUMBER].</p>' };
    const sending = sendComposedEmail(ctx(), { ...gap, ...ref }, deps);
    if (refusal) {
      await expect(sending).rejects.toThrow(refusal);
      expect(dispatch).not.toHaveBeenCalled();
      return;
    }
    await sending;
    // The reference is ours: it is not part of the mail.
    expect(dispatch.mock.calls[0]![1]).toEqual(gap);
  });

  it('judges the text being sent, not the stored draft: a filled gap goes out, a new one does not (owner 25/12)', async () => {
    const stored = (body: string) =>
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue({
        body,
        contactId: null,
        metadata: { isDraft: true, replyDraftId: 'draft-l1', textBody: body },
      });
    stored('Our number is [COMPANY NUMBER].');
    const filled = { ...message, htmlBody: '<p>Our number is 020 7946 0000.</p>' };
    await sendComposedEmail(ctx(), { ...filled, draftId: 'compose-1' }, deps);
    expect(dispatch.mock.calls[0]![1].htmlBody).toContain(filled.htmlBody);

    dispatch.mockClear();
    stored('Our number is 020 7946 0000.');
    const gap = { ...message, htmlBody: '<p>Our number is [COMPANY NUMBER].</p>' };
    await expect(sendComposedEmail(ctx(), { ...gap, draftId: 'compose-1' }, deps)).rejects.toThrow(
      'UNFILLED_PLACEHOLDERS'
    );
    expect(dispatch).not.toHaveBeenCalled();
  });

  it.each([
    ['draft', { draftId: 'removed-1' }],
    ['forwarded email', { forwardOfId: 'removed-1' }],
  ])(
    'a %s that is gone traps nobody: filled in, or as a new email, it goes out',
    async (_w, ref) => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(null);
      await sendComposedEmail(ctx(), { ...message, ...ref }, deps);
      const brackets = { ...message, htmlBody: '<p>Bring the [blue] folder.</p>' };
      await sendComposedEmail(ctx(), brackets, deps);
      expect(dispatch.mock.calls.map((call) => call[1])).toEqual([message, brackets]);
    }
  );

  it.each([
    ['is gone', null],
    ['no longer says Aurora wrote it', { metadata: { isDraft: true } }],
  ])(
    'never sends plain in silence what its sender was shown designed: the draft %s',
    async (_w, record) => {
      (prismaMock.emailRecord.findFirst as any).mockResolvedValue(record);
      const sending = { ...message, draftId: 'removed-1' };
      await expect(
        sendComposedEmail(ctx(), { ...sending, asOrdinaryEmail: false }, deps)
      ).rejects.toThrow('REPLY_DRAFT_GONE');
      expect(dispatch).not.toHaveBeenCalled();
      await sendComposedEmail(ctx(), { ...sending, asOrdinaryEmail: true }, deps);
      expect(dispatch.mock.calls[0]![1]).toEqual(message);
    }
  );

  it('sends nothing when it cannot tell whether the draft is Aurora’s', async () => {
    (prismaMock.emailRecord.findFirst as any).mockRejectedValue(new Error('database unavailable'));
    await expect(
      sendComposedEmail(ctx(), { ...message, draftId: 'compose-1' }, deps)
    ).rejects.toThrow('database unavailable');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('sends an ordinary draft as written, without the draft id or anything added', async () => {
    await sendComposedEmail(ctx(), { ...message, draftId: 'compose-other' }, deps);
    expect(dispatch.mock.calls[0]![1]).toEqual(message);
    expect(prismaMock.emailSignature.findMany).not.toHaveBeenCalled();
  });

  it('sends an Aurora reply in its design, as previewed, signed once however often it is reopened', async () => {
    const draft = { ...message, draftId: 'compose-1' };
    const preview = () =>
      replyDraftRouter
        .createCaller(ctx())
        .previewComposed({ emailDraftId: 'compose-1', htmlBody: message.htmlBody });
    const { html, signed } = await preview();
    expect(signed).toBe(true);
    // The saved draft holds only the message, so a second look builds the same mail.
    expect(await preview()).toEqual({ html, signed, missing: false });
    await sendComposedEmail(ctx(), draft, deps);

    const sent = dispatch.mock.calls[0]![1];
    expect(sent.htmlBody).toBe(html);
    expect(sent.htmlBody).toContain(message.htmlBody);
    expect(sent.htmlBody.split(SIGNATURE)).toHaveLength(2);
    expect(sent.textBody).toBe('Thursday works, edited.\n\nSam [he], Fences Ltd');
    expect(sent).toMatchObject({ to: message.to, subject: message.subject });
    expect(sent).not.toHaveProperty('draftId');
  });

  it('designs an Aurora reply sent as text alone, and previews nothing for an ordinary draft', async () => {
    const text = { to: message.to, subject: 'Hi', textBody: 'One.\n\nTwo <b>.' };
    await sendComposedEmail(ctx(), { ...text, draftId: 'compose-1' } as never, deps);
    expect(dispatch.mock.calls[0]![1].htmlBody).toContain('<p>One.</p><p>Two &lt;b&gt;.</p>');
    await expect(
      replyDraftRouter
        .createCaller(ctx())
        .previewComposed({ emailDraftId: 'compose-other', htmlBody: '<p>x</p>' })
    ).resolves.toEqual({ html: null, signed: false, missing: false });
  });

  it('previews only the caller\u2019s own draft, with the caller\u2019s own signature or the workspace\u2019s', async () => {
    (prismaMock.emailSignature.findMany as any).mockResolvedValue([]);
    const { html, signed } = await replyDraftRouter
      .createCaller(ctx())
      .previewComposed({ emailDraftId: 'compose-1', htmlBody: '<p>x</p>' });
    expect(signed).toBe(false);
    expect(html).not.toContain(SIGNATURE);
    const mine = { tenantId: TEST_UUIDS.tenant, userId: TEST_UUIDS.user1 };
    expect((prismaMock.emailRecord.findFirst as any).mock.calls[0][0].where).toEqual({
      id: 'compose-1',
      ...mine,
    });
    expect((prismaMock.emailSignature.findMany as any).mock.calls[0][0].where).toEqual({
      tenantId: TEST_UUIDS.tenant,
      isDefault: true,
      OR: [{ scope: 'USER', userId: TEST_UUIDS.user1 }, { scope: 'ORG' }],
    });
  });

  it('says when the draft to preview is no longer there', async () => {
    (prismaMock.emailRecord.findFirst as any).mockResolvedValue(null);
    await expect(
      replyDraftRouter
        .createCaller(ctx())
        .previewComposed({ emailDraftId: 'compose-gone', htmlBody: '<p>x</p>' })
    ).resolves.toEqual({ html: null, signed: false, missing: true });
  });

  it('finds a gap that only shows once the message is cleaned', async () => {
    const hidden = { ...message, htmlBody: '<p>[COMPANY <style>]</style>NUMBER]</p>' };
    await expect(
      sendComposedEmail(ctx(), { ...hidden, draftId: 'compose-1' }, deps)
    ).rejects.toThrow('UNFILLED_PLACEHOLDERS');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('keeps the design when the whole text was replaced: the mark is on the draft, not its words', async () => {
    const other = { ...message, subject: 'Lunch?', htmlBody: '<p>Are you free on Friday?</p>' };
    await sendComposedEmail(ctx(), { ...other, draftId: 'compose-1' }, deps);
    const sent = dispatch.mock.calls[0]![1];
    expect(sent.htmlBody).toContain('Fences Ltd');
    expect(sent.htmlBody).toContain(other.htmlBody);
    expect(sent.htmlBody).not.toContain('Thursday');
  });

  it('sends an Aurora reply as an ordinary email when its sender chose so, and still checks its gaps', async () => {
    const plain = { ...message, draftId: 'compose-1', asOrdinaryEmail: true };
    await sendComposedEmail(ctx(), plain, deps);
    // As written, nothing added; the choice itself is not part of the mail.
    expect(dispatch.mock.calls[0]![1]).toEqual(message);
    // Still a reply to that lead: it is put on their timeline.
    expect(prismaMock.leadActivity.create).toHaveBeenCalledTimes(1);

    dispatch.mockClear();
    await expect(
      sendComposedEmail(ctx(), { ...plain, htmlBody: '<p>From [COMPANY NUMBER]</p>' }, deps)
    ).rejects.toThrow('UNFILLED_PLACEHOLDERS');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('puts an edited reply drafted by Aurora on the lead’s Emails tab once sent', async () => {
    await expect(
      sendComposedEmail(ctx(), { ...message, draftId: 'compose-1' }, deps)
    ).resolves.toMatchObject({ id: 'email-7', status: 'SENT' });
    // Only the user's own Compose draft is read.
    expect((prismaMock.emailRecord.findFirst as any).mock.calls[0][0].where).toEqual({
      id: 'compose-1',
      tenantId: TEST_UUIDS.tenant,
      userId: TEST_UUIDS.user1,
    });
    expect((prismaMock.leadActivity.create as any).mock.calls[0][0].data).toMatchObject({
      type: 'EMAIL',
      // The timeline shows the subject actually sent, not the AI draft's (codex).
      title: 'Fence quote: Thursday 10am',
      leadId: LEAD,
      metadata: { emailRecordId: 'email-7', source: 'ai-reply' },
    });
  });

  it('links a mail composed from a lead page to that lead (PG-084), without passing the link on', async () => {
    (prismaMock.lead.findFirst as any).mockResolvedValue({
      id: LEAD,
      email: 'robert@handyman.example.invalid',
    });
    await sendComposedEmail(ctx(), { ...message, leadId: LEAD }, deps);
    expect(dispatch.mock.calls[0]![1]).toEqual(message);
    expect((prismaMock.leadActivity.create as any).mock.calls[0][0].data).toMatchObject({
      leadId: LEAD,
      metadata: { emailRecordId: 'email-7', source: 'compose' },
    });
  });

  it('links nothing when Compose sent it to someone else instead (codex)', async () => {
    await sendComposedEmail(
      ctx(),
      { ...message, to: ['someone.else@other.example.invalid'], draftId: 'compose-1' },
      deps
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('links nothing when the lead was skipped by the send (suppressed or refused)', async () => {
    dispatch.mockResolvedValueOnce({
      id: 'email-9',
      status: 'SENT',
      skipped: ['robert@handyman.example.invalid'],
    });
    await sendComposedEmail(
      ctx(),
      { ...message, to: [...message.to, 'cc@other.example.invalid'], draftId: 'compose-1' },
      deps
    );
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('links nothing when the lead objected to marketing and the mail went only to the other recipient', async () => {
    dispatch.mockResolvedValueOnce({
      id: 'email-10',
      status: 'SENT',
      skipped: [],
      rejected: [],
      objected: ['Robert@handyman.example.invalid'],
    });
    await sendComposedEmail(
      ctx(),
      { ...message, to: [...message.to, 'cc@other.example.invalid'], draftId: 'compose-1' },
      deps
    );
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('links nothing for an ordinary email, or a send that did not go out', async () => {
    await sendComposedEmail(ctx(), message, deps);
    await sendComposedEmail(ctx(), { ...message, draftId: 'compose-other' }, deps);
    dispatch.mockResolvedValueOnce({ id: 'email-8', status: 'FAILED', skipped: [] });
    await sendComposedEmail(ctx(), { ...message, draftId: 'compose-1' }, deps);
    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('never fails a sent email when linking it fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (prismaMock.contactReplyDraft.findFirst as any).mockResolvedValue(null);
    await expect(
      sendComposedEmail(ctx(), { ...message, draftId: 'compose-1' }, deps)
    ).resolves.toMatchObject({ status: 'SENT' });
    expect(warn).toHaveBeenCalledWith(
      '[reply-draft] composed reply not linked to its timeline',
      expect.anything()
    );
    warn.mockRestore();
  });
});
