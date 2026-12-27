/**
 * The plan as Stripe has it, and where a change of it stands (#1697). What Stripe says of the
 * subscription decides, never the answer to one request.
 */

import { TRPCError } from '@trpc/server';
import {
  SETTLING,
  hold,
  pause,
  valueOf,
  type Answer,
  type CheckoutStripe,
  type Db,
  type FoundSubscription,
  type Held,
} from './one-subscription';
import { hasEnded, type CardsLeft } from './plan-change-cards';
import {
  isPauseDone,
  type FreeAim,
  type PlanChange,
  type ResumeWork,
  type Target,
} from './plan-change-request';
import { secondsOf, type PauseMarks } from './pause-dates';

export interface PlanInStripe extends FoundSubscription {
  customerId: string;
  quantity: number;
  itemId?: string;
  cancelAtPeriodEnd: boolean;
  hasPendingUpdate?: boolean;
  scheduleId?: string;
  plannedChange?: Target & { at: Date };
  /** What it has that no plan bought here has. */
  handMade?: string[];
  billingCycle?: 'monthly' | 'annual';
  /** The day Stripe counts the plan's months from. */
  billingCycleAnchor?: Date;
  /** Stripe skips the plan's bills. */
  pauseCollection?: { resumesAt?: Date };
}

/** A bill of a renewal, in minor units. The part of a paid one that no card paid was credit. */
export interface SkippedBill {
  id: string;
  status: string;
  total: number;
  paidByCard: number;
  givenBack: number;
  currency: string;
  number?: string;
  email?: string;
  /** What we did about giving it back. */
  note?: string;
}

export interface PlanChangeStripe extends Pick<
  CheckoutStripe,
  'voidInvoice' | 'attachPaymentMethod' | 'getCustomer'
> {
  /** Null: Stripe has no such bill. */
  getInvoice(invoiceId: string): Promise<Answer<{ status: string } | null>>;
  /** Null: there is no such card. Without a customer, nobody has it saved. */
  getPaymentMethod(paymentMethodId: string): Promise<Answer<{ customerId?: string } | null>>;
  detachPaymentMethod(paymentMethodId: string): Promise<Answer<unknown>>;
  getSubscription(subscriptionId: string): Promise<Answer<PlanInStripe | null>>;
  chargePlanChange(
    subscriptionId: string,
    change: PlanChange,
    idempotencyKey: string
  ): Promise<Answer<PlanInStripe>>;
  payInvoiceWithCard(
    invoiceId: string,
    paymentMethodId: string,
    idempotencyKey: string
  ): Promise<Answer<unknown>>;
  schedulePlanChange(
    plan: { id: string; scheduleId?: string; defaultPaymentMethodId?: string },
    target: Target,
    idempotencyKey?: string
  ): Promise<Answer<unknown>>;
  updateSubscription(
    subscriptionId: string,
    params: { defaultPaymentMethodId: string | null }
  ): Promise<Answer<unknown>>;
  releaseSchedule(scheduleId: string): Promise<Answer<unknown>>;
  /** Skips the bills that are made until then, and names the pause on the plan. */
  pauseSubscription(
    subscriptionId: string,
    resumesAt: Date,
    options: { metadata: PauseMarks; idempotencyKey?: string }
  ): Promise<Answer<unknown>>;
  /** Takes a pause off, with its names when they are given empty. It can end the plan as well. */
  endPause(
    subscriptionId: string,
    options: { metadata?: PauseMarks; cancelAtPeriodEnd?: true; idempotencyKey?: string }
  ): Promise<Answer<unknown>>;
  /** What a full new month costs today. Stripe says it only while the plan is not paused. */
  previewNewPeriod(
    subscriptionId: string
  ): Promise<Answer<{ amountDue: number; total: number; currency: string }>>;
  /** The bills of the plan's renewals, made from one moment until just before another. */
  listRenewalBills(
    subscriptionId: string,
    made: { from: Date; until: Date }
  ): Promise<Answer<SkippedBill[]>>;
  /** Gives a paid bill back in full, to the card and the credit that paid it. */
  giveBillBack(bill: SkippedBill, idempotencyKey: string): Promise<Answer<unknown>>;
  /** Writes on a bill what we did about it: it lasts. */
  noteOnBill(
    invoiceId: string,
    notes: { givenBack: 'told' | 'refused' } | { skipped: 'pause' }
  ): Promise<Answer<unknown>>;
  /** Charges it. The plan has the new month, and these names, only once that is paid. */
  startNewPeriod(
    subscriptionId: string,
    metadata: Record<string, string>,
    idempotencyKey: string
  ): Promise<Answer<PlanInStripe>>;
}

export type ChangeOutcome =
  /** `cardStays`: the other card that paid may still be on the plan. */
  | { status: 'changed'; plan: PlanInStripe; cardStays?: boolean }
  | { status: 'planned'; plan: PlanInStripe }
  /** The customer's bank has to approve the payment: the browser asks for it with this secret. */
  | { status: 'needs_approval'; changeId: string; clientSecret: string }
  /** The customer took it back while it waited for their bank: nothing was charged. */
  | { status: 'cancelled'; plan: PlanInStripe };

/** How a change ended or where it waits. `refused` becomes an error that says why. */
export interface Refused extends Partial<CardsLeft> {
  status: 'refused';
  /** The pause that was to end is not on again yet, or a bill it skips was taken and is not back. */
  pauseLeft?: boolean;
  /** The plan was changed elsewhere meanwhile. */
  elsewhere?: boolean;
  /** The request to remove what was planned may still arrive, so the row is not over. */
  isOpen?: boolean;
  plannedLost: boolean;
  /**
   * Stripe has no payment from a card it asked: refused, or the bank's window was closed. Otherwise the
   * change was taken back, or ran out of time.
   */
  byBank?: boolean;
}
export type Ended =
  | (Extract<ChangeOutcome, { status: 'changed' }> & Partial<CardsLeft>)
  | Extract<ChangeOutcome, { status: 'needs_approval' }>
  | Refused;

