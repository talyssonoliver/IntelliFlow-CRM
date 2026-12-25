/**
 * A plan change is written down like a checkout, in the same table and under the same lock: a
 * workspace has one open payment at most. What it asks for is kept as the attempt's request.
 */

export interface Target {
  priceId: string;
  quantity: number;
}

export interface PlanChange extends Target {
  subscriptionId: string;
  itemId: string;
  /** Unix seconds: the amount shown and the amount charged are both counted from this moment. */
  prorationDate: number;
  /** What was planned for the end of the period before. It comes back when this change fails. */
  planned?: Target;
}

const MARK = '{"planChange":';

export const requestOf = (planChange: PlanChange): string => JSON.stringify({ planChange });

/** The change an attempt was made for, or undefined when it is a checkout. */
export function planChangeIn(request: string): PlanChange | undefined {
  if (!request.startsWith(MARK)) return undefined;
  return (JSON.parse(request) as { planChange: PlanChange }).planChange;
}
