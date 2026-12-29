/**
 * Billing Validation Schemas
 *
 * Zod schemas for billing operations including subscriptions,
 * invoices, payment methods, and plan management.
 *
 * @implements PG-025 (Billing Portal)
 */

import { z } from 'zod';
import { paginationSchema } from './common';

// ============================================
// Enums - Stripe status values
// ============================================

export const SUBSCRIPTION_STATUSES = [
  'incomplete',
  'incomplete_expired',
  'trialing',
  'active',
  'past_due',
  'canceled',
  'unpaid',
  'paused',
] as const;

export const INVOICE_STATUSES = ['draft', 'open', 'paid', 'uncollectible', 'void'] as const;

export const PAYMENT_METHOD_TYPES = [
  'card',
  'bank_account',
  'sepa_debit',
  'ideal',
  'paypal',
] as const;

export const subscriptionStatusSchema = z.enum(SUBSCRIPTION_STATUSES);
export const invoiceStatusSchema = z.enum(INVOICE_STATUSES);
export const paymentMethodTypeSchema = z.enum(PAYMENT_METHOD_TYPES);

export type SubscriptionStatus = z.infer<typeof subscriptionStatusSchema>;
export type InvoiceStatus = z.infer<typeof invoiceStatusSchema>;
export type PaymentMethodType = z.infer<typeof paymentMethodTypeSchema>;

// ============================================
// Card Details Schema
// ============================================

export const cardDetailsSchema = z.object({
  brand: z.string(),
  last4: z.string().length(4),
  expMonth: z.number().min(1).max(12),
  expYear: z.number().min(2020).max(2100),
  funding: z.string().optional(),
});

export type CardDetails = z.infer<typeof cardDetailsSchema>;

// ============================================
// Payment Method Schema
// ============================================

export const paymentMethodSchema = z.object({
  id: z.string(),
  type: paymentMethodTypeSchema,
  card: cardDetailsSchema.optional(),
  isDefault: z.boolean(),
  created: z.coerce.date(),
});

export type PaymentMethod = z.infer<typeof paymentMethodSchema>;

// ============================================
// Subscription Schema
// ============================================

export const subscriptionSchema = z.object({
  id: z.string(),
  customerId: z.string(),
  status: subscriptionStatusSchema,
  priceId: z.string(),
  planName: z.string().optional(),
  quantity: z.number().int().min(1),
  currency: z.string().length(3),
  currentPeriodStart: z.coerce.date(),
  currentPeriodEnd: z.coerce.date(),
  cancelAtPeriodEnd: z.boolean(),
  canceledAt: z.coerce.date().nullable().optional(),
  trialStart: z.coerce.date().nullable().optional(),
  trialEnd: z.coerce.date().nullable().optional(),
});

export type Subscription = z.infer<typeof subscriptionSchema>;

// ============================================
// Invoice Line Item Schema
// ============================================

export const invoiceLineItemSchema = z.object({
  id: z.string(),
  description: z.string(),
  quantity: z.number(),
  unitAmount: z.number(),
  amount: z.number(),
  currency: z.string(),
});

export type InvoiceLineItem = z.infer<typeof invoiceLineItemSchema>;

// ============================================
// Invoice Schema
// ============================================

export const invoiceSchema = z.object({
  id: z.string(),
  customerId: z.string(),
  subscriptionId: z.string().optional(),
  status: invoiceStatusSchema,
  amountDue: z.number(),
  amountPaid: z.number(),
  amountRemaining: z.number(),
  currency: z.string().length(3),
  dueDate: z.coerce.date().nullable().optional(),
  paidAt: z.coerce.date().nullable().optional(),
  hostedInvoiceUrl: z.url().nullable().optional(),
  invoicePdf: z.url().nullable().optional(),
  created: z.coerce.date(),
  number: z.string().optional(),
  subtotal: z.number().optional(),
  tax: z.number().optional(),
  discount: z.number().optional(),
  customerEmail: z.string().optional(),
  customerName: z.string().optional(),
  billingAddress: z
    .object({
      line1: z.string().optional(),
      line2: z.string().optional(),
      city: z.string().optional(),
      state: z.string().optional(),
      postalCode: z.string().optional(),
      country: z.string().optional(),
    })
    .optional(),
  lineItems: z.array(invoiceLineItemSchema).optional(),
});

export type Invoice = z.infer<typeof invoiceSchema>;

// ============================================
// Input Schemas
// ============================================

