/**
 * A workspace has one plan subscription at most (#1697), and a customer pays once.
 *
 * An attempt to buy is written down before Stripe is asked, and its id is Stripe's idempotency key.
 * The open attempt is also the workspace's lock (a partial unique index), so nothing holds a
 * database connection while Stripe answers. When an answer is lost we look for the subscription by
 * the attempt's id before anything else is started.
 *
 * Stripe is asked what the workspace has, not our table: a subscription started a second ago is not
 * in the table until its webhook arrives. A first payment that was refused, or left at the bank, is
 * closed for good before the next one starts, so it cannot be paid later and become a second plan.
 *
 * `db` is the plain client: members whose home is another workspace count too. Every query names
 * its workspace or user.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { Prisma, type PrismaClient } from '@intelliflow/db';
import {
  ALREADY_SUBSCRIBED_MESSAGE,
  CARD_NOT_CHARGED_MESSAGE,
  CHECKOUT_RUNNING_MESSAGE,
  EARLIER_CHANGE_NOT_CLOSED_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  PAYMENT_HELD_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PURCHASE_BY_HAND_MESSAGE,
  UNKNOWN_SUBSCRIPTION_MESSAGE,
} from '@intelliflow/validators';
import { captureException } from '../../tracing/sentry';
import { CustomerBusyError, underCustomerLock } from './customer-lock';
import { dbTime, freeSince, readDbClock } from './db-clock';
import { cardLabel, mayUseCard, withoutLabels } from './default-card';
import { lookAgainSoon } from './look-again';
import { isTypedCard } from './plan-change-cards';
import { PLAN_CHANGE_MARK, planChangeIn } from './plan-change-request';

export type Db = Pick<
  PrismaClient,
  'user' | 'stripeSubscription' | 'billingCheckoutAttempt' | '$queryRaw' | '$executeRaw'
>;

export interface StripeFailure {
  message: string;
  code?: string;
  reason?: string;
  retryAfterSeconds?: number;
  /** Stripe answered with a failure of its own (5xx). */
  stripeFailed?: boolean;
}
export type Answer<T> =
  | { isFailure: false; value: T }
  | { isFailure: boolean; value?: T; error?: StripeFailure };

export interface FoundSubscription {
  id: string;
  status: string;
  priceId: string;
  priceMetadata?: Record<string, string>;
  quantity?: number;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd?: boolean;
  metadata?: Record<string, string>;
  latestInvoicePaymentIntentClientSecret?: string;
  latestInvoice?: {
    id: string;
    status: string;
    paymentStatus?: string;
    givenBack?: number;
    /** Before credit, in minor units. */
    total?: number;
    billingReason?: string;
    /** What we did about giving it back. */
    note?: string;
  };
  defaultPaymentMethodId?: string;
}

export interface SubscriptionOrder {
  customerId: string;
  priceId: string;
  defaultPaymentMethodId: string;
  promotionCodeId?: string;
  metadata: Record<string, string>;
}

export interface CheckoutStripe {
  createCustomer(
    params: { email?: string; name?: string; metadata?: Record<string, string> },
    idempotencyKey?: string
  ): Promise<Answer<{ id: string }>>;
  listSubscriptions(
    customerId: string,
    options?: { withPayment?: boolean; ended?: boolean }
  ): Promise<Answer<FoundSubscription[]>>;
  getSubscription(subscriptionId: string): Promise<Answer<FoundSubscription | null>>;
  cancelSubscription(subscriptionId: string): Promise<Answer<unknown>>;
  voidInvoice(invoiceId: string): Promise<Answer<unknown>>;
  attachPaymentMethod(paymentMethodId: string, customerId: string): Promise<Answer<unknown>>;
  /** Null: there is no such card. Without a customer, nobody has it saved. */
  getPaymentMethod(paymentMethodId: string): Promise<Answer<{ customerId?: string } | null>>;
  getCustomer(id: string): Promise<
    Answer<{
      defaultPaymentMethodId?: string;
      metadata?: Record<string, string>;
      /** More than zero: the customer owes it, and the next bill takes it too. */
      balance?: number;
    } | null>
  >;
  /** Somebody added an amount to the next bill of this customer. */
  hasWaitingItem(customerId: string): Promise<Answer<boolean>>;
  subscriptionForm(order: SubscriptionOrder): string;
  sendSubscription(form: string, idempotencyKey: string): Promise<Answer<FoundSubscription>>;
}

export interface Buyer {
  userId: string;
  tenantId: string;
  email: string;
  name?: string | null;
  stripeCustomerId?: string | null;
}

/** How long Stripe is asked again when it does not answer, while the customer waits. */
const ASK_FOR_MS = 45_000;
/** Past it someone else may take the attempt over. No step has more than three calls of 20 s. */
const HOLD_MS = 75_000;
/**
 * A request can still be on its way to Stripe this long after it was sent: the 20 s limit of one
 * call and a wide margin. Later, a subscription it made is in the customer's list. Sending the
 * request again after this time could charge for a plan the customer has since given up.
 */
export const IN_FLIGHT_MS = 5 * 60_000;
/**
 * A request Stripe answered with a failure of its own may still be finished by Stripe later, so its
 * absence from the list proves nothing yet. The attempt is held for a day, which is also how long
 * Stripe repeats that answer for the key. `releaseHeldAttempt` ends it sooner. So is one whose end
 * nobody saw, because this process or the database stopped.
 */
export const HELD_AFTER_FAILURE_MS = 24 * 60 * 60_000;
/** How long one event has to tell us of a late payment before another may. */
const TELLING_MS = 60_000;

