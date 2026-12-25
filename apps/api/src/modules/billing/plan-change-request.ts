/**
 * A plan change is written down like a checkout, in the same table and under the same lock: a
 * workspace has one open payment at most. What it asks for is kept as the attempt's request.
 */

export interface Target {
  priceId: string;
  quantity: number;
}

/** The card that pays for a change and the plan's own, which Stripe charges and which comes back. */
export interface CardsOfChange {
  paying: string;
  /** Null: the plan names no card, and Stripe charges the customer's default. */
  ofPlan: string | null;
  /** Typed for this payment only: it is taken off the customer again when the change is over. */
  typed?: boolean;
}

export interface PlanChange extends Target {
  subscriptionId: string;
  itemId: string;
  /** Unix seconds: the amount shown and the amount charged are both counted from this moment. */
  prorationDate: number;
  /** What was planned for the end of the period before. It comes back when this change fails. */
  planned?: Target;
  /** The customer's other card, which pays instead of the plan's own: `own` default, or a typed one. */
  otherCard?: string;
  /** Set while that card is on the plan, because Stripe charges a change to the plan's card only. */
  cards?: CardsOfChange;
  /** Stripe said that a card was refused for this change. Only then may another one go first. */
  refused?: boolean;
  /** Another card goes first here, after such a refusal of the try before. */
  refusedBefore?: boolean;
  /** Stripe has nothing open for it any more. Only the cards are still to be put back. */
  over?: boolean;
  /** The customer ended the plan while nobody knew yet whether this change was paid. */
  endedMeanwhile?: boolean;
  /** The user who ended it while it waited for the bank, when that was not who started it. */
  endedBy?: string;
}

/** How the request of a plan change begins. */
export const PLAN_CHANGE_MARK = '{"planChange":';

export const requestOf = (planChange: PlanChange): string => JSON.stringify({ planChange });

/** The change an attempt was made for, or undefined when it is a checkout. */
export function planChangeIn(request: string): PlanChange | undefined {
  if (!request.startsWith(PLAN_CHANGE_MARK)) return undefined;
  return (JSON.parse(request) as { planChange: PlanChange }).planChange;
}
