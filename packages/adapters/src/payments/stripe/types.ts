/**
 * Stripe Payment Adapter Types
 */

export interface StripeConfig {
  secretKey: string;
  webhookSecret?: string;
  apiVersion?: string;
  /** Asked before every request, and told what became of it. Without one, requests go straight out. */
  guard?: StripeGuard;
}

/** One request. Sent again with the same key, it is the same one: Stripe does it once. */
export interface StripeRequest {
  id: string;
  /** It may change something at Stripe. Decided by what is asked for: a preview is sent by POST. */
  isWrite: boolean;
  method: string;
  endpoint: string;
}

/** `unknown`: nobody can say whether Stripe did it, or will do it yet. */
export type StripeOutcome = 'done' | 'refused' | 'unknown';

/** Lets the caller decide, right before each request, whether it may still go out. */
export interface StripeGuard {
  mayAsk(request: StripeRequest): Promise<boolean>;
  answered(request: StripeRequest, outcome: StripeOutcome): void;
}

export interface StripeCustomer {
  id: string;
  email?: string;
  name?: string;
  phone?: string;
  description?: string;
  metadata?: Record<string, string>;
  defaultPaymentMethodId?: string;
  balance: number;
  currency: string;
  created: Date;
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
  bankAccount?: {
    bankName: string;
    last4: string;
    routingNumber?: string;
    accountHolderType: 'individual' | 'company';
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

export interface StripePaymentIntent {
  id: string;
  amount: number;
  currency: string;
  status:
    | 'requires_payment_method'
    | 'requires_confirmation'
    | 'requires_action'
    | 'processing'
    | 'requires_capture'
    | 'canceled'
    | 'succeeded';
  customerId?: string;
  paymentMethodId?: string;
  clientSecret: string;
  description?: string;
  metadata?: Record<string, string>;
  receiptEmail?: string;
  capturedAmount?: number;
  created: Date;
}

export interface StripeRefund {
  id: string;
  paymentIntentId: string;
  amount: number;
  currency: string;
  status: 'pending' | 'succeeded' | 'failed' | 'canceled';
  reason?: 'duplicate' | 'fraudulent' | 'requested_by_customer';
  receiptNumber?: string;
  created: Date;
}

/** The plan and seats a subscription changes to by itself, and when. */
export interface PlannedChange {
  priceId: string;
  quantity: number;
  at: Date;
}

export interface LatestInvoice {
  id: string;
  status: string;
  paymentStatus?: string;
  givenBack?: number;
  /** Before credit, in minor units: what the card pays can be less. */
  total?: number;
  /** Why Stripe made it, such as `subscription_create` for the first one. */
  billingReason?: string;
  /** What we did about giving it back, as written on the bill. */
  note?: string;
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
  priceId: string;
  /** What is written on the price in Stripe: a price made by hand says there which plan it is. */
  priceMetadata?: Record<string, string>;
  /** The id of the subscription's plan item: a price change must name it, or Stripe adds an item. */
  itemId?: string;
  /** The card this plan is charged to. Without one, the customer's default card pays. */
  defaultPaymentMethodId?: string;
  /** How often the plan is billed; undefined for a period no plan of ours has. */
  billingCycle?: 'monthly' | 'annual';
  /** The day its billing periods are counted from. */
  billingCycleAnchor?: Date;
  /** Its bills are skipped: until then, or until someone ends the pause. */
  pauseCollection?: { resumesAt?: Date };
  /** A change waits for its payment: until it is paid, the plan is the old one. */
  hasPendingUpdate?: boolean;
  /** What changes the plan later, when something does. */
  scheduleId?: string;
  plannedChange?: PlannedChange;
  /** What it has that no plan bought here has, when it was set up by hand. */
  handMade?: string[];
  quantity: number;
  currency: string;
  currentPeriodStart: Date;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
  canceledAt?: Date;
  trialStart?: Date;
  trialEnd?: Date;
  metadata?: Record<string, string>;
  /** Set only while the first payment waits for the customer's bank: the browser confirms it. */
  latestInvoicePaymentIntentClientSecret?: string;
  /** The newest bill and its payment, when Stripe was asked for them. */
  latestInvoice?: LatestInvoice;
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
  /** Why Stripe made it, such as `subscription_cycle` for a renewal. */
  billingReason?: string;
  /** What of it was given back, in minor units. */
  amountRefunded?: number;
  /** A renewal that a pause skipped: nobody was asked to pay it. */
  isSkipped?: boolean;
  amountDue: number;
  amountPaid: number;
  amountRemaining: number;
  /** Before credit, in minor units. */
  total?: number;
  currency: string;
  dueDate?: Date;
  paidAt?: Date;
  hostedInvoiceUrl?: string;
  invoicePdf?: string;
  created: Date;
  number?: string;
  description?: string;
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

export interface StripeWebhookEvent {
  id: string;
  type: string;
  data: {
    object: Record<string, unknown>;
    previousAttributes?: Record<string, unknown>;
  };
  created: Date;
  livemode: boolean;
}

export interface CreatePaymentIntentParams {
  amount: number;
  currency: string;
  customerId?: string;
  paymentMethodId?: string;
  description?: string;
  metadata?: Record<string, string>;
  receiptEmail?: string;
  captureMethod?: 'automatic' | 'manual';
  confirmationMethod?: 'automatic' | 'manual';
}

export interface StripeCreateSubscriptionParams {
  customerId: string;
  priceId: string;
  quantity?: number;
  trialPeriodDays?: number;
  metadata?: Record<string, string>;
  cancelAtPeriodEnd?: boolean;
  /** A promotion code's id (promo_…), from findActivePromotionCode; applied as a discount. */
  promotionCodeId?: string;
  /** The card this subscription charges, whatever the customer's default is. Null: that default. */
  defaultPaymentMethodId?: string | null;
}

/** A subscription change: the plan item to change, by id, and what to change on it. */
export type StripeUpdateSubscriptionParams = Partial<StripeCreateSubscriptionParams> & {
  itemId?: string;
};

export interface CreateCustomerParams {
  email?: string;
  name?: string;
  metadata?: Record<string, string>;
}

export interface UpdateCustomerParams {
  email?: string;
  name?: string;
  metadata?: Record<string, string>;
  defaultPaymentMethodId?: string;
}