export function refuse(message: string): never {
  throw new TRPCError({ code: 'CONFLICT', message });
}

/** Something a person must look at in Stripe. A log line alone would reach nobody. */
export function alarm(
  message: string,
  details: Record<string, string | undefined>,
  cause?: unknown
) {
  console.error(`[Billing] ${message}`, { ...details, cause });
  captureException(new Error(message, { cause }), {
    tags: { area: 'billing-checkout' },
    extra: details,
  });
}

export function failureOf(answer: Answer<unknown>): StripeFailure {
  return ('error' in answer && answer.error) || { message: 'Stripe did not answer' };
}

/** The lock was lost before the request went out, so Stripe never heard of it. */
export const isNotSent = ({ code }: Pick<StripeFailure, 'code'>): boolean =>
  code === 'STRIPE_NOT_SENT';

/** The payment that the work of this moment is about, once it may have been asked for. */
const payments = new AsyncLocalStorage<Held>();

/**
 * The one place that says what a request that was held back means for the customer. Stripe never heard
 * of it, so nothing was charged. That is so only until a request that may charge has gone out for this
 * payment: after it, nobody may say so, and `mayHaveCharged` raises the alarm.
 */
export function refuseNotSent(): never {
  if (payments.getStore()?.charged) throw new Error('A request was held back after a payment');
  return refuse(PAYER_IS_BUSY_MESSAGE);
}

export function valueOf<T>(answer: Answer<T>): T {
  if (answer.isFailure) {
    if (isNotSent(failureOf(answer))) refuseNotSent();
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: failureOf(answer).message });
  }
  return answer.value as T;
}

/**
 * The buyer's Stripe customer. Two checkouts at once ask with one key, so the second is told to wait
 * and then finds the first one's. Stripe repeats a failure of its own for a day for the same key, so
 * the second request uses a new one: a customer too many holds nothing and is charged nothing.
 */
export async function customerOf(db: Db, stripe: CheckoutStripe, buyer: Buyer): Promise<string> {
  // The session is as old as the page, so the stored customer is read again.
  const stored = () =>
    db.user.findUnique({ where: { id: buyer.userId }, select: { stripeCustomerId: true } });
  const known = buyer.stripeCustomerId ?? (await stored())?.stripeCustomerId;
  if (known) return known;
  const params = {
    email: buyer.email,
    name: buyer.name || undefined,
    metadata: { userId: buyer.userId, tenantId: buyer.tenantId },
  };
  const values = createHash('sha256').update(JSON.stringify(params)).digest('hex').slice(0, 16);
  let answer = await stripe.createCustomer(params, `customer-${buyer.userId}-${values}`);
  if (answer.isFailure && !REFUSALS.has(failureOf(answer).code ?? '')) {
    await pause(1_000);
    const meanwhile = (await stored())?.stripeCustomerId;
    if (meanwhile) return meanwhile;
    answer = await stripe.createCustomer(params, randomUUID());
  }
  const customer = valueOf(answer);
  // Only the first one is kept: another checkout may have stored its customer meanwhile.
  await db.user.updateMany({
    where: { id: buyer.userId, stripeCustomerId: null },
    data: { stripeCustomerId: customer.id },
  });
  return (await stored())?.stripeCustomerId ?? customer.id;
}

// ─── What the workspace has ──────────────────────────────────────────────────

/**
 * Every Stripe customer that may hold this workspace's plan: its people's, also those whose home is
 * another workspace and those who left, past payers', and those of earlier attempts: a payment may
 * have gone through for someone who was deleted before our table heard of it. The person asking comes
 * first. Checkout and everything done to a plan ask here, so neither knows of a plan the other misses.
 */
export async function payersOf(
  db: Db,
  { tenantId, stripeCustomerId }: { tenantId: string; stripeCustomerId?: string | null }
): Promise<string[]> {
  const people = await db.user.findMany({
    where: {
      stripeCustomerId: { not: null },
      OR: [{ tenantId }, { memberships: { some: { tenantId } } }],
    },
    select: { stripeCustomerId: true },
  });
  const payers = await db.stripeSubscription.findMany({
    where: { tenantId, tenantSlug: null },
    select: { stripeCustomerId: true },
    distinct: ['stripeCustomerId'],
  });
  const tried = await db.billingCheckoutAttempt.findMany({
    where: { tenantId },
    select: { stripeCustomerId: true },
    distinct: ['stripeCustomerId'],
  });
  const rows = [{ stripeCustomerId }, ...payers, ...tried, ...people];
  return [...new Set(rows.flatMap((row) => row.stripeCustomerId ?? []))];
}

type Labelled = Pick<FoundSubscription, 'id' | 'metadata'>;

/**
 * Splits off this workspace's own plans. A client portal's subscription is never one. A subscription
 * without a workspace label belongs to the workspace our own table names, and to nobody otherwise.
 */
async function sortOut<T extends Labelled>(
  db: Pick<Db, 'stripeSubscription'>,
  subscriptions: T[],
  tenantId: string
): Promise<{ own: T[]; unknown: T[] }> {
  const plans = subscriptions.filter(({ metadata }) => !metadata?.tenantSlug);
  const unlabelled = plans.filter(({ metadata }) => !metadata?.tenantId);
  const rows = unlabelled.length
    ? await db.stripeSubscription.findMany({
        where: { stripeSubscriptionId: { in: unlabelled.map(({ id }) => id) } },
        select: { stripeSubscriptionId: true, tenantId: true, tenantSlug: true },
      })
    : [];
  const recorded = new Map(rows.map((row) => [row.stripeSubscriptionId, row]));
  return {
    own: plans.filter(({ id, metadata }) => {
      const row = recorded.get(id);
      return (metadata?.tenantId ?? (row && !row.tenantSlug ? row.tenantId : null)) === tenantId;
    }),
    unknown: unlabelled.filter(({ id }) => !recorded.has(id)),
  };
}

