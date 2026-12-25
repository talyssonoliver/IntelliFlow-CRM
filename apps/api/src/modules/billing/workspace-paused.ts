/**
 * Whether a workspace is paused now (#1697). The one function that access asks: nothing else works
 * out a pause on its own.
 *
 * It asks Stripe. When Stripe cannot be read it throws, and never answers "not paused": whoever asks
 * decides what to do then. During a pause people must still be able to resume or cancel the plan,
 * change the card and read their bills.
 */

import { TRPCError } from '@trpc/server';
import type { PrismaClient } from '@intelliflow/db';
import { pauseOf, type Pausable } from './pause-dates';
import { payersOf, planToShow, plansPaidBy } from './workspace-plan';

interface Plan extends Pausable {
  id: string;
  customerId: string;
}
interface Listed<T> {
  isFailure: boolean;
  value: T[];
  error: { message: string; reason?: string };
}

export interface WorkspacePause {
  paused: boolean;
  /** Set when it is one of our pauses, also while that is only planned. */
  from: Date | null;
  until: Date | null;
}

export async function isWorkspacePaused<T extends Plan>(
  db: Pick<PrismaClient, 'stripeSubscription' | 'billingCheckoutAttempt'>,
  stripe: { listSubscriptions: (customerId: string) => Promise<Listed<T>> },
  tenantId: string,
  now = new Date()
): Promise<WorkspacePause> {
  const plans = await plansPaidBy(
    db,
    tenantId,
    await payersOf(db, { tenantId }),
    (customerId) => stripe.listSubscriptions(customerId),
    ({ message }) => new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message })
  );
  const plan = planToShow(plans);
  const pause = plan && pauseOf(plan, now);
  const isOver = !pause || pause.state === 'ended';
  if (isOver) return { paused: false, from: null, until: null };
  return { paused: pause.state === 'running', from: pause.from, until: pause.until };
}