/**
 * Get single invoice by ID
 */
export const getInvoiceInputSchema = z.object({
  invoiceId: z.string().min(1, 'Invoice ID is required'),
});

export type GetInvoiceInput = z.infer<typeof getInvoiceInputSchema>;

/**
 * Pay an invoice
 */
export const payInvoiceInputSchema = z.object({
  invoiceId: z.string().min(1, 'Invoice ID is required'),
});

export type PayInvoiceInput = z.infer<typeof payInvoiceInputSchema>;

/**
 * List invoices with pagination
 */
export const listInvoicesInputSchema = paginationSchema.pick({
  page: true,
  limit: true,
});

export type ListInvoicesInput = z.infer<typeof listInvoicesInputSchema>;

/**
 * Update/attach payment method
 */
export const updatePaymentMethodInputSchema = z.object({
  paymentMethodId: z.string().min(1, 'Payment method ID is required'),
  setAsDefault: z.boolean().default(true),
});

export type UpdatePaymentMethodInput = z.infer<typeof updatePaymentMethodInputSchema>;

const minorUnits = z.number().int().min(0);

/** What the customer was shown before they confirmed. The server charges this or nothing. */
export const shownPriceSchema = z.object({
  /** In the currency's smallest unit, for one billing period. */
  amount: minorUnits,
  currency: z.string().length(3).toUpperCase(),
});
export type ShownPrice = z.infer<typeof shownPriceSchema>;

/**
 * The last three are optional only for a page from before they had to be sent: the server refuses
 * a change without them, in words for the customer.
 */
export const shownPlanChangeSchema = shownPriceSchema.extend({
  /** Charged now. Zero for a change at the end of the paid period. */
  amountToday: minorUnits,
  /** Unix seconds: the moment the amount for today was counted from. */
  prorationDate: z.number().int().positive(),
  /** The change already planned that the page said this one replaces, as the server named it. */
  replaces: z.string().nullable().optional(),
  /** Whether it starts now or at the end of the paid period. */
  kind: z.enum(['now', 'later', 'none']).optional(),
  /** The day it starts when that is later. */
  at: z.coerce.date().nullable().optional(),
});
export type ShownPlanChange = z.infer<typeof shownPlanChangeSchema>;

/** No quantity: a workspace has one plan, and its price is for the whole workspace. */
const planChoice = {
  planId: z.string().min(1).optional(),
  billingCycle: z.enum(['monthly', 'annual']).optional(),
  priceId: z.string().optional(),
};

/** What a plan change would cost, and when it would happen. */
export const previewPlanChangeInputSchema = z
  .object(planChoice)
  .refine((data) => data.planId || data.priceId, {
    message: 'Either planId or priceId must be provided',
  });

/**
 * After the bank's step, however it ended: what came of it is read from Stripe. After a closed
 * browser or a lost connection the payment goes on waiting. A window closed with its own button ends
 * it, as the bank's no does, and nobody can tell the two apart.
 */
export const finishPlanChangeInputSchema = z.object({
  changeId: z.string().min(1),
  /** The customer pressed "Cancel this change". Nothing else takes a waiting payment back. */
  gaveUp: z.boolean().default(false),
});

/** The customer's choice after a card was refused. The plan still renews from its own card. */
const otherCardChoice = {
  /** A card typed for this one payment. It alone is charged. */
  paymentMethodId: z
    .string()
    .regex(/^pm_[a-zA-Z0-9]+$/, 'Invalid payment method ID format')
    .optional(),
  /** Only the other card is charged: the one typed, or else their own default. */
  otherCardFirst: z.boolean().optional(),
};

/**
 * A subscription change. A plan change names the plan and billing period, and the server
 * resolves the Stripe price itself, as checkout does (#1239). A raw priceId is still accepted,
 * but only when it is one of the configured plan prices.
 */
export const updateSubscriptionInputSchema = z
  .object({
    ...planChoice,
    cancelAtPeriodEnd: z.boolean().optional(),
    /** Needed for a change of plan: see previewPlanChange. */
    expected: shownPlanChangeSchema.optional(),
    ...otherCardChoice,
  })
  .refine((data) => data.planId || data.priceId || data.cancelAtPeriodEnd !== undefined, {
    message: 'Either planId, priceId, or cancelAtPeriodEnd must be provided',
  })
  // One of the two would be left out without a word.
  .refine((data) => !(data.planId || data.priceId) || data.cancelAtPeriodEnd === undefined, {
    message: 'Change the plan or set it to end, not both at once',
  })
  .refine((data) => !(data.planId && data.priceId), {
    message: 'Give either planId or priceId, not both',
  });