export async function plansOfWorkspace<T extends Labelled>(
  db: Pick<Db, 'stripeSubscription'>,
  subscriptions: T[],
  tenantId: string
): Promise<T[]> {
  return (await sortOut(db, subscriptions, tenantId)).own;
}

/** Statuses of a subscription that is in use or can come back: a second one must not start. */
const TAKEN = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused']);
/** The first payment went through, or is about to: the subscription becomes active by itself. */
export const SETTLING = new Set(['processing', 'requires_capture', 'succeeded']);

export function isSettling({ status, latestInvoice }: FoundSubscription): boolean {
  const { status: invoice, paymentStatus } = latestInvoice ?? {};
  return status === 'incomplete' && (invoice === 'paid' || SETTLING.has(paymentStatus ?? ''));
}

async function subscriptionsOf(
  stripe: CheckoutStripe,
  customer: string,
  options: { ended?: boolean } = {}
): Promise<FoundSubscription[]> {
  const answer = await stripe.listSubscriptions(customer, { withPayment: true, ...options });
  // An id from another Stripe account holds no subscription here, and must not stop everyone.
  if (answer.isFailure && failureOf(answer).reason === 'resource_missing') return [];
  return valueOf(answer);
}

/**
 * Closes a subscription whose first payment never went through, by making its invoice void: nobody
 * can pay that later, and Stripe ends the subscription as `incomplete_expired`. Not cancelled, which
 * would look like a customer who leaves. Stripe refuses to void an invoice paid a moment ago. The
 * subscription is read again: should it be active after all, it is cancelled and nothing starts.
 */
async function closeUnfinished(stripe: CheckoutStripe, plan: FoundSubscription): Promise<void> {
  if (plan.latestInvoice && plan.latestInvoice.status !== 'void') {
    const voided = await stripe.voidInvoice(plan.latestInvoice.id);
    if (voided.isFailure) refuse(CHECKOUT_RUNNING_MESSAGE);
  }
  const now = valueOf(await stripe.getSubscription(plan.id));
  if (now && TAKEN.has(now.status)) {
    valueOf(await stripe.cancelSubscription(plan.id));
    refuse(CHECKOUT_RUNNING_MESSAGE);
  }
}

// ─── The attempt ─────────────────────────────────────────────────────────────

/** An attempt this process works on. `until` is its claim: whoever moves it on owns the attempt. */
export interface Held {
  id: string;
  tenantId: string;
  customerId: string;
  request: string;
  until: Date;
  askedAt: Date | null;
  /** Set: it stays held for a day, because Stripe failed on it or nobody saw the end of it. */
  stripeFailedAt: Date | null;
  /** We were told that it is held. */
  told: boolean;
  /** A request went out and nobody knows what became of it: a refusal of a later one says nothing. */
  unclear: boolean;
  /** A request that may have charged went out. Unlike `unclear` it stays, whatever Stripe says next. */
  charged: boolean;
  /** An operator ends it, who has checked Stripe: nothing is waited for any more. */
  byHand?: boolean;
}

/** Every change goes through here: only while the attempt is open and still ours. */
export async function change(
  db: Db,
  held: Held,
  data: Prisma.BillingCheckoutAttemptUpdateManyMutationInput
): Promise<boolean> {
  const { id, tenantId, until } = held;
  const { count } = await db.billingCheckoutAttempt.updateMany({
    where: { id, tenantId, state: 'ASKING', workedOnUntil: until },
    data,
  });
  return count === 1;
}

async function keep(
  db: Db,
  held: Held,
  more: { askedAt?: Date; stripeFailedAt?: Date | null } = {}
): Promise<boolean> {
  const until = dbTime(HOLD_MS);
  const kept = await change(db, held, { workedOnUntil: until, ...more });
  if (kept) held.until = until;
  return kept;
}

/**
 * Before each request to Stripe: the attempt is written down as held already, and only a known result
 * takes that back. So nothing has to be written after a failure, when this process or the database
 * may be gone. The same time twice means that nobody was told of the hold: see `heldFrom`.
 */
export async function keepToAsk(db: Db, held: Held): Promise<boolean> {
  const askedAt = dbTime();
  const stripeFailedAt = held.told ? held.stripeFailedAt : askedAt;
  const kept = await keep(db, held, { askedAt, stripeFailedAt });
  if (kept) held.askedAt = askedAt;
  return kept;
}

/** Before each step that changes something at Stripe: still ours, for one step more. */
export async function hold(db: Db, held: Held): Promise<void> {
  if (!(await keep(db, held))) refuse(CHECKOUT_RUNNING_MESSAGE);
}

export const settle = (db: Db, held: Held, stripeSubscriptionId: string) =>
  change(db, held, { state: 'SETTLED', stripeSubscriptionId, settledAt: dbTime() });
export const fail = (db: Db, held: Held) =>
  change(db, held, { state: 'FAILED', settledAt: dbTime(), workedOnUntil: freeSince() });
/** Ends one that made nothing. The webhook may have settled it since we looked: then nothing starts. */
async function endUnmade(db: Db, held: Held): Promise<void> {
  if (!(await fail(db, held))) refuse(CHECKOUT_RUNNING_MESSAGE);
}
/** Leaves it open for the next try, which looks first. */
export const leaveOpen = (db: Db, held: Held) => change(db, held, { workedOnUntil: freeSince() });

