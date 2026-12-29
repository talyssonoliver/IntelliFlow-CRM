/**
 * Stripe Data Mappers
 */

import type {
  StripeCustomer,
  StripePaymentMethod,
  StripePaymentIntent,
  StripeRefund,
  StripeSubscription,
  StripeInvoice,
  StripeInvoiceLineItem,
} from './types';

export function mapToCustomer(data: Record<string, unknown>): StripeCustomer {
  return {
    id: (data.id as string | null | undefined) ?? '',
    email: data.email ? (data.email as string) : undefined,
    name: data.name ? (data.name as string) : undefined,
    phone: data.phone ? (data.phone as string) : undefined,
    description: data.description ? (data.description as string) : undefined,
    metadata: data.metadata as Record<string, string> | undefined,
    defaultPaymentMethodId: data.invoice_settings
      ? (((data.invoice_settings as Record<string, unknown>).default_payment_method as
          | string
          | null
          | undefined) ?? '')
      : undefined,
    balance: Number(data.balance ?? 0),
    currency: (data.currency as string | null | undefined) ?? 'GBP',
    created: new Date(Number(data.created ?? 0) * 1000),
  };
}

export function mapToPaymentMethod(data: Record<string, unknown>): StripePaymentMethod {
  const card = data.card as Record<string, unknown> | undefined;
  const bankAccount = data.us_bank_account as Record<string, unknown> | undefined;
  const billingDetails = (data.billing_details as Record<string, unknown>) ?? {};
  const address = (billingDetails.address as Record<string, unknown>) ?? {};

  return {
    id: (data.id as string | null | undefined) ?? '',
    type: ((data.type as string | null | undefined) ?? 'card') as StripePaymentMethod['type'],
    customerId: data.customer ? (data.customer as string) : undefined,
    card: card
      ? {
          brand: (card.brand as string | null | undefined) ?? '',
          last4: (card.last4 as string | null | undefined) ?? '',
          expMonth: Number(card.exp_month ?? 0),
          expYear: Number(card.exp_year ?? 0),
          funding: (card.funding as string | null | undefined) ?? '',
        }
      : undefined,
    bankAccount: bankAccount
      ? {
          bankName: (bankAccount.bank_name as string | null | undefined) ?? '',
          last4: (bankAccount.last4 as string | null | undefined) ?? '',
          routingNumber: bankAccount.routing_number
            ? (bankAccount.routing_number as string)
            : undefined,
          accountHolderType: ((bankAccount.account_holder_type as string | null | undefined) ??
            'individual') as 'individual' | 'company',
        }
      : undefined,
    billingDetails: {
      name: billingDetails.name ? (billingDetails.name as string) : undefined,
      email: billingDetails.email ? (billingDetails.email as string) : undefined,
      phone: billingDetails.phone ? (billingDetails.phone as string) : undefined,
      address: {
        line1: address.line1 ? (address.line1 as string) : undefined,
        line2: address.line2 ? (address.line2 as string) : undefined,
        city: address.city ? (address.city as string) : undefined,
        state: address.state ? (address.state as string) : undefined,
        postalCode: address.postal_code ? (address.postal_code as string) : undefined,
        country: address.country ? (address.country as string) : undefined,
      },
    },
    created: new Date(Number(data.created ?? 0) * 1000),
  };
}

export function mapToPaymentIntent(data: Record<string, unknown>): StripePaymentIntent {
  return {
    id: (data.id as string | null | undefined) ?? '',
    amount: Number(data.amount ?? 0),
    currency: (data.currency as string | null | undefined) ?? 'GBP',
    status: ((data.status as string | null | undefined) ??
      'requires_payment_method') as StripePaymentIntent['status'],
    customerId: data.customer ? (data.customer as string) : undefined,
    paymentMethodId: data.payment_method ? (data.payment_method as string) : undefined,
    clientSecret: (data.client_secret as string | null | undefined) ?? '',
    description: data.description ? (data.description as string) : undefined,
    metadata: data.metadata as Record<string, string> | undefined,
    receiptEmail: data.receipt_email ? (data.receipt_email as string) : undefined,
    capturedAmount: data.amount_received ? Number(data.amount_received) : undefined,
    created: new Date(Number(data.created ?? 0) * 1000),
  };
}

