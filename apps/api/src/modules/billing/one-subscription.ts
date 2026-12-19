/**
 * A workspace has one plan subscription at most (#1697).
 *
 * Checkout looks for one before it starts one, and the two steps run under a lock of the workspace:
 * without it, two checkouts sent at the same moment both find nothing and the customer pays twice.
 * Stripe is asked, not our table: a subscription started a second ago is not in the table until its
 * webhook arrives. A first payment that was refused, or left at the bank, is closed for good before
 * the next one starts, so it cannot be paid later and become a second plan.
 *
 * The locks are Postgres advisory locks held by a transaction, so a crash releases them. Such a
 * transaction keeps a database connection while Stripe answers, so only a few run at once and none
 * waits for a lock. `db` must be the plain client: the tenant-scoped one takes a second connection.
 */

import { TRPCError } from '@trpc/server';
import type { PrismaClient } from '@intelliflow/db';
import {
  ALREADY_SUBSCRIBED_MESSAGE,
  CHECKOUT_BUSY_MESSAGE,
  CHECKOUT_RUNNING_MESSAGE,
} from '@intelliflow/validators';

type Db = Pick<PrismaClient, '$transaction'>;
type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

type Answer<T> =
  | { isFailure: false; value: T }
  | { isFailure: boolean; value?: T; error?: { message: string; reason?: string } };

export interface FoundSubscription {
  id: string;
  status: string;
  priceId: string;
  currentPeriodEnd: Date;
  metadata?: Record<string, string>;
  latestInvoicePaymentIntentClientSecret?: string;
  latestInvoice?: { id: string; status: string; paymentStatus?: string };
}

interface Stripe {
  createCustomer(params: {
    email?: string;
    name?: string;
    metadata?: Record<string, string>;
  }): Promise<Answer<{ id: string }>>;
  listSubscriptions(
    customerId: string,
    options?: { withApproval?: boolean }
  ): Promise<Answer<FoundSubscription[]>>;
  voidInvoice(invoiceId: string): Promise<Answer<unknown>>;
}

export interface Buyer {
  userId: string;
  tenantId: string;
  email: string;
  name?: string | null;
  stripeCustomerId?: string | null;
}

/**
 * The lock outlives the last thing done under it: a subscription is asked for in the first 45 s or
 * not at all, and that takes two tries of 20 s at most (STRIPE_TIMEOUT_MS).
 */
const START_WITHIN_MS = 45_000;
const LIMITS = { maxWait: 10_000, timeout: 90_000 };

/** Checkouts this process runs at once. The other database connections stay free for everyone. */
const MAX_RUNNING = 2;
const WAIT_FOR_TURN_MS = 15_000;
let running = 0;
const turns: Array<() => void> = [];

async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (running >= MAX_RUNNING) {
    await new Promise<void>((resolve, reject) => {
      const turn = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        turns.splice(turns.indexOf(turn), 1);
        reject(new TRPCError({ code: 'TOO_MANY_REQUESTS', message: CHECKOUT_BUSY_MESSAGE }));
      }, WAIT_FOR_TURN_MS);
      turns.push(turn);
    });
  } else {
    running++;
  }
  try {
    return await work();
  } finally {
    const next = turns.shift();
    if (next) next();
    else running--;
  }
}

/** Runs `work` in a transaction of the workspace that holds `key`, or refuses at once. */
function underLock<T>(
  db: Db,
  tenantId: string,
  key: string,
  work: (tx: Tx) => Promise<T>
): Promise<T> {
  return inTurn(() =>
    db.$transaction(async (tx) => {
      // Without it a pooled connection can still be on another request's workspace, and reading no
      // rows would look like "no subscription".
      await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
      const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
      if (!lock?.locked) refuse(CHECKOUT_RUNNING_MESSAGE);
      return work(tx);
    }, LIMITS)
  );
}

function refuse(message: string): never {
  throw new TRPCError({ code: 'CONFLICT', message });
}

function valueOf<T>(answer: Answer<T>): T {
  if (answer.isFailure) {
    const message = ('error' in answer && answer.error?.message) || 'Stripe did not answer';
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message });
  }
  return answer.value as T;
}

/** The buyer's Stripe customer, created once even when two checkouts need it at the same moment. */
export async function customerOf(db: Db, stripe: Stripe, buyer: Buyer): Promise<string> {
  if (buyer.stripeCustomerId) return buyer.stripeCustomerId;
  return underLock(db, buyer.tenantId, `billing_customer:${buyer.userId}`, async (tx) => {
    // The session is as old as the page, so the stored customer is read again under the lock.
    const stored = await tx.user.findUnique({
      where: { id: buyer.userId },
      select: { stripeCustomerId: true },
    });
    if (stored?.stripeCustomerId) return stored.stripeCustomerId;
    const customer = valueOf(
      await stripe.createCustomer({
        email: buyer.email,
        name: buyer.name || undefined,
        metadata: { userId: buyer.userId, tenantId: buyer.tenantId },
      })
    );
    await tx.user.update({
      where: { id: buyer.userId },
      data: { stripeCustomerId: customer.id },
    });
    return customer.id;
  });
}

