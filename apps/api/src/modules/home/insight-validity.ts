import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';

const CLOSED_STAGES: Array<'CLOSED_WON' | 'CLOSED_LOST'> = ['CLOSED_WON', 'CLOSED_LOST'];

/**
 * An open deal a stale contact is flagged for: not archived and not closed. The same rule selects
 * stale contacts and re-checks their cached insights ("This contact has open opportunities").
 */
export const OPEN_DEAL = { ...ACTIVE_OPPORTUNITY, stage: { notIn: CLOSED_STAGES } };

/**
 * What an insight's entity must still satisfy for the insight to stay true. An archived deal is out
 * of every list, so its cached insight goes with it. A contact is only ever flagged as stale while
 * it has an open deal (the insight says so), so the insight goes once its last open deal is archived
 * or closed.
 */
export function stillTrueFilter(modelName: string): Record<string, unknown> {
  if (modelName === 'opportunity') return ACTIVE_OPPORTUNITY;
  if (modelName === 'contact') return { opportunities: { some: OPEN_DEAL } };
  return {};
}