export function mapToRefund(data: Record<string, unknown>): StripeRefund {
  return {
    id: (data.id as string | null | undefined) ?? '',
    paymentIntentId: (data.payment_intent as string | null | undefined) ?? '',
    amount: Number(data.amount ?? 0),
    currency: (data.currency as string | null | undefined) ?? 'GBP',
    status: ((data.status as string | null | undefined) ?? 'pending') as StripeRefund['status'],
    reason: data.reason ? (data.reason as string as StripeRefund['reason']) : undefined,
    receiptNumber: data.receipt_number ? (data.receipt_number as string) : undefined,
    created: new Date(Number(data.created ?? 0) * 1000),
  };
}

/** The first payment's secret while the customer's bank still has to approve it, else undefined. */
function approvalSecret(latestInvoice: unknown): string | undefined {
  if (typeof latestInvoice !== 'object' || latestInvoice === null) return undefined;
  const intent = (latestInvoice as Record<string, unknown>).payment_intent;
  if (typeof intent !== 'object' || intent === null) return undefined;
  const { status, client_secret: secret } = intent as Record<string, unknown>;
  return status === 'requires_action' && typeof secret === 'string' ? secret : undefined;
}

/** What we wrote on a bill about giving it back: see `noteOnBill`. */
export function noteOf(bill: Record<string, unknown>): string | undefined {
  const note = (bill.metadata as { givenBack?: unknown } | null | undefined)?.givenBack;
  return typeof note === 'string' && note ? note : undefined;
}

function latestInvoiceOf(latestInvoice: unknown): StripeSubscription['latestInvoice'] {
  if (typeof latestInvoice !== 'object' || latestInvoice === null) return undefined;
  const bill = latestInvoice as Record<string, unknown>;
  const { id, status, payment_intent: intent } = bill;
  if (typeof id !== 'string' || typeof status !== 'string') return undefined;
  const payment = (intent as { status?: unknown } | null | undefined)?.status;
  const paymentStatus = typeof payment === 'string' ? payment : undefined;
  const givenBack = Number(bill.post_payment_credit_notes_amount ?? 0);
  const note = noteOf(bill);
  const { total, billing_reason: reason } = bill;
  return {
    ...{ id, status, paymentStatus },
    ...(typeof total === 'number' && { total }),
    ...(typeof reason === 'string' && { billingReason: reason }),
    ...(givenBack > 0 && { givenBack }),
    ...(note && { note }),
  };
}

export function billingCycleOf(price: Record<string, unknown> | undefined) {
  const { interval, interval_count: count = 1 } =
    (price?.recurring as { interval?: string; interval_count?: number } | null | undefined) ?? {};
  if (count !== 1) return undefined;
  if (interval === 'month') return 'monthly' as const;
  return interval === 'year' ? ('annual' as const) : undefined;
}

function pauseCollectionOf(pause: unknown): StripeSubscription['pauseCollection'] {
  if (typeof pause !== 'object' || pause === null) return undefined;
  const { resumes_at: until } = pause as { resumes_at?: number | null };
  return until ? { resumesAt: new Date(until * 1000) } : {};
}

interface SchedulePhase {
  start_date?: number;
  items?: { price?: string | { id?: string }; quantity?: number }[];
}

/** The next phase of a schedule that is still running: what the plan becomes, and when. */
function plannedChangeOf(schedule: unknown): StripeSubscription['plannedChange'] {
  if (typeof schedule !== 'object' || schedule === null) return undefined;
  const { current_phase: current, phases = [] } = schedule as {
    current_phase?: { end_date?: number } | null;
    phases?: SchedulePhase[];
  };
  const end = current?.end_date;
  if (!end) return undefined;
  const next = phases.find(({ start_date: start = 0 }) => start >= end);
  const item = next?.items?.[0];
  const priceId = typeof item?.price === 'object' ? item.price.id : item?.price;
  if (!priceId) return undefined;
  return { priceId, quantity: item?.quantity ?? 1, at: new Date(end * 1000) };
}

function scheduleIdOf(schedule: unknown): string | undefined {
  if (typeof schedule === 'string') return schedule;
  return (schedule as { id?: string } | null | undefined)?.id;
}

/** Phases after the one that runs now. A plan of ours has one at most. */
function stepsPlanned(schedule: unknown): number {
  if (typeof schedule !== 'object' || schedule === null) return 0;
  const { current_phase: current, phases = [] } = schedule as {
    current_phase?: { end_date?: number } | null;
    phases?: SchedulePhase[];
  };
  const end = current?.end_date ?? Infinity;
  return phases.filter(({ start_date: start = 0 }) => start >= end).length;
}

const hasSome = (list: unknown): boolean => Array.isArray(list) && list.length > 0;

