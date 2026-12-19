/**
 * A workspace has one plan subscription at most (#1697).
 *
 * Checkout looks for one before it starts one, and the two steps run under a lock of the workspace:
 * without it, two checkouts sent at the same moment both find nothing and the customer pays twice.
 * Stripe is asked, not our table: a subscription started a second ago is not in the table until its
 * webhook arrives.
 *
 * The locks are Postgres advisory locks held by a transaction, so a crash releases them. Nothing is
 * written inside the second one: if it is lost half-way, Stripe still has the subscription and the
 * next checkout finds it.
 */

import { TRPCError } from '@trpc/server';
import type { PrismaClient } from '@intelliflow/db';
import {
  ALREADY_SUBSCRIBED_MESSAGE,
  APPROVAL_PENDING_MESSAGE,
  CHECKOUT_RUNNING_MESSAGE,
} from '@intelliflow/validators';

type Db = Pick<PrismaClient, '$transaction'>;
type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

type Answer<T> =
  | { isFailure: false; value: T }
  | { isFailure: boolean; value?: T; error?: { message: string } };

export interface FoundSubscription {
  id: string;
  status: string;
  priceId: string;
  currentPeriodEnd: Date;
  metadata?: Record<string, string>;
  latestInvoicePaymentIntentClientSecret?: string;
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
}

export interface Buyer {
  userId: string;
  tenantId: string;
  email: string;
  name?: string | null;
  stripeCustomerId?: string | null;
}

/** Long enough for the few Stripe calls inside, short enough that a lost one lets go. */
const LIMITS = { maxWait: 10_000, timeout: 60_000 };

/** Statuses of a subscription that is in use or can come back: a second one must not start. */
const TAKEN = new Set(['active', 'trialing', 'past_due', 'unpaid', 'paused']);

function valueOf<T>(answer: Answer<T>): T {
  if (answer.isFailure) {
    const message = ('error' in answer && answer.error?.message) || 'Stripe did not answer';
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message });
  }
  return answer.value as T;
}

/**
 * Bind the workspace to this transaction: without it a pooled connection can still be on another
 * request's workspace, and reading no rows would look like "no subscription".
 */
async function bindTenant(tx: Tx, tenantId: string): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.current_tenant_id', ${tenantId}, true)`;
}

/** The buyer's Stripe customer, created once even when two checkouts need it at the same moment. */
export async function customerOf(db: Db, stripe: Stripe, buyer: Buyer): Promise<string> {
  if (buyer.stripeCustomerId) return buyer.stripeCustomerId;
  return db.$transaction(async (tx) => {
    await bindTenant(tx, buyer.tenantId);
    const key = `billing_customer:${buyer.userId}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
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
  }, LIMITS);
}

/** Every Stripe customer that may hold this workspace's plan: its people's, and past payers'. */
async function customersOf(tx: Tx, tenantId: string, buyerCustomer: string): Promise<Set<string>> {
  const people = await tx.user.findMany({
    where: { tenantId, stripeCustomerId: { not: null } },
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
function isPlanOf(subscription: FoundSubscription, tenantId: string): boolean {
  const { tenantSlug, tenantId: of } = subscription.metadata ?? {};
  return !tenantSlug && (of === undefined || of === tenantId);
}

/**
 * Start a subscription, unless the workspace has one. A payment its bank still has to approve is
 * given back when it is for the same price, so the customer finishes that one.
 */
export async function startOnce<T extends FoundSubscription>(
  db: Db,
  stripe: Stripe,
  purchase: { tenantId: string; customerId: string; priceId: string },
  start: () => Promise<T>
): Promise<T | FoundSubscription> {
  const { tenantId, customerId, priceId } = purchase;
  return db.$transaction(async (tx) => {
    await bindTenant(tx, tenantId);
    const key = `billing_checkout:${tenantId}`;
    const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked`;
    if (!lock?.locked) {
      throw new TRPCError({ code: 'CONFLICT', message: CHECKOUT_RUNNING_MESSAGE });
    }
    for (const customer of await customersOf(tx, tenantId, customerId)) {
      const found = valueOf(await stripe.listSubscriptions(customer, { withApproval: true }));
      const plans = found.filter((subscription) => isPlanOf(subscription, tenantId));
      if (plans.some(({ status }) => TAKEN.has(status))) {
        throw new TRPCError({ code: 'CONFLICT', message: ALREADY_SUBSCRIBED_MESSAGE });
      }
      const waiting = plans.find(
        (plan) => plan.status === 'incomplete' && plan.latestInvoicePaymentIntentClientSecret
      );
      if (waiting && customer === customerId && waiting.priceId === priceId) return waiting;
      if (waiting) throw new TRPCError({ code: 'CONFLICT', message: APPROVAL_PENDING_MESSAGE });
    }
    return start();
  }, LIMITS);
}