/** Why a plan can't change while the subscription's last payment hasn't gone through (#1239). */
export const PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE =
  'Update your payment method before changing plans.';

/** Anyone with a confirmed email may buy a plan; only these people may do anything else to it. */
export const PLAN_MANAGERS_ONLY_MESSAGE =
  "Only the workspace's owner and admins can change or cancel the plan.";

/** Pausing is behind a switch that is off (BILLING_PAUSE_ENABLED). The page offers no pause then. */
export const PAUSE_IS_OFF_MESSAGE = 'This plan cannot be paused. Nothing was changed.';

/** The charge for a plan change failed. Stripe then leaves the subscription as it was. */
export const PLAN_CHANGE_CARD_REFUSED_MESSAGE =
  'The payment for this change did not go through, so your plan has not changed. Check the card in Billing, or use another one, and try again.';

/** The charge for a new month did not go through, so the pause it was to end goes on. */
export const RESUME_CARD_REFUSED_MESSAGE =
  'The payment was refused. Your plan is still paused and nothing was charged.';

/** The other card could not be used, and no payment was tried with it. */
export const PLAN_CHANGE_CARD_UNUSABLE_MESSAGE =
  'This card cannot be used for your plan, so nothing was charged and your plan has not changed. Choose another card.';

/**
 * The bank's step ended without a payment: it said no, or the customer closed its window. Stripe says
 * the same for both, so this never says that the bank refused.
 */
export const PLAN_CHANGE_NOT_APPROVED_MESSAGE =
  'The payment was not confirmed. Nothing was charged and your plan has not changed.';

/** The same for the month that ends a pause. */
export const RESUME_NOT_APPROVED_MESSAGE =
  'The payment was not confirmed. Nothing was charged and your plan is still paused.';

/** The customer took a payment back that waited for their bank, and something else went wrong. */
export const PLAN_CHANGE_CANCELLED_MESSAGE =
  'The change was cancelled, so nothing was charged and your plan has not changed.';

/** The payment was taken back in another tab, or the bank was not answered in time. */
export const PLAN_CHANGE_ENDED_MESSAGE =
  'This payment was cancelled or ran out of time, so nothing was charged and your plan has not changed.';

/** The payment went through, and the plan is another one than it was for. A person looks at that. */
export const PAID_FOR_OTHER_PLAN_MESSAGE =
  'Your payment went through, but your plan is not the one you chose. We are checking your change, so do not pay again. Write to crm@leangency.com if you have a question.';

/** Another change, or another person, while a payment waits for the bank of whoever started it. */
export const PLAN_CHANGE_AT_BANK_MESSAGE =
  'A payment for a plan change is waiting for the bank, so nothing else was changed or charged. End that payment in Billing first.';

/** The cards of the last change are not as they were yet: it is tried again before anything new. */
export const PLAN_CHANGE_NOT_CLOSED_MESSAGE =
  'Your last plan change is still being finished, so nothing was changed or charged now. This can take a day. Write to crm@leangency.com if it takes longer, or if you need your next change sooner.';

/** The same for somebody who buys a plan after it: the change may have been a colleague's. */
export const EARLIER_CHANGE_NOT_CLOSED_MESSAGE =
  "The last change to this workspace's plan is still being finished, so nothing was charged. This can take a day. Write to crm@leangency.com if it takes longer.";

/** Nobody knows yet whether Stripe has saved the card, or put it on the plan. No payment was tried. */
export const CARD_UNCLEAR_MESSAGE =
  'We did not hear back about your card, so nothing was charged. Try again in a few minutes.';

/** Another card was to go first, and no card was refused for this change. */
export const OTHER_CARD_TOO_EARLY_MESSAGE =
  'The card on your plan is charged first, so nothing was charged now. You can pay with another card if that one is refused.';

/** A card could not be saved. It never says why: that is nobody's business but its owner's. */
export const CARD_NOT_SAVED_MESSAGE =
  'This card cannot be saved. Check its details or use another card.';

/** Somebody asked to remove a card that is not in their list. */
export const NO_SUCH_CARD_MESSAGE =
  'This card is not one of your saved cards, so nothing was removed. Load the page again.';