/**
 * What only a person can have set up at Stripe. Our pages do not show it, and a change made here
 * would leave some of it out.
 */
function handMadeOf(
  data: Record<string, unknown>,
  items: Record<string, unknown>[]
): string[] | undefined {
  const isTaxed = (data.automatic_tax as { enabled?: boolean } | null | undefined)?.enabled;
  const found = {
    'several items': items.length > 1,
    'a quantity above 1': items.some(({ quantity }) => Number(quantity ?? 1) > 1),
    'another currency': typeof data.currency === 'string' && data.currency.toUpperCase() !== 'GBP',
    'bills that are sent': data.collection_method === 'send_invoice',
    tax:
      !!isTaxed || hasSome(data.default_tax_rates) || items.some((one) => hasSome(one.tax_rates)),
    'a discount on an item': items.some((one) => hasSome(one.discounts)),
    'several planned steps': stepsPlanned(data.schedule) > 1,
  };
  const names = Object.entries(found).flatMap(([name, isThere]) => (isThere ? [name] : []));
  return names.length > 0 ? names : undefined;
}

export function mapToSubscription(data: Record<string, unknown>): StripeSubscription {
  const items = data.items as Record<string, unknown> | undefined;
  const itemsData = (items?.data as Array<Record<string, unknown>>) ?? [];
  const firstItem = itemsData[0] ?? {};
  const price = firstItem.price as Record<string, unknown> | undefined;

  return {
    id: (data.id as string | null | undefined) ?? '',
    customerId: (data.customer as string | null | undefined) ?? '',
    status: ((data.status as string | null | undefined) ??
      'incomplete') as StripeSubscription['status'],
    priceId: price ? ((price.id as string | null | undefined) ?? '') : '',
    priceMetadata: price?.metadata as Record<string, string> | undefined,
    itemId: typeof firstItem.id === 'string' ? firstItem.id : undefined,
    defaultPaymentMethodId:
      typeof data.default_payment_method === 'string' ? data.default_payment_method : undefined,
    billingCycle: billingCycleOf(price),
    billingCycleAnchor: data.billing_cycle_anchor
      ? new Date(Number(data.billing_cycle_anchor) * 1000)
      : undefined,
    pauseCollection: pauseCollectionOf(data.pause_collection),
    hasPendingUpdate: data.pending_update ? true : undefined,
    scheduleId: scheduleIdOf(data.schedule),
    plannedChange: plannedChangeOf(data.schedule),
    handMade: handMadeOf(data, itemsData),
    quantity: Number(firstItem.quantity ?? 1),
    currency: (data.currency as string | null | undefined) ?? 'GBP',
    currentPeriodStart: new Date(Number(data.current_period_start ?? 0) * 1000),
    currentPeriodEnd: new Date(Number(data.current_period_end ?? 0) * 1000),
    cancelAtPeriodEnd: Boolean(data.cancel_at_period_end),
    canceledAt: data.canceled_at ? new Date(Number(data.canceled_at) * 1000) : undefined,
    trialStart: data.trial_start ? new Date(Number(data.trial_start) * 1000) : undefined,
    trialEnd: data.trial_end ? new Date(Number(data.trial_end) * 1000) : undefined,
    metadata: data.metadata as Record<string, string> | undefined,
    latestInvoicePaymentIntentClientSecret: approvalSecret(data.latest_invoice),
    latestInvoice: latestInvoiceOf(data.latest_invoice),
  };
}

function extractChargeCard(charge: unknown): Record<string, unknown> | undefined {
  if (typeof charge !== 'object' || charge === null) return undefined;
  const pmDetails = (charge as Record<string, unknown>).payment_method_details as
    | Record<string, unknown>
    | undefined;
  return pmDetails?.card as Record<string, unknown> | undefined;
}

function extractCardDetails(charge: unknown): {
  paymentMethodBrand: string | undefined;
  paymentMethodLast4: string | undefined;
} {
  const card = extractChargeCard(charge);
  if (!card) return { paymentMethodBrand: undefined, paymentMethodLast4: undefined };
  return {
    paymentMethodBrand: card.brand ? (card.brand as string) : undefined,
    paymentMethodLast4: card.last4 ? (card.last4 as string) : undefined,
  };
}

