/**
 * PG-084: mail sent from Compose opened on a lead's or a contact's page is linked to that lead or
 * contact once it has gone, by the same path as "Log to contact" (linkParty: a lead gets an EMAIL
 * activity and the email keeps the lead in its metadata, a contact is linked through contactId).
 * That is what puts the mail on the page's email list.
 *
 * The page names who it is about; it is not trusted. The lead or contact must be the caller's
 * tenant's and the caller's to see (createTenantWhereClause), the mail must have gone to that
 * person's address, and a person with an active processing restriction is never linked. Linking
 * never fails the send: the mail has gone, so a failure here only logs.
 */
import { createTenantWhereClause } from '../../security/tenant-context';
import { restrictionReader } from '../privacy/restriction-reader';
import type { EmailRouterCtx } from './email-access';
import { linkParty } from './email-log.router';

export interface EntityLinkTarget {
  leadId?: string;
  contactId?: string;
}

interface SentMessage {
  to: readonly string[];
  cc?: readonly string[];
  bcc?: readonly string[];
  subject: string;
}

interface SendOutcome {
  id: string;
  status: string;
  skipped?: readonly string[];
  rejected?: readonly string[];
  /** MARKETING: recipients who objected to direct marketing; the send dropped them. */
  objected?: readonly string[];
}

const lower = (list: readonly string[] | undefined): string[] =>
  (list ?? []).map((a) => a.trim().toLowerCase());

/** The address of the lead or contact the page named, only when theirs is in the caller's tenant. */
async function addressOf(c: EmailRouterCtx, target: EntityLinkTarget): Promise<string | null> {
  const id = target.leadId ?? target.contactId;
  if (!id) return null;
  const db = c.prismaWithTenant;
  const where = createTenantWhereClause(c.tenant as never, { id });
  const row: { email: string | null } | null = target.leadId
    ? await db.lead.findFirst({ where, select: { email: true } })
    : await db.contact.findFirst({ where, select: { email: true } });
  const email = row?.email?.trim().toLowerCase();
  return email || null;
}

export async function linkSentToEntity(
  c: EmailRouterCtx,
  target: EntityLinkTarget,
  message: SentMessage,
  result: SendOutcome
): Promise<void> {
  if (result.status !== 'SENT' || (!target.leadId && !target.contactId)) return;
  try {
    const address = await addressOf(c, target);
    if (!address) return;
    // Only when it went to that person: Compose may have changed the recipient, and an address
    // the send skipped (suppressed), dropped (objected to marketing) or the server refused was not reached.
    const recipients = [...lower(message.to), ...lower(message.cc), ...lower(message.bcc)];
    const notReached = [
      ...lower(result.skipped),
      ...lower(result.rejected),
      ...lower(result.objected),
    ];
    if (!recipients.includes(address) || notReached.includes(address)) return;
    // As "Log to contact" refuses it: the mail stays sent, only the link is left out.
    const restriction = await restrictionReader(c as never).status(c.tenant.tenantId, address);
    if (restriction.restricted) return;
    // The timeline dates the mail by when it was sent: the times the sender stored, not now.
    const stored: { sentAt: Date | null; createdAt: Date } | null =
      await c.prismaWithTenant.emailRecord.findFirst({
        where: { id: result.id, tenantId: c.tenant.tenantId },
        select: { sentAt: true, createdAt: true },
      });
    const now = new Date();
    await linkParty(
      c,
      {
        id: result.id,
        subject: message.subject,
        sentAt: stored?.sentAt ?? null,
        createdAt: stored?.createdAt ?? now,
        userId: c.tenant.userId,
      },
      {
        contactId: target.leadId ? null : (target.contactId ?? null),
        leadId: target.leadId ?? null,
      },
      { source: 'compose', userName: 'Sent from Compose' }
    );
  } catch (error) {
    console.warn('[entity-email] sent mail not linked', {
      emailId: result.id,
      error: error instanceof Error ? error.message : 'unknown',
    });
  }
}
