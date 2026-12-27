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
  /** The Stripe customer a typed card is saved on for that: it is only taken off this one. */
  savedOn?: string;
}

/**
 * Ending a pause while it runs, by paying a full new month. `id` is the name the plan gets with that
 * payment. The dates are in Unix seconds, and everything else is what the pause is put back with, and
 * how its own bill is told from others.
 */
export interface ResumeWork {
  kind: 'resume';
  id: string;
  /** The pause it ends. */
  of: string;
  from: number;
  until: number;
  amount: number;
  currency: string;
  /** When Stripe makes the next bill, should the payment not go through. */
  renewsAt: number;
  /** The newest bill before this one. */
  billBefore: string;
}

/** Work on a pause of the plan. `id` is the row's own. */
export type PauseWork =
  | ResumeWork
  | { kind: 'set'; id: string; from: number; until: number }
  | { kind: 'remove'; id: string; of: string };

/** What work that charges nothing is for. `later` plans the target for the end of the paid period. */
export type FreeAim =
  | { kind: 'later'; to: Target }
  /** Takes back what is planned, ends the plan at the period's end or at once, or keeps it going. */
  | { kind: 'keep' | 'end' | 'endNow' | 'goOn' };

export interface PlanChange extends Target {
  /** The change charges nothing: the target is the plan as it was. */
  free?: FreeAim; /** Work on a pause of the plan. First, so that its rows can be found. */
  pause?: PauseWork;
  subscriptionId: string;
  itemId: string;
  /** Unix seconds: the amount shown and the amount charged are both counted from this moment. */
  prorationDate: number;
  /** The plan as it was read right before this change of it. */
  from?: Target;
  /** The newest bill at that moment, empty when there was none. Every newer one that waits is ours. */
  billBefore?: string;
  /** What the bill comes to as the customer confirmed it, before credit, in minor units. */
  confirmedTotal?: number;
  /** The bill of this change, from the moment we have seen it. */
  invoiceId?: string;
  /** Somebody changed the plan elsewhere meanwhile: nothing is put back on it but the cards. */
  elsewhere?: boolean;
  /** What a person was told of this row already. */
  told?: string[];
  /** Since when the plan cannot have its card back, by the clock of the database. */
  cardFailedAt?: number;
  /** What was planned for the end of the period before. It comes back when this change fails. */
  planned?: Target;
  /** Database time in ms: when Stripe was asked to remove that, and gave no clear answer. */
  removalAsked?: number;
  /** The same for the card that was to pay: it may still be saved, or put on the plan. */
  cardAsked?: number;
  /** The customer's other card, which pays instead of the plan's own: `own` default, or a typed one. */
  otherCard?: string;
  /** Set while that card is on the plan, because Stripe charges a change to the plan's card only. */
  cards?: CardsOfChange;
  /**
   * The payer's last choice of a default card when this began. Another one at the end: they have chosen
   * since, and could not move this plan while it waited.
   */
  choice?: string;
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

/** How it begins when it is about a pause. */
export const PAUSE_MARK = '{"planChange":{"pause":{';

export const requestOf = ({ pause, ...change }: PlanChange): string =>
  JSON.stringify({ planChange: { ...(pause && { pause }), ...change } });

/** Whether the plan at Stripe shows what the work on a pause was for. */
export function isPauseDone(
  { metadata }: { metadata?: Record<string, string> },
  pause: PauseWork
): boolean {
  if (pause.kind === 'resume') return metadata?.resumeId === pause.id;
  if (pause.kind === 'set') return metadata?.pauseId === pause.id;
  return metadata?.pauseId !== pause.of;
}

/** The change an attempt was made for, or undefined when it is a checkout. */
export function planChangeIn(request: string): PlanChange | undefined {
  if (!request.startsWith(PLAN_CHANGE_MARK)) return undefined;
  return (JSON.parse(request) as { planChange: PlanChange }).planChange;
}
