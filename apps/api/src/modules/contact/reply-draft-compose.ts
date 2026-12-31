/**
 * MVP-012: a reply Aurora drafted, edited in Compose and sent from there, lands on its contact's or
 * lead's timeline like one sent with Send (codex).
 *
 * Edit turns the AI draft into an ordinary email draft of the user's whose metadata names it
 * (`replyDraftId`); that draft is not marked as logged, so an unsent one is never shown as sent.
 * Compose sends with `email.sendEmail` and names the draft it sends (`draftId`). After the send
 * went out, the AI draft it came from is found and the sent email is linked by the same path as
 * Send (linkSentReply: the restriction check, then "Log to contact"). Linking never fails the send.
 */
import {
  findUnfilledInPlainText,
  findUnfilledPlaceholders,
  type EmailSendErrorCode,
} from '@intelliflow/domain';
import type { SendUserEmailInput, SendUserEmailResultDto } from '@intelliflow/validators';
import { visibleMail, type EmailRouterCtx, type EmailRuntimeDeps } from '../email/email-access';
import { buildDesignedEmail, cleanMessageHtml, loadReplyDesign } from '../email/designed-reply';
import { emailSendError } from '../email/email-send-error';
import { dispatchUserMail } from '../email/mailbox-sender';
import { linkSentToEntity } from '../email/entity-email-link';
import { isUnsentAuroraDraft, namesAurora } from '../email/aurora-draft';
import {
  draftBodyHtml,
  linkSentReply,
  loadDraft,
  replyDraftIdOf,
  type DraftRow,
} from './reply-draft.router';

/**
 * How a send with a gap still in its text is refused; null lets it go. When the draft or email it
 * came from is gone, nobody can say who wrote it: refused too, but in its own words, because the
 * person may have meant the brackets and can still send the text as a new email.
 */
type GapRefusal = Extract<EmailSendErrorCode, 'UNFILLED_PLACEHOLDERS' | 'SOURCE_NOT_FOUND'> | null;

/** The Compose draft being sent: the AI reply it came from, if any, and what a gap in it means. */
async function composeDraftSource(
  c: EmailRouterCtx,
  composeDraftId: string
): Promise<{ replyDraftId: string | null; gapRefusal: GapRefusal }> {
  const draft: { metadata: unknown } | null = await c.prismaWithTenant.emailRecord.findFirst({
    where: { id: composeDraftId, tenantId: c.tenant.tenantId, userId: c.tenant.userId },
    select: { metadata: true },
  });
  return {
    replyDraftId: replyDraftIdOf(draft?.metadata),
    gapRefusal: gapRefusalFor(draft, (d) => namesAurora(d.metadata)),
  };
}

/** Forwarding an unsent reply Aurora drafted is one more way to send it, also from the bin. */
async function forwardGapRefusal(c: EmailRouterCtx, emailId: string): Promise<GapRefusal> {
  const original = await c.prismaWithTenant.emailRecord.findFirst({
    where: { id: emailId, tenantId: c.tenant.tenantId, AND: [await visibleMail(c, [emailId])] },
    select: { status: true, userId: true, metadata: true },
  });
  return gapRefusalFor(original, isUnsentAuroraDraft);
}

/** Asked when a forward is saved as a draft: once saved, nothing else says whose words it holds. */
export async function forwardsUnsentAuroraDraft(
  c: EmailRouterCtx,
  emailId: string
): Promise<boolean> {
  return (await forwardGapRefusal(c, emailId)) === 'UNFILLED_PLACEHOLDERS';
}

function gapRefusalFor<T>(source: T | null, wroteIt: (source: T) => boolean): GapRefusal {
  if (!source) return 'SOURCE_NOT_FOUND';
  return wroteIt(source) ? 'UNFILLED_PLACEHOLDERS' : null;
}

/** True when the AI draft's person was among the recipients sent to (not skipped, refused or dropped for an objection). */
function sentTo(
  draft: DraftRow,
  message: Pick<SendUserEmailInput, 'to' | 'cc' | 'bcc'>,
  result: SendUserEmailResultDto
): boolean {
  const address = (draft.contact?.email ?? draft.lead?.email)?.trim().toLowerCase();
  if (!address) return false;
  const lower = (list: readonly string[] | undefined) =>
    (list ?? []).map((a) => a.trim().toLowerCase());
  const recipients = [...lower(message.to), ...lower(message.cc), ...lower(message.bcc)];
  const notReached = [
    ...lower(result.skipped),
    ...lower(result.rejected),
    ...lower(result.objected),
  ];
  return recipients.includes(address) && !notReached.includes(address);
}

