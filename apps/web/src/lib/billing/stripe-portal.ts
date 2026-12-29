/**
 * Billing Portal Service Layer
 *
 * Provides helper functions and configuration for the billing portal.
 * Works with tRPC billing router for data fetching.
 *
 * @implements PG-025 (Billing Portal)
 */

// ============================================
// Types
// ============================================

export interface BillingSubscription {
  id: string;
  status: string;
  planName?: string;
  priceId: string;
  quantity: number;
  currency: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
}

export interface BillingInvoice {
  id: string;
  amountDue: number;
  amountPaid: number;
  currency: string;
  status: string;
  created: Date;
  paidAt?: Date | null;
  invoicePdf?: string | null;
  hostedInvoiceUrl?: string | null;
}

export interface BillingPaymentMethod {
  id: string;
  type: string;
  card?: {
    brand: string;
    last4: string;
    expMonth: number;
    expYear: number;
  };
  isDefault: boolean;
  /** Whether the plan of this workspace is charged to it. A plan can name another than the default. */
  paysForPlan?: boolean;
  /** Whether another plan this person pays for, outside this workspace, is charged to it. */
  paysElsewhere?: boolean;
}

export interface UsageLimitMetric {
  current: number;
  limit: number; // -1 = unlimited
}

export interface UsageMetrics {
  planLimits: {
    activeUsers: UsageLimitMetric;
    contacts: UsageLimitMetric;
    aiPredictions: UsageLimitMetric;
    /** In GB, an estimate. Nothing enforces a limit, so there is none to show. */
    storage: { current: number };
  };
  crm: {
    leads: number;
    contacts: number;
    accounts: number;
    deals: number;
    tasks: number;
    tickets: number;
    cases: number;
  };
  ai: {
    scores: number;
    scoresThisPeriod: number;
    conversations: number;
    messages: number;
    toolCalls: number;
    insights: number;
    leadInsights: number;
    contactInsights: number;
    outputReviews: number;
    monitoringEvents: number;
    agentActions: number;
    chainVersions: number;
    experiments: number;
  };
  activity: {
    auditLogs: number;
    notifications: number;
  };
  content: {
    documents: number;
    calendarEvents: number;
  };
}

// ============================================
// Formatting Helpers
// ============================================

/**
 * Format currency amount (from cents to display format)
 */
export function formatCurrency(amount: number, currency: string): string {
  const currencyUpper = currency.toUpperCase();
  const locale = currencyUpper === 'GBP' ? 'en-GB' : 'en-US';

  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: currencyUpper,
    minimumFractionDigits: 2,
  }).format(amount / 100);
}

/** The plan is sold in the UK, so every day and time of it is the one there, wherever it is read. */
const PLAN_ZONE = { timeZone: 'Europe/London' };

/**
 * Format date for billing display
 */
export function formatBillingDate(date: Date | string): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;

  return new Intl.DateTimeFormat('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    ...PLAN_ZONE,
  }).format(dateObj);
}

/** Said of a bill after a pause whose amount depends on something only Stripe can work out. */
export const NO_PRICE_YET = 'We cannot show the price of that bill yet.';

/** A day of the plan in a sentence. */
export function formatPlanDay(date: Date | string): string {
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', ...PLAN_ZONE }).format(
    new Date(date)
  );
}

/**
 * Format date with time
 */
export function formatBillingDateTime(date: Date | string): string {
  const dateObj = typeof date === 'string' ? new Date(date) : date;

  return new Intl.DateTimeFormat('en-GB', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...PLAN_ZONE,
  }).format(dateObj);
}

// ============================================
// Status Helpers
// ============================================

export type StatusVariant = 'success' | 'warning' | 'error' | 'default';

/** What of a bill its status is told from, besides the status itself. */
export interface ShownBill {
  /** A renewal that a pause skipped. */
  isSkipped?: boolean;
  amountPaid?: number;
  /** What of it was given back. */
  amountRefunded?: number;
  currency?: string;
}

export interface StatusDisplay {
  label: string;
  variant: StatusVariant;
  /** Material Symbol, when the one of the variant does not fit. */
  icon?: string;
}

/**
 * Get display properties for subscription status
 */
export function getSubscriptionStatusDisplay(status: string): StatusDisplay {
  switch (status) {
    case 'active':
      return { label: 'Active', variant: 'success' };
    case 'trialing':
      return { label: 'Trial', variant: 'success' };
    case 'past_due':
      return { label: 'Past Due', variant: 'warning' };
    case 'canceled':
      return { label: 'Canceled', variant: 'error' };
    case 'unpaid':
      return { label: 'Unpaid', variant: 'error' };
    case 'paused':
      return { label: 'Paused', variant: 'warning' };
    case 'incomplete':
      return { label: 'Incomplete', variant: 'warning' };
    default:
      return { label: status, variant: 'default' };
  }
}

