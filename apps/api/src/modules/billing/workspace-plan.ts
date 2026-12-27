/**
 * The plan of a workspace, whoever bought it (#1697).
 *
 * Anyone in a workspace may buy its plan, and it then belongs to the buyer's Stripe customer. An
 * admin who changes it is often someone else, so the plan is looked for with everyone who may pay for
 * this workspace: `payersOf`. One person can pay for several workspaces: what they pay for elsewhere
 * is left out.
 */

import type { PrismaClient } from '@intelliflow/db';
import { plansOfWorkspace } from './one-subscription';

interface Plan {
  id: string;
  customerId: string;
  status: string;
  metadata?: Record<string, string>;
}

/** What a list of a customer's subscriptions answers. */
interface Listed<T> {
  isFailure: boolean;
  value: T[];
  error: { message: string; reason?: string };
}

/** Every plan of this workspace that these customers have. `onFailure` says what an error becomes. */
export async function plansPaidBy<T extends Plan>(
  db: Pick<PrismaClient, 'stripeSubscription'>,
  tenantId: string,
  payers: string[],
  list: (customerId: string) => Promise<Listed<T>>,
  onFailure: (error: Listed<T>['error']) => Error
): Promise<T[]> {
  const found: T[] = [];
  for (const customerId of payers) {
    const listed = await list(customerId);
    // An id from another Stripe account holds no plan here, and must not stop everyone.
    if (listed.isFailure && listed.error.reason === 'resource_missing') continue;
    if (listed.isFailure) throw onFailure(listed.error);
    found.push(...listed.value);
  }
  return plansOfWorkspace(db, found, tenantId);
}

export const isLive = ({ status }: { status: string }): boolean =>
  status === 'active' || status === 'trialing';

/** Not paid at the moment, but still the workspace's plan. */
const CAN_COME_BACK = new Set(['past_due', 'unpaid', 'paused']);

/**
 * The plan to show: the one in use, or else one that can come back, or else what this person left
 * unfinished. A colleague's unfinished payment is no plan, and must not stop them from buying one.
 */
export function planToShow<T extends Plan>(plans: T[], own?: string | null): T | null {
  return (
    plans.find(isLive) ??
    plans.find(({ status }) => CAN_COME_BACK.has(status)) ??
    plans.find(({ customerId }) => customerId === own) ??
    null
  );
}
