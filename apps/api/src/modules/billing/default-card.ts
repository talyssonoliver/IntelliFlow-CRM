/**
 * One card pays for everything a person has (#1697): their default in Stripe, and the plans that name
 * a card.
 *
 * A plan names the card it was bought with, so a new default card must reach it too: otherwise the old
 * card is charged at renewal. The card is the person's, so it reaches the plans they pay for in every
 * workspace, but not a client portal's subscription.
 */

import { TRPCError } from '@trpc/server';
import { valueOf, type Answer } from './one-subscription';

interface PlanWithCard {
  id: string;
  status: string;
  defaultPaymentMethodId?: string;
  metadata?: Record<string, string>;
  scheduleId?: string;
  plannedChange?: { priceId: string; quantity: number };
}

export interface DefaultCardStripe {
  getCustomer(id: string): Promise<Answer<{ defaultPaymentMethodId?: string } | null>>;
  updateCustomer(id: string, params: { defaultPaymentMethodId: string }): Promise<Answer<unknown>>;
  listSubscriptions(customerId: string): Promise<Answer<PlanWithCard[]>>;
  updateSubscription(
    id: string,
    params: { defaultPaymentMethodId: string }
  ): Promise<Answer<unknown>>;
  schedulePlanChange(
    plan: { id: string; scheduleId?: string; defaultPaymentMethodId?: string },
    target: { priceId: string; quantity: number }
  ): Promise<Answer<unknown>>;
}

/** Their card is no longer theirs to change: they have ended, or wait for their first payment. */
const KEEPS_ITS_CARD = new Set(['canceled', 'incomplete_expired', 'incomplete']);
/** Two changes at once need two rounds. More means that someone keeps changing the card. */
const CARD_ROUNDS = 4;

export async function defaultCardOf(
  stripe: Pick<DefaultCardStripe, 'getCustomer'>,
  customerId: string
): Promise<string | undefined> {
  return valueOf(await stripe.getCustomer(customerId))?.defaultPaymentMethodId || undefined;
}

type Concerns = (plan: PlanWithCard) => boolean;
const isNoPortal: Concerns = (plan) => !plan.metadata?.tenantSlug;

/** Moves plans to a card. One that fails does not stop the others: it is thrown after them. */
async function movePlansToCard(
  stripe: DefaultCardStripe,
  customerId: string,
  card: string,
  concerns: Concerns
): Promise<() => void> {
  const answers: Answer<unknown>[] = [];
  const listed = await stripe.listSubscriptions(customerId);
  if (listed.isFailure) answers.push(listed);
  for (const plan of (!listed.isFailure && listed.value) || []) {
    if (KEEPS_ITS_CARD.has(plan.status) || !concerns(plan)) continue;
    const { id, scheduleId, plannedChange } = plan;
    const changed = await stripe.updateSubscription(id, { defaultPaymentMethodId: card });
    answers.push(changed);
    // A change planned for later names the card too, and would bring the old one back with it.
    if (changed.isFailure || !scheduleId || !plannedChange) continue;
    const withCard = { id, scheduleId, defaultPaymentMethodId: card };
    answers.push(await stripe.schedulePlanChange(withCard, plannedChange));
  }
  return () => answers.forEach((answer) => valueOf(answer));
}

/**
 * Charges plans to the default card from now on.
 *
 * The default in Stripe decides, not the card of this request: another change may run at the same
 * time. It is read again after the plans were moved, and whoever moves plans last has therefore seen
 * the last default. A plan that was moved once goes on to that one, whatever card it names by then.
 * Returns that card.
 */
export async function chargePlansToDefault(
  stripe: DefaultCardStripe,
  customerId: string,
  concerns: Concerns = isNoPortal
): Promise<string | undefined> {
  const moved = new Set<string>();
  const isMoved: Concerns = (plan) => {
    if (moved.has(plan.id) || concerns(plan)) moved.add(plan.id);
    return moved.has(plan.id);
  };
  let card = await defaultCardOf(stripe, customerId);
  for (let round = 0; card && round < CARD_ROUNDS; round++) {
    const throwProblem = await movePlansToCard(stripe, customerId, card, isMoved);
    const now = await defaultCardOf(stripe, customerId);
    if (now === card) {
      throwProblem();
      return card;
    }
    card = now;
  }
  if (!card) return undefined;
  throw new TRPCError({
    code: 'CONFLICT',
    message: 'Your card is being changed somewhere else. Check Billing, then try again.',
  });
}

export function refuseDefaultCard(): never {
  throw new TRPCError({
    code: 'PRECONDITION_FAILED',
    message:
      'Cannot remove default payment method while you have an active subscription. Please set another card as default first.',
  });
}

/**
 * Before a card is removed: a plan can still name it, and a removed card can never be charged again.
 * The default card pays for that plan from now on. The card may have become the default a moment ago.
 */
export async function freePlansOfCard(
  stripe: DefaultCardStripe,
  customerId: string,
  card: string
): Promise<void> {
  const namesIt: Concerns = (plan) => plan.defaultPaymentMethodId === card;
  if ((await chargePlansToDefault(stripe, customerId, namesIt)) === card) refuseDefaultCard();
}

// ─── After a purchase ────────────────────────────────────────────────────────

const NO_CARD = 'none';

/** What a purchase writes on the plan before it is paid: the default card of that moment. */
export async function cardLabel(
  stripe: Pick<DefaultCardStripe, 'getCustomer'>,
  customerId: string
): Promise<Record<string, string>> {
  return { defaultCardBefore: (await defaultCardOf(stripe, customerId)) ?? NO_CARD };
}

/** The request without that label, which says nothing about what is bought. */
export function withoutCardLabel(form: string): URLSearchParams {
  const values = new URLSearchParams(form);
  values.delete('metadata[defaultCardBefore]');
  return values;
}

/**
 * A purchase is paid. The card that paid becomes the default, unless the customer has chosen another
 * one since they bought: then theirs counts. Whichever it is pays for all their plans, this one too.
 * Only once it is paid: a card that was refused must not replace the one that works. Doing it twice
 * changes nothing.
 */
export async function settleCardOfPurchase(
  stripe: DefaultCardStripe,
  customerId: string,
  { defaultPaymentMethodId: paidWith, metadata = {} }: Omit<PlanWithCard, 'id' | 'status'>
): Promise<void> {
  const { defaultCardBefore: before, tenantSlug } = metadata;
  if (!before || tenantSlug) return;
  const now = (await defaultCardOf(stripe, customerId)) ?? NO_CARD;
  if (paidWith && now === before && now !== paidWith) {
    valueOf(await stripe.updateCustomer(customerId, { defaultPaymentMethodId: paidWith }));
  }
  await chargePlansToDefault(stripe, customerId);
}
