/**
 * Billing Router
 *
 * Provides type-safe tRPC endpoints for billing management:
 * - Subscription management
 * - Payment methods
 * - Invoice history
 * - Usage metrics
 *
 * Uses existing StripeAdapter from packages/adapters.
 * Implements server-side caching to avoid hitting Stripe on every page load.
 * Cache is invalidated by webhook events.
 *
 * @implements PG-025 (Billing Portal)
 */

import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { seatUserWhere } from '@intelliflow/db';
import {
  createTRPCRouter,
  tenantProcedure,
  verifiedTenantProcedure,
  platformAdminProcedure,
} from '../../trpc';
import {
  createTenantScopedPrisma,
  isTenantIdFormat,
  serviceTenantContext,
} from '../../security/tenant-context';
import {
  listInvoicesInputSchema,
  getInvoiceInputSchema,
  payInvoiceInputSchema,
  updatePaymentMethodInputSchema,
  updateSubscriptionInputSchema,
  previewPlanChangeInputSchema,
  finishPlanChangeInputSchema,
  shownPriceSchema,
  cancelSubscriptionInputSchema,
  pauseSubscriptionInputSchema,
  resumePlanInputSchema,
  getUpcomingInvoiceInputSchema,
  updateBillingInformationInputSchema,
  PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_ISSUE_SUBSCRIPTION_STATUSES,
  PAUSE_DURATIONS,
  PAUSE_IS_OFF_MESSAGE,
  PLAN_MANAGERS_ONLY_MESSAGE,
  promotionCodeSchema,
  CARD_NOT_CHARGED_MESSAGE,
  CARD_NOT_SAVED_MESSAGE,
  INVALID_PROMOTION_CODE_MESSAGE,
  NO_SUCH_CARD_MESSAGE,
  PAID_FOR_OTHER_PLAN_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PRICE_UNREADABLE_MESSAGE,
} from '@intelliflow/validators';
import { callStripeAPI } from '../../shared/external-service-wrapper';
import { mapErrorToTRPCError } from '../../shared/error-mapper';
import {
  createSubscriptionSyncHandler,
  createOutboxPortalPushEnqueuer,
  PortalPushEnqueueError,
} from './subscription-sync';
import {
  chargePlansTo,
  chosenDefault,
  defaultOf,
  freePlansOfCard,
  isCharged,
  mayUseCard,
  refuseDefaultCard,
  settleCardOfPurchase,
} from './default-card';
import { buildReceiptEmail } from './receipt-email';
import { refuseBeforePlanned } from './before-renewal';
import { lookAgainSoon } from './look-again';
import {
  alarm,
  buyPlan,
  customerOf,
  isCardOpen,
  isSettling,
  compareFirstBill,
  isCardSettled,
  isNotSent,
  noteCardSettled,
  payersOf,
  refuse,
  valueOf,
  type CheckoutStripe,
} from './one-subscription';
import {
  changePlanLater,
  changePlanNow,
  endChangeOfGonePlan,
  finishPlanChange,
  followPlanChange,
  keepPlan,
  waitingChange,
  type CardChoice,
} from './plan-change';
import {
  CustomerBusyError,
  knowinglyWithoutLock,
  lockGuard,
  underCustomerLock,
} from './customer-lock';
import { releaseByHand } from './plan-change-release';
import {
  readPlan,
  type ChangeOutcome,
  type PlanChangeStripe,
  type PlanInStripe,
  type SwitchOn,
} from './plan-change-stand';
import { endedForPerson } from './plan-change-people';
import type { Target } from './plan-change-request';
import { endPlan, keepGoing, removedChangeMarks } from './plan-ending';
import { isPauseOn, pauseChoices, pausePlan, removePause, whyNoPause } from './plan-pause';
import { addMonths, pauseOf } from './pause-dates';
import { monthPrices, type MonthPriceStripe, type NextBill } from './pause-price';
import { refusePaused, whyNeverPaused } from './pause-refusals';
import { resumePlan, whyNoResume } from './plan-resume';
import { isWorkspacePaused, type WorkspacePause } from './workspace-paused';
import {
  refuseCardInUse,
  isTypedCard,
  refuseTypedElsewhere,
  plansWithOtherCard,
  withoutTypedCards,
} from './plan-change-cards';
import {
  kindFor,
  offerFor,
  refuseOtherCheckoutPrice,
  refuseOtherPrice,
  refuseOtherStart,
  type OfferStripe,
} from './plan-offer';
import { isLive, planToShow, plansPaidBy } from './workspace-plan';
import { resolvePlanState } from './plan-state';
import {
  followPlan,
  settleLevel,
  switchPlanOn,
  type ModuleSwitch,
  type PlanNow,
} from './settle-plan';
import {
  billingCycleForPriceId,
  grantsPlan,
  isPriceSold,
  planTierForPriceId,
  planTierOfPaidPrice,
  resolvePriceId,
  sellablePriceId,
} from './plan-price';
import type { QuotaService } from '@intelliflow/application';
import {
  type PlanTier,
  type QuotaLimits,
  getQuotaLimitsForPlan,
  SubscriptionCanceledEvent,
  SubscriptionPausedEvent,
} from '@intelliflow/domain';
import { sendBillingEmail } from './billing-email';
import { formatDateTimeInTimezone } from '../../lib/timezone-utils';

/**
 * Map a Tenant.plan (no Stripe subscription) to a getUsageMetrics limits key.
 * CUSTOM (contract) and ENTERPRISE are unlimited; unknown or free tiers use free limits.
 */
function planKeyForTenantPlan(plan: string | null | undefined): string {
  switch (plan) {
    case 'CUSTOM':
    case 'ENTERPRISE':
      return 'enterprise';
    case 'PROFESSIONAL':
      return 'professional';
    case 'STARTER':
      return 'starter';
    default:
      return 'free';
  }
}

/** Plan key (as used by getUsageMetrics) to the QuotaRegistry tier, for a context without QuotaService. */
const QUOTA_PLAN_FOR_KEY: Record<string, PlanTier> = {
  free: 'PARTNER_FREE',
  starter: 'STARTER',
  professional: 'PROFESSIONAL',
  enterprise: 'ENTERPRISE',
};

type UsageQuota = Pick<QuotaService, 'getLimits' | 'getKeyUsage'> | undefined;

/**
 * The limits the usage page shows: the very ones QuotaService refuses at, which are the defaults of
 * the workspace's own plan plus what was agreed for it. Without a quota service (only an unwired test context;
 * production fails closed without one), or when it cannot be read, the plan's own defaults.
 */
async function usageLimits(
  quota: UsageQuota,
  tenantId: string,
  planKey: string
): Promise<QuotaLimits> {
  if (quota) {
    try {
      return await quota.getLimits(tenantId);
    } catch (error) {
      // The usage view stays up; what the plan gives by default is still true for most.
      console.warn('[billing] could not read the limits of the workspace', { tenantId, error });
    }
  }
  return getQuotaLimitsForPlan(QUOTA_PLAN_FOR_KEY[planKey] ?? 'PARTNER_FREE');
}

/** AI actions used this month. Nothing has been counted without a quota service. */
async function aiActionsUsed(quota: UsageQuota, tenantId: string): Promise<number> {
  try {
    return (await quota?.getKeyUsage(tenantId, 'aiActionsPerMonth')) ?? 0;
  } catch (error) {
    // The AI card must not take the whole usage view down.
    console.warn('[billing] could not read the AI actions usage', { tenantId, error });
    return 0;
  }
}

/**
 * The plan the workspace pays for, from its price, whoever pays (#1697). Undefined without one, and
 * when Stripe cannot be asked. Limits and access never follow it: they follow the workspace's own plan.
 */
async function paidPlanTier(
  ctx: { prisma: import('@intelliflow/db').PrismaClient },
  user: { tenantId: string; stripeCustomerId?: string | null }
): Promise<PlanTier | undefined> {
  const payers = await payersOf(ctx.prisma, user);
  if (payers.length === 0) return undefined;
  try {
    const stripe = await getStripeAdapter();
    const plans = await plansPaidBy(
      ctx.prisma,
      user.tenantId,
      payers,
      (customerId) => callStripeAPI(() => stripe.listSubscriptions(customerId)),
      (error) => mapErrorToTRPCError(error)
    );
    const live = plans.find(isLive);
    return live && planTierForPriceId(live.priceId);
  } catch (error) {
    console.warn('[billing] could not read the paid plan', { tenantId: user.tenantId, error });
    return undefined;
  }
}

// ============================================
// Price ID Resolution (incident 2026-06-16 onboarding redesign)
// ============================================

export { resolvePriceId, planTierForPriceId };

// ============================================
// Local Type Definitions (from StripeAdapter)
// ============================================

export interface StripeConfig {
  secretKey: string;
  webhookSecret?: string;
  apiVersion?: string;
  guard?: import('@intelliflow/adapters').StripeGuard;
}

export interface StripeSubscription {
  id: string;
  customerId: string;
  status:
    | 'incomplete'
    | 'incomplete_expired'
    | 'trialing'
    | 'active'
    | 'past_due'
    | 'canceled'
    | 'unpaid'
    | 'paused';
  /** The plan item's id; a price change must name it (#1239). */
  itemId?: string;
  defaultPaymentMethodId?: string;
  priceId: string;
  priceMetadata?: Record<string, string>;
  billingCycle?: 'monthly' | 'annual';
  hasPendingUpdate?: boolean;
  scheduleId?: string;
  plannedChange?: { priceId: string; quantity: number; at: Date };
  quantity: number;
  currency: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  canceledAt?: Date;
  trialStart?: Date;
  trialEnd?: Date;
  metadata?: Record<string, string>;
  latestInvoicePaymentIntentClientSecret?: string;
}

export interface StripeInvoiceLineItem {
  id: string;
  description: string;
  quantity: number;
  unitAmount: number;
  amount: number;
  currency: string;
}

export interface StripeInvoice {
  id: string;
  customerId: string;
  subscriptionId?: string;
  status: 'draft' | 'open' | 'paid' | 'uncollectible' | 'void';
  /** Why it was made. A renewal that is void was skipped by a pause. */
  billingReason?: string;
  amountDue: number;
  amountPaid: number;
  /** What of it was given back. */
  amountRefunded?: number;
  /** A renewal that a pause skipped. */
  isSkipped?: boolean;
  amountRemaining: number;
  currency: string;
  dueDate?: Date;
  paidAt?: Date;
  hostedInvoiceUrl?: string;
  invoicePdf?: string;
  created: Date;
  number?: string;
  subtotal?: number;
  tax?: number;
  discount?: number;
  customerEmail?: string;
  customerName?: string;
  paymentMethodBrand?: string;
  paymentMethodLast4?: string;
  billingAddress?: {
    line1?: string;
    line2?: string;
    city?: string;
    state?: string;
    postalCode?: string;
    country?: string;
  };
  lineItems?: StripeInvoiceLineItem[];
}