function mapInvoiceLineItems(data: Record<string, unknown>): StripeInvoiceLineItem[] {
  const linesObj = data.lines as Record<string, unknown> | undefined;
  const linesData = (linesObj?.data as Array<Record<string, unknown>>) ?? [];
  return linesData.map((item) => ({
    id: (item.id as string | null | undefined) ?? '',
    description: (item.description as string | null | undefined) ?? '',
    quantity: Number(item.quantity ?? 1),
    unitAmount: Number(item.unit_amount ?? 0),
    amount: Number(item.amount ?? 0),
    currency:
      (item.currency as string | null | undefined) ??
      (data.currency as string | null | undefined) ??
      'GBP',
  }));
}

function mapInvoiceBillingAddress(data: Record<string, unknown>):
  | {
      line1?: string;
      line2?: string;
      city?: string;
      state?: string;
      postalCode?: string;
      country?: string;
    }
  | undefined {
  const customerAddress = data.customer_address as Record<string, unknown> | undefined;
  if (!customerAddress) return undefined;
  return {
    line1: customerAddress.line1 ? (customerAddress.line1 as string) : undefined,
    line2: customerAddress.line2 ? (customerAddress.line2 as string) : undefined,
    city: customerAddress.city ? (customerAddress.city as string) : undefined,
    state: customerAddress.state ? (customerAddress.state as string) : undefined,
    postalCode: customerAddress.postal_code ? (customerAddress.postal_code as string) : undefined,
    country: customerAddress.country ? (customerAddress.country as string) : undefined,
  };
}

/** What was given back of a bill, by a credit note or as a refund of its charge made by hand. */
export function refundedOf(data: Record<string, unknown>): number {
  const charge = data.charge as { amount_refunded?: unknown } | string | null | undefined;
  const byHand = typeof charge === 'object' ? charge?.amount_refunded : 0;
  return Math.max(Number(data.post_payment_credit_notes_amount ?? 0), Number(byHand ?? 0));
}

/**
 * A pause makes a renewal's bill void before any card is asked, and we write it on one that we made
 * void ourselves. Any other void bill was asked for first.
 */
function wasSkipped(data: Record<string, unknown>): boolean {
  if (data.status !== 'void' || data.billing_reason !== 'subscription_cycle') return false;
  const { skipped } = (data.metadata ?? {}) as { skipped?: unknown };
  return skipped === 'pause' || data.attempt_count === 0;
}

export function mapToInvoice(data: Record<string, unknown>): StripeInvoice {
  const lineItems = mapInvoiceLineItems(data);
  const billingAddress = mapInvoiceBillingAddress(data);

  // Extract payment method details from the expanded charge object.
  // Stripe returns `charge` as either a string ID or an expanded object
  // containing `payment_method_details.card.{brand, last4}`.
  const { paymentMethodBrand, paymentMethodLast4 } = extractCardDetails(data.charge);

  return {
    id: (data.id as string | null | undefined) ?? '',
    customerId: (data.customer as string | null | undefined) ?? '',
    subscriptionId: data.subscription ? (data.subscription as string) : undefined,
    status: ((data.status as string | null | undefined) ?? 'draft') as StripeInvoice['status'],
    billingReason: typeof data.billing_reason === 'string' ? data.billing_reason : undefined,
    amountDue: Number(data.amount_due ?? 0),
    amountPaid: Number(data.amount_paid ?? 0),
    amountRefunded: refundedOf(data),
    isSkipped: wasSkipped(data),
    amountRemaining: Number(data.amount_remaining ?? 0),
    total: data.total == null ? undefined : Number(data.total),
    currency: (data.currency as string | null | undefined) ?? 'GBP',
    dueDate: data.due_date ? new Date(Number(data.due_date) * 1000) : undefined,
    paidAt: data.status_transitions
      ? new Date(Number((data.status_transitions as Record<string, unknown>).paid_at ?? 0) * 1000)
      : undefined,
    hostedInvoiceUrl: data.hosted_invoice_url ? (data.hosted_invoice_url as string) : undefined,
    invoicePdf: data.invoice_pdf ? (data.invoice_pdf as string) : undefined,
    created: new Date(Number(data.created ?? 0) * 1000),
    number: data.number ? (data.number as string) : undefined,
    description: data.description ? (data.description as string) : undefined,
    subtotal: data.subtotal == null ? undefined : Number(data.subtotal),
    tax: data.tax == null ? undefined : Number(data.tax),
    discount: data.discount == null ? undefined : Number(data.discount),
    customerEmail: data.customer_email ? (data.customer_email as string) : undefined,
    customerName: data.customer_name ? (data.customer_name as string) : undefined,
    paymentMethodBrand,
    paymentMethodLast4,
    billingAddress,
    lineItems: lineItems.length > 0 ? lineItems : undefined,
  };
}
