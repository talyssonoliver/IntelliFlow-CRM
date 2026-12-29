/**
 * An operator ends an attempt that is held (#1697), after checking Stripe:
 * docs/operations/runbooks/held-checkout.md. A plan change goes the way it always ends: Stripe is
 * read, a bill that waits is made void so that nobody can approve it later, and what was taken off the
 * plan is put back. Only the wait for a request of long ago is left out.
 */

import { PLAN_CHANGE_NOT_CLOSED_MESSAGE } from '@intelliflow/validators';
import {
  heldAttempt,
  refuse,
  releaseHeldAttempt,
  type CheckoutStripe,
  type Db,
  type FoundSubscription,
} from './one-subscription';
import { resume } from './plan-change';
import { hasEnded } from './plan-change-cards';
import { planChangeIn } from './plan-change-request';
import type { PlanChangeStripe, SwitchOn } from './plan-change-stand';

interface Released {
  released: boolean;
  stripeCustomerId: string;
  subscription?: FoundSubscription;
  /** The smaller plan the customer had planned for the end of the period is not there any more. */
  plannedChangeLost: boolean;
}

export async function releaseByHand(
  db: Db,
  stripe: CheckoutStripe & PlanChangeStripe,
  names: { tenantId: string; attemptId: string },
  switchOn: SwitchOn
): Promise<Released> {
  const row = await heldAttempt(db, names);
  const change = planChangeIn(row.request);
  if (!change) return { ...(await releaseHeldAttempt(db, stripe, row)), plannedChangeLost: false };
  const ended = await resume(db, stripe, row, change, { gaveUp: true, byHand: true, switchOn });
  const { stripeCustomerId } = row;
  if (ended.status === 'needs_approval' || ended.cardStays || ended.typedStays) {
    return refuse(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
  }
  if (ended.status === 'changed') {
    // The plan is paid, and something of the change is still to be put right.
    const left = await db.billingCheckoutAttempt.findFirst({
      where: { id: row.id, tenantId: row.tenantId, state: 'ASKING' },
      select: { id: true },
    });
    if (left) return refuse(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
    const { plan } = ended;
    const released = hasEnded(plan);
    return { released, stripeCustomerId, subscription: plan, plannedChangeLost: false };
  }
  if (ended.pauseLeft || ended.isOpen) return refuse(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
  return { released: true, stripeCustomerId, plannedChangeLost: ended.plannedLost };
}