export interface StripePaymentMethod {
  id: string;
  type: 'card' | 'bank_account' | 'sepa_debit' | 'ideal' | 'paypal';
  customerId?: string;
  card?: {
    brand: string;
    last4: string;
    expMonth: number;
    expYear: number;
    funding: string;
  };
  billingDetails: {
    name?: string;
    email?: string;
    phone?: string;
    address?: {
      line1?: string;
      line2?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      country?: string;
    };
  };
  created: Date;
}

export interface StripeCustomer {
  id: string;
  email?: string;
  name?: string;
  defaultPaymentMethodId?: string;
  balance: number;
  currency: string;
  created: Date;
  metadata?: Record<string, string>;
}

// Simple Result type for Stripe operations
interface StripeResult<T> {
  isSuccess: boolean;
  isFailure: boolean;
  value: T;
  error: { message: string; code?: string; reason?: string };
}

// Mock StripeAdapter interface for type safety
interface IStripeAdapter
  extends
    Pick<CheckoutStripe, 'subscriptionForm' | 'sendSubscription' | 'hasWaitingItem'>,
    Pick<
      PlanChangeStripe,
      | 'chargePlanChange'
      | 'payInvoiceWithCard'
      | 'schedulePlanChange'
      | 'releaseSchedule'
      | 'getPaymentMethod'
      | 'pauseSubscription'
      | 'endPause'
      | 'previewNewPeriod'
      | 'startNewPeriod'
      | 'listRenewalBills'
      | 'giveBillBack'
      | 'noteOnBill'
    >,
    Pick<MonthPriceStripe, 'getReductions'>,
    OfferStripe {
  createCustomer(
    params: { email?: string; name?: string; metadata?: Record<string, string> },
    idempotencyKey?: string
  ): Promise<StripeResult<StripeCustomer>>;
  getCustomer(customerId: string): Promise<StripeResult<StripeCustomer | null>>;
  getInvoice(invoiceId: string): Promise<StripeResult<StripeInvoice | null>>;
  payInvoice(invoiceId: string): Promise<StripeResult<StripeInvoice>>;
  voidInvoice(invoiceId: string): Promise<StripeResult<StripeInvoice>>;
  getSubscription(subscriptionId: string): Promise<StripeResult<StripeSubscription | null>>;
  listSubscriptions(
    customerId: string,
    options?: { withPayment?: boolean; ended?: boolean }
  ): Promise<StripeResult<StripeSubscription[]>>;
  listInvoices(customerId: string): Promise<StripeResult<StripeInvoice[]>>;
  listPaymentMethods(customerId: string): Promise<StripeResult<StripePaymentMethod[]>>;
  attachPaymentMethod(
    paymentMethodId: string,
    customerId: string
  ): Promise<StripeResult<StripePaymentMethod>>;
  detachPaymentMethod(paymentMethodId: string): Promise<StripeResult<StripePaymentMethod>>;
  updateCustomer(
    customerId: string,
    params: {
      defaultPaymentMethodId?: string;
      email?: string;
      name?: string;
      metadata?: Record<string, string>;
    }
  ): Promise<StripeResult<StripeCustomer>>;
  updateSubscription(
    subscriptionId: string,
    params: {
      cancelAtPeriodEnd?: boolean;
      defaultPaymentMethodId?: string | null;
      metadata?: Record<string, string>;
    }
  ): Promise<StripeResult<StripeSubscription>>;
  cancelSubscription(
    subscriptionId: string,
    atPeriodEnd?: boolean
  ): Promise<StripeResult<StripeSubscription>>;
  /** #1220: the active promotion code with this exact code, or null. */
  findActivePromotionCode(
    code: string,
    customerId?: string
  ): Promise<
    StripeResult<{ id: string; customerId: string | null; productIds: string[] | null } | null>
  >;
  /** What the plan's next bill comes to, or null when there is none. */
  previewNextBill(plan: {
    id: string;
    scheduleId?: string;
  }): Promise<StripeResult<NextBill | null>>;
  /** #1220: the product a price belongs to. */
  getPriceProductId(priceId: string): Promise<StripeResult<string | null>>;
}

// ============================================
// Stripe Adapter Factory
// ============================================

// Dynamic import of StripeAdapter to avoid module resolution issues
let StripeAdapterClass: new (config: StripeConfig) => IStripeAdapter;

async function loadStripeAdapter(): Promise<void> {
  if (!StripeAdapterClass) {
    const adapters = (await import('@intelliflow/adapters')) as any;
    StripeAdapterClass = adapters.StripeAdapter;
  }
}

/**
 * Get configured Stripe adapter
 * Throws if Stripe is not configured
 */
/**
 * The id of a promotion code this purchase can use (#1220), or a BAD_REQUEST that says the
 * code isn't valid. A code reserved for another customer, or whose coupon covers other
 * products only, is refused here: Stripe would otherwise accept the subscription and simply
 * not discount it.
 */
async function usablePromotionCodeId(
  stripe: IStripeAdapter,
  code: string,
  purchase: { customerId: string; priceId: string }
): Promise<string> {
  const invalid = () =>
    new TRPCError({ code: 'BAD_REQUEST', message: INVALID_PROMOTION_CODE_MESSAGE });
  const lookupFailed = (message: string) =>
    new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message });

  const promo = await stripe.findActivePromotionCode(code, purchase.customerId);
  if (promo.isFailure) throw lookupFailed(promo.error.message);
  if (!promo.value) throw invalid();
  if (promo.value.customerId && promo.value.customerId !== purchase.customerId) throw invalid();

  if (promo.value.productIds && promo.value.productIds.length > 0) {
    const product = await stripe.getPriceProductId(purchase.priceId);
    if (product.isFailure) throw lookupFailed(product.error.message);
    if (!product.value || !promo.value.productIds.includes(product.value)) throw invalid();
  }
  return promo.value.id;
}

/**
 * The Stripe price a plan change moves to (#1239), or undefined when the plan isn't changing.
 * A plan and billing period resolve on the server, as checkout does. A raw price id must be
 * one of the plan prices sold today: the browser can't pick an arbitrary or a retired price.
 */
function planChangePriceId(input: {
  planId?: string;
  billingCycle?: 'monthly' | 'annual';
  priceId?: string;
}): string | undefined {
  if (input.planId) return resolvePriceId(input.planId, input.billingCycle ?? 'monthly');
  if (input.priceId === undefined) return undefined;
  if (!isPriceSold(input.priceId)) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'That price is not one of the plans.' });
  }
  return input.priceId;
}

/**
 * Gives the workspace the plan it has in Stripe: its modules and Tenant.plan. The payment has
 * already gone through, so a failure is logged, never thrown; the subscription webhook does the
 * same and Stripe repeats it until it works. Says whether the plan is on.
 */
async function settlePlan(
  ctx: { container?: { get<T>(name: string): T }; prisma: import('@intelliflow/db').PrismaClient },
  stripe: Pick<IStripeAdapter, 'getSubscription' | 'listSubscriptions'>,
  tenantId: string,
  plan: PlanNow & { id: string }
): Promise<boolean> {
  let level: PlanTier | undefined;
  try {
    const modules = ctx.container?.get<ModuleSwitch>('moduleAccess');
    await followPlan<PlanNow>(
      plan,
      async () => {
        const now = valueOf(await stripe.getSubscription(plan.id));
        if (!now) throw new Error('Stripe does not know this subscription');
        return now;
      },
      async (now) => {
        level = await switchPlanOn(modules, tenantId, now);
      }
    );
    const readAll = () => plansInStripe(ctx.prisma, stripe, tenantId);
    await settleLevel(modules, tenantId, level, readAll);
  } catch (error) {
    console.error('[Billing] The plan could not be switched on', { id: plan.id, tenantId, error });
  }
  return level !== undefined;
}

/** Every plan of a workspace as it is in Stripe now, whoever pays for it. */
async function plansInStripe(
  db: import('@intelliflow/db').PrismaClient,
  stripe: Pick<IStripeAdapter, 'listSubscriptions'>,
  tenantId: string
): Promise<StripeSubscription[]> {
  const list = (customerId: string) => stripe.listSubscriptions(customerId);
  const payers = await payersOf(db, { tenantId });
  return plansPaidBy(db, tenantId, payers, list, ({ message }) => new Error(message));
}

/** The same for the webhook. */
export async function workspacePlansInStripe(
  db: import('@intelliflow/db').PrismaClient,
  tenantId: string
): Promise<StripeSubscription[]> {
  return plansInStripe(db, await getStripeAdapter(), tenantId);
}

/** The same for a change that is found paid, whoever finds it. */
const switchOnWith =
  (ctx: Parameters<typeof settlePlan>[0], stripe: IStripeAdapter): SwitchOn =>
  (tenantId, plan) =>
    settlePlan(ctx, stripe, tenantId, plan);

/**
 * The subscription a change applies to: the active or trialing one. Without one, says why:
 * a subscription whose last payment failed must have its payment fixed first (#1239).
 */
function changeableSubscription(subscriptions: StripeSubscription[]): StripeSubscription {
  const live = subscriptions.find(isLive);
  if (live) return live;
  // Stripe's own status, of a trial that ended without a card.
  for (const plan of subscriptions) refusePaused(plan);
  const needsPayment = subscriptions.some((sub) =>
    (PAYMENT_ISSUE_SUBSCRIPTION_STATUSES as readonly string[]).includes(sub.status)
  );
  throw new TRPCError(
    needsPayment
      ? { code: 'PRECONDITION_FAILED', message: PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE }
      : { code: 'NOT_FOUND', message: 'No active subscription found.' }
  );
}

/** A subscription as it is in Stripe now, or null when this Stripe account has no such one. */
export async function currentStripeSubscription(id: string): Promise<StripeSubscription | null> {
  const result = await (await getStripeAdapter()).getSubscription(id);
  if (result.isFailure) throw new Error(result.error.message);
  return result.value;
}

async function getStripeAdapter(): Promise<IStripeAdapter> {
  await loadStripeAdapter();

  const secretKey = process.env.STRIPE_SECRET_KEY;
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;

  if (!secretKey) {
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Stripe is not configured. Set STRIPE_SECRET_KEY environment variable.',
    });
  }

  const config: StripeConfig = {
    secretKey,
    webhookSecret,
    apiVersion: '2024-12-18.acacia',
    guard: lockGuard,
  };

  return new StripeAdapterClass(config);
}

// ============================================
// Billing Data Cache
// ============================================

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

const billingCache = new Map<string, CacheEntry<unknown>>();

function getCached<T>(key: string): T | undefined {
  const entry = billingCache.get(key);
  if (!entry) return undefined;
  if (Date.now() > entry.expiresAt) {
    billingCache.delete(key);
    return undefined;
  }
  return entry.data as T;
}