/** The webhook brought the subscription of an attempt: it settles it, and never asks Stripe for one. */
export async function settleAttemptOf(
  db: Pick<Db, 'billingCheckoutAttempt' | '$queryRaw'>,
  tenantId: string,
  subscription: { id: string; attemptId?: string; status?: string }
): Promise<void> {
  const { id: stripeSubscriptionId, attemptId, status } = subscription;
  if (!attemptId) return;
  await readDbClock(db);
  const { count } = await db.billingCheckoutAttempt.updateMany({
    where: { id: attemptId, tenantId, state: 'ASKING' },
    data: { state: 'SETTLED', stripeSubscriptionId, settledAt: dbTime() },
  });
  if (count > 0 || !TAKEN.has(status ?? '')) return;
  const givenUp = { id: attemptId, tenantId, state: 'FAILED' as const, stripeSubscriptionId: null };
  // One event at a time raises the alarm. It is written down after that, so that its later events
  // (renewals, changes) do not raise it again: should we stop in between, it comes twice, not never.
  const { count: mine } = await db.billingCheckoutAttempt.updateMany({
    where: { ...givenUp, workedOnUntil: { lte: dbTime() } },
    data: { workedOnUntil: dbTime(TELLING_MS) },
  });
  if (mine === 0) {
    const untold = await db.billingCheckoutAttempt.findFirst({
      where: givenUp,
      select: { id: true },
    });
    if (untold) throw new Error('Another event reports this late payment: this must be sent again');
    return;
  }
  alarm('A payment we had given up went through: check for a second plan', {
    tenantId,
    attemptId,
    stripeSubscriptionId,
  });
  await db.billingCheckoutAttempt.updateMany({ where: givenUp, data: { stripeSubscriptionId } });
}

/** The purchase of this plan, while nobody has decided which card pays for it from now on. */
const cardOpenOf = (stripeSubscriptionId: string) => ({
  ...{ stripeSubscriptionId, state: 'SETTLED' as const, cardSettledAt: null },
  NOT: { request: { startsWith: PLAN_CHANGE_MARK } },
});

export async function isCardOpen(
  db: Pick<Db, 'billingCheckoutAttempt'>,
  stripeSubscriptionId: string
): Promise<boolean> {
  const where = cardOpenOf(stripeSubscriptionId);
  return (await db.billingCheckoutAttempt.findFirst({ where, select: { id: true } })) !== null;
}

/** Which card pays was decided for this purchase already, and stays so. */
export async function isCardSettled(
  db: Pick<Db, 'billingCheckoutAttempt'>,
  stripeSubscriptionId: string
): Promise<boolean> {
  const where = { ...cardOpenOf(stripeSubscriptionId), cardSettledAt: { not: null } };
  return (await db.billingCheckoutAttempt.findFirst({ where, select: { id: true } })) !== null;
}

/** Says whether it was still open: only one of those who ask hears that. */
export async function noteCardSettled(
  db: Pick<Db, 'billingCheckoutAttempt' | '$queryRaw'>,
  stripeSubscriptionId: string
): Promise<boolean> {
  await readDbClock(db);
  const { count } = await db.billingCheckoutAttempt.updateMany({
    where: cardOpenOf(stripeSubscriptionId),
    data: { cardSettledAt: dbTime() },
  });
  return count > 0;
}

export const BILL_TOO_HIGH = 'A bill was higher than the customer confirmed';

/**
 * The first bill of a purchase against the price the customer confirmed. A promotion code makes it
 * lower. Before credit, as for a plan change: which bill uses the credit first changes nothing of
 * what a customer pays in all.
 */
export function compareFirstBill({
  id,
  latestInvoice,
  metadata = {},
}: Pick<FoundSubscription, 'id' | 'latestInvoice' | 'metadata'>): void {
  const { tenantId, attemptId, confirmedTotal: confirmed } = metadata;
  const { id: invoiceId, total = 0, billingReason } = latestInvoice ?? {};
  // The bill of a later change is compared with that change.
  if (!confirmed || billingReason !== 'subscription_create' || total <= Number(confirmed)) return;
  const names = { tenantId, attemptId, stripeSubscriptionId: id, invoiceId };
  alarm(BILL_TOO_HIGH, { ...names, confirmed, charged: String(total) });
}
/**
 * A subscription came for a workspace that no longer exists. Its attempt went with the workspace, so
 * nothing here can settle it, and the customer pays for a plan nobody has. The alarm comes with
 * every event of it, renewals too, until someone ends the subscription in Stripe.
 */
export function reportPaidWithoutWorkspace(made: {
  tenantId: string;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
  attemptId?: string;
  status?: string;
}): void {
  const { status, ...names } = made;
  // Only what our own checkout sold: the rest may be another system's on the same Stripe account.
  if (!made.attemptId || !TAKEN.has(status ?? '')) return;
  alarm('A plan is paid for a workspace that no longer exists: end it and refund it', names);
}

/** Someone changed in Stripe which workspace a plan is for. Only a person can say what was meant. */
export function reportOtherWorkspace(names: {
  before: string;
  tenantId?: string;
  stripeSubscriptionId: string;
  stripeCustomerId: string;
}): void {
  alarm('A plan was moved to another workspace in Stripe: check who pays for what', names);
}

async function lookFor(
  stripe: CheckoutStripe,
  { id, customerId }: Pick<Held, 'id' | 'customerId'>
): Promise<FoundSubscription | undefined> {
  const all = await subscriptionsOf(stripe, customerId, { ended: true });
  return all.find(({ metadata }) => metadata?.attemptId === id);
}