/** A plan that someone set up in Stripe in a way that is not sold here. */
export const PLAN_BY_HAND_MESSAGE =
  'Your plan was set up for you by hand, so it cannot be changed here. Write to crm@leangency.com and we will change it for you. You can still cancel it here.';

/** What was planned for the end of the period is gone: a change failed, or the plan was cancelled. */
export const PLANNED_CHANGE_REMOVED_MESSAGE =
  'The change you had planned for the end of the period was removed.';

/** Added when a change failed and the one planned before it could not be put back. */
export const PLANNED_CHANGE_LOST_MESSAGE = `${PLANNED_CHANGE_REMOVED_MESSAGE} Plan it again if you still want it.`;

/** Added when a change failed and the card used for it could not be taken off the plan yet. */
export const PLAN_CARD_NOT_BACK_MESSAGE =
  "The card you just used is still on your plan. We keep trying to put the plan's own card back.";

/** Another smaller plan was planned at the same moment. */
export const PLAN_ALREADY_PLANNED_MESSAGE =
  'A change is already planned for the end of the period, so this one was not added. Check your plan, then choose again.';

/** Another tab or person is planning a smaller plan or taking one back right now: no payment is open. */
export const PLAN_BEING_CHANGED_MESSAGE =
  'Another change to your plan is being made. Try again in a moment.';

/** Something else is under way for the customer who pays: in another workspace of theirs, or with a card. */
export const PAYER_IS_BUSY_MESSAGE =
  'Something else is being changed for the person who pays, or for their cards, so nothing was changed or charged now. Try again in a few minutes.';

/** What was planned could not be removed, so nothing new was started. */
export const PLANNED_CHANGE_STAYS_MESSAGE =
  'The change you had planned could not be removed, so nothing was changed or charged. Try again in a moment.';

/** Stripe would charge something else than the page shows. */
export const PRICE_CHANGED_MESSAGE =
  'The price is not the one this page shows, so nothing was charged. Load the page again to see the new price.';

/** Stripe did not say what a change costs. */
export const PRICE_UNREADABLE_MESSAGE =
  'We could not read the price, so no amount is shown and nothing can be charged. Try again in a moment.';

/** Someone else, or another tab, changed the plan after this page was opened. */
export const PLAN_CHANGED_MEANWHILE_MESSAGE =
  'Your plan was changed a moment ago, so this change was not made. Check your plan, then choose again.';

/** A plan that was cancelled for the end of the period. */
export const ENDING_BLOCKS_PLAN_CHANGE_MESSAGE =
  'Your subscription is set to end. Reactivate it before changing plans.';

/** Subscription statuses whose payment needs fixing before the plan can change. */
export const PAYMENT_ISSUE_SUBSCRIPTION_STATUSES = ['past_due', 'unpaid', 'incomplete'] as const;

/**
 * A subscription Stripe paused (a trial that ended with no payment method). A new payment method
 * doesn't resume it, so the answer is to contact us, not the payment-method page.
 */
export const PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE =
  'Your subscription is paused. Contact us to resume it before changing plans.';

export type UpdateSubscriptionInput = z.infer<typeof updateSubscriptionInputSchema>;

/**
 * Cancel subscription
 */
export const cancelSubscriptionInputSchema = z.object({
  atPeriodEnd: z.boolean().default(true),
  reason: z.string().max(500).optional(),
});

export type CancelSubscriptionInput = z.infer<typeof cancelSubscriptionInputSchema>;

/**
 * Pause subscription
 */
export const PAUSE_DURATIONS = [1, 2, 3] as const;
export type PauseDuration = (typeof PAUSE_DURATIONS)[number];

export const pauseSubscriptionInputSchema = z.object({
  durationMonths: z.union([z.literal(1), z.literal(2), z.literal(3)]),
  /** The day of the first bill after the pause, as the page showed it. */
  until: z.coerce.date(),
});

export type PauseSubscriptionInput = z.infer<typeof pauseSubscriptionInputSchema>;

/**
 * Ending a pause while it runs: the amount for the new month, as the page showed it. Null when it had
 * none: then nothing is charged, and it gets one.
 */
export const resumePlanInputSchema = z.object({
  expected: z
    .object({ amount: z.number().int().min(0), currency: z.string().length(3) })
    .nullable(),
  ...otherCardChoice,
});

/**
 * Get upcoming invoice preview (proration)
 */
