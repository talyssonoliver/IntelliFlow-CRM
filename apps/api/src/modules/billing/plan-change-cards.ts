/**
 * The other card of a plan change (#1697): the administrator's own, or one typed for this payment.
 *
 * While the change is made that card is on the plan, because Stripe charges a change to the plan's
 * card only. A typed card is also saved on the customer who pays for the plan, who may be a
 * colleague: Stripe charges no other. A change is over only when the plan has its own card back and
 * the typed one is off that customer. Until then its row stays open, which is what the next event
 * and the next plan action find, and what keeps the typed card out of the colleague's hands.
 */

import { TRPCError } from '@trpc/server';
import type { Prisma, PrismaClient } from '@intelliflow/db';
import {
  CARD_FOR_ONE_PAYMENT_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
} from '@intelliflow/validators';
import { dbTime } from './db-clock';
import { defaultOf } from './default-card';
import { alarm, refuse, valueOf } from './one-subscription';
import type { PlanChangeStripe, PlanInStripe } from './plan-change-stand';
import { planChangeIn, type CardsOfChange, type PlanChange } from './plan-change-request';

/** What of a change's payment is still to be taken back. */
export interface CardsLeft {
  /** The other card may still be on the plan. */
  cardStays: boolean;
  /** The typed card may still be saved on the customer. */
  typedStays: boolean;
}
/** Called before each step at Stripe: nobody else may work on this change meanwhile. */
export type KeepHold = () => Promise<void>;

/** It has ended, so nothing is charged to it again, and Stripe takes no other card for it. */
const ENDED = new Set(['canceled', 'incomplete_expired']);
export const hasEnded = ({ status }: PlanInStripe): boolean => ENDED.has(status);

/** The administrator's own card, when it is another one than the plan's, or undefined. */
export type OwnCard = (plan: PlanInStripe) => Promise<string | undefined>;

/** Refuses a card that an open change of any other workspace holds for its own payment. */
export type RefuseTyped = (card: string) => Promise<void>;

/** Before any payment is tried, so nobody reads that one did not go through. */
const refuseCard = (): never => {
  throw new TRPCError({ code: 'BAD_REQUEST', message: PLAN_CHANGE_CARD_UNUSABLE_MESSAGE });
};

/**
 * The card this change is paid with: `own` default, or the one the customer typed. Written down
 * before Stripe is asked to save it, so that it is taken off again whatever happens next.
 */
export async function cardsFor(
  stripe: PlanChangeStripe,
  plan: PlanInStripe,
  {
    otherCard,
    own,
    isPayer,
    refuseTyped,
  }: { otherCard: string; own: OwnCard; isPayer: boolean; refuseTyped: RefuseTyped }
): Promise<CardsOfChange> {
  const ofPlan = plan.defaultPaymentMethodId ?? null;
  if (otherCard === 'own') return { paying: (await own(plan)) ?? refuseCard(), ofPlan };
  await refuseTyped(otherCard);
  const card = valueOf(await stripe.getPaymentMethod(otherCard));
  if (!card) return refuseCard();
  if (!card.customerId) {
    return { paying: otherCard, ofPlan, typed: true, savedOn: plan.customerId };
  }
  // Someone has saved this one, so it stays saved. Nobody picks the card of another person.
  if (!isPayer || card.customerId !== plan.customerId) return refuseCard();
  return { paying: otherCard, ofPlan };
}

/** Saves the typed card on the customer who pays for the plan: Stripe charges no other. */
export async function saveTypedCard(
  stripe: PlanChangeStripe,
  customerId: string,
  { cards }: PlanChange
): Promise<void> {
  if (!cards?.typed) return;
  const saved = await stripe.attachPaymentMethod(cards.paying, customerId);
  if (saved.isFailure) refuseCard();
}

/** Puts the other card on the plan for this change, and makes sure that it is the one to charge. */
export async function useOtherCard(
  stripe: PlanChangeStripe,
  { cards, subscriptionId }: PlanChange
): Promise<void> {
  if (!cards) return;
  await stripe.updateSubscription(subscriptionId, { defaultPaymentMethodId: cards.paying });
  const now = valueOf(await stripe.getSubscription(subscriptionId));
  if (now?.defaultPaymentMethodId !== cards.paying) refuseCard();
}

/**
 * The card the plan is to have when the change is over: the default when the payer has chosen one
 * since, and otherwise its own instead of the one that paid. A card that somebody has put on the plan
 * meanwhile stays.
 */
async function cardToHave(
  stripe: PlanChangeStripe,
  plan: PlanInStripe,
  { cards, choice }: PlanChange
): Promise<string | null> {
  const now = plan.defaultPaymentMethodId ?? null;
  if (choice !== undefined) {
    const payers = await defaultOf(stripe, plan.customerId);
    if (payers.choice !== choice && payers.card) return payers.card;
  }
  return cards && now === cards.paying ? cards.ofPlan : now;
}

/** Gives the plan the card it is to have. Says whether it has that. */
async function restoreCard(stripe: PlanChangeStripe, change: PlanChange): Promise<boolean> {
  const { subscriptionId } = change;
  const missing = async () => {
    const plan = valueOf(await stripe.getSubscription(subscriptionId));
    if (!plan || hasEnded(plan)) return undefined;
    const card = await cardToHave(stripe, plan, change);
    return card === (plan.defaultPaymentMethodId ?? null) ? undefined : { card };
  };
  try {
    const wanted = await missing();
    if (!wanted) return true;
    await stripe.updateSubscription(subscriptionId, { defaultPaymentMethodId: wanted.card });
    if (!(await missing())) return true;
    throw new Error('Stripe did not take the card of the plan back');
  } catch (error) {
    const message = 'The card of a plan could not be put back after a plan change';
    alarm(message, { subscriptionId }, error);
    return false;
  }
}