/** The attempt is no longer ours. When the webhook settled it, the customer hears the result. */
async function settledElsewhere(
  db: Db,
  stripe: CheckoutStripe,
  { id, tenantId }: Held
): Promise<FoundSubscription> {
  const row = await db.billingCheckoutAttempt.findFirst({
    where: { id, tenantId, state: 'SETTLED' },
    select: { stripeSubscriptionId: true },
  });
  const subscription = row?.stripeSubscriptionId
    ? valueOf(await stripe.getSubscription(row.stripeSubscriptionId))
    : null;
  return subscription ?? refuse(CHECKOUT_RUNNING_MESSAGE);
}

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stripe read the request and said no: nothing was charged. Everything else leaves it open, also a
 * refused API key, which says nothing about a request that was sent before it.
 */
export const REFUSALS = new Set(['STRIPE_CARD_ERROR', 'STRIPE_INVALID_REQUEST']);
/** Stripe turned the request away without reading it: too many, or a refused API key. */
export const NOT_TAKEN = new Set(['STRIPE_RATE_LIMIT', 'STRIPE_AUTH_ERROR']);

/** The customer has the subscription, so failing to write that down must not look like a failure. */
async function settleFound(db: Db, held: Held, subscription: FoundSubscription) {
  await settle(db, held, subscription.id).catch((error: unknown) => {
    // It stays open. The webhook, or the next checkout, finds the subscription and settles it.
    console.error('[Billing] A checkout attempt could not be settled', { id: held.id, error });
  });
  return subscription;
}

/** What a person needs to find an attempt in Stripe. */
interface AttemptNames {
  tenantId: string;
  attemptId: string;
  stripeCustomerId: string;
}

const namesOf = ({ id, tenantId, customerId }: Held): AttemptNames => ({
  tenantId,
  attemptId: id,
  stripeCustomerId: customerId,
});

/** Once Stripe may have charged, an error of ours never reads as "try again". */
export async function mayHaveCharged<T>(held: Held, work: () => Promise<T>): Promise<T> {
  try {
    return await payments.run(held, work);
  } catch (error) {
    if (error instanceof TRPCError && error.code !== 'INTERNAL_SERVER_ERROR') throw error;
    alarm('A checkout ended without a known result', { ...namesOf(held) }, error);
    return refuse(PAYMENT_UNCONFIRMED_MESSAGE);
  }
}

/** Tells us that an attempt is held, once: a time that differs from `askedAt` says it was done. */
function tellHeld(held: Held): void {
  if (held.told) return;
  alarm('A payment has no clear result: checkout is held until it is clear', { ...namesOf(held) });
  held.told = true;
  held.stripeFailedAt = new Date((held.askedAt?.getTime() ?? dbTime().getTime()) + 1);
}

/** Leaves it open without a result: held for a day, or for minutes after a plain timeout. */
export function leaveUnclear(db: Db, held: Held): Promise<boolean> {
  if (held.stripeFailedAt) tellHeld(held);
  const { stripeFailedAt } = held;
  lookAgainSoon();
  return change(db, held, { workedOnUntil: freeSince(), stripeFailedAt });
}

export const refuseUnclear = (held: Held): never =>
  refuse(held.stripeFailedAt ? PAYMENT_HELD_MESSAGE : PAYMENT_UNCONFIRMED_MESSAGE);

/** Stripe said no: the attempt is over, and the customer hears why. */
async function endRefused(
  db: Db,
  stripe: CheckoutStripe,
  held: Held,
  { code, message }: StripeFailure
): Promise<FoundSubscription> {
  if (!(await fail(db, held))) return settledElsewhere(db, stripe, held);
  const cardRefused = code === 'STRIPE_CARD_ERROR';
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: cardRefused ? CARD_NOT_CHARGED_MESSAGE : message,
  });
}

/** What a try without a result means for the attempt. It is written down with the next step. */
function noteFailure(held: Held, failure: StripeFailure): void {
  if (!NOT_TAKEN.has(failure.code ?? '')) {
    held.unclear = true;
    held.charged = true;
  }
  if (!failure.stripeFailed) return;
  tellHeld(held);
  // The day counts from Stripe's last failure, and the time still says that we were told.
  held.stripeFailedAt = new Date(Math.max(dbTime().getTime(), (held.askedAt?.getTime() ?? 0) + 1));
}

/** One request to Stripe that may charge, and what its possible ends mean. */
export interface Asked<T> {
  /** Sends it, with one key however often it is sent. */
  send(): Promise<Answer<T>>;
  answered(value: T): Promise<T>;
  /** Stripe said no to the first try. */
  refused(failure: StripeFailure): Promise<T>;
  /** Looks for what it did, when no answer came. */
  lookFor(): Promise<T | undefined>;
  /** Someone else has taken the attempt over. */
  lost(): Promise<T>;
}

/**
 * The subscription as it is now. For a key it has seen, Stripe repeats what it said the first time,
 * and the plan may have been paid or changed since. When it cannot be read, an answer counts only
 * when the request went out once and this is therefore the first answer to it.
 */
async function asItIsNow(
  stripe: CheckoutStripe,
  held: Held,
  answer: FoundSubscription
): Promise<FoundSubscription> {
  const now = await stripe.getSubscription(answer.id).catch(() => null);
  if (now && !now.isFailure && now.value) return now.value;
  return held.unclear ? refuse(PAYMENT_UNCONFIRMED_MESSAGE) : answer;
}

