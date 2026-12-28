/**
 * The cards a person pays with (#1697): their default in Stripe, and the one each plan names.
 *
 * A plan names the card it was bought with. Making a card the default is the customer's word for
 * everything they pay for, so it reaches those plans too, in every workspace, but not a client
 * portal's subscription. Buying a plan is not: it never changes what another plan is charged to.
 *
 * Everything here that changes something runs under the lock of that customer (customer-lock.ts), so
 * the default that was read is still the default when the plans have it.
 */

import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { PLAN_CHANGE_AT_BANK_MESSAGE } from '@intelliflow/validators';
import { refuse, valueOf, type Answer } from './one-subscription';

export interface CustomerWithCard {
  defaultPaymentMethodId?: string;
  metadata?: Record<string, string>;
}

interface PlanWithCard {
  id: string;
  status: string;
  defaultPaymentMethodId?: string;
  metadata?: Record<string, string>;
  hasPendingUpdate?: boolean;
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

const NONE = 'none';

/** The default card, and the name of the customer's last choice of one. */
export async function defaultOf(
  stripe: Pick<DefaultCardStripe, 'getCustomer'>,
  customerId: string
): Promise<{ card?: string; choice: string }> {
  const customer = valueOf(await stripe.getCustomer(customerId));
  return {
    card: customer?.defaultPaymentMethodId || undefined,
    choice: customer?.metadata?.defaultCardChoice || NONE,
  };
}

/**
 * The customer makes a card their default. Every choice gets a name of its own, so work that began
 * before it can tell that there was one, also when it was for the same card. A purchase can set a
 * default too: that is no choice, and leaves the name alone.
 */
export const chosenDefault = (card: string) => ({
  defaultPaymentMethodId: card,
  metadata: { defaultCardChoice: randomUUID() },
});

/**
 * Whether the person may use this card: they have it saved, or, when `orNew`, nobody has yet. Every
 * refusal after a no is the same sentence, whatever is the matter with the card.
 */
export async function mayUseCard(
  stripe: Pick<DefaultCardStripe, 'getPaymentMethod'>,
  customerId: string,
  { card: id, orNew = false }: { card: string; orNew?: boolean }
): Promise<boolean> {
  const card = valueOf(await stripe.getPaymentMethod(id));
  return !!card && (card.customerId ? card.customerId === customerId : orNew);
}

export type Concerns = (plan: PlanWithCard) => boolean;
const isNoPortal: Concerns = (plan) => !plan.metadata?.tenantSlug;

/**
 * Charges plans to a card from now on. One that fails does not stop the others: it is thrown after
 * them. A plan whose change waits at the customer's bank stays as it is, and that change moves it when
 * it ends. Says whether there was none.
 */
export async function chargePlansTo(
  stripe: DefaultCardStripe,
  customerId: string,
  card: string,
  concerns: Concerns = isNoPortal
): Promise<boolean> {
  const plans = valueOf(await stripe.listSubscriptions(customerId));
  const all = plans.filter((plan) => isCharged(plan) && concerns(plan));
  const now = all.filter((plan) => !plan.hasPendingUpdate);
  const answers: Answer<unknown>[] = [];
  for (const { id, scheduleId, plannedChange } of now) {
    // A change planned for later names the card too, and would bring the old one back with it. It goes
    // first: when it fails, the plan still names the old card, and the next try finds both.
    if (scheduleId && plannedChange) {
      const withCard = { id, scheduleId, defaultPaymentMethodId: card };
      const planned = await stripe.schedulePlanChange(withCard, plannedChange);
      answers.push(planned);
      if (planned.isFailure) continue;
    }
    answers.push(await stripe.updateSubscription(id, { defaultPaymentMethodId: card }));
  }
  answers.forEach((answer) => valueOf(answer));
  return now.length === all.length;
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
 * The default card pays for that plan from now on.
 */
export async function freePlansOfCard(
  stripe: DefaultCardStripe,
  customerId: string,
  { card, instead }: { card: string; instead: string }
): Promise<void> {
  const namesIt: Concerns = (plan) => plan.defaultPaymentMethodId === card;
  if (!(await chargePlansTo(stripe, customerId, instead, namesIt))) {
    refuse(PLAN_CHANGE_AT_BANK_MESSAGE);
  }
}

// ─── After a purchase ────────────────────────────────────────────────────────

/** What a purchase writes on the plan before it is paid: the default card of that moment. */
export async function cardLabel(
  stripe: Pick<DefaultCardStripe, 'getCustomer'>,
  customerId: string
): Promise<Record<string, string>> {
  const { card = NONE, choice } = await defaultOf(stripe, customerId);
  return { defaultCardBefore: card, defaultCardChoice: choice };
}

/** The request without what is noted on it at that moment, which says nothing about what is bought. */
export function withoutLabels(form: string): URLSearchParams {
  const values = new URLSearchParams(form);
  values.delete('metadata[defaultCardBefore]');
  values.delete('metadata[defaultCardChoice]');
  values.delete('metadata[confirmedTotal]');
  return values;
}

/**
 * A purchase is paid. The plan names the card that paid, and goes on with it. That card also becomes
 * the default when this is the customer's only plan and the default is still the one of that moment.
 * With another plan the default stays: a purchase changes no other plan's card. Only once it is paid:
 * a card that was refused must not replace the one that works. Doing it twice changes nothing.
 *
 * While the payment waited, the plan could not be moved. So it follows now when the customer has
 * chosen a default card since, or has removed the card that paid. Says whether all of it is done.
 */
export async function settleCardOfPurchase(
  stripe: DefaultCardStripe,
  customerId: string,
  { id, defaultPaymentMethodId: paidWith, metadata = {} }: Omit<PlanWithCard, 'status'>
): Promise<boolean> {
  const {
    defaultCardBefore: before,
    defaultCardChoice: choiceBefore = NONE,
    tenantSlug,
  } = metadata;
  if (!before || tenantSlug || !paidWith) return true;
  const { card: now, choice } = await defaultOf(stripe, customerId);
  if (now === paidWith) return true;
  const isBought: Concerns = (plan) => plan.id === id;
  const isRemoved = valueOf(await stripe.getPaymentMethod(paidWith))?.customerId !== customerId;
  if (choice !== choiceBefore || isRemoved) {
    return !now || chargePlansTo(stripe, customerId, now, isBought);
  }
  if ((now ?? NONE) !== before) return true;
  const plans = valueOf(await stripe.listSubscriptions(customerId));
  const isOther = (plan: PlanWithCard) => isNoPortal(plan) && !isBought(plan);
  if (!plans.some((plan) => isOther(plan) && isCharged(plan))) {
    valueOf(await stripe.updateCustomer(customerId, { defaultPaymentMethodId: paidWith }));
  }
  return true;
}
