'use client';

import type { Lead } from '@/lib/leads/lead-types';
import { formatLeadListDate } from '@/lib/leads/lead-row-actions';
import { waitingLabel, waitingTone } from '@/lib/leads/waiting-for-reply';

const TONE_CLASS = {
  normal: 'text-slate-600 dark:text-slate-400',
  amber: 'text-amber-700 dark:text-amber-400',
  red: 'text-red-700 dark:text-red-400',
} as const;

/**
 * The date a lead's row shows. On the "Waiting for reply" view (MVP-014) it is how long the lead
 * has waited, in the dashboard card's words and tones ("waiting 3 days"); elsewhere the created date.
 */
export function LeadWhen({
  lead,
  timezone,
  now = new Date(),
}: {
  readonly lead: Pick<Lead, 'createdAt' | 'waitingSince'>;
  readonly timezone?: string;
  readonly now?: Date;
}) {
  if (lead.waitingSince) {
    return (
      <span data-testid="lead-waiting" className={TONE_CLASS[waitingTone(lead.waitingSince, now)]}>
        {waitingLabel(lead.waitingSince, now)}
      </span>
    );
  }
  return <>{formatLeadListDate(lead.createdAt, timezone)}</>;
}