/** Asks for the attempt's subscription. */
function ask(db: Db, stripe: CheckoutStripe, held: Held): Promise<FoundSubscription> {
  let read: FoundSubscription | undefined;
  return askUntilClear(db, held, {
    send: () => stripe.sendSubscription(held.request, held.id),
    // Losing the claim here loses nothing: whoever has it finds the same subscription.
    answered: async (subscription) => {
      await settleFound(db, held, subscription);
      return subscription === read ? subscription : asItIsNow(stripe, held, subscription);
    },
    refused: (failure) => endRefused(db, stripe, held, failure),
    lookFor: async () => (read = await lookFor(stripe, held)),
    lost: () => settledElsewhere(db, stripe, held),
  });
}

/**
 * What this try ends the asking with: a clear no, or `unclear` when an earlier request may have done
 * something. Undefined: it is asked again.
 */
function endOfAsking(held: Held, failure: StripeFailure): StripeFailure | 'unclear' | undefined {
  if (isNotSent(failure)) {
    return held.charged ? 'unclear' : { ...failure, message: PAYER_IS_BUSY_MESSAGE };
  }
  if (!REFUSALS.has(failure.code ?? '')) return undefined;
  // This refusal is only about the later try (a code the first one has used up, for example).
  return held.unclear ? 'unclear' : failure;
}

/**
 * Asks Stripe. No answer is not a refusal: it is asked again with the same key, then looked for, and
 * otherwise the attempt stays open.
 */
export async function askUntilClear<T>(db: Db, held: Held, asked: Asked<T>): Promise<T> {
  const giveUp = Date.now() + ASK_FOR_MS;
  for (let wait = 1_000; ; wait = Math.min(wait * 2, 8_000)) {
    if (!(await keepToAsk(db, held))) return asked.lost();
    const answer = await asked.send();
    if (!answer.isFailure) {
      held.charged = true;
      return asked.answered(answer.value as T);
    }
    const failure = failureOf(answer);
    const end = endOfAsking(held, failure);
    if (end === 'unclear') break;
    if (end) return asked.refused(end);
    noteFailure(held, failure);
    const askedToWait = failure.retryAfterSeconds ?? 0;
    const rest = Math.max(wait, Math.min(askedToWait * 1_000, 10_000));
    if (Date.now() + rest > giveUp) break;
    await pause(rest);
  }
  if (!(await keep(db, held))) return asked.lost();
  const found = await asked.lookFor().catch(() => undefined);
  if (found) return asked.answered(found);
  if (!(await leaveUnclear(db, held))) return asked.lost();
  return refuseUnclear(held);
}

/** What the customer asks for now, as the request that carries this attempt's id. */
type FormFor = (attemptId: string) => Promise<string>;

/** The very same request, whatever the default card was at the time. */
const sameRequest = (form: string, other: string): boolean =>
  withoutLabels(form).toString() === withoutLabels(other).toString();

/** The same buyer, plan and code. The card differs on every try: the form makes a new id each time. */
function samePurchase(form: string, other: string): boolean {
  const withoutCard = (text: string) => {
    const values = withoutLabels(text);
    values.delete('default_payment_method');
    return values.toString();
  };
  return withoutCard(form) === withoutCard(other);
}

/**
 * Finishes the attempt someone left open, looking before anything is sent. Returns its subscription
 * when that is what the customer asks for now, and refuses when it is another plan in use.
 *
 * The form is made last: it looks up the promotion code, which the payment we look for may have used
 * up. Someone who has the plan must not hear that their code is not valid.
 */
async function finishOpenAttempt(
  db: Db,
  stripe: CheckoutStripe,
  tenantId: string,
  { formFor, endPlanChange }: { formFor: FormFor; endPlanChange: () => Promise<void> }
): Promise<FoundSubscription | undefined> {
  const open = await openRow(db, tenantId);
  if (!open) return undefined;
  const planChange = planChangeIn(open.request);
  if (planChange) {
    // Someone changes the plan the workspace has. Only when that plan is gone is there one to buy.
    const plan = valueOf(await stripe.getSubscription(planChange.subscriptionId));
    if (plan && TAKEN.has(plan.status)) refuse(ALREADY_SUBSCRIBED_MESSAGE);
    if (open.workedOnUntil > dbTime()) refuse(CHECKOUT_RUNNING_MESSAGE);
    // The row is what remembers a card that is still saved, or a bill that is to be given back, so
    // it is not closed here.
    if (planChange.cards || planChange.pause?.kind === 'resume') {
      await endPlanChange();
      const left = await db.billingCheckoutAttempt.findFirst({
        where: { id: open.id, tenantId, state: 'ASKING' },
      });
      return left ? refuse(EARLIER_CHANGE_NOT_CLOSED_MESSAGE) : undefined;
    }
    await endUnmade(db, heldFrom(open));
    return undefined;
  }
  const finish = () => finishAttempt(db, stripe, open, formFor);
  return open.askedAt ? mayHaveCharged(heldFrom(open), finish) : finish();
}

export type OpenAttempt = Prisma.BillingCheckoutAttemptGetPayload<object>;

/** The open row of a workspace, and with it the time that says whether someone works on it. */
export async function openRow(db: Db, tenantId: string): Promise<OpenAttempt | null> {
  await readDbClock(db);
  return db.billingCheckoutAttempt.findFirst({ where: { tenantId, state: 'ASKING' } });
}

export const heldFrom = (open: OpenAttempt): Held => ({
  id: open.id,
  tenantId: open.tenantId,
  customerId: open.stripeCustomerId,
  request: open.request,
  until: open.workedOnUntil,
  askedAt: open.askedAt,
  stripeFailedAt: open.stripeFailedAt,
  told: !!open.stripeFailedAt && open.stripeFailedAt.getTime() !== open.askedAt?.getTime(),
  unclear: !!open.askedAt,
  charged: !!open.askedAt,
});

