import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';

const CLOSED_STAGES: Array<'CLOSED_WON' | 'CLOSED_LOST'> = ['CLOSED_WON', 'CLOSED_LOST'];

/**
 * An open deal a stale contact is flagged for: not archived, not trashed and not closed. The same
 * rule selects stale contacts and re-checks the cached insights written on that premise.
 */
export const OPEN_DEAL = { ...ACTIVE_OPPORTUNITY, stage: { notIn: CLOSED_STAGES } };

/**
 * True when the insight was written on the premise "this contact has open deals". The insight job
 * stores `metadata.requiresOpenDeal` for a contact the home page selected with OPEN_DEAL. Nothing
 * else marks it: the tenant job also flags stale contacts that never had a deal, and older insights
 * carry no marker, so neither is ever expired for lacking an open deal.
 */
export function requiresOpenDeal(metadata: unknown): boolean {
  return (
    typeof metadata === 'object' &&
    metadata !== null &&
    (metadata as Record<string, unknown>).requiresOpenDeal === true
  );
}

/**
 * What an insight's entity must still satisfy for the insight to stay true. An archived or
 * trashed deal is out of every list, so its cached insight goes with it. A contact insight written
 * on open deals goes once the contact's last open deal is archived, trashed or closed; any other
 * contact insight needs only the contact to exist.
 */
export function stillTrueFilter(
  modelName: string,
  openDealPremise: boolean
): Record<string, unknown> {
  if (modelName === 'opportunity') return ACTIVE_OPPORTUNITY;
  if (modelName === 'contact' && openDealPremise) return { opportunities: { some: OPEN_DEAL } };
  return {};
}
