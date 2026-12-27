/**
 * The cards a person pays with (#1697): their default in Stripe, and the one each plan names.
 *
 * A plan names the card it was bought with. Making a card the default is the customer's word for
 * everything they pay for, so it reaches those plans too, in every workspace, but not a client
 * portal's subscription. Buying a plan is not: it never changes what another plan is charged to.
 */

import { TRPCError } from '@trpc/server';
import { valueOf, type Answer } from './one-subscription';

interface CustomerWithCard {
  defaultPaymentMethodId?: string;
  metadata?: Record<string, string>;
}

interface PlanWithCard {
  id: string;
  status: string;
  defaultPaymentMethodId?: string;
  metadata?: Record<string, string>;
  scheduleId?: string;
  plannedChange?: { priceId: string; quantity: number };
}

export interface DefaultCardStripe {
  getCustomer(id: string): Promise<Answer<CustomerWithCard | null>>;
  getPaymentMethod(id: string): Promise<Answer<{ customerId?: string } | null>>;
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
export const isCharged = ({ status }: { status: string }) => !KEEPS_ITS_CARD.has(status);
/** Two changes at once need two rounds. More means that someone keeps changing the card. */
const CARD_ROUNDS = 4;

export async function defaultCardOf(
  stripe: Pick<DefaultCardStripe, 'getCustomer'>,
  customerId: string
): Promise<string | undefined> {
  return valueOf(await stripe.getCustomer(customerId))?.defaultPaymentMethodId || undefined;
}

/** The customer makes a card their default. Written down as chosen: a purchase can set one too. */
export const chosenDefault = (card: string) => ({
  defaultPaymentMethodId: card,
  metadata: { defaultCardChosen: card },
});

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
    if (!isCharged(plan) || !concerns(plan)) continue;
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
 * A purchase is paid. The plan names the card that paid, and goes on with it. That card also becomes
 * the default when this is the customer's only plan and the default is still the one of that moment.
 * With another plan the default stays: a purchase changes no other plan's card. Only once it is paid:
 * a card that was refused must not replace the one that works. Doing it twice changes nothing.
 *
 * While the payment waited, the plan could not be moved. So it follows now when the customer has
 * chosen a default card since, or has removed the card that paid.
 */
export async function settleCardOfPurchase(
  stripe: DefaultCardStripe,
  customerId: string,
  { id, defaultPaymentMethodId: paidWith, metadata = {} }: Omit<PlanWithCard, 'status'>
): Promise<void> {
  const { defaultCardBefore: before, tenantSlug } = metadata;
  if (!before || tenantSlug || !paidWith) return;
  const customer = valueOf(await stripe.getCustomer(customerId));
  const now = customer?.defaultPaymentMethodId || NO_CARD;
  if (now === paidWith) return;
  const isBought: Concerns = (plan) => plan.id === id;
  const isChosenSince = now !== before && now === customer?.metadata?.defaultCardChosen;
  const isRemoved = valueOf(await stripe.getPaymentMethod(paidWith))?.customerId !== customerId;
  if (!isChosenSince && !isRemoved) {
    if (now !== before) return;
    const plans = valueOf(await stripe.listSubscriptions(customerId));
    const isOther = (plan: PlanWithCard) => isNoPortal(plan) && !isBought(plan);
    if (plans.some((plan) => isOther(plan) && isCharged(plan))) return;
    valueOf(await stripe.updateCustomer(customerId, { defaultPaymentMethodId: paidWith }));
  }
  // The customer may choose another card at this very moment: the last default counts.
  await chargePlansToDefault(stripe, customerId, isBought);
}