export const isWithin = (ms: number, since: Date | null) =>
  !!since && since.getTime() + ms >= dbTime().getTime();

/** The open attempt has a subscription: it is the answer only when the customer still asks for it. */
async function settleOpen(
  db: Db,
  open: OpenAttempt,
  held: Held,
  found: FoundSubscription,
  formFor: FormFor
): Promise<FoundSubscription | undefined> {
  await settleFound(db, held, found);
  const inUse = TAKEN.has(found.status);
  if (!inUse && !isSettling(found)) return undefined;
  const today = await formFor(open.id).catch(() => null);
  if (today !== null && samePurchase(today, open.request)) return found;
  return refuse(inUse ? ALREADY_SUBSCRIBED_MESSAGE : CHECKOUT_RUNNING_MESSAGE);
}

async function finishAttempt(
  db: Db,
  stripe: CheckoutStripe,
  open: OpenAttempt,
  formFor: FormFor
): Promise<FoundSubscription | undefined> {
  const held = heldFrom(open);
  // One update takes it over, so two people finishing the same attempt cannot both do it.
  if (open.workedOnUntil > dbTime()) refuse(CHECKOUT_RUNNING_MESSAGE);
  await hold(db, held);
  // Stripe was never asked: nothing can have been charged.
  if (!open.askedAt) {
    await endUnmade(db, held);
    return undefined;
  }
  const openAgain = async (error: unknown): Promise<never> => {
    await leaveOpen(db, held);
    throw error;
  };
  const stayHeld = async (): Promise<never> => {
    if (!(await leaveUnclear(db, held))) refuse(CHECKOUT_RUNNING_MESSAGE);
    return refuseUnclear(held);
  };
  const found = await lookFor(stripe, held).catch(openAgain);
  if (found) return settleOpen(db, open, held, found, formFor);
  if (!isWithin(IN_FLIGHT_MS, open.askedAt)) {
    if (isWithin(HELD_AFTER_FAILURE_MS, open.stripeFailedAt)) return stayHeld();
    await endUnmade(db, held);
    return undefined;
  }
  await hold(db, held);
  const today = await formFor(open.id).catch(openAgain);
  if (sameRequest(today, open.request)) {
    const again = () => ask(db, stripe, held);
    return underCustomerLock(db, held.customerId, again, held.id).catch(async (error: unknown) => {
      if (!(error instanceof CustomerBusyError)) throw error;
      await leaveOpen(db, held);
      return refuseUnclear(held);
    });
  }
  if (held.stripeFailedAt) return stayHeld();
  await leaveOpen(db, held);
  return refuse(CHECKOUT_RUNNING_MESSAGE);
}

/** What an operator ends: the attempt that is held, or whose rest could not be put back yet. */
export async function heldAttempt(
  db: Db,
  { tenantId, attemptId }: { tenantId: string; attemptId: string }
): Promise<OpenAttempt> {
  await readDbClock(db);
  const open = await db.billingCheckoutAttempt.findFirst({
    where: { id: attemptId, tenantId, state: 'ASKING' },
  });
  // A refused plan change that is not all put back is held too: no payment of it is under way.
  if (!open || !(open.stripeFailedAt || planChangeIn(open.request)?.over)) {
    throw new TRPCError({ code: 'NOT_FOUND', message: 'This checkout is not held.' });
  }
  if (open.workedOnUntil > dbTime() || isWithin(IN_FLIGHT_MS, open.askedAt)) {
    refuse('Stripe was asked a moment ago. Try again in a few minutes.');
  }
  return open;
}

/**
 * Ends the hold of a purchase before its day is over, for a person who has checked Stripe. It looks once more itself:
 * a subscription that is there after all settles the attempt. The workspace can buy again when there
 * is none, or one that was never paid or has ended: the next checkout closes what is left of it.
 * Should Stripe still finish the old request, `settleAttemptOf` raises the alarm. A plan change is
 * released in plan-change-release.ts.
 */
export async function releaseHeldAttempt(
  db: Db,
  stripe: CheckoutStripe,
  row: OpenAttempt
): Promise<{
  released: boolean;
  stripeCustomerId: string;
  subscription?: FoundSubscription;
}> {
  const held = heldFrom(row);
  await hold(db, held);
  try {
    const look = () => lookFor(stripe, held);
    const found = await underCustomerLock(db, held.customerId, look, held.id);
    const done = found ? await settle(db, held, found.id) : await fail(db, held);
    if (!done) refuse('Someone else has just finished this checkout.');
    const counts = !!found && (TAKEN.has(found.status) || isSettling(found));
    return { released: !counts, stripeCustomerId: held.customerId, subscription: found };
  } catch (error) {
    await leaveOpen(db, held);
    throw error;
  }
}

export async function open(
  db: Db,
  buyer: { userId: string; tenantId: string; customerId: string },
  formFor: FormFor,
  id: string = randomUUID()
): Promise<Held> {
  const { userId, tenantId, customerId } = buyer;
  const request = await formFor(id);
  await readDbClock(db);
  const held: Held = {
    ...{ id, tenantId, customerId, request, until: dbTime(HOLD_MS) },
    ...{ askedAt: null, stripeFailedAt: null, told: false },
    ...{ unclear: false, charged: false },
  };
  try {
    await db.billingCheckoutAttempt.create({
      data: {
        id,
        tenantId,
        userId,
        stripeCustomerId: customerId,
        request: held.request,
        workedOnUntil: held.until,
      },
    });
  } catch (error) {
    const taken = error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
    if (taken) refuse(CHECKOUT_RUNNING_MESSAGE);
    throw error;
  }
  return held;
}