function setCache<T>(key: string, data: T): void {
  billingCache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

/**
 * Invalidate all cache entries for a given Stripe customer.
 * Called after mutations and webhook events.
 */
export function invalidateBillingCache(customerId: string): void {
  for (const key of billingCache.keys()) {
    if (key.startsWith(customerId)) {
      billingCache.delete(key);
    }
  }
}

/**
 * Clear the entire billing cache.
 * Exported for use in tests to prevent cross-test contamination.
 */
export function clearBillingCache(): void {
  billingCache.clear();
}

interface SubscriptionWebhookPayload {
  type: string;
  data: {
    object: {
      id: string;
      customer: string;
      status?: string;
      current_period_end?: number;
      cancel_at_period_end?: boolean;
      metadata?: Record<string, string>;
    };
  };
}

/** A cancellation: Stripe `.deleted`, or a status of canceled, for a known workspace. */
function endsSubscription(input: SubscriptionWebhookPayload): boolean {
  const obj = input.data.object;
  const canceled = input.type === 'customer.subscription.deleted' || obj.status === 'canceled';
  return canceled && Boolean(obj.metadata?.tenantId);
}

/**
 * IFC-314: persist Stripe subscription status (offline-reliable) and — for ENGINE
 * subscriptions (metadata.tenantSlug present) — enqueue the portal push on the
 * transactional outbox (events-worker retries it). Persist errors are logged, not
 * thrown; a failed enqueue rethrows so Stripe redelivers the webhook.
 */
async function syncSubscriptionFromWebhook(
  ctx: import('../../context').Context,
  input: SubscriptionWebhookPayload
): Promise<void> {
  try {
    const adapters = ctx.container?.get<{
      stripeSubscriptionRepository: import('@intelliflow/domain').StripeSubscriptionRepository;
      portalDeliverySync?: unknown;
    }>('adapters');
    const subscriptionRepository = adapters?.stripeSubscriptionRepository;
    if (!subscriptionRepository) return;

    const obj = input.data.object;
    // Loaded here, not at the top: the export module pulls in the adapters package.
    const { createEndedSubscriptionExportHook } =
      await import('../workspace-export/ended-subscription-export.js');
    await createSubscriptionSyncHandler({
      repo: subscriptionRepository,
      // Gated on the portal sync being configured, as the inline push was.
      enqueuePortalPush: adapters?.portalDeliverySync
        ? createOutboxPortalPushEnqueuer(ctx.prisma)
        : undefined,
      // Agreement clause 5: a subscription that ends starts the customer's data export at once.
      onSubscriptionEnded: createEndedSubscriptionExportHook(ctx.prisma, console),
      logger: {
        info: (o, m) => console.log(m ?? '', o),
        warn: (o, m) => console.warn(m ?? '', o),
        error: (o, m) => console.error(m ?? '', o),
      },
    })({
      type: input.type,
      subscriptionId: obj.id,
      customerId: obj.customer,
      status: obj.status ?? 'active',
      currentPeriodEnd: obj.current_period_end ?? null,
      cancelAtPeriodEnd: obj.cancel_at_period_end ?? false,
      tenantId: obj.metadata?.tenantId,
      tenantSlug: obj.metadata?.tenantSlug,
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'WorkspaceExportTriggerError') {
      // The leaving customer's data export could not be recorded: fail so the replay is retried.
      console.error('[Billing Webhook] Workspace export not recorded:', err);
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: err.message });
    }
    if (err instanceof PortalPushEnqueueError) {
      // Nothing durable holds the portal push: fail the webhook so Stripe redelivers.
      console.error('[Billing Webhook] Portal push enqueue failed:', err);
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: err.message });
    }
    if (endsSubscription(input)) {
      // The customer is leaving and their data export is owed (agreement clause 5): a failed
      // persist or import before the export is recorded must be retried, not logged and dropped.
      console.error('[Billing Webhook] Ending subscription not synced:', err);
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'The ended subscription could not be recorded. Retry the replay.',
      });
    }
    console.error('[Billing Webhook] Subscription sync failed (non-fatal):', err);
  }
}

/** The cached plan of one payer in one workspace. The customer comes first: see invalidateBillingCache. */
const planCacheKey = (customerId: string, tenantId: string) =>
  `${customerId}:subscription:${tenantId}`;

/**
 * For everything that changes a plan the workspace already has. Buying one stays open to anyone with
 * a confirmed email. Nobody is stored as a workspace's owner: whoever starts a workspace is its
 * first admin, so the admins are the owner and the admins.
 */
const planManagerProcedure = verifiedTenantProcedure.use(({ ctx, next }) => {
  if (ctx.user.role !== 'ADMIN') {
    throw new TRPCError({ code: 'FORBIDDEN', message: PLAN_MANAGERS_ONLY_MESSAGE });
  }
  return next();
});

/** Every plan of the caller's workspace, whoever pays for it, to change one of them. */
async function workspacePlans(
  ctx: { prisma: import('@intelliflow/db').PrismaClient },
  stripe: IStripeAdapter,
  user: { tenantId: string; stripeCustomerId?: string | null }
): Promise<StripeSubscription[]> {
  const payers = await payersOf(ctx.prisma, user);
  if (payers.length === 0) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'No billing account found.' });
  }
  return plansPaidBy(
    ctx.prisma,
    user.tenantId,
    payers,
    (customerId) => stripe.listSubscriptions(customerId),
    ({ message }) => new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message })
  );
}

/** The plan of the caller's workspace, kept for a while when it is in use. */
async function currentPlanOf(ctx: {
  prisma: import('@intelliflow/db').PrismaClient;
  user: { tenantId: string; stripeCustomerId?: string | null };
}): Promise<StripeSubscription | null> {
  const { tenantId, stripeCustomerId } = ctx.user;
  const payers = await payersOf(ctx.prisma, ctx.user);
  for (const customerId of payers) {
    const cached = getCached<StripeSubscription>(planCacheKey(customerId, tenantId));
    if (cached) return cached;
  }
  if (payers.length === 0) return null;
  try {
    const stripe = await getStripeAdapter();
    const plans = await plansPaidBy(
      ctx.prisma,
      tenantId,
      payers,
      // With the last bill: it says whether the first one after a pause is taken yet.
      (customerId) =>
        callStripeAPI(() => stripe.listSubscriptions(customerId, { withPayment: true })),
      (error) => mapErrorToTRPCError(error)
    );
    const plan = planToShow(plans, stripeCustomerId);
    // "No plan yet" is not kept: a payment may land any moment, and the customer comes to see it.
    if (plan && isLive(plan)) setCache(planCacheKey(plan.customerId, tenantId), plan);
    return plan;
  } catch (error) {
    if (error instanceof TRPCError) throw error;
    throw mapErrorToTRPCError(error);
  }
}

/**
 * The person asking, with their Stripe customer. The session is kept for a minute, so it does not know
 * one that was made a moment ago, with their first card or purchase.
 */
async function withCustomer<T extends { userId: string; stripeCustomerId?: string | null }>(ctx: {
  prisma: import('@intelliflow/db').PrismaClient;
  user: T;
}): Promise<T> {
  const { user } = ctx;
  if (user.stripeCustomerId) return user;
  const stored = await ctx.prisma.user.findUnique({
    where: { id: user.userId },
    select: { stripeCustomerId: true },
  });
  return { ...user, stripeCustomerId: stored?.stripeCustomerId ?? undefined };
}

const nowInSeconds = () => Math.floor(Date.now() / 1000);

/** What a price is sold as, for the pages: they know plans by name, not by Stripe's ids. */
const planIdOf = (priceId: string) => planTierForPriceId(priceId)?.toLowerCase();

/**
 * A plan as the pages see it. Every member of the workspace may, so what belongs to the person who
 * pays stays here: their Stripe customer, their card, and who they are.
 */
function shownPlan(plan: StripeSubscription) {
  const { plannedChange, metadata } = plan;
  const removed = plan.cancelAtPeriodEnd && metadata?.removedChange;
  return {
    id: plan.id,
    status: plan.status,
    priceId: plan.priceId,
    planId: planIdOf(plan.priceId),
    billingCycle: plan.billingCycle,
    quantity: plan.quantity,
    currency: plan.currency,
    currentPeriodStart: plan.currentPeriodStart,
    currentPeriodEnd: plan.currentPeriodEnd,
    cancelAtPeriodEnd: plan.cancelAtPeriodEnd,
    canceledAt: plan.canceledAt,
    trialStart: plan.trialStart,
    trialEnd: plan.trialEnd,
    plannedChange: plannedChange && {
      ...plannedChange,
      planId: planIdOf(plannedChange.priceId),
      billingCycle: billingCycleForPriceId(plannedChange.priceId),
    },
    /** What was planned for the end of the period before the plan was set to end. */
    removedChange: removed
      ? { planId: planIdOf(removed), billingCycle: billingCycleForPriceId(removed) }
      : undefined,
    /** Every page goes by this one: Stripe's status stays `active` during a pause. */
    pause: pauseOf(plan),
  };
}

/** What is planned for the end of the period, as one word that a page sends back with a change. */
const plannedWord = ({ plannedChange: planned }: StripeSubscription): string | null =>
  planned ? `${planned.priceId}:${planned.quantity}` : null;

/** Refuses to replace a planned change that the page did not show: someone else has made it since. */
function refuseUnseenPlan(plan: StripeSubscription, replaces: string | null | undefined): void {
  if (replaces === undefined || replaces === plannedWord(plan)) return;
  throw new TRPCError({ code: 'CONFLICT', message: PLAN_CHANGED_MEANWHILE_MESSAGE });
}

/** What a change asks for: one plan per workspace, also when the plan has another quantity now. */
function targetOfChange(
  plan: StripeSubscription,
  input: Parameters<typeof planChangePriceId>[0]
): Target {
  return { priceId: planChangePriceId(input) ?? plan.priceId, quantity: 1 };
}

/** A saved card, and what it is used for. */
type ShownCard = StripePaymentMethod & {
  isDefault: boolean;
  paysForPlan: boolean;
  /** Another plan this person pays for names it. Nothing says which one: see shownPlan. */
  paysElsewhere: boolean;
};

/**
 * The cards that pay for this customer's plans outside this workspace, or undefined: nobody knows.
 * One that names none is charged to the default.
 */
async function cardsElsewhere(
  stripe: IStripeAdapter,
  customerId: string,
  { hereId, defaultCard }: { hereId: string | undefined; defaultCard: string | null | undefined }
): Promise<Set<string | undefined> | undefined> {
  const listed = await stripe.listSubscriptions(customerId);
  if (listed.isFailure) return undefined;
  const others = listed.value.filter((plan) => plan.id !== hereId && isCharged(plan));
  return new Set(others.map((plan) => plan.defaultPaymentMethodId ?? defaultCard ?? undefined));
}

/** The card Stripe charges the plan to. */
async function cardOfPlan(
  stripe: IStripeAdapter,
  plan: { customerId: string; defaultPaymentMethodId?: string }
) {
  return plan.defaultPaymentMethodId ?? (await defaultOf(stripe, plan.customerId)).card;
}