/**
 * Every Stripe customer that may hold this workspace's plan: its people's, also those whose home is
 * another workspace and those who left, and past payers'.
 */
async function customersOf(tx: Tx, tenantId: string, buyerCustomer: string): Promise<Set<string>> {
  const people = await tx.user.findMany({
    where: {
      stripeCustomerId: { not: null },
      OR: [{ tenantId }, { memberships: { some: { tenantId } } }],
    },
    select: { stripeCustomerId: true },
  });
  const payers = await tx.stripeSubscription.findMany({
    where: { tenantId, tenantSlug: null },
    select: { stripeCustomerId: true },
    distinct: ['stripeCustomerId'],
  });
  return new Set([
    buyerCustomer,
    ...[...people, ...payers].flatMap((row) => row.stripeCustomerId ?? []),
  ]);
}

/** This workspace's own plan: not a client portal's subscription, nor one for another workspace. */
export function isPlanOf(
  subscription: Pick<FoundSubscription, 'metadata'>,
  tenantId: string
): boolean {
  const { tenantSlug, tenantId: of } = subscription.metadata ?? {};
  return !tenantSlug && (of === undefined || of === tenantId);
}

async function plansOf(stripe: Stripe, customer: string, tenantId: string) {
  const answer = await stripe.listSubscriptions(customer, { withApproval: true });
  // An id from another Stripe account holds no subscription here, and must not stop everyone.
  if (answer.isFailure && 'error' in answer && answer.error?.reason === 'resource_missing') {
    return [];
  }
  return valueOf(answer).filter((subscription) => isPlanOf(subscription, tenantId));
}

/** Statuses of a subscription that is in use or can come back: a second one must not start. */
const TAKEN = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused']);
/** The first payment went through, or is about to: the subscription becomes active by itself. */
const SETTLING = new Set(['processing', 'requires_capture', 'succeeded']);

function isSettling({ status, latestInvoice }: FoundSubscription): boolean {
  const { status: invoice, paymentStatus } = latestInvoice ?? {};
  return status === 'incomplete' && (invoice === 'paid' || SETTLING.has(paymentStatus ?? ''));
}

/**
 * Closes a subscription whose first payment never went through, by making its invoice void: nobody
 * can pay that later, and Stripe ends the subscription as `incomplete_expired`. Not cancelled, which
 * would look like a customer who leaves. Stripe refuses to void an invoice paid a moment ago.
 */
async function closeUnfinished(
  stripe: Stripe,
  { latestInvoice }: FoundSubscription
): Promise<void> {
  if (!latestInvoice || latestInvoice.status === 'void') return;
  const voided = await stripe.voidInvoice(latestInvoice.id);
  if (voided.isFailure) refuse(CHECKOUT_RUNNING_MESSAGE);
}

/**
 * Start a subscription, unless the workspace has one. `start` calls `stillInTime` right before it
 * asks Stripe for the subscription.
 */
export async function startOnce<T>(
  db: Db,
  stripe: Stripe,
  purchase: { tenantId: string; customerId: string },
  start: (stillInTime: () => void) => Promise<T>
): Promise<T> {
  const { tenantId, customerId } = purchase;
  let started: { subscription: T } | undefined;
  try {
    return await underLock(db, tenantId, `billing_checkout:${tenantId}`, async (tx) => {
      const deadline = Date.now() + START_WITHIN_MS;
      const stillInTime = () => {
        if (Date.now() > deadline) {
          throw new TRPCError({ code: 'TIMEOUT', message: CHECKOUT_BUSY_MESSAGE });
        }
      };
      const plans: FoundSubscription[] = [];
      for (const customer of await customersOf(tx, tenantId, customerId)) {
        stillInTime();
        plans.push(...(await plansOf(stripe, customer, tenantId)));
      }
      if (plans.some(({ status }) => TAKEN.has(status))) refuse(ALREADY_SUBSCRIBED_MESSAGE);
      if (plans.some(isSettling)) refuse(CHECKOUT_RUNNING_MESSAGE);
      for (const plan of plans.filter(({ status }) => status === 'incomplete')) {
        stillInTime();
        await closeUnfinished(stripe, plan);
      }
      const subscription = await start(stillInTime);
      started = { subscription };
      return subscription;
    });
  } catch (error) {
    // Nothing was written here, so losing the transaction at the end loses nothing: the customer
    // must hear that they have paid.
    if (started) return started.subscription;
    throw error;
  }
}
