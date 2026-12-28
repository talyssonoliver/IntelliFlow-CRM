/**
 * Public booking emails (PG-203, owner ruling Q6, runner requirement R4, ADR-083).
 *
 * Two fixed templates: a confirmation to the booker and a notification to the
 * host's stored email. Every interpolated value is HTML-escaped; subjects carry
 * only the admin-authored event name with line breaks stripped (no header
 * injection). The booker's address is unverified, so the booker mail carries no
 * visitor-typed text at all (not the name, not the answers: anyone could aim it at
 * any inbox) and has no ICS attachment, and the host mail says the address is
 * unverified. A failed send is logged without PII and never undoes a
 * booking.
 */
import type { EventLocationType } from '@intelliflow/domain';
import type { PublicBookAnswers } from '@intelliflow/validators';
import { escapeHtml, stripLineBreaks } from '../../security/html-escape';

export interface BookingEmailDetails {
  firmName: string;
  eventName: string;
  startsAt: Date;
  endsAt: Date;
  timezone: string;
  locationType: EventLocationType;
  locationDetails: string | null;
  bookerName: string;
  bookerEmail: string;
  answers: PublicBookAnswers;
  hostEmail: string;
  matchedExistingRecord: boolean;
  /** Linked to a lead an earlier public booking created with the same unverified email. */
  linkedEarlierBookingLead?: boolean;
  /** The new booker's lead could not be created after the booking (owner Q20). */
  leadNotCreated?: boolean;
  /** The firm's public data request page (PG-203 DSAR), shown to the booker. */
  dataRequestUrl?: string;
}

interface EmailMessage {
  to: string[];
  cc?: string[];
  subject: string;
  htmlBody?: string;
  textBody?: string;
  replyTo?: string;
}

interface EmailSender {
  sendEmail(options: EmailMessage): Promise<{ isFailure: boolean; error?: unknown }>;
}