/**
 * The card of the person who changes the plan, when the plan's own is another one and is refused.
 * Stripe charges only cards of the plan's own customer, so for a colleague's plan there is none.
 */
async function ownBackupCard(
  stripe: IStripeAdapter,
  plan: { customerId: string; defaultPaymentMethodId?: string },
  stripeCustomerId: string | null | undefined
): Promise<string | undefined> {
  if (stripeCustomerId !== plan.customerId) return undefined;
  const { card: own } = await defaultOf(stripe, plan.customerId);
  return own === (await cardOfPlan(stripe, plan)) ? undefined : own;
}

/** What the work on a plan needs to know of the person who asks for it, and of the plan. */
const orderFor = <T extends PlanInStripe>(
  ctx: Parameters<typeof settlePlan>[0] & { user: { userId: string; tenantId: string } },
  stripe: IStripeAdapter,
  plan: T
) => ({
  userId: ctx.user.userId,
  tenantId: ctx.user.tenantId,
  plan,
  switchOn: switchOnWith(ctx, stripe),
});

/** The cards that may pay for a change besides the plan's own, for the person who asks. */
const cardChoiceOf = (
  ctx: {
    prisma: import('@intelliflow/db').PrismaClient;
    user: { tenantId: string; stripeCustomerId?: string | null };
  },
  stripe: IStripeAdapter,
  plan: { customerId: string },
  input: { paymentMethodId?: string; otherCardFirst?: boolean }
): CardChoice => ({
  own: (current) => ownBackupCard(stripe, current, ctx.user.stripeCustomerId),
  // A card the customer typed is the one they want to pay with, and no other.
  otherCard: input.paymentMethodId ?? (input.otherCardFirst ? 'own' : undefined),
  isPayer: plan.customerId === ctx.user.stripeCustomerId,
  refuseTyped: (card) => refuseTypedElsewhere(ctx.prisma, ctx.user.tenantId, card),
});

/** The end of a change, for the page. The new plan goes on only when it is paid. */
async function changeAnswer(
  ctx: Parameters<typeof settlePlan>[0],
  tenantId: string,
  outcome: ChangeOutcome
) {
  if (outcome.status === 'needs_approval') return outcome;
  const plan = outcome.plan as StripeSubscription;
  invalidateBillingCache(plan.customerId);
  if (outcome.status === 'changed' && isLive(plan)) {
    await settlePlan(ctx, await getStripeAdapter(), tenantId, plan);
  }
  if (outcome.status === 'changed' && outcome.isOther) refuse(PAID_FOR_OTHER_PLAN_MESSAGE);
  const cardNotBack = outcome.status === 'changed' && !!outcome.cardStays;
  return { status: outcome.status, subscription: shownPlan(plan), cardNotBack };
}

/** The webhook brought news of a subscription: an open change of this workspace may be over. */
export async function followOpenPlanChange(
  db: import('@intelliflow/db').PrismaClient,
  tenantId: string,
  container?: { get<T>(name: string): T }
): Promise<void> {
  const stripe = await getStripeAdapter();
  await followPlanChange(db, stripe, tenantId, switchOnWith({ container, prisma: db }, stripe));
}

/**
 * A plan was bought: which card pays from now on is decided once it is paid, and written down when it
 * is done. Says whether that is so. Without a payment there is nothing to decide.
 */
export async function settleCardOf(
  db: import('@intelliflow/db').PrismaClient,
  subscriptionId: string
): Promise<boolean> {
  const stripe = await getStripeAdapter();
  const read = async () => {
    const plan = valueOf(await stripe.getSubscription(subscriptionId));
    if (plan) return plan;
    throw new Error('Stripe does not know this subscription');
  };
  if (await isCardSettled(db, subscriptionId)) return true;
  const bought = await read();
  const { status, customerId, metadata } = bought;
  if (status === 'incomplete') return false;
  const note = async () => {
    if (await noteCardSettled(db, subscriptionId)) compareFirstBill(bought);
    return true;
  };
  if (!isCharged({ status })) return note();
  const settle = async () => {
    // Asked again: before our turn came, somebody may have settled it or chosen another card.
    if (await isCardSettled(db, subscriptionId)) return true;
    const plan = await read();
    // A change is under way, which another card may pay. Its card is not the plan's.
    if (plan.hasPendingUpdate) return false;
    if ((await plansWithOtherCard(db, customerId)).has(subscriptionId)) return false;
    return (await settleCardOfPurchase(stripe, customerId, plan)) && note();
  };
  return underCustomerLock(db, customerId, settle, metadata?.attemptId).finally(() =>
    invalidateBillingCache(customerId)
  );
}

/**
 * The same for news from Stripe. When somebody else works for this customer, or the plan waits at the
 * bank, the row of the purchase says that it is still to be done. Without one the event has to come
 * again.
 */
export async function settleCardOrLater(
  db: import('@intelliflow/db').PrismaClient,
  subscriptionId: string
): Promise<void> {
  let problem: unknown = new Error('Which card pays for this plan is not settled yet');
  try {
    if (await settleCardOf(db, subscriptionId)) return;
  } catch (error) {
    if (!(error instanceof CustomerBusyError)) throw error;
    problem = error;
  }
  if (!(await isCardOpen(db, subscriptionId))) throw problem;
  lookAgainSoon();
}

/**
 * Whether plans are charged to this card. A card paid with at checkout can be a plan's without being
 * the default (#1697): without a default there is no other card the plan could move to.
 */
function plansNeedCard(
  cardId: string,
  defaultCardId: string | null | undefined,
  plans: StripeSubscription[]
): boolean {
  if (defaultCardId) return cardId === defaultCardId;
  return plans.some((plan) => plan.defaultPaymentMethodId === cardId);
}

type Db = import('@intelliflow/db').PrismaClient;

/** Saves a card on the customer, and makes it their default when they want that. */
async function saveCard(
  db: Db,
  stripe: IStripeAdapter,
  customerId: string,
  { paymentMethodId, setAsDefault }: { paymentMethodId: string; setAsDefault?: boolean }
) {
  const isTheirs =
    !(await isTypedCard(db, customerId, paymentMethodId)) &&
    (await mayUseCard(stripe, customerId, { card: paymentMethodId, orNew: true }));
  if (!isTheirs) throw new TRPCError({ code: 'BAD_REQUEST', message: CARD_NOT_SAVED_MESSAGE });
  const saved = await stripe.attachPaymentMethod(paymentMethodId, customerId);
  if (saved.isFailure) {
    const { code, message } = saved.error;
    if (isNotSent({ code })) refuse(PAYER_IS_BUSY_MESSAGE);
    const isUnusable = code === 'STRIPE_INVALID_REQUEST';
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: isUnusable ? CARD_NOT_SAVED_MESSAGE : message,
    });
  }
  if (!setAsDefault) return saved.value;
  valueOf(await stripe.updateCustomer(customerId, chosenDefault(paymentMethodId)));
  const busy = await plansWithOtherCard(db, customerId);
  await chargePlansTo(
    stripe,
    customerId,
    paymentMethodId,
    (plan) => !plan.metadata?.tenantSlug && !busy.has(plan.id)
  );
  return saved.value;
}

/** Takes a card off the customer. Every plan that is charged needs one that can be charged. */
async function removeCard(
  db: Db,
  stripe: IStripeAdapter,
  customerId: string,
  paymentMethodId: string
): Promise<void> {
  const isTheirs =
    !(await isTypedCard(db, customerId, paymentMethodId)) &&
    (await mayUseCard(stripe, customerId, { card: paymentMethodId }));
  if (!isTheirs) throw new TRPCError({ code: 'NOT_FOUND', message: NO_SUCH_CARD_MESSAGE });
  await refuseCardInUse(db, customerId, paymentMethodId);
  // Also a plan whose last bill is not paid. When Stripe does not answer, nobody knows whether the
  // card is needed, so it stays.
  const plans = valueOf(await stripe.listSubscriptions(customerId)).filter(isCharged);
  if (plans.length > 0) {
    const { card: defaultCard } = await defaultOf(stripe, customerId);
    const saved = valueOf(await stripe.listPaymentMethods(customerId));
    const cards = await withoutTypedCards(db, customerId, saved);
    if (!cards.some(({ id }) => id !== paymentMethodId)) {
      throw new TRPCError({
        code: 'PRECONDITION_FAILED',
        message:
          'Cannot remove your only payment method while you have an active subscription. Please add another payment method first.',
      });
    }
    if (plansNeedCard(paymentMethodId, defaultCard, plans)) refuseDefaultCard();
    if (defaultCard) {
      const move = { card: paymentMethodId, instead: defaultCard };
      await freePlansOfCard(stripe, customerId, move);
    }
  }
  const removed = await stripe.detachPaymentMethod(paymentMethodId);
  if (removed.isFailure) {
    if (isNotSent(removed.error)) refuse(PAYER_IS_BUSY_MESSAGE);
    throw new TRPCError({ code: 'BAD_REQUEST', message: removed.error.message });
  }
}

/**
 * Whether a workspace is paused now. This is the function to ask before something is closed to a
 * paused workspace. It throws when Stripe cannot be read.
 */
export async function workspacePauseNow(
  db: import('@intelliflow/db').PrismaClient,
  tenantId: string
): Promise<WorkspacePause> {
  return isWorkspacePaused(db, await getStripeAdapter(), tenantId);
}

/** What the plan's next bill comes to, or null when there is none. */
async function nextBill(stripe: IStripeAdapter, plan: { id: string; scheduleId?: string }) {
  const bill = await stripe.previewNextBill(plan);
  if (!bill.isFailure) return bill.value;
  console.error('[Billing] The next bill could not be read', { error: bill.error.message });
  throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: PRICE_UNREADABLE_MESSAGE });
}

/** The plan in use, to cancel or pause it. */
function livePlan(plans: StripeSubscription[]): StripeSubscription {
  const live = plans.find(isLive);
  if (!live) throw new TRPCError({ code: 'NOT_FOUND', message: 'No active subscription found.' });
  return live;
}

// ============================================
// Billing Router
// ============================================

