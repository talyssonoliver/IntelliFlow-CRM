/**
 * Coded send refusals → what compose shows (PG-207, AC-EM-018).
 *
 * The API puts `data.emailSendError = { code, mailboxErrorCode, skipped }` on
 * a refused send (see apps/api/src/modules/email/email-send-error.ts). Both
 * EmailCompose and InlineCompose read it through here, so "connect your
 * mailbox" reads the same everywhere. The server's message is never shown:
 * a transport failure may carry provider text.
 */
import {
  EMAIL_SEND_ERROR_CODES,
  MAILBOX_ERROR_CODES,
  type EmailSendErrorCode,
  type EmailSendPurpose,
  type MailboxErrorCode,
} from '@intelliflow/domain';

export const EMAIL_SETTINGS_HREF = '/email/email-settings';

export interface EmailSendErrorView {
  code: EmailSendErrorCode | null;
  title: string;
  message: string;
  action: { label: string; href: string } | null;
}

const SETTINGS_ACTION = { label: 'Open Email Settings', href: EMAIL_SETTINGS_HREF };

const FAILURE_REASONS: Record<MailboxErrorCode, string> = {
  AUTH_FAILED:
    'Your mailbox refused the sign-in. Check the password or reconnect in Email Settings.',
  CONNECT_FAILED: 'Your mail server could not be reached. Please try again shortly.',
  TLS_FAILED: 'A secure connection to your mail server could not be made.',
  TIMEOUT: 'Your mail server did not respond in time. Please try again.',
  REJECTED: 'Your mail server refused this message.',
  RATE_LIMITED:
    'You have reached the hourly sending limit for your mailbox. Please try again later.',
  TOKEN_REVOKED: 'Access to your mailbox was revoked. Reconnect it in Email Settings.',
  ATTACHMENT_UNAVAILABLE: 'An attachment could not be read. Remove it, attach it again and resend.',
};

const GENERIC: EmailSendErrorView = {
  code: null,
  title: 'Email not sent',
  message: 'Something went wrong while sending. Please try again.',
  action: null,
};

interface SendErrorData {
  code: EmailSendErrorCode;
  mailboxErrorCode: MailboxErrorCode | null;
  skipped: string[];
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (values as readonly string[]).includes(value);
}

function readSendError(error: unknown): SendErrorData | null {
  const raw = (error as { data?: { emailSendError?: unknown } } | null | undefined)?.data
    ?.emailSendError as Partial<SendErrorData> | null | undefined;
  if (!raw || typeof raw !== 'object' || !isOneOf(EMAIL_SEND_ERROR_CODES, raw.code)) return null;
  return {
    code: raw.code,
    mailboxErrorCode: isOneOf(MAILBOX_ERROR_CODES, raw.mailboxErrorCode)
      ? raw.mailboxErrorCode
      : null,
    skipped: Array.isArray(raw.skipped) ? raw.skipped.filter((s) => typeof s === 'string') : [],
  };
}

/** Not sent: the reply still has these gaps to fill (owner 25/12). */
export function gapsError(gaps: readonly string[] = []): EmailSendErrorView {
  return {
    code: 'UNFILLED_PLACEHOLDERS',
    title: 'Not sent: the reply has gaps to fill',
    message: `Replace ${gaps.length > 0 ? gaps.join(', ') : 'each text in [square brackets]'} with the real detail, then send again. If the brackets are meant to stay, copy your text into a new email and send it from there.`,
    action: null,
  };
}

