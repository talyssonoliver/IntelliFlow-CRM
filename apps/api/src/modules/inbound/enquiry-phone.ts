/**
 * The phone of an outside enquiry. An enquiry is never refused because of its phone: a number that
 * cannot be read stays off the lead's phone field and is kept, as sent, in a note on the lead.
 */
import type { PrismaClient } from '@intelliflow/db';
import { PhoneNumber } from '@intelliflow/domain';

export interface EnquiryPhone {
  /** Safe to save on the lead. */
  readonly phone?: string;
  /** What was sent, when it cannot be read as a phone number. */
  readonly unread?: string;
}

export function readEnquiryPhone(sent: string | undefined): EnquiryPhone {
  if (!sent?.trim()) return {};
  return PhoneNumber.create(sent).isSuccess ? { phone: sent } : { unread: sent };
}

/** Keeps an unread phone where people see it. The lead is already saved, so a failure is only logged. */
export async function noteUnreadPhone(
  prisma: Pick<PrismaClient, 'leadActivity'>,
  lead: { readonly leadId: string; readonly tenantId: string },
  unread: string | undefined
): Promise<void> {
  if (unread === undefined) return;
  try {
    await prisma.leadActivity.create({
      data: {
        type: 'NOTE',
        title: 'Phone number to check',
        description: `The enquiry gave this phone number, which has no 0 or country code or is not complete: ${unread}`,
        timestamp: new Date(),
        userName: 'System (portal)',
        leadId: lead.leadId,
        tenantId: lead.tenantId,
      },
    });
  } catch (err) {
    // Never the number itself: logs are not a place for contact details.
    console.warn('[inbound] note about an unread phone not saved:', {
      leadId: lead.leadId,
      error: err instanceof Error ? err.name : 'Error',
    });
  }
}