export const billingRouter = createTRPCRouter({
  /**
   * Get the plan of the caller's workspace, whoever pays for it
   *
   * Returns null when nobody has bought one.
   * Uses server-side cache to avoid hitting Stripe on every page load.
   */
  getSubscription: tenantProcedure.query(async ({ ctx }) => {
    const plan = await currentPlanOf(ctx);
    return plan && shownPlan(plan);
  }),

  /**
   * List invoices with pagination
   *
   * NOTE (R-003): Currently fetches all invoices from Stripe then slices in memory.
   * Acceptable for MVP (Stripe limits ~100 invoices by default). Optimize with Stripe
   * cursor-based pagination (starting_after param) when customers exceed this threshold.
   */
  listInvoices: tenantProcedure.input(listInvoicesInputSchema).query(async ({ ctx, input }) => {
    const user = await withCustomer(ctx);

    if (!user.stripeCustomerId) {
      return {
        invoices: [] as StripeInvoice[],
        total: 0,
        page: input.page,
        limit: input.limit,
        hasMore: false,
      };
    }

    const cacheKey = `${user.stripeCustomerId}:invoices`;
    let allInvoices = getCached<StripeInvoice[]>(cacheKey);

    if (allInvoices === undefined) {
      const stripe = await getStripeAdapter();
      const result = await stripe.listInvoices(user.stripeCustomerId);

      if (result.isFailure) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: result.error.message,
        });
      }

      allInvoices = result.value;
      setCache(cacheKey, allInvoices);
    }

    const { page, limit } = input;
    const start = (page - 1) * limit;
    const paginatedInvoices = allInvoices.slice(start, start + limit);

    return {
      invoices: paginatedInvoices,
      total: allInvoices.length,
      page,
      limit,
      hasMore: start + paginatedInvoices.length < allInvoices.length,
    };
  }),

  /**
   * Get a single invoice by ID
   *
   * Fetches invoice details with line items, tax, and customer info.
   * Includes ownership verification to prevent cross-tenant access.
   *
   * @implements PG-028 (Invoice Detail)
   */
  getInvoice: tenantProcedure.input(getInvoiceInputSchema).query(async ({ ctx, input }) => {
    const user = ctx.user;

    if (!user?.stripeCustomerId) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'No billing account found.',
      });
    }

    const stripe = await getStripeAdapter();
    const result = await stripe.getInvoice(input.invoiceId);

    if (result.isFailure || !result.value) {
      throw new TRPCError({
        code: 'NOT_FOUND',
        message: 'Invoice not found.',
      });
    }

    const invoice = result.value;

    // Ownership check — prevent cross-tenant access
    if (invoice.customerId !== user.stripeCustomerId) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You do not have permission to view this invoice.',
      });
    }

    return invoice;
  }),

  /**
   * Pay an open invoice
   *
   * Verifies ownership and status before initiating payment.
   * Only open invoices with outstanding balance can be paid.
   *
   * @implements PG-028 (Invoice Detail)
   */
  // SECURITY (2026-06-16): all billing mutations require a verified email.
  payInvoice: verifiedTenantProcedure
    .input(payInvoiceInputSchema)
    .mutation(async ({ ctx, input }) => {
      const user = ctx.user;

      if (!user?.stripeCustomerId) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No billing account found.',
        });
      }

      const stripe = await getStripeAdapter();

      // Fetch invoice first for ownership + status verification
      const getResult = await stripe.getInvoice(input.invoiceId);

      if (getResult.isFailure || !getResult.value) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Invoice not found.',
        });
      }

      const invoice = getResult.value;

      // Ownership check
      if (invoice.customerId !== user.stripeCustomerId) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have permission to pay this invoice.',
        });
      }

      // Only open invoices can be paid
      if (invoice.status !== 'open') {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: `Invoice cannot be paid. Current status: ${invoice.status}`,
        });
      }

      // It is charged once however often it is asked for, and changes no plan and no card.
      const payResult = await knowinglyWithoutLock(() => stripe.payInvoice(input.invoiceId));

      if (payResult.isFailure) {
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: payResult.error.message,
        });
      }

      invalidateBillingCache(user.stripeCustomerId);
      return payResult.value;
    }),

  /**
   * Get payment methods for the user
   *
   * Returns cached data when available.
   */
  getPaymentMethods: tenantProcedure.query(async ({ ctx }) => {
    const user = await withCustomer(ctx);

    if (!user.stripeCustomerId) {
      return [] as ShownCard[];
    }

    // Kept per workspace: which card pays is about the plan of this one.
    const cacheKey = `${user.stripeCustomerId}:paymentMethods:${user.tenantId}`;
    const cached = getCached<ShownCard[]>(cacheKey);
    if (cached !== undefined) return cached;

    const stripe = await getStripeAdapter();
    const result = await stripe.listPaymentMethods(user.stripeCustomerId);

    if (result.isFailure) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: result.error.message,
      });
    }

    // Get customer to check default payment method
    const customerResult = await stripe.getCustomer(user.stripeCustomerId);
    const defaultPaymentMethodId = customerResult.isSuccess
      ? customerResult.value?.defaultPaymentMethodId
      : null;

    let isPlanRead = true;
    const plan = await currentPlanOf(ctx).catch((error: unknown) => {
      // The cards are there all the same. Only the word on which one pays is missing.
      console.warn('[billing] could not read the plan for the cards', { error });
      isPlanRead = false;
      return null;
    });
    const isOwnPlan = !!plan && plan.customerId === user.stripeCustomerId && isCharged(plan);
    const payingCard = isOwnPlan && (plan.defaultPaymentMethodId ?? defaultPaymentMethodId);
    const elsewhere = await cardsElsewhere(stripe, user.stripeCustomerId, {
      hereId: plan?.id,
      defaultCard: defaultPaymentMethodId,
    });
    const own = await withoutTypedCards(ctx.prisma, user.stripeCustomerId, result.value);
    const data = own.map((pm) => ({
      ...pm,
      isDefault: pm.id === defaultPaymentMethodId,
      paysForPlan: pm.id === payingCard,
      // Without the plan of this workspace, nobody can say which ones are outside it.
      paysElsewhere: isPlanRead && !!elsewhere?.has(pm.id),
    }));

    if (isPlanRead && elsewhere) setCache(cacheKey, data);
    return data;
  }),

  /**
   * Attach a new payment method to the customer
   */
  updatePaymentMethod: verifiedTenantProcedure
    .input(updatePaymentMethodInputSchema)
    .mutation(async ({ ctx, input }) => {
      const stripe = await getStripeAdapter();
      // Someone on a trial has no customer yet: their first card makes it, as checkout does.
      const stripeCustomerId = await customerOf(ctx.prisma, stripe, ctx.user);
      const paymentMethod = await underCustomerLock(ctx.prismaWithTenant, stripeCustomerId, () =>
        saveCard(ctx.prisma, stripe, stripeCustomerId, input)
      ).finally(() => invalidateBillingCache(stripeCustomerId));
      return { success: true, paymentMethod };
    }),

  /**
   * Detach a payment method from the customer
   */
  removePaymentMethod: verifiedTenantProcedure
    .input(updatePaymentMethodInputSchema.pick({ paymentMethodId: true }))
    .mutation(async ({ ctx, input }) => {
      const user = await withCustomer(ctx);

      if (!user.stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No billing account found.',
        });
      }

      const stripe = await getStripeAdapter();
      const { stripeCustomerId } = user;
      await underCustomerLock(ctx.prismaWithTenant, stripeCustomerId, () =>
        removeCard(ctx.prisma, stripe, stripeCustomerId, input.paymentMethodId)
      );
      invalidateBillingCache(stripeCustomerId);
      return { success: true };
    }),

  /**
   * What a plan change costs and when it happens. The page shows it, and sends it back to confirm.
   */
  previewPlanChange: planManagerProcedure
    .input(previewPlanChangeInputSchema)
    .query(async ({ ctx, input }) => {
      const { user } = ctx;
      const stripe = await getStripeAdapter();
      const plan = changeableSubscription(await workspacePlans(ctx, stripe, user));
      refusePaused(plan);
      const offer = await offerFor(stripe, plan, targetOfChange(plan, input), nowInSeconds());
      if (offer.kind === 'now') refuseBeforePlanned(plan);
      const backup =
        offer.kind === 'now' && offer.amountToday > 0
          ? await ownBackupCard(stripe, plan, user.stripeCustomerId)
          : undefined;
      return {
        ...offer,
        /** This change takes the place of the one planned for the end of the period. */
        replacesPlanned: !!plan.plannedChange,
        replaces: plannedWord(plan),
        hasBackupCard: !!backup,
        /** Nothing can be changed until the plan is resumed. */
        isEnding: plan.cancelAtPeriodEnd,
        /** The first bill comes when the trial is over. */
        trialEnd: plan.status === 'trialing' ? (plan.trialEnd ?? plan.currentPeriodEnd) : null,
      };
    }),

  /**
   * Change the plan, or resume a plan that was set to end.
   *
   * More plan is charged now and is on once that is paid; less starts at the end of the paid period.
   */
  updateSubscription: planManagerProcedure
    .input(updateSubscriptionInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { user, prismaWithTenant } = ctx;
      const stripe = await getStripeAdapter();
      const plan = changeableSubscription(await workspacePlans(ctx, stripe, user));

      if (!input.planId && !input.priceId) {
        const { cancelAtPeriodEnd } = input;
        const order = orderFor(ctx, stripe, plan);
        const ask = (now: PlanInStripe, removed?: Target) => {
          const metadata = removedChangeMarks(now, { isEnding: !!cancelAtPeriodEnd, removed });
          return stripe.updateSubscription(now.id, {
            cancelAtPeriodEnd,
            ...(metadata && { metadata }),
          });
        };
        const work = cancelAtPeriodEnd
          ? endPlan(prismaWithTenant, stripe, order, { ask, atPeriodEnd: true })
          : keepGoing(prismaWithTenant, stripe, order, ask);
        // Also after a failure: without a clear answer the change may have gone through.
        const changed = await work.finally(() => invalidateBillingCache(plan.customerId));
        return {
          status: 'changed' as const,
          subscription: shownPlan(changed as StripeSubscription),
        };
      }

      const target = targetOfChange(plan, input);
      const { expected } = input;
      const prorationDate = expected?.prorationDate ?? 0;
      const checkPrice = async (current: PlanInStripe) => {
        const offer = await offerFor(stripe, current, target, prorationDate);
        refuseOtherPrice(offer, expected);
        return offer.total;
      };
      refuseUnseenPlan(plan, expected?.replaces);
      const { kind } = await kindFor(stripe, plan, target);
      if (kind !== 'none') refuseOtherStart(kind, expected);
      const order = { ...orderFor(ctx, stripe, plan), target, checkPrice };
      const change = (): Promise<ChangeOutcome> => {
        if (kind === 'none') return Promise.resolve({ status: 'changed', plan });
        if (kind === 'later') return changePlanLater(prismaWithTenant, stripe, order);
        const cards = cardChoiceOf(ctx, stripe, plan, input);
        return changePlanNow(prismaWithTenant, stripe, { ...order, prorationDate, ...cards });
      };
      const outcome = await change().finally(() => invalidateBillingCache(plan.customerId));
      return changeAnswer(ctx, user.tenantId, outcome);
    }),

  /** After the customer's bank has answered: the change is paid and on, or taken back. */
  finishPlanChange: planManagerProcedure
    .input(finishPlanChangeInputSchema)
    .mutation(async ({ ctx, input }) => {
      const { tenantId, userId } = ctx.user;
      const stripe = await getStripeAdapter();
      const asked = { tenantId, userId, ...input, switchOn: switchOnWith(ctx, stripe) };
      const outcome = await finishPlanChange(ctx.prismaWithTenant, stripe, asked);
      return changeAnswer(ctx, tenantId, outcome);
    }),

  /**
   * The payment that waits for a bank, for every page an administrator opens after it began. The
   * person who started it goes on with it through finishPlanChange, and anyone may end it there.
   */
  getWaitingPlanChange: planManagerProcedure.query(async ({ ctx }) => {
    const { tenantId, userId } = ctx.user;
    const stripe = await getStripeAdapter();
    const waiting = await waitingChange(ctx.prismaWithTenant, stripe, { tenantId, userId });
    if (!waiting) return null;
    return {
      changeId: waiting.changeId,
      isMine: waiting.startedBy === null,
      startedBy: waiting.startedBy,
      /** It pays the month that ends a pause, and not another plan. */
      resumes: waiting.resumes,
      planId: planIdOf(waiting.priceId),
      billingCycle: billingCycleForPriceId(waiting.priceId),
    };
  }),

  /** For the person whose payment another administrator ended: who it was. Null for everyone else. */
  getEndedPlanChange: planManagerProcedure.query(async ({ ctx }) => {
    const { tenantId, userId } = ctx.user;
    const ended = await endedForPerson(ctx.prismaWithTenant, { tenantId, userId });
    if (!ended) return null;
    const { by, priceId } = ended;
    return { by, planId: planIdOf(priceId), billingCycle: billingCycleForPriceId(priceId) };
  }),

  /** Takes back what was planned for the end of the paid period. */
  keepPlan: planManagerProcedure.mutation(async ({ ctx }) => {
    const stripe = await getStripeAdapter();
    const plan = changeableSubscription(await workspacePlans(ctx, stripe, ctx.user));
    const order = orderFor(ctx, stripe, plan);
    const kept = await keepPlan(ctx.prismaWithTenant, stripe, order).finally(() =>
      invalidateBillingCache(plan.customerId)
    );
    return changeAnswer(ctx, ctx.user.tenantId, { status: 'changed', plan: kept });
  }),

  /**
   * Cancel subscription
   */
  cancelSubscription: planManagerProcedure
    .input(cancelSubscriptionInputSchema)
    .mutation(async ({ ctx, input }) => {
      const user = ctx.user;
      const stripe = await getStripeAdapter();
      const activeSubscription = livePlan(await workspacePlans(ctx, stripe, user));

      const { atPeriodEnd } = input;
      const order = orderFor(ctx, stripe, activeSubscription);
      const ask = (plan: PlanInStripe, removed?: Target) => {
        const metadata = atPeriodEnd && removedChangeMarks(plan, { isEnding: true, removed });
        return metadata
          ? stripe.updateSubscription(plan.id, { cancelAtPeriodEnd: true, metadata })
          : stripe.cancelSubscription(plan.id, atPeriodEnd);
      };
      const canceled = (await endPlan(ctx.prismaWithTenant, stripe, order, {
        ask,
        atPeriodEnd,
      }).finally(() =>
        invalidateBillingCache(activeSubscription.customerId)
      )) as StripeSubscription;

      // Emit domain event
      const cancelEvent = new SubscriptionCanceledEvent(
        activeSubscription.id,
        activeSubscription.customerId,
        input.reason,
        input.atPeriodEnd,
        new Date(canceled.currentPeriodEnd),
        user.tenantId
      );
      const eventBus = ctx.container?.adapters?.eventBus;
      if (eventBus) await eventBus.publish(cancelEvent);

      invalidateBillingCache(activeSubscription.customerId);
      return shownPlan(canceled);
    }),

  /** How the plan can be paused, with the days and the amount, or why it cannot be now. */
  previewPause: planManagerProcedure.query(async ({ ctx }) => {
    if (!isPauseOn()) return { isOffered: false, reason: null, choices: [], currency: null };
    const stripe = await getStripeAdapter();
    const { id } = livePlan(await workspacePlans(ctx, stripe, ctx.user));
    // With its last bill, which the list does not have.
    const plan = await readPlan(stripe, id);
    const reason = await whyNoPause(ctx.prismaWithTenant, ctx.user.tenantId, plan);
    if (reason) {
      return { isOffered: !whyNeverPaused(plan), reason, choices: [], currency: null };
    }
    const bill = await nextBill(stripe, plan);
    const lengths = pauseChoices(plan, PAUSE_DURATIONS);
    const days = lengths.map(({ until }) => until);
    const amounts = bill ? await monthPrices(stripe, plan, bill, days) : [];
    /** Each length with the first bill after it, or null when nobody can say that amount. */
    const choices = lengths.map((length, at) => ({
      ...length,
      amountDue: amounts[at]?.amount ?? null,
    }));
    return { isOffered: true, reason: null, choices, currency: bill?.currency ?? null };
  }),

  /** Skips the next one, two or three monthly bills. The paid period is used to its end first. */
  pauseSubscription: planManagerProcedure
    .input(pauseSubscriptionInputSchema)
    .mutation(async ({ ctx, input }) => {
      if (!isPauseOn()) {
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: PAUSE_IS_OFF_MESSAGE });
      }
      const { tenantId } = ctx.user;
      const stripe = await getStripeAdapter();
      const { id, customerId } = livePlan(await workspacePlans(ctx, stripe, ctx.user));
      const { durationMonths: months, until } = input;
      const order = orderFor(ctx, stripe, await readPlan(stripe, id));
      const paused = await pausePlan(ctx.prismaWithTenant, stripe, order, {
        months,
        until,
      }).finally(() => invalidateBillingCache(customerId));

      const event = new SubscriptionPausedEvent(id, customerId, months, until, tenantId);
      const eventBus = ctx.container?.adapters?.eventBus;
      if (eventBus) await eventBus.publish(event);
      return shownPlan(paused as StripeSubscription);
    }),

  /** What it costs to end the pause today, and what changes, or why it cannot be ended now. */
  previewResume: planManagerProcedure.query(async ({ ctx }) => {
    const stripe = await getStripeAdapter();
    const { id } = livePlan(await workspacePlans(ctx, stripe, ctx.user));
    const plan = await readPlan(stripe, id);
    const reason = whyNoResume(plan);
    if (reason) return { reason, month: null };
    const bill = await nextBill(stripe, plan);
    if (!bill) return { reason: PRICE_UNREADABLE_MESSAGE, month: null };
    // Without an amount the page asks for one with `resumePlan`, which charges only what was shown.
    const now = new Date();
    const [price] = await monthPrices(stripe, plan, bill, [now]);
    const { amount, fromCredit } = price ?? { amount: null, fromCredit: 0 };
    const backup =
      amount === 0 ? undefined : await ownBackupCard(stripe, plan, ctx.user.stripeCustomerId);
    const { currency } = bill;
    const days = { nextBillAt: addMonths(now, 1) };
    return {
      reason: null,
      month: { amount, fromCredit, currency, ...days, hasBackupCard: !!backup },
    };
  }),

  /**
   * Ends the pause while it runs: a full month is paid today, and the plan is on once it is. When it
   * costs another amount than the page showed, nothing is charged and the page gets that amount.
   */
  resumePlan: planManagerProcedure.input(resumePlanInputSchema).mutation(async ({ ctx, input }) => {
    const { tenantId } = ctx.user;
    const stripe = await getStripeAdapter();
    const { id, customerId } = livePlan(await workspacePlans(ctx, stripe, ctx.user));
    const cards = cardChoiceOf(ctx, stripe, { customerId }, input);
    const order = { ...orderFor(ctx, stripe, await readPlan(stripe, id)), ...cards };
    const outcome = await resumePlan(ctx.prismaWithTenant, stripe, order, input.expected).finally(
      () => invalidateBillingCache(customerId)
    );
    if (outcome.status === 'price_changed') return outcome;
    return changeAnswer(ctx, tenantId, outcome);
  }),

  /** Takes a pause off before it begins: nothing is charged, and the next bill comes as usual. */
  removePause: planManagerProcedure.mutation(async ({ ctx }) => {
    const stripe = await getStripeAdapter();
    const plan = livePlan(await workspacePlans(ctx, stripe, ctx.user));
    const order = orderFor(ctx, stripe, plan);
    const kept = await removePause(ctx.prismaWithTenant, stripe, order).finally(() =>
      invalidateBillingCache(plan.customerId)
    );
    return shownPlan(kept as StripeSubscription);
  }),
  /**
   * What the workspace's next bill comes to, whoever pays it: Stripe's own preview, with the seats,
   * the discounts and what is planned for that day, and its day. After a pause it is the first bill
   * that is taken, and its amount is null when nobody can say it yet.
   * Null when there is no next bill, or when nobody can say its day.
   */
  getUpcomingInvoice: tenantProcedure
    .input(getUpcomingInvoiceInputSchema)
    .query(async ({ ctx }) => {
      if ((await payersOf(ctx.prisma, ctx.user)).length === 0) return null;
      const stripe = await getStripeAdapter();
      const plan = (await workspacePlans(ctx, stripe, ctx.user)).find(isLive);
      if (!plan || plan.cancelAtPeriodEnd) return null;
      const pause = pauseOf(plan);
      const isPaused = !!pause && pause.state !== 'ended';
      const at = isPaused ? pause.until : plan.currentPeriodEnd;
      if (!at) return null;
      const bill = await nextBill(stripe, plan);
      if (!bill) return null;
      const [first] = isPaused
        ? await monthPrices(stripe, plan, bill, [at])
        : [{ amount: bill.amountDue }];
      return { amountDue: first?.amount ?? null, currency: bill.currency, at };
    }),

  /**
   * Create or get Stripe customer for current user
   *
   * Creates a Stripe customer if user doesn't have one,
   * and updates the user record with the customer ID.
   */
  ensureCustomer: verifiedTenantProcedure.mutation(async ({ ctx }) => {
    const stripe = await getStripeAdapter();
    const user = ctx.user;

    if (!user) {
      throw new TRPCError({
        code: 'UNAUTHORIZED',
        message: 'Authentication required.',
      });
    }

    const read = async (customerId: string) => {
      const answer = await stripe.getCustomer(customerId);
      if (!answer.isFailure) return answer.value;
      throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: answer.error.message });
    };
    const known = user.stripeCustomerId && (await read(user.stripeCustomerId));
    if (known) return known;
    if (user.stripeCustomerId) {
      // Stripe no longer has this one. Someone else may have stored a new one already.
      await ctx.prisma.user.updateMany({
        where: { id: user.userId, stripeCustomerId: user.stripeCustomerId },
        data: { stripeCustomerId: null },
      });
    }
    // Made where checkout makes it, so that nobody gets two.
    const made = await read(
      await customerOf(ctx.prisma, stripe, { ...user, stripeCustomerId: null })
    );
    if (made) return made;
    throw new TRPCError({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'The billing account was not found.',
    });
  }),

  /**
   * Get usage metrics for the current billing period
   *
   * Queries real data from the database:
   * - Active users: count of users in the tenant
   * - Contacts: count of contacts in the tenant
   * - API calls: count of audit log entries this billing period
   * - Storage: estimated from document + attachment counts
   *
   * Limits are the ones the server enforces, so they come from the workspace's own plan, also
   * while a plan that was just paid for is not switched on yet (`isPlanSwitching`). A tenant with
   * no Stripe customer gets its real counts too; only billing-specific data is absent
   * (getSubscription returns null for it).
   */
  getUsageMetrics: tenantProcedure.query(async ({ ctx }) => {
    const user = ctx.user;

    const tenantId = user.tenantId;
    const [paidTier, tenantRow] = await Promise.all([
      paidPlanTier(ctx, user),
      ctx.prismaWithTenant.tenant.findUnique({ where: { id: tenantId }, select: { plan: true } }),
    ]);
    // The plan the limits come from. A contract (Tenant.plan CUSTOM) is billed outside Stripe.
    const isContract = tenantRow?.plan === 'CUSTOM';
    const planKey = planKeyForTenantPlan(tenantRow?.plan);
    const effectivePlan = isContract ? 'contract' : planKey;
    // Paid at Stripe, and our own record of the plan follows with Stripe's message.
    const isPlanSwitching =
      !isContract && paidTier !== undefined && planKeyForTenantPlan(paidTier) !== planKey;

    const quota = ctx.services?.quota;
    // Unlimited is null there, and -1 for the page.
    const enforced = await usageLimits(quota, tenantId, planKey);
    const limits = { maxUsers: enforced.seats ?? -1, contacts: enforced.contacts ?? -1 };
    const aiActions = {
      current: await aiActionsUsed(quota, tenantId),
      limit: enforced.aiActionsPerMonth ?? -1,
    };

    // Billing period start (first day of current month)
    const periodStart = new Date();
    periodStart.setDate(1);
    periodStart.setHours(0, 0, 0, 0);

    // Query ALL entity counts in parallel using ctx.prisma with explicit tenantId filter
    const db = ctx.prisma;
    const [
      // CRM entities
      userCount,
      contactCount,
      leadCount,
      accountCount,
      dealCount,
      taskCount,
      ticketCount,
      caseCount,
      documentCount,
      calendarEventCount,
      // AI entities
      aiScoreCount,
      aiScoreThisPeriod,
      conversationCount,
      messageCount,
      toolCallCount,
      aiInsightCount,
      leadAIInsightCount,
      contactAIInsightCount,
      aiOutputReviewCount,
      aiMonitoringEventCount,
      agentActionCount,
      chainVersionCount,
      experimentCount,
      // Activity
      auditLogCount,
      notificationCount,
    ] = await Promise.all([
      // CRM
      // Seats (ADR-071): home users + live non-pinned members; pinned staff take no seat.
      db.user.count({ where: seatUserWhere(tenantId) }),
      db.contact.count({ where: { tenantId } }),
      db.lead.count({ where: { tenantId } }),
      db.account.count({ where: { tenantId } }),
      db.opportunity.count({ where: { tenantId } }),
      db.task.count({ where: { tenantId } }),
      db.ticket.count({ where: { tenantId } }),
      db.case.count({ where: { tenantId } }),
      db.document.count({ where: { tenantId } }),
      db.calendarEvent.count({ where: { tenantId } }),
      // AI — total + this period
      db.aIScore.count({ where: { tenantId } }),
      db.aIScore.count({ where: { tenantId, createdAt: { gte: periodStart } } }),
      db.conversationRecord.count({ where: { tenantId } }),
      db.messageRecord.count({ where: { tenantId } }),
      db.toolCallRecord.count({ where: { tenantId } }),
      db.aIInsight.count({ where: { tenantId } }),
      db.leadAIInsight.count({ where: { tenantId } }),
      db.contactAIInsight.count({ where: { tenantId } }),
      db.aIOutputReview.count({ where: { tenantId } }),
      db.aIMonitoringEvent.count({ where: { tenantId } }),
      db.agentAction.count({ where: { tenantId } }),
      db.chainVersion.count({ where: { tenantId } }),
      db.experiment.count({ where: { tenantId } }),
      // Activity this period
      db.auditLogEntry.count({ where: { tenantId, timestamp: { gte: periodStart } } }),
      db.notification.count({ where: { tenantId, createdAt: { gte: periodStart } } }),
    ]);

    // Estimate storage: ~50KB per document average
    const estimatedStorageGB = Math.round(((documentCount * 50) / (1024 * 1024)) * 100) / 100;

    return {
      // Plan the limits below come from: free | starter | professional | enterprise | contract
      effectivePlan,
      isPlanSwitching,
      // Plan-limited metrics (with progress bars)
      planLimits: {
        activeUsers: { current: userCount, limit: limits.maxUsers },
        contacts: { current: contactCount, limit: limits.contacts },
        aiPredictions: aiActions,
        // No limit: nothing refuses an upload for its size, and the number is an estimate.
        storage: { current: estimatedStorageGB },
      },
      // CRM data counts
      crm: {
        leads: leadCount,
        contacts: contactCount,
        accounts: accountCount,
        deals: dealCount,
        tasks: taskCount,
        tickets: ticketCount,
        cases: caseCount,
      },
      // AI usage — the full picture
      ai: {
        scores: aiScoreCount,
        scoresThisPeriod: aiScoreThisPeriod,
        conversations: conversationCount,
        messages: messageCount,
        toolCalls: toolCallCount,
        insights: aiInsightCount,
        leadInsights: leadAIInsightCount,
        contactInsights: contactAIInsightCount,
        outputReviews: aiOutputReviewCount,
        monitoringEvents: aiMonitoringEventCount,
        agentActions: agentActionCount,
        chainVersions: chainVersionCount,
        experiments: experimentCount,
      },
      // Activity this period
      activity: {
        auditLogs: auditLogCount,
        notifications: notificationCount,
      },
      // Content counts
      content: {
        documents: documentCount,
        calendarEvents: calendarEventCount,
      },
    };
  }),

  /**
   * Get billing information from Stripe customer
   *
   * Returns customer name, email, and billing address from the
   * default payment method. Uses server-side cache.
   */
  getBillingInformation: tenantProcedure.query(async ({ ctx }) => {
    const user = await withCustomer(ctx);

    if (!user.stripeCustomerId) {
      return null;
    }

    const cacheKey = `${user.stripeCustomerId}:billingInfo`;
    const cached = getCached<{
      organization: string | null;
      email: string;
      address: any;
      taxId: string | null;
      invoiceContact: string | null;
    }>(cacheKey);
    if (cached !== undefined) return cached;

    try {
      const stripe = await getStripeAdapter();

      // Fetch customer and payment methods in parallel
      const [customerResult, paymentMethodsResult] = await Promise.all([
        stripe.getCustomer(user.stripeCustomerId),
        stripe.listPaymentMethods(user.stripeCustomerId),
      ]);

      if (customerResult.isFailure || !customerResult.value) {
        return null;
      }

      const customer = customerResult.value;

      // Find the default payment method's billing address
      let address = null;
      if (paymentMethodsResult.isSuccess) {
        const defaultPm = paymentMethodsResult.value.find(
          (pm) => pm.id === customer.defaultPaymentMethodId
        );
        if (defaultPm?.billingDetails?.address) {
          const addr = defaultPm.billingDetails.address;
          address = {
            line1: addr.line1 ?? '',
            line2: addr.line2 ?? null,
            city: addr.city ?? '',
            state: addr.state ?? '',
            postalCode: addr.postalCode ?? '',
            country: addr.country ?? '',
          };
        }
      }

      const data = {
        organization: customer.name ?? null,
        email: customer.email ?? '',
        address,
        taxId: customer.metadata?.taxId ?? null,
        invoiceContact: customer.metadata?.invoiceContact ?? null,
      };

      setCache(cacheKey, data);
      return data;
    } catch (error) {
      if (error instanceof TRPCError) {
        throw error;
      }
      throw mapErrorToTRPCError(error);
    }
  }),

  /**
   * Update billing information (customer name, email)
   */
  updateBillingInformation: tenantProcedure
    .input(updateBillingInformationInputSchema)
    .mutation(async ({ ctx, input }) => {
      const user = ctx.user;

      if (!user?.stripeCustomerId) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No billing account found. Please set up billing first.',
        });
      }

      try {
        const stripe = await getStripeAdapter();

        // Update customer name, email and metadata if provided
        const updateParams: { name?: string; email?: string; metadata?: Record<string, string> } =
          {};
        if (input.organization !== undefined) {
          // Pass empty string to Stripe to clear the customer name (null → clear)
          updateParams.name = input.organization ?? '';
        }
        if (input.email !== undefined) {
          updateParams.email = input.email;
        }

        // Persist taxId and invoiceContact in Stripe customer metadata (no DB migration needed)
        const metadata: Record<string, string> = {};
        if (input.taxId !== undefined) {
          metadata.taxId = input.taxId ?? '';
        }
        if (input.invoiceContact !== undefined) {
          metadata.invoiceContact = input.invoiceContact ?? '';
        }
        if (Object.keys(metadata).length > 0) {
          updateParams.metadata = metadata;
        }

        if (Object.keys(updateParams).length > 0) {
          const { stripeCustomerId } = user;
          // A name and an address. No work on plans or cards reads them or writes them.
          const result = await knowinglyWithoutLock(() =>
            stripe.updateCustomer(stripeCustomerId, updateParams)
          );
          if (result.isFailure) {
            throw new TRPCError({
              code: 'INTERNAL_SERVER_ERROR',
              message: 'Failed to update billing information.',
            });
          }
        }

        invalidateBillingCache(user.stripeCustomerId);
        return { success: true };
      } catch (error) {
        if (error instanceof TRPCError) {
          throw error;
        }
        throw mapErrorToTRPCError(error);
      }
    }),

  /**
   * Create a checkout subscription
   *
   * Creates a new subscription for the authenticated user.
   * In production, this would create a Stripe checkout session.
   */
  createCheckoutSubscription: verifiedTenantProcedure
    .input(
      z.object({
        planId: z.string(),
        billingCycle: z.enum(['monthly', 'annual']),
        paymentMethodId: z.string().regex(/^pm_[a-zA-Z0-9]+$/, 'Invalid payment method ID format'),
        // #1220: a code such as a founding-customer discount, created in Stripe by the owner.
        promotionCode: promotionCodeSchema.optional(),
        // The price the page shows. Nothing is charged when Stripe's is another one, or without it.
        expected: shownPriceSchema.optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const stripe = await getStripeAdapter();
      const user = ctx.user;

      if (!user) {
        throw new TRPCError({
          code: 'UNAUTHORIZED',
          message: 'Authentication required.',
        });
      }

      // The server picks the price, and refuses before the card is touched when it can't be sold.
      const priceId = sellablePriceId(input.planId, input.billingCycle);

      const customerId = await customerOf(ctx.prisma, stripe, user);
      // A typed code must be live, usable by this customer and cover this plan's product: otherwise
      // it is refused, rather than the plan being charged at full price.
      const { promotionCode } = input;
      const promotionCodeId = promotionCode
        ? () => usablePromotionCodeId(stripe, promotionCode, { customerId, priceId })
        : undefined;
      const subscription = await buyPlan(ctx.prisma, stripe, {
        userId: user.userId,
        tenantId: user.tenantId,
        customerId,
        priceId,
        paymentMethodId: input.paymentMethodId,
        promotionCodeId,
        checkPrice: () =>
          refuseOtherCheckoutPrice(
            stripe,
            { priceId, billingCycle: input.billingCycle },
            input.expected
          ),
        planTier: input.planId.toUpperCase(),
        endPlanChange: () =>
          endChangeOfGonePlan(
            ctx.prismaWithTenant,
            stripe,
            user.tenantId,
            switchOnWith(ctx, stripe)
          ),
      }).catch((error: unknown) => {
        // The message may send the customer to Billing, which must not show what it had before.
        invalidateBillingCache(customerId);
        // Stripe applies a code's own limits (first purchase only, minimum amount) itself and refuses
        // before charging: say the code isn't valid rather than show Stripe's text.
        const text =
          error instanceof TRPCError && error.code === 'BAD_REQUEST' ? error.message : '';
        if (promotionCodeId && /promotion|coupon|discount/i.test(text)) {
          throw new TRPCError({ code: 'BAD_REQUEST', message: INVALID_PROMOTION_CODE_MESSAGE });
        }
        throw error;
      });

      invalidateBillingCache(customerId);

      // The bank is asked for a first payment only. A renewal that waits for it is not a purchase.
      const { status, latestInvoicePaymentIntentClientSecret: secret } = subscription;
      const clientSecret = status === 'incomplete' ? (secret ?? null) : null;
      const paid = status === 'active' || status === 'trialing';
      if (!paid && !clientSecret) {
        // The card was refused, or Stripe still settles the payment. The next checkout closes a
        // refused one, and Stripe does after a day. One with another status was paid at some time.
        const neverPaid = status.startsWith('incomplete') && !isSettling(subscription);
        throw neverPaid
          ? new TRPCError({ code: 'BAD_REQUEST', message: CARD_NOT_CHARGED_MESSAGE })
          : new TRPCError({ code: 'CONFLICT', message: PAYMENT_UNCONFIRMED_MESSAGE });
      }
      // The webhook switches the plan on too, and is the only one to when the bank approves later.
      // An earlier try may have made this subscription and its plan changed since: its price counts.
      if (paid) {
        await settlePlan(ctx, stripe, user.tenantId, subscription);
        // The customer has paid and has the plan: what goes wrong here is not theirs to hear.
        await settleCardOrLater(ctx.prisma, subscription.id).catch((error: unknown) => {
          const names = { tenantId: user.tenantId, stripeSubscriptionId: subscription.id };
          alarm('The card that paid for a plan could not be made the default', names, error);
        });
      }

      return {
        subscriptionId: subscription.id,
        status: status as 'active' | 'incomplete' | 'past_due' | 'canceled' | 'trialing' | 'unpaid',
        clientSecret,
        currentPeriodEnd: new Date(subscription.currentPeriodEnd).toISOString(),
      };
    }),

  /**
   * Lets a workspace buy again after Stripe failed on its payment, without waiting for the day the
   * checkout is held. For platform operators, after checking Stripe:
   * docs/operations/runbooks/held-checkout.md.
   *
   * The operator names the workspace; it is not their own. The checkout is read and ended on a
   * client scoped to the named workspace. The plan is switched on by the module service, which has
   * its own client and is given the same workspace id.
   */
  releaseHeldCheckout: platformAdminProcedure
    .input(z.object({ tenantId: z.string().min(1), attemptId: z.string().min(1) }))
    .mutation(async ({ ctx, input }) => {
      if (!isTenantIdFormat(input.tenantId)) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'This is not a workspace id. Copy the tenantId from the alert.',
        });
      }
      const stripe = await getStripeAdapter();
      const { stripeCustomerId, subscription, ...ended } = await releaseByHand(
        createTenantScopedPrisma(ctx.prisma, serviceTenantContext(input.tenantId)),
        stripe,
        input,
        switchOnWith(ctx, stripe)
      );
      invalidateBillingCache(stripeCustomerId);
      // A payment that went through gives its plan here too: its webhook may never have worked.
      const paid =
        !!subscription && grantsPlan('customer.subscription.updated', subscription.status);
      const result = {
        ...ended,
        stripeSubscriptionId: subscription?.id,
        status: subscription?.status,
        planSwitchedOn: paid && (await settlePlan(ctx, stripe, input.tenantId, subscription)),
      };
      console.warn('[Billing] A held checkout was ended by hand', {
        ...input,
        ...result,
        by: ctx.user?.userId,
      });
      return result;
    }),

  /**
   * Send a receipt email to a customer
   *
   * Looks up the invoice by ID, verifies ownership, and sends a receipt
   * email via the outbound email infrastructure.
   *
   * @implements PG-031 (Receipts)
   */
  sendReceiptEmail: verifiedTenantProcedure
    .input(
      z.object({
        receiptId: z.string().min(1, 'Receipt ID is required'),
        email: z.email('Invalid email address').optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const user = ctx.user;

      if (!user?.stripeCustomerId) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'No billing account found.',
        });
      }

      const stripe = await getStripeAdapter();

      // Fetch the invoice to verify ownership and get details
      const invoiceResult = await stripe.getInvoice(input.receiptId);

      if (invoiceResult.isFailure || !invoiceResult.value) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Receipt not found.',
        });
      }

      const invoice = invoiceResult.value;

      // Ownership check — prevent cross-tenant access
      if (invoice.customerId !== user.stripeCustomerId) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'You do not have permission to send this receipt.',
        });
      }

      const recipientEmail = input.email || invoice.customerEmail || user.email;

      if (!recipientEmail) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'No email address available for receipt delivery.',
        });
      }

      // Build email content
      const receiptNumber = invoice.number || input.receiptId;
      const amountFormatted = new Intl.NumberFormat('en-GB', {
        style: 'currency',
        currency: invoice.currency.toUpperCase(),
      }).format(invoice.amountPaid / 100);

      // Brand-matched receipt content (issue #360 / EMAIL-BRAND-001).
      const { subject, textBody, htmlBody } = buildReceiptEmail(
        String(receiptNumber),
        amountFormatted,
        invoice
      );

      try {
        const sendResult = await sendBillingEmail({
          to: recipientEmail,
          subject,
          textBody,
          htmlBody,
          tags: ['receipt', 'billing'],
          metadata: { invoiceId: input.receiptId, userId: user.userId },
        });

        if (sendResult.isFailure) {
          throw new TRPCError({
            code: 'INTERNAL_SERVER_ERROR',
            message: sendResult.error?.message || 'Failed to send receipt email.',
          });
        }

        return { success: true, messageId: sendResult.messageId };
      } catch (error) {
        if (error instanceof TRPCError) throw error;
        throw new TRPCError({
          code: 'INTERNAL_SERVER_ERROR',
          message: 'Failed to send receipt email. Please try again.',
        });
      }
    }),

  /**
   * Handle Stripe webhook for subscription changes
   * IFC-211: Syncs tenant modules when plan changes via Stripe
   *
   * Stripe itself never calls this: the verified, signature-checked entry point
   * is the raw-body route in `webhooks/stripe-webhook.ts`. This tRPC procedure
   * trusts its JSON input (tenantId and planTier come from the caller) and
   * `syncModulesToPlan` now writes `Tenant.plan`, which sets every quota limit,
   * so it is restricted to platform operators (manual replay / repair only).
   * Also invalidates the billing cache so users see fresh data.
   */
  handleSubscriptionWebhook: platformAdminProcedure
    .input(
      z.object({
        type: z.string(),
        data: z.object({
          object: z.object({
            id: z.string(),
            customer: z.string(),
            // IFC-314: subscription state for offline-reliable persistence + portal reflection.
            status: z.string().optional(),
            current_period_end: z.number().optional(),
            cancel_at_period_end: z.boolean().optional(),
            metadata: z.record(z.string(), z.string()).optional(),
            items: z
              .object({
                data: z.array(
                  z.object({
                    price: z.object({
                      id: z.string().optional(),
                      metadata: z.record(z.string(), z.string()).optional(),
                    }),
                  })
                ),
              })
              .optional(),
          }),
        }),
      })
    )
    .mutation(async ({ ctx, input }) => {
      const customerId = input.data.object.customer;

      // Invalidate cache for this customer on any billing event
      invalidateBillingCache(customerId);

      await syncSubscriptionFromWebhook(ctx, input);

      if (!grantsPlan(input.type, input.data.object.status ?? 'active')) {
        return { handled: false };
      }

      const subscription = input.data.object;
      // What a client buys from a workspace is not the plan of that workspace.
      if (subscription.metadata?.tenantSlug) return { handled: false };
      const tenantId = subscription.metadata?.tenantId;
      if (!tenantId) {
        console.warn('[Billing Webhook] No tenantId in subscription metadata');
        return { handled: false };
      }

      const planTier = planTierOfPaidPrice(subscription.items?.data?.[0]?.price);

      if (!planTier) {
        console.warn('[Billing Webhook] The subscription price belongs to no plan');
        return { handled: false };
      }

      // Sync modules for the tenant
      try {
        const moduleAccess =
          ctx.container?.get<import('@intelliflow/application').ModuleAccessPort>('moduleAccess');
        if (moduleAccess) {
          const enabledModules = await moduleAccess.syncModulesToPlan(tenantId, planTier);
          console.log(
            `[Billing Webhook] Synced modules for tenant ${tenantId} to plan ${planTier}:`,
            enabledModules
          );
          return { handled: true, enabledModules };
        }
      } catch (err) {
        console.error('[Billing Webhook] Failed to sync modules:', err);
      }

      return { handled: false };
    }),

  /**
   * The workspace's plan and trial, from one rule (#1220). Readable by unverified users
   * (tenantProcedure, no email-verification gate) so onboarding can show it.
   *
   * The tier is always Tenant.plan, the value access enforcement uses, so what the badge says
   * and what the workspace can do never disagree. The trial end is Tenant.trialEndsAt; only
   * rows not yet backfilled fall back to created + 14 days. See resolvePlanState.
   */
  getPlanState: tenantProcedure.query(async ({ ctx }) => {
    const { tenantId } = ctx.tenant;
    const db = ctx.prismaWithTenant;

    const [activeSub, tenant] = await Promise.all([
      // ACTIVE and PAST_DUE are the only statuses with a live paid subscription.
      db.stripeSubscription.findFirst({
        where: { tenantId, status: { in: ['ACTIVE', 'PAST_DUE'] } },
        orderBy: { createdAt: 'desc' },
        select: { status: true, currentPeriodEnd: true },
      }),
      db.tenant.findUnique({
        where: { id: tenantId },
        select: { createdAt: true, plan: true, trialEndsAt: true },
      }),
    ]);

    return resolvePlanState({ activeSub, tenant, now: new Date() });
  }),
});