/**
 * Takes a card typed for one payment off the customer again. Says whether that customer is without it:
 * one that somebody else has saved is theirs, and stays with them.
 */
async function removeTypedCard(
  stripe: PlanChangeStripe,
  subscriptionId: string,
  { paying: card, savedOn }: CardsOfChange
): Promise<boolean> {
  const isOff = async () => {
    const has = valueOf(await stripe.getPaymentMethod(card))?.customerId;
    // Rows written before it was kept do not say who it is saved on.
    return !has || (!!savedOn && has !== savedOn);
  };
  try {
    if (await isOff()) return true;
    await stripe.detachPaymentMethod(card);
    if (await isOff()) return true;
    throw new Error('Stripe still has the card saved');
  } catch (error) {
    alarm('A card typed for one payment could not be removed', { subscriptionId }, error);
    return false;
  }
}

/** Puts the plan's own card back, and then removes the typed one: a plan must not name a lost card. */
export async function takeCardsBack(
  stripe: PlanChangeStripe,
  change: PlanChange,
  keepHold: KeepHold
): Promise<CardsLeft> {
  const { cards, subscriptionId } = change;
  if (!cards && change.choice === undefined) return { cardStays: false, typedStays: false };
  await keepHold();
  const cardStays = !(await restoreCard(stripe, change));
  if (!cards?.typed || cardStays) return { cardStays, typedStays: !!cards?.typed };
  await keepHold();
  return { cardStays, typedStays: !(await removeTypedCard(stripe, subscriptionId, cards)) };
}

/** The changes still open for this Stripe customer that another card pays for, in any workspace. */
async function paidWithOther(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  stripeCustomerId: string,
  isOpen: Prisma.BillingCheckoutAttemptWhereInput = { state: 'ASKING' }
): Promise<(PlanChange & { cards: CardsOfChange })[]> {
  const rows = await db.billingCheckoutAttempt.findMany({
    where: { stripeCustomerId, ...isOpen },
    select: { request: true },
  });
  return rows.flatMap(({ request }) => {
    const change = planChangeIn(request);
    return change?.cards ? [{ ...change, cards: change.cards }] : [];
  });
}

const cardsHeld = async (...of: Parameters<typeof paidWithOther>): Promise<CardsOfChange[]> =>
  (await paidWithOther(...of)).map(({ cards }) => cards);

/** Longer than a list of cards is on its way. */
const JUST_CLOSED_MS = 10 * 60_000;

/**
 * Leaves out cards typed for one payment: they are not this customer's to see or to use. The list may
 * have been read before the change was over and its card taken off.
 */
export async function withoutTypedCards<T extends { id: string }>(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  stripeCustomerId: string,
  saved: T[]
): Promise<T[]> {
  const held = await cardsHeld(db, stripeCustomerId, {
    OR: [{ state: 'ASKING' }, { settledAt: { gte: dbTime(-JUST_CLOSED_MS) } }],
  });
  const typed = new Set(held.filter((cards) => cards.typed).map(({ paying }) => paying));
  return saved.filter(({ id }) => !typed.has(id));
}

/**
 * `RefuseTyped` for one workspace: the other change takes the card off again. Two that begin together
 * have both written down the card they want before either looks here, so at most one goes on. `db` must
 * see every workspace: the one a request is limited to would never find the other change.
 */
export async function refuseTypedElsewhere(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  tenantId: string,
  card: string
): Promise<void> {
  const rows = await db.billingCheckoutAttempt.findMany({
    where: { state: 'ASKING', request: { contains: card } },
    select: { tenantId: true, request: true },
  });
  const isHeld = rows.some((row) => {
    const change = row.tenantId === tenantId ? undefined : planChangeIn(row.request);
    const { cards, otherCard } = change ?? {};
    return cards ? cards.typed && cards.paying === card : otherCard === card;
  });
  if (isHeld) refuse(CARD_FOR_ONE_PAYMENT_MESSAGE);
}

/** Refuses to keep a card that was typed for one payment. */
export async function refuseTypedCard(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  stripeCustomerId: string,
  card: string
): Promise<void> {
  const held = await cardsHeld(db, stripeCustomerId);
  if (held.some(({ typed, paying }) => typed && paying === card)) {
    refuse(CARD_FOR_ONE_PAYMENT_MESSAGE);
  }
}

/**
 * Whether a plan's own card is not on it now, because an open change is paid with another. Such a plan
 * is not given a new card: the change could be charged to that one. It gets it when the change ends.
 */
export async function plansWithOtherCard(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  stripeCustomerId: string
): Promise<Set<string>> {
  const open = await paidWithOther(db, stripeCustomerId);
  // One without a choice was begun before they were written down, and would not find it.
  return new Set(
    open.filter(({ choice }) => choice !== undefined).map((change) => change.subscriptionId)
  );
}

/** Refuses to remove a card that an open change pays with, or has to put back on the plan. */
export async function refuseCardInUse(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  stripeCustomerId: string,
  card: string
): Promise<void> {
  const held = await cardsHeld(db, stripeCustomerId);
  if (held.some(({ paying, ofPlan }) => paying === card || ofPlan === card)) {
    refuse(PLAN_BEING_CHANGED_MESSAGE);
  }
}
