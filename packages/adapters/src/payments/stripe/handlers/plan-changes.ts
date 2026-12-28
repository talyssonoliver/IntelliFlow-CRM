/**
 * Changing the plan of a subscription: what it costs, charging it now, and planning it for the end
 * of the paid period (#1697).
 */

import { Result, DomainError } from '@intelliflow/domain';
import type { StripeConfig, StripeSubscription } from '../types';
import { StripeCardError, StripeConnectionError, StripeInvalidRequestError } from '../errors';
import { makeRequest } from '../http-client';
import { billingCycleOf, mapToSubscription } from '../mappers';

export interface StripePrice {
  id: string;
  /** In the currency's smallest unit. Null for a price that is not one amount per seat. */
  unitAmount: number | null;
  currency: string;
  billingCycle?: 'monthly' | 'annual';
}

export interface PlanTarget {
  priceId: string;
  quantity: number;
}

export interface ChargedPlanChange extends PlanTarget {
  itemId: string;
  /** Unix seconds. The amount shown and the amount charged are both counted from this moment. */
  prorationDate: number;
}

/** Every handler here reports what it could not reach Stripe for as an answer, not as an exception. */
async function reaching<T>(
  work: () => Promise<Result<T, DomainError>>
): Promise<Result<T, DomainError>> {
  try {
    return await work();
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

/** What Stripe charges for a price. */
export function getPrice(
  config: StripeConfig,
  priceId: string
): Promise<Result<StripePrice, DomainError>> {
  return reaching(async () => {
    const response = await makeRequest(config, 'GET', `/prices/${encodeURIComponent(priceId)}`);
    if (response.isFailure) return Result.fail(response.error);
    const { id, unit_amount: amount, currency } = response.value;
    return Result.ok({
      id: typeof id === 'string' ? id : priceId,
      unitAmount: typeof amount === 'number' ? amount : null,
      currency: typeof currency === 'string' ? currency.toUpperCase() : '',
      billingCycle: billingCycleOf(response.value),
    });
  });
}

/** What a change that is made now costs today. Nothing is changed. */
export function previewPlanChange(
  config: StripeConfig,
  subscriptionId: string,
  { itemId, priceId, quantity, prorationDate }: ChargedPlanChange
): Promise<Result<PreviewedInvoice, DomainError>> {
  return reaching(async () => {
    const body = new URLSearchParams({
      subscription: subscriptionId,
      'subscription_details[items][0][id]': itemId,
      'subscription_details[items][0][price]': priceId,
      'subscription_details[items][0][quantity]': String(quantity),
      'subscription_details[proration_behavior]': 'always_invoice',
      'subscription_details[proration_date]': String(prorationDate),
    });
    return previewInvoice(config, body);
  });
}

/** An invoice Stripe has worked out and not made. */
export interface PreviewedInvoice {
  /** After what the customer has left with us. */
  amountDue: number;
  /** After discounts, before that. */
  total: number;
  currency: string;
  /** Someone added something to the customer's next bill by hand. */
  hasOneOff?: true;
}

/** Our own lines are the plan itself, and what a change gives back or adds for part of a period. */
function hasOneOff(lines: unknown): boolean {
  const { data = [] } = (lines ?? {}) as { data?: { type?: string; proration?: boolean }[] };
  return data.some(({ type, proration }) => type === 'invoiceitem' && proration === false);
}

async function previewInvoice(
  config: StripeConfig,
  body: URLSearchParams
): Promise<Result<PreviewedInvoice, DomainError>> {
  const response = await makeRequest(config, 'POST', '/invoices/create_preview', body);
  if (response.isFailure) return Result.fail(response.error);
  const { amount_due: due, total, currency, lines } = response.value;
  if (typeof due !== 'number' || typeof total !== 'number') {
    return Result.fail(new StripeConnectionError('Stripe gave no amount'));
  }
  return Result.ok({
    amountDue: due,
    total,
    currency: typeof currency === 'string' ? currency.toUpperCase() : '',
    ...(hasOneOff(lines) && { hasOneOff: true }),
  });
}

/** What one full period of another plan costs, with the discounts this subscription has. */
export function previewNextPeriod(
  config: StripeConfig,
  subscriptionId: string,
  { itemId, priceId, quantity }: PlanTarget & { itemId: string }
): Promise<Result<PreviewedInvoice, DomainError>> {
  return reaching(() =>
    previewInvoice(
      config,
      new URLSearchParams({
        subscription: subscriptionId,
        'subscription_details[items][0][id]': itemId,
        'subscription_details[items][0][price]': priceId,
        'subscription_details[items][0][quantity]': String(quantity),
        // Nothing for the days until then: the whole period, and only that.
        'subscription_details[proration_behavior]': 'none',
      })
    )
  );
}

/** The next bill of a plan, with what is planned for it. Null when there is none. */
export function previewNextBill(
  config: StripeConfig,
  { id, scheduleId }: { id: string; scheduleId?: string }
): Promise<Result<PreviewedInvoice | null, DomainError>> {
  return reaching(async () => {
    const body = new URLSearchParams(scheduleId ? { schedule: scheduleId } : { subscription: id });
    const preview = await previewInvoice(config, body);
    if (preview.isSuccess) return Result.ok(preview.value);
    const { reason } = preview.error as { reason?: string };
    return reason === 'invoice_upcoming_none' ? Result.ok(null) : Result.fail(preview.error);
  });
}

/**
 * Changes the plan now and charges the difference. Stripe keeps the old plan until that charge has
 * gone through (`pending_if_incomplete`), and takes no other fields in such a request.
 */
export function chargePlanChange(
  config: StripeConfig,
  subscriptionId: string,
  { itemId, priceId, quantity, prorationDate }: ChargedPlanChange,
  idempotencyKey: string
): Promise<Result<StripeSubscription, DomainError>> {
  return reaching(async () => {
    const body = new URLSearchParams({
      'items[0][id]': itemId,
      'items[0][price]': priceId,
      'items[0][quantity]': String(quantity),
      proration_behavior: 'always_invoice',
      proration_date: String(prorationDate),
      payment_behavior: 'pending_if_incomplete',
      'expand[0]': 'latest_invoice.payment_intent',
    });
    const path = `/subscriptions/${subscriptionId}`;
    const response = await makeRequest(config, 'POST', path, body, idempotencyKey);
    if (response.isFailure) return Result.fail(response.error);
    return Result.ok(mapToSubscription(response.value));
  });
}

/** What a new period that starts now costs. Stripe refuses to say it while the bills are paused. */
export function previewNewPeriod(
  config: StripeConfig,
  subscriptionId: string
): Promise<Result<PreviewedInvoice, DomainError>> {
  const body = new URLSearchParams({
    subscription: subscriptionId,
    'subscription_details[billing_cycle_anchor]': 'now',
    'subscription_details[proration_behavior]': 'none',
  });
  return reaching(() => previewInvoice(config, body));
}

/**
 * Starts a full new period today and charges it. The billing day moves with it, once it is paid: until
 * then Stripe keeps the subscription as it was, without the given names on it.
 */
export function startNewPeriod(
  config: StripeConfig,
  subscriptionId: string,
  metadata: Record<string, string>,
  idempotencyKey: string
): Promise<Result<StripeSubscription, DomainError>> {
  return reaching(async () => {
    const body = new URLSearchParams({
      billing_cycle_anchor: 'now',
      proration_behavior: 'none',
      payment_behavior: 'pending_if_incomplete',
      'expand[0]': 'latest_invoice.payment_intent',
    });
    for (const [name, value] of Object.entries(metadata)) body.append(`metadata[${name}]`, value);
    const path = `/subscriptions/${subscriptionId}`;
    const response = await makeRequest(config, 'POST', path, body, idempotencyKey);
    if (response.isFailure) return Result.fail(response.error);
    return Result.ok(mapToSubscription(response.value));
  });
}

/** Pays an open invoice with another card than the plan's own. The card must be the customer's. */
export function payInvoiceWithCard(
  config: StripeConfig,
  invoiceId: string,
  paymentMethodId: string,
  idempotencyKey: string
): Promise<Result<{ id: string }, DomainError>> {
  return reaching(async () => {
    const body = new URLSearchParams({ payment_method: paymentMethodId });
    const path = `/invoices/${invoiceId}/pay`;
    const response = await makeRequest(config, 'POST', path, body, idempotencyKey);
    if (response.isFailure) return Result.fail(response.error);
    return Result.ok({ id: invoiceId });
  });
}

interface Phase {
  start_date: number;
  end_date: number;
  items: { price: string | { id: string }; quantity?: number }[];
  discounts?: {
    discount?: string | null;
    coupon?: string | null;
    promotion_code?: string | null;
  }[];
}
interface Schedule {
  id: string;
  current_phase?: { start_date: number } | null;
  phases: Phase[];
}

/** Stripe forgets what a phase does not repeat, so a customer's discount is named in every phase. */
function appendDiscounts(body: URLSearchParams, phase: number, discounts: Phase['discounts']) {
  for (const [index, given] of (discounts ?? []).entries()) {
    const kind = (['discount', 'promotion_code', 'coupon'] as const).find((key) => given[key]);
    if (kind) body.append(`phases[${phase}][discounts][${index}][${kind}]`, given[kind]!);
  }
}

function scheduleForm(current: Phase, target: PlanTarget, card?: string): URLSearchParams {
  const body = new URLSearchParams({
    end_behavior: 'release',
    proration_behavior: 'none',
    'phases[0][start_date]': String(current.start_date),
    'phases[0][end_date]': String(current.end_date),
  });
  for (const [index, { price, quantity = 1 }] of current.items.entries()) {
    const id = typeof price === 'string' ? price : price.id;
    body.append(`phases[0][items][${index}][price]`, id);
    body.append(`phases[0][items][${index}][quantity]`, String(quantity));
  }
  appendDiscounts(body, 0, current.discounts);
  body.append('phases[1][items][0][price]', target.priceId);
  body.append('phases[1][items][0][quantity]', String(target.quantity));
  body.append('phases[1][iterations]', '1');
  body.append('phases[1][proration_behavior]', 'none');
  appendDiscounts(body, 1, current.discounts);
  if (card) body.append('default_settings[default_payment_method]', card);
  return body;
}

/**
 * Plans a change for the end of the paid period: the customer keeps what they paid for until then,
 * and nothing is charged now. A plan with a schedule gets the new target on the same schedule.
 * With one key, asking again after a lost answer finds the schedule of the first request.
 */
export function schedulePlanChange(
  config: StripeConfig,
  plan: { id: string; scheduleId?: string; defaultPaymentMethodId?: string },
  target: PlanTarget,
  idempotencyKey?: string
): Promise<Result<{ id: string }, DomainError>> {
  const keyFor = (step: string) => idempotencyKey && `${idempotencyKey}-${step}`;
  return reaching(async () => {
    const read = plan.scheduleId
      ? await makeRequest(config, 'GET', `/subscription_schedules/${plan.scheduleId}`)
      : await makeRequest(
          config,
          'POST',
          '/subscription_schedules',
          new URLSearchParams({ from_subscription: plan.id }),
          keyFor('schedule')
        );
    if (read.isFailure) return Result.fail(read.error);
    const schedule = read.value as unknown as Schedule;
    const now = schedule.current_phase?.start_date;
    const current = schedule.phases.find((phase) => phase.start_date === now) ?? schedule.phases[0];
    const written = await makeRequest(
      config,
      'POST',
      `/subscription_schedules/${schedule.id}`,
      scheduleForm(current, target, plan.defaultPaymentMethodId),
      keyFor('phases')
    );
    if (written.isSuccess) return Result.ok({ id: schedule.id });
    // An empty schedule changes nothing, but it stands in the way of a cancellation. Without a clear no
    // it may be written, so it stays: the caller looks at the plan.
    const isRefused =
      written.error instanceof StripeInvalidRequestError ||
      written.error instanceof StripeCardError;
    if (!plan.scheduleId && isRefused) await releaseSchedule(config, schedule.id);
    return Result.fail(written.error);
  });
}

/** Takes a planned change back. The subscription goes on as it is. */
export function releaseSchedule(
  config: StripeConfig,
  scheduleId: string
): Promise<Result<{ id: string }, DomainError>> {
  return reaching(async () => {
    const path = `/subscription_schedules/${scheduleId}/release`;
    const response = await makeRequest(config, 'POST', path);
    if (response.isFailure) return Result.fail(response.error);
    return Result.ok({ id: scheduleId });
  });
}
