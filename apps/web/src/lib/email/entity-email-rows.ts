/**
 * PG-084: what a lead's or a contact's email list shows, built from the CRM's own email records
 * (`email.listEmails`), not from the activity timeline. Which way a mail went comes from the API
 * (the rule "Log to contact" uses: who sent it, never whether the person is among the
 * recipients), so a mail received with the person in To or Cc is not shown as sent.
 */
import type { EmailBodyAttachment } from '@/components/email/EmailBody';

/**
 * What a lead's or contact's history leaves out; the server does it before the page is cut, so
 * archived mail stays and a page, its total and its cursor count the same rows.
 */
export const ENTITY_EMAIL_EXCLUDED_FOLDERS: ('drafts' | 'trash' | 'spam')[] = [
  'drafts',
  'trash',
  'spam',
];

export type EntityEmailDirection = 'inbound' | 'outbound';

/** The part of an `email.listEmails` mail the list reads. */
export interface EntityEmail {
  id: string;
  subject: string;
  direction: EntityEmailDirection;
  htmlBody?: string;
  textBody?: string;
  attachments?: EmailBodyAttachment[];
  /** The lead timeline entry the mail was logged as, when it has one. */
  leadActivityId?: string;
  status: string;
  receivedAt: string;
}

export interface EntityEmailRow {
  id: string;
  subject: string;
  direction: EntityEmailDirection;
  label: string;
  sentAt: string;
  htmlBody?: string;
  textBody?: string;
  attachments: EmailBodyAttachment[];
  /** The lead timeline entry for this mail, when it has one ("Open in timeline"). */
  activityId: string | null;
}

/** The badge on a row. */
export function entityEmailLabel(direction: EntityEmailDirection, status: string): string {
  if (direction === 'inbound') return 'Received';
  if (status === 'OPENED' || status === 'CLICKED') return 'Opened';
  if (status === 'BOUNCED') return 'Bounced';
  if (status === 'FAILED' || status === 'PENDING') return 'Not sent';
  return 'Sent';
}

export function entityEmailRows(emails: readonly EntityEmail[]): EntityEmailRow[] {
  return emails.map((email) => ({
    id: email.id,
    subject: email.subject.trim() || '(No subject)',
    direction: email.direction,
    label: entityEmailLabel(email.direction, email.status),
    sentAt: email.receivedAt,
    htmlBody: email.htmlBody,
    textBody: email.textBody,
    attachments: email.attachments ?? [],
    activityId: email.leadActivityId ?? null,
  }));
}