export const getUpcomingInvoiceInputSchema = z.object({
  priceId: z.string().optional(),
});

export type GetUpcomingInvoiceInput = z.infer<typeof getUpcomingInvoiceInputSchema>;

// ============================================
// Response Schemas
// ============================================

/**
 * Paginated invoices response
 */
export const invoiceListResponseSchema = z.object({
  invoices: z.array(invoiceSchema),
  total: z.number().int().min(0),
  page: z.number().int().min(1),
  limit: z.number().int().min(1),
  hasMore: z.boolean(),
});

export type InvoiceListResponse = z.infer<typeof invoiceListResponseSchema>;

/**
 * Proration preview response
 */
export const prorationPreviewSchema = z.object({
  amountDue: z.number(),
  currency: z.string().length(3),
  prorationDate: z.coerce.date(),
  invoiceItems: z.array(
    z.object({
      description: z.string(),
      amount: z.number(),
    })
  ),
});

export type ProrationPreview = z.infer<typeof prorationPreviewSchema>;

/**
 * Usage metrics
 */
export const usageMetricsSchema = z.object({
  apiCalls: z.object({
    current: z.number().int().min(0),
    limit: z.number().int().min(0),
  }),
  storage: z.object({
    current: z.number().min(0),
    limit: z.number().min(0),
    unit: z.enum(['GB', 'MB']).default('GB'),
  }),
  activeUsers: z.object({
    current: z.number().int().min(0),
    limit: z.number().int().min(0),
  }),
});

export type UsageMetrics = z.infer<typeof usageMetricsSchema>;

// ============================================
// Billing Information Schemas (PG-025)
// ============================================

/**
 * Billing address (follows Stripe structure)
 */
export const billingAddressSchema = z.object({
  line1: z.string(),
  line2: z.string().nullable().optional(),
  city: z.string(),
  state: z.string(),
  postalCode: z.string(),
  country: z.string(),
});
export type BillingAddress = z.infer<typeof billingAddressSchema>;

/**
 * Billing information response
 */
export const billingInformationSchema = z.object({
  organization: z.string().nullable(),
  email: z.email(),
  address: billingAddressSchema.nullable(),
  taxId: z.string().nullable().optional(),
  invoiceContact: z.string().nullable().optional(),
});
export type BillingInformation = z.infer<typeof billingInformationSchema>;

/**
 * Update billing information input
 */
export const updateBillingInformationInputSchema = z.object({
  organization: z.string().nullable().optional(),
  email: z.email().optional(),
  address: billingAddressSchema.optional(),
  taxId: z.string().nullable().optional(),
  invoiceContact: z.string().email().nullable().optional(),
});
export type UpdateBillingInformationInput = z.infer<typeof updateBillingInformationInputSchema>;

// ============================================
// Plan Configuration Schema
// ============================================

export const planFeatureSchema = z.object({
  name: z.string(),
  included: z.boolean(),
  limit: z.number().optional(),
});

export const planSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  priceMonthly: z.number().int().min(0),
  priceAnnual: z.number().int().min(0),
  currency: z.string().length(3).default('GBP'),
  features: z.array(planFeatureSchema),
  popular: z.boolean().default(false),
  maxUsers: z.number().int().min(1).nullable(),
});

export type Plan = z.infer<typeof planSchema>;
export type PlanFeature = z.infer<typeof planFeatureSchema>;

// ============================================
// Checkout Schemas (PG-026)
// ============================================

export const BILLING_CYCLES = ['monthly', 'annual'] as const;
export const billingCycleSchema = z.enum(BILLING_CYCLES);
export type BillingCycle = z.infer<typeof billingCycleSchema>;

/**
 * Create checkout subscription input
 * Used when user submits checkout form with card details
 */
/**
 * A customer-facing promotion code typed at checkout (#1220). Stripe codes are letters,
 * digits, hyphens and underscores; anything else can't be one, so it is refused before
 * any lookup. Empty or blank means "no code".
 */
export const promotionCodeSchema = z
  .string()
  .trim()
  .max(64, 'Promotion code is too long')
  .regex(/^[A-Za-z0-9_-]*$/, 'Promotion codes use only letters, numbers, hyphens and underscores')
  .transform((code) => (code === '' ? undefined : code));

/** What checkout says when a promotion code doesn't exist, has expired or is used up. */
export const INVALID_PROMOTION_CODE_MESSAGE = "That promotion code isn't valid.";