/** The message, title and follow-up link for a failed send. */
export function getEmailSendError(error: unknown): EmailSendErrorView {
  const data = readSendError(error);
  if (!data) return GENERIC;
  switch (data.code) {
    case 'NO_MAILBOX':
      return {
        code: data.code,
        title: 'Connect your mailbox to send',
        message:
          'Email is sent from your own mailbox. Connect it in Email Settings, then send again.',
        action: SETTINGS_ACTION,
      };
    case 'MAILBOX_ERROR':
      return {
        code: data.code,
        title: 'Reconnect your mailbox',
        message: 'Your mailbox stopped working. Reconnect it in Email Settings, then send again.',
        action: SETTINGS_ACTION,
      };
    case 'ALL_SUPPRESSED':
      return {
        code: data.code,
        title: 'Email not sent',
        message: `Every recipient is on the suppression list, so nothing was sent: ${data.skipped.join(', ')}.`,
        action: null,
      };
    case 'ALL_OBJECTED':
      return {
        code: data.code,
        title: 'Email not sent',
        message: `This is a marketing email, and every recipient objected to marketing or is on the suppression list, so nothing was sent: ${data.skipped.join(', ')}.`,
        action: null,
      };
    case 'PURPOSE_REQUIRED':
      // IFC-315: nothing was sent. SendErrorAlert offers the two purposes with this code.
      return {
        code: data.code,
        title: 'Is this email about their matter?',
        message: `Not sent. These recipients objected to marketing email: ${data.skipped.join(', ')}. Send it to them only if it is about their matter, such as a reply or a notice. If it is marketing, send it as marketing and they are left out.`,
        action: null,
      };
    case 'UNFILLED_PLACEHOLDERS':
      return gapsError();
    case 'SOURCE_NOT_FOUND':
      return {
        code: data.code,
        title: 'Not sent: the original draft or email is gone',
        message:
          'Your text is still here. Because the original is gone, we can’t tell whether Aurora wrote it, and it has text in [square brackets]. Replace that text and send again. If you meant the brackets, copy your text into a new email and send it from there.',
        action: null,
      };
    case 'REPLY_DRAFT_GONE':
      return {
        code: data.code,
        title: 'Not sent: the draft was removed',
        message:
          'Your text is still here. The draft Aurora wrote was removed, so its design and signature can’t be added. Choose “Send as ordinary email”, then send again.',
        action: null,
      };
    case 'SEND_FAILED': {
      const reason = data.mailboxErrorCode ? FAILURE_REASONS[data.mailboxErrorCode] : null;
      const needsSettings =
        data.mailboxErrorCode === 'AUTH_FAILED' || data.mailboxErrorCode === 'TOKEN_REVOKED';
      return {
        code: data.code,
        title: 'Email not sent',
        message: reason ?? GENERIC.message,
        action: needsSettings ? SETTINGS_ACTION : null,
      };
    }
  }
}

/** IFC-315: the `purpose` field of a send, left out when the sender named none. */
export function purposeField(purpose: EmailSendPurpose | undefined): {
  purpose?: EmailSendPurpose;
} {
  return purpose ? { purpose } : {};
}

/** What a coded mailbox failure means, for send errors and connection tests alike. */
export function mailboxErrorMessage(code: MailboxErrorCode): string {
  return FAILURE_REASONS[code];
}

/**
 * The notice after a send: suppressed recipients that were skipped and any the
 * mail server refused (the rest were sent). Null when everyone was sent it.
 */
export function partialSendNotice(
  result:
    | {
        skipped?: readonly string[];
        rejected?: readonly string[];
        objected?: readonly string[];
      }
    | null
    | undefined
): string | null {
  const parts = [
    skippedRecipientsNotice(result?.skipped),
    objectedRecipientsNotice(result?.objected, (result?.skipped?.length ?? 0) > 0),
    refusedRecipientsNotice(result?.rejected),
  ];
  const notice = parts.filter(Boolean).join(' ');
  return notice || null;
}

/** IFC-315: marketing recipients left out because they objected to direct marketing. */
function objectedRecipientsNotice(
  objected: readonly string[] | undefined,
  afterSkipped: boolean
): string | null {
  if (!objected || objected.length === 0) return null;
  const who = objected.length === 1 ? '1 recipient was' : `${objected.length} recipients were`;
  const lead = afterSkipped ? '' : 'Sent. ';
  return `${lead}${who} left out because they objected to marketing email: ${objected.join(', ')}.`;
}

function refusedRecipientsNotice(rejected: readonly string[] | undefined): string | null {
  if (!rejected || rejected.length === 0) return null;
  const who = rejected.length === 1 ? '1 recipient' : `${rejected.length} recipients`;
  return `Your mail server refused ${who}, so they did not get it: ${rejected.join(', ')}.`;
}

/** The notice after a send that skipped suppressed recipients, or null. */
export function skippedRecipientsNotice(skipped: readonly string[] | undefined): string | null {
  if (!skipped || skipped.length === 0) return null;
  const count = skipped.length;
  const who = count === 1 ? '1 recipient was' : `${count} recipients were`;
  return `Sent. ${who} skipped because they are on the suppression list: ${skipped.join(', ')}.`;
}