/** Switches a paid plan on for its workspace. That waits for nobody: the customer has paid. */
export type SwitchOn = (tenantId: string, plan: PlanInStripe) => Promise<unknown>;

export interface PlanOrder {
  userId: string;
  tenantId: string;
  /** For a change that is found paid. */
  switchOn: SwitchOn;
  /** The plan as the change was worked out for it. It is read again once nobody else can change it. */
  plan: PlanInStripe;
}

export interface Order extends PlanOrder {
  target: Target;
  /**
   * Refuses when Stripe would charge another price than the customer was shown. Returns what today's
   * bill comes to before credit.
   */
  checkPrice: (plan: PlanInStripe) => Promise<number>;
}

export const sameTarget = (a: Target, b: Target) =>
  a.priceId === b.priceId && a.quantity === b.quantity;
export const targetOf = ({ priceId, quantity }: Target): Target => ({ priceId, quantity });
export const samePlanned = (a?: Target, b?: Target) => (a && b ? sameTarget(a, b) : a === b);
/** Both end the same pause, for the same amount. */
const sameResume = ({ pause: a }: PlanChange, { pause: b }: PlanChange) =>
  a?.kind === 'resume' &&
  b?.kind === 'resume' &&
  a.of === b.of &&
  a.amount === b.amount &&
  a.currency === b.currency;
/** What a customer wants with both is the same, whatever they were shown as its price. */
export const sameAim = (a: PlanChange, b: PlanChange) =>
  a.pause || b.pause ? sameResume(a, b) : !a.free && !b.free && sameTarget(a, b);
/** The same change at the same amount. What was planned before says nothing about that. */
export const sameChange = (a: PlanChange, b: PlanChange) =>
  sameAim(a, b) &&
  a.subscriptionId === b.subscriptionId &&
  (!!a.pause || a.prorationDate === b.prorationDate) &&
  a.otherCard === b.otherCard;

// ─── What Stripe says of a change ────────────────────────────────────────────

export const isRenewed = ({ currentPeriodEnd }: PlanInStripe, { renewsAt }: ResumeWork) =>
  secondsOf(currentPeriodEnd) > renewsAt;
/** The newest bill is the one of the new month, and not a renewal's. */
const hasOwnBill = (plan: PlanInStripe, work: ResumeWork) =>
  !!plan.latestInvoice && plan.latestInvoice.id !== work.billBefore && !isRenewed(plan, work);

/** `gone`: the subscription has the old plan, and nothing waits to change it. */
export type Stand = 'changed' | 'approval' | 'settling' | 'refused' | 'gone';

/** Whether Stripe shows what the work was for. */
export function isFreeDone(plan: PlanInStripe, aim: FreeAim): boolean {
  if (aim.kind === 'later') return samePlanned(plan.plannedChange, aim.to);
  if (aim.kind === 'keep') return !plan.scheduleId;
  if (aim.kind === 'goOn') return !plan.cancelAtPeriodEnd;
  return hasEnded(plan) || (aim.kind === 'end' && plan.cancelAtPeriodEnd);
}

export function standOf(
  plan: PlanInStripe,
  change: Target & Pick<PlanChange, 'pause' | 'free' | 'invoiceId'>
): Stand {
  const { pause: work, free } = change;
  if (free) return isFreeDone(plan, free) ? 'changed' : 'gone';
  if (work ? isPauseDone(plan, work) : sameTarget(plan, change)) return 'changed';
  if (work && work.kind !== 'resume') return 'gone';
  const { status: invoice, paymentStatus: payment = '' } = plan.latestInvoice ?? {};
  // Its bill is paid, and the plan does not say so yet.
  if (work && invoice === 'paid' && hasOwnBill(plan, work)) return 'settling';
  // What waits on another bill than ours was begun by somebody else.
  const isOurs = !change.invoiceId || change.invoiceId === plan.latestInvoice?.id;
  if (!plan.hasPendingUpdate || invoice === 'void' || !isOurs) return 'gone';
  if (invoice === 'paid' || SETTLING.has(payment)) return 'settling';
  if (payment === 'requires_action') return 'approval';
  return payment === 'requires_payment_method' ? 'refused' : 'settling';
}

/** A paid change reaches the subscription a moment after its payment. */
const SETTLE_WAITS_MS = [0, 500, 1_000, 2_000, 3_000];

export async function readPlan(stripe: PlanChangeStripe, id: string): Promise<PlanInStripe> {
  const plan = valueOf(await stripe.getSubscription(id));
  if (!plan) throw new TRPCError({ code: 'NOT_FOUND', message: 'No active subscription found.' });
  return plan;
}

interface Read {
  plan: PlanInStripe;
  stand: Stand;
}

export async function readSettled(
  db: Db,
  stripe: PlanChangeStripe,
  held: Held,
  change: PlanChange
): Promise<Read> {
  let read: Read | undefined;
  for (const wait of SETTLE_WAITS_MS) {
    if (wait) await pause(wait);
    await hold(db, held);
    const plan = await readPlan(stripe, change.subscriptionId);
    read = { plan, stand: standOf(plan, change) };
    if (read.stand !== 'settling') break;
  }
  return read!;
}
