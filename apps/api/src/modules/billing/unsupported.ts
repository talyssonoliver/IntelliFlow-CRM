/**
 * Plans that someone set up by hand in Stripe, in a way that is not sold here (#1697). Our pages would
 * show a wrong amount for them, and a change would leave out what was set up. So they are changed,
 * paused and resumed by us, on request.
 *
 * Never asked before a plan is cancelled or kept, or before a paid plan is switched on.
 */

import { TRPCError } from '@trpc/server';
import { PLAN_BY_HAND_MESSAGE } from '@intelliflow/validators';
import { alarm } from './one-subscription';
import { planTierForPriceId } from './plan-price';

interface AnyPlan {
  id?: string;
  priceId?: string;
  /** What Stripe shows of it that no plan bought here has. */
  handMade?: string[];
}

/** The plans we were told of since the start: their customers may look at the page again and again. */
const told = new Set<string>();

/** Why this plan is not changed here, or null. More can be found on its next bill. */
export function whyByHand(plan: AnyPlan, more: string[] = []): string | null {
  const { id, priceId, handMade = [] } = plan;
  const isKnown = !priceId || !!planTierForPriceId(priceId);
  const found = [...handMade, ...more, ...(isKnown ? [] : ['a price that is not configured'])];
  if (found.length === 0) return null;
  if (id && !told.has(id)) {
    told.add(id);
    alarm('A customer wants to change a plan that was set up by hand', {
      stripeSubscriptionId: id,
      has: found.join(', '),
    });
  }
  return PLAN_BY_HAND_MESSAGE;
}

export function refuseByHand(plan: AnyPlan, more?: string[]): void {
  const message = whyByHand(plan, more);
  if (message) throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
