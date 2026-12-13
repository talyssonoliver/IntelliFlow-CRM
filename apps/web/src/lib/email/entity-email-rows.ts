/**
 * PG-084: what a lead's or a contact's email list shows, built from the CRM's own email records
 * (`email.listEmails`), not from the activity timeline. A record carries no direction, so it is
 * read from who the mail was between: from the person's address means received; to or cc them
 * means sent; delivered mail that names neither (a synced inbox mail) reads as received, and
 * anything the CRM sent reads as sent.
 */
import type { EmailBodyAttachment } from '@/components/email/EmailBody';

export type EntityEmailDirection = 'inbound' | 'outbound';

/** The part of an `email.listEmails` mail the list reads. */
export interface EntityEmail {
  id: string;
  subject: string;
  from: { address: string; name?: string };
  to: Array<{ address: string }>;
  cc?: Array<{ address: string }>;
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

const norm = (address: string): string => address.trim().toLowerCase();

function directionOf(email: EntityEmail, entityAddress: string | null): EntityEmailDirection {
  if (entityAddress) {
    if (norm(email.from.address) === entityAddress) return 'inbound';
    const addressed = [...email.to, ...(email.cc ?? [])].some(
      (a) => norm(a.address) === entityAddress
    );
    if (addressed) return 'outbound';
  }
  return email.status === 'DELIVERED' ? 'inbound' : 'outbound';
}

/** The badge on a row. */
export function entityEmailLabel(direction: EntityEmailDirection, status: string): string {
  if (direction === 'inbound') return 'Received';
  if (status === 'OPENED' || status === 'CLICKED') return 'Opened';
  if (status === 'BOUNCED') return 'Bounced';
  if (status === 'FAILED' || status === 'PENDING') return 'Not sent';
  return 'Sent';
}

export function entityEmailRows(
  emails: readonly EntityEmail[],
  entityAddress: string | null | undefined
): EntityEmailRow[] {
  const address = entityAddress?.trim() ? norm(entityAddress) : null;
  return emails.map((email) => {
    const direction = directionOf(email, address);
    return {
      id: email.id,
      subject: email.subject.trim() || '(No subject)',
      direction,
      label: entityEmailLabel(direction, email.status),
      sentAt: email.receivedAt,
      htmlBody: email.htmlBody,
      textBody: email.textBody,
      attachments: email.attachments ?? [],
      activityId: email.leadActivityId ?? null,
    };
  });
}