/** The pause of a plan, as the server gives it. Without days it was made at Stripe by hand. */
export interface ShownPause {
  state: 'planned' | 'running' | 'ended';
  from: Date | string | null;
  until: Date | string | null;
}

interface PausablePlan {
  pause?: ShownPause | null;
}

/** Whether the plan is paused now. The server decides: Stripe calls such a plan active. */
export const isPlanPaused = (plan: PausablePlan | null | undefined): boolean =>
  plan?.pause?.state === 'running';

/** Whether a pause is planned or on, so that the plan cannot be changed before it has ended. */
export const isPauseSet = (plan: PausablePlan | null | undefined): boolean =>
  isPlanPaused(plan) || plan?.pause?.state === 'planned';

/** The plans whose next bill comes at the end of the period, or after their pause. */
const BILLED_NEXT = new Set(['active', 'trialing']);

/** How a page calls the state of the plan. */
export const getPlanStatusDisplay = (plan: PausablePlan & { status: string }): StatusDisplay =>
  getSubscriptionStatusDisplay(isPlanPaused(plan) ? 'paused' : plan.status);

/**
 * The day of the next bill, or null when there is none or nobody knows it: a plan whose last bill is
 * not paid is charged again when Stripe tries that one, not at the end of its period.
 */
export function getNextBillDay(
  plan: PausablePlan & {
    status: string;
    currentPeriodEnd: Date | string;
    cancelAtPeriodEnd: boolean;
  }
): Date | string | null {
  if (plan.cancelAtPeriodEnd || !BILLED_NEXT.has(plan.status)) return null;
  return isPauseSet(plan) ? (plan.pause?.until ?? null) : plan.currentPeriodEnd;
}

/**
 * Get display properties for invoice status.
 */
export function getInvoiceStatusDisplay(status: string, bill: ShownBill = {}): StatusDisplay {
  const { amountPaid = 0, amountRefunded = 0, currency = 'GBP' } = bill;
  if (status === 'void' && bill.isSkipped) {
    return { label: 'Skipped (pause)', variant: 'default' };
  }
  if (status === 'paid' && amountRefunded > 0) {
    if (amountRefunded >= amountPaid)
      return { label: 'Refunded', variant: 'default', icon: 'undo' };
    const label = `Paid, ${formatCurrency(amountRefunded, currency)} refunded`;
    return { label, variant: 'success' };
  }
  switch (status) {
    case 'paid':
      return { label: 'Paid', variant: 'success' };
    case 'open':
      return { label: 'Open', variant: 'warning' };
    case 'draft':
      return { label: 'Draft', variant: 'default' };
    case 'uncollectible':
      return { label: 'Uncollectible', variant: 'error' };
    case 'void':
      return { label: 'Void', variant: 'error' };
    default:
      return { label: status, variant: 'default' };
  }
}

// ============================================
// Card Brand Helpers
// ============================================

/**
 * Get display name for card brand
 */
export function getCardBrandDisplay(brand: string): string {
  const brands: Record<string, string> = {
    visa: 'Visa',
    mastercard: 'Mastercard',
    amex: 'American Express',
    discover: 'Discover',
    diners: 'Diners Club',
    jcb: 'JCB',
    unionpay: 'UnionPay',
  };

  return brands[brand.toLowerCase()] ?? brand;
}

/**
 * Get icon name for card brand (Material Symbols)
 */
export function getCardBrandIcon(_brand: string): string {
  // Material Symbols has generic credit_card icon
  // In a real app, you might use brand-specific icons for _brand
  return 'credit_card';
}

// ============================================
// Plan Configuration
// ============================================

export interface PlanFeature {
  name: string;
  included: boolean;
  limit?: number | string;
}

export interface Plan {
  id: string;
  priceId: string;
  name: string;
  description: string;
  priceMonthly: number; // in cents
  priceAnnual: number; // in cents
  currency: string;
  features: PlanFeature[];
  popular?: boolean;
  maxUsers: number | null;
}

/**
 * Stripe-specific plan overlay (fields not suitable for public pricing JSON)
 */
import { QUOTA_PLAN_MAP } from '@intelliflow/domain';
import pricingData from '@/data/pricing-data.json';

// What the server enforces, so that a plan card cannot promise anything else (#1697).
const LIMITS = {
  starter: QUOTA_PLAN_MAP.STARTER,
  professional: QUOTA_PLAN_MAP.PROFESSIONAL,
  enterprise: QUOTA_PLAN_MAP.ENTERPRISE,
} as const;

