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
  CARD_UNCLEAR_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
} from '@intelliflow/validators';
import { dbTime } from './db-clock';
import { defaultOf } from './default-card';
import {
  HELD_AFTER_FAILURE_MS,
  NOT_TAKEN,
  REFUSALS,
  alarm,
  failureOf,
  isNotSent,
  isWithin,
  refuse,
  refuseNotSent,
  valueOf,
  type Answer,
} from './one-subscription';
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
 * Nobody knows whether Stripe saved the card, or put it on the plan. It can still do that, so the row
 * stays open until no request can be on its way any more.
 */
export class CardUnclearError extends TRPCError {
  constructor() {
    super({ code: 'CONFLICT', message: CARD_UNCLEAR_MESSAGE });
  }
}

/** Only a clear no from Stripe says something about the card. */
function refuseFor(answer: Answer<unknown>): never {
  const failure = failureOf(answer);
  const { code = '' } = failure;
  if (REFUSALS.has(code)) return refuseCard();
  if (isNotSent(failure)) return refuseNotSent();
  if (NOT_TAKEN.has(code)) return refuse(PAYER_IS_BUSY_MESSAGE);
  throw new CardUnclearError();
}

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
  if (saved.isFailure) refuseFor(saved);
}

/** Puts the other card on the plan for this change, and makes sure that it is the one to charge. */
export async function useOtherCard(
  stripe: PlanChangeStripe,
  { cards, subscriptionId }: PlanChange
): Promise<void> {
  if (!cards) return;
  const card = { defaultPaymentMethodId: cards.paying };
  const answer = await stripe.updateSubscription(subscriptionId, card);
  const now = await stripe.getSubscription(subscriptionId);
  if (!now.isFailure && now.value?.defaultPaymentMethodId === cards.paying) return;
  if (answer.isFailure) refuseFor(answer);
  valueOf(now);
  refuseCard();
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

/** Stripe does not take the card for the plan, and will not later. */
class CardRefusedError extends Error {}

/** Gives the plan the card it is to have, and makes sure that it has that. */
async function putCard(
  stripe: PlanChangeStripe,
  subscriptionId: string,
  cardFor: (plan: PlanInStripe) => Promise<string | null>
): Promise<void> {
  const missing = async () => {
    const plan = valueOf(await stripe.getSubscription(subscriptionId));
    if (!plan || hasEnded(plan)) return undefined;
    const card = await cardFor(plan);
    return card === (plan.defaultPaymentMethodId ?? null) ? undefined : { card };
  };
  const wanted = await missing();
  if (!wanted) return;
  const answer = await stripe.updateSubscription(subscriptionId, {
    defaultPaymentMethodId: wanted.card,
  });
  if (!(await missing())) return;
  const isRefused = answer.isFailure && REFUSALS.has(failureOf(answer).code ?? '');
  const message = 'Stripe did not take the card of the plan back';
  throw isRefused ? new CardRefusedError(message) : new Error(message);
}

/** Older than any payment Stripe still waits for: it drops a change after 23 hours. */
export const isDayOld = ({ prorationDate }: PlanChange): boolean =>
  !isWithin(HELD_AFTER_FAILURE_MS, new Date(prorationDate * 1_000));

/**
 * Tells a person of something about an open change, once: it is noted on the change, which its row
 * gets when this work ends.
 */
export function tellOnce(
  change: PlanChange,
  message: string,
  details: Record<string, string | undefined>,
  cause?: unknown
): void {
  if (change.told?.includes(message)) return;
  change.told = [...(change.told ?? []), message];
  alarm(message, { subscriptionId: change.subscriptionId, ...details }, cause);
}

/** Gives the plan the card it is to have. Says whether that is settled. */
async function restoreCard(stripe: PlanChangeStripe, change: PlanChange): Promise<boolean> {
  try {
    await putCard(stripe, change.subscriptionId, (plan) => cardToHave(stripe, plan, change));
    return true;
  } catch (error) {
    tellOnce(change, 'The card of a plan could not be put back after a plan change', {}, error);
    change.cardFailedAt ??= dbTime().getTime();
    const isYoung = isWithin(HELD_AFTER_FAILURE_MS, new Date(change.cardFailedAt));
    // A card typed for this payment may be somebody else's, so that one does not wait for a day.
    const isHopeless = !!change.cards?.typed && error instanceof CardRefusedError;
    return isYoung && !isHopeless ? false : useDefaultCard(stripe, change);
  }
}

/**
 * The plan's own card does not come back, so the payer's default pays from now on. Without one, the
 * card that paid stays, unless it was typed for this payment: then the plan needs another first.
 */
async function useDefaultCard(stripe: PlanChangeStripe, change: PlanChange): Promise<boolean> {
  const { cards, subscriptionId } = change;
  try {
    await putCard(stripe, subscriptionId, async (plan) => {
      const now = plan.defaultPaymentMethodId ?? null;
      if (now !== cards?.paying) return now;
      const { card } = await defaultOf(stripe, plan.customerId);
      if (card) return card;
      throw new CardRefusedError('The payer has no default card');
    });
    return true;
  } catch (error) {
    if (!(error instanceof CardRefusedError)) return false;
    if (!cards?.typed) return true;
    const message = 'A plan is charged to a card of somebody else, and its payer has no other';
    tellOnce(change, message, {}, error);
    return false;
  }
}

/**
 * Takes a card typed for one payment off the customer again. Says whether that customer is without it:
 * one that somebody else has saved is theirs, and stays with them.
 */
async function removeTypedCard(
  stripe: PlanChangeStripe,
  change: PlanChange,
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
    tellOnce(change, 'A card typed for one payment could not be removed', {}, error);
    return false;
  }
}

/** Puts the plan's own card back, and then removes the typed one: a plan must not name a lost card. */
export async function takeCardsBack(
  stripe: PlanChangeStripe,
  change: PlanChange,
  keepHold: KeepHold
): Promise<CardsLeft> {
  const { cards } = change;
  if (!cards && change.choice === undefined) return { cardStays: false, typedStays: false };
  await keepHold();
  const cardStays = !(await restoreCard(stripe, change));
  if (!cards?.typed || cardStays) return { cardStays, typedStays: !!cards?.typed };
  await keepHold();
  return { cardStays, typedStays: !(await removeTypedCard(stripe, change, cards)) };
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
  if (isHeld) refuseCard();
}

/** Whether the card was typed for one payment that is not over: it is not this customer's to use. */
export async function isTypedCard(
  db: Pick<PrismaClient, 'billingCheckoutAttempt'>,
  stripeCustomerId: string,
  card: string
): Promise<boolean> {
  const held = await cardsHeld(db, stripeCustomerId);
  return held.some(({ typed, paying }) => typed && paying === card);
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