export function formatBookingTime(
  d: Pick<BookingEmailDetails, 'startsAt' | 'endsAt' | 'timezone'>
): string {
  const day = new Intl.DateTimeFormat('en-GB', {
    timeZone: d.timezone,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(d.startsAt);
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: d.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return `${day.replace(',', '')}, ${time.format(d.startsAt)}–${time.format(d.endsAt)} (${d.timezone})`;
}

function isHttpsLink(value: string): boolean {
  if (!value.startsWith('https://')) return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function locationText(d: BookingEmailDetails): string {
  switch (d.locationType) {
    case 'VIDEO':
      return d.locationDetails
        ? `Video call: ${d.locationDetails}`
        : 'Video call (the link will follow)';
    case 'IN_PERSON':
      return `In person: ${d.locationDetails ?? ''}`.trim();
    case 'PHONE':
      return d.locationDetails
        ? `Phone call: ${d.locationDetails}`
        : 'Phone call (we will call you)';
    default:
      return d.locationDetails ?? 'Details will follow';
  }
}

function locationHtml(d: BookingEmailDetails): string {
  if (d.locationType === 'VIDEO' && d.locationDetails && isHttpsLink(d.locationDetails)) {
    const link = escapeHtml(d.locationDetails);
    return `Video call: <a href="${link}">${link}</a>`;
  }
  return escapeHtml(locationText(d));
}

function paragraphs(lines: string[]): string {
  return lines.map((line) => `<p>${line}</p>`).join('\n');
}

export function buildBookerConfirmation(d: BookingEmailDetails): EmailMessage {
  const when = formatBookingTime(d);
  const eventName = stripLineBreaks(d.eventName);
  return {
    to: [d.bookerEmail],
    replyTo: d.hostEmail,
    subject: `Booking confirmed: ${eventName}`,
    textBody: [
      'Hello,',
      '',
      `Your ${eventName} with ${d.firmName} is booked.`,
      `When: ${when}`,
      `Where: ${locationText(d)}`,
      '',
      `To change or cancel this booking, contact ${d.firmName} by replying to this email.`,
      ...(d.dataRequestUrl
        ? ['', `To ask ${d.firmName} about your personal data: ${d.dataRequestUrl}`]
        : []),
    ].join('\n'),
    htmlBody: paragraphs([
      'Hello,',
      `Your ${escapeHtml(eventName)} with ${escapeHtml(d.firmName)} is booked.`,
      `<strong>When:</strong> ${escapeHtml(when)}`,
      `<strong>Where:</strong> ${locationHtml(d)}`,
      `To change or cancel this booking, contact ${escapeHtml(d.firmName)} by replying to this email.`,
      ...(d.dataRequestUrl
        ? [
            `<a href="${escapeHtml(d.dataRequestUrl)}">Ask ${escapeHtml(d.firmName)} about your personal data</a>`,
          ]
        : []),
    ]),
  };
}

const ANSWER_LABELS: Array<[keyof PublicBookAnswers, string]> = [
  ['phone', 'Phone'],
  ['company', 'Company'],
  ['notes', 'Notes'],
];

export function buildHostNotification(d: BookingEmailDetails): EmailMessage {
  const when = formatBookingTime(d);
  const eventName = stripLineBreaks(d.eventName);
  const answers = ANSWER_LABELS.filter(([key]) => d.answers[key]).map(
    ([key, label]) => [label, String(d.answers[key])] as const
  );
  const unverified = 'This email address has not been verified.';
  const matched =
    'This email matches an existing record in your CRM, so it was not linked automatically. Review and link it in the CRM.';
  const linkedEarlier =
    'This booking was linked to the lead an earlier public booking created with the same email. The email is unverified, so check the details belong to the same person.';
  const notCreated =
    'A lead could not be created for this booker automatically. Add them in the CRM if you want to follow up.';
  const notices = [
    ...(d.matchedExistingRecord ? [matched] : []),
    ...(d.linkedEarlierBookingLead ? [linkedEarlier] : []),
    ...(d.leadNotCreated ? [notCreated] : []),
  ];
  return {
    to: [d.hostEmail],
    subject: `New booking: ${eventName}`,
    textBody: [
      `New booking from your public booking page.`,
      '',
      `Event: ${eventName}`,
      `When: ${when}`,
      `Name: ${stripLineBreaks(d.bookerName)}`,
      `Email: ${d.bookerEmail} (${unverified})`,
      ...answers.map(([label, value]) => plainAnswerLine(label, value)),
      ...notices.flatMap((notice) => ['', notice]),
    ].join('\n'),
    htmlBody: paragraphs([
      'New booking from your public booking page.',
      `<strong>Event:</strong> ${escapeHtml(eventName)}`,
      `<strong>When:</strong> ${escapeHtml(when)}`,
      `<strong>Name:</strong> ${escapeHtml(d.bookerName)}`,
      `<strong>Email:</strong> ${escapeHtml(d.bookerEmail)} (${unverified})`,
      ...answers.map(([label, value]) => `<strong>${label}:</strong> ${escapeHtml(value)}`),
      ...notices.map((notice) => escapeHtml(notice)),
    ]),
  };
}

/**
 * A visitor's answer in the plain-text host email. Single-line answers lose line breaks, and
 * multi-line notes are quoted line by line, so typed text can never pass for a field of the
 * notification itself (e.g. a fake "Email: ... (verified)" line).
 */
function plainAnswerLine(label: string, value: string): string {
  if (label !== 'Notes') return `${label}: ${stripLineBreaks(value)}`;
  // Every line terminator a mail client may honour starts a new quoted line.
  const quoted = value
    .split(/\r\n|[\n\r\u0085\u2028\u2029]/)
    .map((line) => `> ${line}`)
    .join('\n');
  return `${label}:\n${quoted}`;
}

export interface BookingCancellationDetails {
  /** The business's name; null when it cannot be read, and the text then says "the business". */
  firmName: string | null;
  /** The event type's name; null when the booking has none, and the text says "booking". */
  eventName: string | null;
  startsAt: Date;
  endsAt: Date;
  timezone: string;
  bookerEmail: string;
  hostEmail: string | null;
}

/**
 * The cancellation a public booker gets when the business cancels. Fixed text like the
 * confirmation: no visitor-typed text and no cancellation reason (typed by staff for staff).
 */
export function buildBookerCancellation(d: BookingCancellationDetails): EmailMessage {
  const when = formatBookingTime(d);
  const eventName = d.eventName ? stripLineBreaks(d.eventName) : null;
  const what = eventName ?? 'booking';
  const firm = d.firmName ?? 'the business';
  const headline = d.firmName
    ? `${d.firmName} has cancelled your ${what}.`
    : `Your ${what} has been cancelled by the business.`;
  const contact = d.hostEmail
    ? `To book another time, contact ${firm} by replying to this email.`
    : `To book another time, contact ${firm}.`;
  return {
    to: [d.bookerEmail],
    ...(d.hostEmail ? { replyTo: d.hostEmail } : {}),
    subject: eventName ? `Booking cancelled: ${eventName}` : 'Your booking was cancelled',
    textBody: ['Hello,', '', headline, `It was booked for: ${when}`, '', contact].join('\n'),
    htmlBody: paragraphs([
      'Hello,',
      escapeHtml(headline),
      `<strong>It was booked for:</strong> ${escapeHtml(when)}`,
      escapeHtml(contact),
    ]),
  };
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  return typeof message === 'string' ? message : '';
}

export type SendFailureReason =
  | 'no-recipient'
  | 'invalid-sender-address'
  | 'invalid-recipient-address'
  | 'invalid-reply-to-address'
  | 'invalid-message'
  | 'provider-refused'
  | 'rate-limited'
  | 'timeout'
  | 'network'
  | 'unknown';

/**
 * Why a send failed, as a fixed category (plus the provider's HTTP status when there is one).
 * Read from the error text, which is never logged itself: it can hold addresses or a provider
 * response body.
 */
export function sendFailureReason(error: unknown): { reason: SendFailureReason; status?: number } {
  const raw = errorText(error);
  const text = raw.replace(/\s+/g, '');
  if (text.includes('Recipientslistisempty')) return { reason: 'no-recipient' };
  if (text.includes('"path":["from"')) return { reason: 'invalid-sender-address' };
  if (text.includes('"path":["recipients"')) return { reason: 'invalid-recipient-address' };
  if (text.includes('"path":["replyTo"')) return { reason: 'invalid-reply-to-address' };
  if (text.includes('"path":[')) return { reason: 'invalid-message' };
  const status = /provider error (\d{3})/.exec(raw);
  if (status) return { reason: 'provider-refused', status: Number(status[1]) };
  if (/rate limit/i.test(raw)) return { reason: 'rate-limited' };
  if (/abort|timed? ?out/i.test(raw)) return { reason: 'timeout' };
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|network/i.test(raw)) {
    return { reason: 'network' };
  }
  return { reason: 'unknown' };
}

async function sendOne(sender: EmailSender, message: EmailMessage, kind: string): Promise<boolean> {
  let failure: unknown;
  try {
    const result = await sender.sendEmail(message);
    if (!result.isFailure) return true;
    failure = result.error;
  } catch (error) {
    failure = error;
  }
  console.warn('[public-booking] Booking email was not sent', {
    kind,
    ...sendFailureReason(failure),
  });
  return false;
}

export async function sendBookingEmails(
  sender: EmailSender,
  d: BookingEmailDetails
): Promise<void> {
  await sendOne(sender, buildBookerConfirmation(d), 'booker-confirmation');
  await sendOne(sender, buildHostNotification(d), 'host-notification');
}

/** Sends the cancellation to a public booker; true when the provider accepted it. */
export async function sendBookerCancellation(
  sender: EmailSender,
  d: BookingCancellationDetails
): Promise<boolean> {
  return sendOne(sender, buildBookerCancellation(d), 'booker-cancellation');
}