/** The plan's users, contacts and AI predictions, as the cards list them. */
function limitFeatures(planId: keyof typeof LIMITS, aiFeature: string): PlanFeature[] {
  const { seats, contacts, aiActionsPerMonth } = LIMITS[planId];
  const counted = (limit: number | null, what: string, per = ''): PlanFeature => {
    if (limit === null) return { name: `Unlimited ${what}`, included: true };
    const count = limit.toLocaleString('en-GB');
    return { name: `${count} ${what}${per}`, included: true, limit: count };
  };
  return [
    { name: seats === null ? 'Unlimited users' : `Up to ${seats} users`, included: true },
    counted(contacts, 'contacts'),
    { name: aiFeature, included: true },
    counted(aiActionsPerMonth, 'AI predictions', '/month'),
  ];
}

interface StripePlanOverlay {
  priceId: string;
  maxUsers: number | null;
  features: PlanFeature[];
}

const STRIPE_PLAN_OVERLAY: Record<string, StripePlanOverlay> = {
  starter: {
    priceId: 'price_starter_monthly',
    maxUsers: LIMITS.starter.seats,
    features: [
      ...limitFeatures('starter', 'Basic AI lead scoring'),
      { name: 'Email support', included: true },
      { name: 'Workflow automation', included: false },
      { name: 'Custom integrations', included: false },
      { name: 'Dedicated account manager', included: false },
    ],
  },
  professional: {
    priceId: 'price_professional_monthly',
    maxUsers: LIMITS.professional.seats,
    features: [
      ...limitFeatures('professional', 'Advanced AI insights'),
      { name: 'Email support', included: true },
      { name: 'Workflow automation (planned)', included: false },
      { name: 'Custom integrations', included: false },
      { name: 'Dedicated account manager', included: false },
    ],
  },
  enterprise: {
    priceId: 'price_enterprise_monthly',
    maxUsers: LIMITS.enterprise.seats,
    features: [
      ...limitFeatures('enterprise', 'Full AI suite'),
      { name: 'Email support', included: true },
      { name: 'Workflow automation (planned)', included: false },
      { name: 'Custom integrations', included: false },
      { name: 'Dedicated account manager', included: false },
    ],
  },
};

/**
 * Available pricing plans — derived from pricing-data.json (single source of truth)
 * with Stripe-specific overlay for billing integration.
 */
export const PLANS: Plan[] = pricingData.tiers
  .filter((t) => t.id in STRIPE_PLAN_OVERLAY)
  .map((t) => {
    const overlay = STRIPE_PLAN_OVERLAY[t.id]!;
    return {
      id: t.id,
      priceId: overlay.priceId,
      name: t.name,
      description: t.description,
      priceMonthly: (t.price.monthly as number) * 100,
      priceAnnual: (t.price.annual as number) * 12 * 100,
      currency: pricingData.metadata.currency,
      features: overlay.features,
      popular: t.mostPopular,
      maxUsers: overlay.maxUsers,
    };
  });

/**
 * Get plan by ID
 */
export function getPlanById(planId: string): Plan | undefined {
  return PLANS.find((plan) => plan.id === planId);
}

/**
 * Get plan by Stripe price ID
 */
export function getPlanByPriceId(priceId: string): Plan | undefined {
  return PLANS.find((plan) => plan.priceId === priceId);
}

/**
 * The plan of a subscription. The server names it: the price ids above are placeholders, and
 * Stripe's own differ per account (#1697).
 */
export function getPlanOfSubscription(
  subscription: { planId?: string | null; priceId: string } | null | undefined
): Plan | undefined {
  if (!subscription) return undefined;
  return getPlanById(subscription.planId ?? '') ?? getPlanByPriceId(subscription.priceId);
}

/**
 * Calculate annual savings percentage
 */
export function getAnnualSavingsPercent(plan: Plan): number {
  const monthlyTotal = plan.priceMonthly * 12;
  const savings = monthlyTotal - plan.priceAnnual;
  return Math.round((savings / monthlyTotal) * 100);
}

// ============================================
// Usage Helpers
// ============================================

/**
 * Calculate usage percentage
 */
export function getUsagePercentage(current: number, limit: number): number {
  if (limit === 0) return 0;
  return Math.min(Math.round((current / limit) * 100), 100);
}

/**
 * Check if usage is near limit (>80%)
 */
export function isNearUsageLimit(current: number, limit: number): boolean {
  return getUsagePercentage(current, limit) >= 80;
}

/**
 * Check if usage is at limit (100%)
 */
export function isAtUsageLimit(current: number, limit: number): boolean {
  return current >= limit;
}

/**
 * Format storage size
 */
export function formatStorageSize(sizeInGB: number): string {
  if (sizeInGB >= 1) {
    return `${sizeInGB.toFixed(1)} GB`;
  }
  return `${Math.round(sizeInGB * 1024)} MB`;
}
