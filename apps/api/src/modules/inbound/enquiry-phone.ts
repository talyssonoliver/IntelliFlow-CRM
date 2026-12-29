/**
 * The phone of an outside enquiry. An enquiry is never refused because of its phone: a number that
 * cannot be read stays off the lead's phone field and is kept, as sent, in a note on the lead.
 */
import type { PrismaClient } from '@intelliflow/db';
import { PhoneNumber } from '@intelliflow/domain';
import { phoneNoteId } from './enquiry-intake';

export interface EnquiryPhone {
  /** Safe to save on the lead, in E.164: the form every path stores. */
  readonly phone?: string;
  /** What was sent, when it cannot be read as a phone number. */
  readonly unread?: string;
}

export function readEnquiryPhone(sent: string | undefined): EnquiryPhone {
  if (!sent?.trim()) return {};
  const read = PhoneNumber.create(sent);
  return read.isSuccess ? { phone: read.value.value } : { unread: sent };
}

export interface EnquiryLead {
  readonly leadId: string;
  readonly tenantId: string;
  /** The enquiry or booking the phone came with: one note for each on a lead, however often sent. */
  readonly sourceId: string;
}

/**
 * Keeps an unread phone where people see it. A failure is only logged, so call it after the lead is
 * committed, never inside a transaction: there Postgres would undo the lead as well.
 */
export async function noteUnreadPhone(
  prisma: Pick<PrismaClient, 'leadActivity'>,
  lead: EnquiryLead,
  unread: string | undefined
): Promise<void> {
  if (unread === undefined) return;
  try {
    await prisma.leadActivity.createMany({
      skipDuplicates: true,
      data: {
        id: phoneNoteId(lead.tenantId, lead.leadId, lead.sourceId),
        type: 'NOTE',
        title: 'Phone number to check',
        description: `This phone number came with the enquiry. It could not be read, so it is not saved as the lead's phone: ${unread}`,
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

/**
 * The same enquiry again, for a lead it already made: an earlier run may have stopped between the
 * lead and the note. A lead with a phone needs none.
 */
export async function noteUnreadPhoneOnRetry(
  prisma: Pick<PrismaClient, 'leadActivity'>,
  lead: EnquiryLead & { readonly savedPhone: string | null },
  sent: string | undefined
): Promise<void> {
  if (lead.savedPhone) return;
  await noteUnreadPhone(prisma, lead, readEnquiryPhone(sent).unread);
}