/** Shown when the card was refused at checkout: nothing was paid and no plan was started. */
export const CARD_NOT_CHARGED_MESSAGE =
  'Your card was not charged. Check its details or try another card.';

/** Shown when the workspace cannot start a second plan (#1697). */
export const ALREADY_SUBSCRIBED_MESSAGE =
  "This workspace already has a plan, so nothing was charged now. The workspace's owner and admins can change it in Billing.";
/** Another payment is open, perhaps this customer's own and paid: it says nothing about the card. */
export const CHECKOUT_RUNNING_MESSAGE =
  'A payment for this workspace is still being confirmed. Do not pay again. Check Billing in a few minutes.';
/** Stripe has a paid subscription for this customer that our records cannot place. */
export const UNKNOWN_SUBSCRIPTION_MESSAGE =
  'We found a subscription we cannot match to a workspace. Your card was not charged. Write to crm@leangency.com and we will sort it out.';
export const PLAN_NOT_SOLD_MESSAGE =
  'This plan cannot be bought right now. Your card was not charged.';

/** Stripe did not say whether the payment went through, so paying again could charge twice. */
export const PAYMENT_UNCONFIRMED_MESSAGE =
  'We could not confirm your payment. Do not pay again yet: check Billing in a few minutes.';

/** Stripe itself failed on the payment and may still finish it, so it stays blocked for a day. */
export const PAYMENT_HELD_MESSAGE =
  'We could not confirm your payment and are checking it. Do not pay again: this can take up to a day. Write to crm@leangency.com if you need your plan sooner.';

/** A purchase whose first bill would hold more than the plan: something a person has set up. */
export const PURCHASE_BY_HAND_MESSAGE =
  'There is an amount on your account that still has to be settled, so nothing was charged. Write to crm@leangency.com and we will set up your plan with you.';

/** The messages checkout shows as they are: each says what happened and what to do. */
export const CHECKOUT_REFUSALS: readonly string[] = [
  INVALID_PROMOTION_CODE_MESSAGE,
  CARD_NOT_CHARGED_MESSAGE,
  ALREADY_SUBSCRIBED_MESSAGE,
  CHECKOUT_RUNNING_MESSAGE,
  UNKNOWN_SUBSCRIPTION_MESSAGE,
  PLAN_NOT_SOLD_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PAYMENT_HELD_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  EARLIER_CHANGE_NOT_CLOSED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  PURCHASE_BY_HAND_MESSAGE,
];

export const createCheckoutInputSchema = z.object({
  planId: z.string().min(1, 'Plan ID is required'),
  billingCycle: billingCycleSchema,
  paymentMethodId: z.string().min(1, 'Payment method ID is required'),
  promotionCode: promotionCodeSchema.optional(),
  /** A page from before the price had to be sent has none: it is refused, and says to load again. */
  expected: shownPriceSchema.optional(),
});

export type CreateCheckoutInput = z.infer<typeof createCheckoutInputSchema>;

/**
 * Checkout response with subscription details
 * Includes clientSecret for 3D Secure handling
 */
export const checkoutResponseSchema = z.object({
  subscriptionId: z.string(),
  status: subscriptionStatusSchema,
  clientSecret: z.string().nullable().optional(),
  currentPeriodEnd: z.coerce.date(),
});

export type CheckoutResponse = z.infer<typeof checkoutResponseSchema>;

/**
 * Payment error codes for checkout form
 */
export const PAYMENT_ERROR_CODES = [
  'CARD_DECLINED',
  'EXPIRED_CARD',
  'INSUFFICIENT_FUNDS',
  'PROCESSING_ERROR',
  'VALIDATION_ERROR',
  'INVALID_CVC',
  'INVALID_EXPIRY',
  'INVALID_NUMBER',
  'RATE_LIMIT',
  'AUTHENTICATION_REQUIRED',
  'THREE_D_SECURE_FAILED',
] as const;

export const paymentErrorCodeSchema = z.enum(PAYMENT_ERROR_CODES);
export type PaymentErrorCode = z.infer<typeof paymentErrorCodeSchema>;

/**
 * Card brand detection for UI display
 */
export const CARD_BRANDS = [
  'visa',
  'mastercard',
  'amex',
  'discover',
  'diners',
  'jcb',
  'unionpay',
  'unknown',
] as const;

export const cardBrandSchema = z.enum(CARD_BRANDS);
export type CardBrand = z.infer<typeof cardBrandSchema>;
