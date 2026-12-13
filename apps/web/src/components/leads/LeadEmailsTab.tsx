'use client';

/**
 * The lead page's Emails tab. PG-084: the list is the CRM's own email records for this lead (not
 * the activity timeline) and Compose opens the shared sheet, pre-filled and linked to the lead
 * (EntityEmailsPanel). MVP-012 PR B: a reply Aurora drafted to the lead waits at the top for Send,
 * Edit or Dismiss.
 */
import { ReplyDraftsPanel } from '@/components/contacts/ReplyDraftsPanel';
import { EntityEmailsPanel } from '@/components/email/EntityEmailsPanel';

interface LeadEmailsTabProps {
  /** The lead whose mail and drafted replies are shown. */
  leadId: string;
  /** The lead's name, for the Compose sheet's title. */
  leadName: string;
  timezone: string;
  /** The lead's email address; Compose (header and empty state) is offered only when there is one. */
  leadEmail: string | null | undefined;
  /** Shows that email's activity in the timeline (tab, expanded, scrolled to). */
  onOpenActivity: (activityId: string) => void;
}

export function LeadEmailsTab({
  leadId,
  leadName,
  timezone,
  leadEmail,
  onOpenActivity,
}: Readonly<LeadEmailsTabProps>) {
  return (
    <EntityEmailsPanel
      entity={{ leadId }}
      name={leadName}
      address={leadEmail}
      timezone={timezone}
      onOpenActivity={onOpenActivity}
    >
      <ReplyDraftsPanel leadId={leadId} enabled />
    </EntityEmailsPanel>
  );
}