/** Refuses when the workspace has a plan, and closes what was never paid. */
async function clearTheWay(db: Db, stripe: CheckoutStripe, held: Held): Promise<void> {
  const all: FoundSubscription[] = [];
  const payerOf = new Map<string, string>();
  const { tenantId, customerId: stripeCustomerId } = held;
  for (const customer of await payersOf(db, { tenantId, stripeCustomerId })) {
    await hold(db, held);
    const found = await subscriptionsOf(stripe, customer);
    for (const { id } of found) payerOf.set(id, customer);
    all.push(...found);
  }
  const { own, unknown } = await sortOut(db, all, held.tenantId);
  if (own.some(({ status }) => TAKEN.has(status))) refuse(ALREADY_SUBSCRIBED_MESSAGE);
  if ([...own, ...unknown].some(isSettling)) refuse(CHECKOUT_RUNNING_MESSAGE);
  // Also one that waits for its first payment: it may be another workspace's, so it is not closed.
  if (unknown.some(({ status }) => TAKEN.has(status) || status === 'incomplete')) {
    refuse(UNKNOWN_SUBSCRIPTION_MESSAGE);
  }
  for (const plan of own.filter(({ status }) => status === 'incomplete')) {
    await hold(db, held);
    // One customer at a time: the buyer's own turn comes after this.
    const close = () => closeUnfinished(stripe, plan);
    await underCustomerLock(db, payerOf.get(plan.id) ?? stripeCustomerId, close, held.id);
  }
}

/** The customers we were told of since the start: they may press again and again. */
const toldOwing = new Set<string>();

/**
 * The first bill would also take what the customer owes, or what somebody added by hand: more than the
 * price they confirmed. Credit makes it lower, and is fine.
 */
async function refuseOwing(
  stripe: CheckoutStripe,
  { customerId, tenantId }: { customerId: string; tenantId: string }
): Promise<void> {
  const balance = valueOf(await stripe.getCustomer(customerId))?.balance ?? 0;
  if (balance <= 0 && !valueOf(await stripe.hasWaitingItem(customerId))) return;
  if (!toldOwing.has(customerId)) {
    toldOwing.add(customerId);
    const names = { tenantId, stripeCustomerId: customerId };
    alarm('A customer wants to buy a plan and has an amount to settle first', names);
  }
  refuse(PURCHASE_BY_HAND_MESSAGE);
}

const refuseCard = (): never => {
  throw new TRPCError({ code: 'BAD_REQUEST', message: CARD_NOT_CHARGED_MESSAGE });
};

/** The entered card belongs to the customer: Stripe charges no other. */
async function useCard(
  db: Db,
  stripe: CheckoutStripe,
  customerId: string,
  card: string
): Promise<void> {
  // One typed for a plan change that is still open is for that payment only.
  if (await isTypedCard(db, customerId, card)) refuseCard();
  if (!(await mayUseCard(stripe, customerId, { card, orNew: true }))) refuseCard();
  const answer = await stripe.attachPaymentMethod(card, customerId);
  if (!answer.isFailure) return;
  const { code, message } = failureOf(answer);
  if (REFUSALS.has(code ?? '')) refuseCard();
  if (isNotSent({ code })) refuseNotSent();
  throw new TRPCError({ code: 'BAD_REQUEST', message });
}

/** Buys the workspace's plan, once. */
export async function buyPlan(
  db: Db,
  stripe: CheckoutStripe,
  purchase: {
    userId: string;
    tenantId: string;
    customerId: string;
    priceId: string;
    paymentMethodId: string;
    /** Looks the typed code up, and refuses one that cannot be used. */
    promotionCodeId?: () => Promise<string | undefined>;
    /** Refuses when Stripe would charge another price than the customer was shown. Returns it. */
    checkPrice: () => Promise<number>;
    planTier: string;
    /** Ends the open change of a plan that is gone, with the cards it holds. */
    endPlanChange: () => Promise<void>;
  }
): Promise<FoundSubscription> {
  const { userId, tenantId, customerId, paymentMethodId, planTier } = purchase;
  const formFor = async (attemptId: string, label: Record<string, string> = {}) =>
    stripe.subscriptionForm({
      customerId,
      priceId: purchase.priceId,
      defaultPaymentMethodId: paymentMethodId,
      promotionCodeId: await purchase.promotionCodeId?.(),
      metadata: { userId, tenantId, planTier, attemptId, ...label },
    });

  const { endPlanChange } = purchase;
  const forNow = (attemptId: string) => formFor(attemptId);
  const earlier = await finishOpenAttempt(db, stripe, tenantId, { formFor: forNow, endPlanChange });
  if (earlier) return earlier;

  const confirmedTotal = String(await purchase.checkPrice());
  const label = { ...(await cardLabel(stripe, customerId)), confirmedTotal };
  const held = await open(db, { userId, tenantId, customerId }, (id) => formFor(id, label));
  let isReady = false;
  const pay = async () => {
    await hold(db, held);
    await refuseOwing(stripe, purchase);
    await hold(db, held);
    await useCard(db, stripe, customerId, paymentMethodId);
    isReady = true;
    return mayHaveCharged(held, () => ask(db, stripe, held));
  };
  try {
    await clearTheWay(db, stripe, held);
    return await underCustomerLock(db, customerId, pay, held.id);
  } catch (error) {
    // Stripe was not asked for a subscription yet, so the next try may start at once.
    if (!isReady) await fail(db, held);
    throw error;
  }
}