/** A gap in the subject or in either form of the body; a mail sent as text alone is read as text. */
function hasGap(message: Pick<SendUserEmailInput, 'subject' | 'htmlBody' | 'textBody'>): boolean {
  const { subject, htmlBody, textBody } = message;
  if (!htmlBody) return findUnfilledInPlainText(subject, textBody).length > 0;
  return findUnfilledPlaceholders(subject, htmlBody, textBody).length > 0;
}

/** The message of a reply Aurora drafted, as it goes into the design. */
function replyBodyHtml(message: Pick<SendUserEmailInput, 'htmlBody' | 'textBody'>): string {
  return message.htmlBody
    ? cleanMessageHtml(message.htmlBody)
    : draftBodyHtml(message.textBody ?? '');
}

/**
 * Judged on the text being sent, never on the stored draft: a gap that was filled in is gone. An
 * Aurora reply is judged once more as cleaned for its design: what is read is what is judged.
 */
function hasGapAsSent(
  message: Pick<SendUserEmailInput, 'subject' | 'htmlBody' | 'textBody'>,
  isAuroraReply: boolean
): boolean {
  if (hasGap(message)) return true;
  return isAuroraReply && hasGap({ subject: message.subject, htmlBody: replyBodyHtml(message) });
}

/**
 * A reply Aurora drafted goes out in the same design as with Send, with the sender's signature. The
 * text part is made from the message being sent, so both parts say the same.
 */
async function inReplyDesign<T extends Pick<SendUserEmailInput, 'htmlBody' | 'textBody'>>(
  c: EmailRouterCtx,
  message: T
): Promise<T> {
  const mail = buildDesignedEmail(replyBodyHtml(message), await loadReplyDesign(c));
  return { ...message, htmlBody: mail.html, textBody: mail.text };
}

/**
 * email.sendEmail: an ordinary email is sent as written. A reply drafted by Aurora is put in its
 * design and, once sent, linked.
 */
export async function sendComposedEmail(
  c: EmailRouterCtx,
  input: SendUserEmailInput,
  deps: EmailRuntimeDeps
): Promise<SendUserEmailResultDto> {
  // PG-084: leadId/contactId say whose page Compose was opened from; they are not part of the mail.
  const { draftId, asOrdinaryEmail, forwardOfId, leadId, contactId, ...message } = input;
  // Read before the send: Compose removes its draft once the send went out. A failed read stops the
  // send: without it, nobody knows whether this is an Aurora draft that must be checked for gaps.
  const source = draftId ? await composeDraftSource(c, draftId) : null;
  const replyDraftId = source?.replyDraftId ?? null;
  if (hasGapAsSent(message, replyDraftId !== null)) {
    const gapRefusal =
      source?.gapRefusal ?? (forwardOfId ? await forwardGapRefusal(c, forwardOfId) : null);
    if (gapRefusal) throw emailSendError(gapRefusal);
  }
  // The sender was shown the design (`false`, not absent) and its draft is gone since: never sent
  // plain in silence. Choosing an ordinary email sends it.
  if (asOrdinaryEmail === false && !replyDraftId) throw emailSendError('REPLY_DRAFT_GONE');
  // After the gap check: brackets in the person's own signature are not a gap in the message.
  // The sender's choice of an ordinary email changes the look, never the gap check above.
  const outgoing = replyDraftId && !asOrdinaryEmail ? await inReplyDesign(c, message) : message;
  const result = await dispatchUserMail(c as never, outgoing, deps);
  await linkSentToEntity(c, { leadId, contactId }, message, result);
  if (result.status === 'SENT' && replyDraftId) {
    await linkComposedReply(c, replyDraftId, message, result);
  }
  return result;
}

/** Links a sent reply to its AI draft and timeline. Never fails: the mail has gone. */
async function linkComposedReply(
  c: EmailRouterCtx,
  replyDraftId: string,
  message: Pick<SendUserEmailInput, 'to' | 'cc' | 'bcc' | 'subject'>,
  result: SendUserEmailResultDto
): Promise<void> {
  try {
    const draft = await loadDraft(c, replyDraftId);
    // Only when it went to that person: Compose may have changed the recipient (codex).
    if (!sentTo(draft, message, result)) return;
    await linkSentReply(c, draft, result.id, message.subject);
  } catch (error) {
    // The mail has gone: a draft no longer in the user's scope, or any failure here, only logs.
    console.warn('[reply-draft] composed reply not linked to its timeline', {
      replyDraftId,
      emailId: result.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}
