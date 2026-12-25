/**
 * Stripe Subscription Operations
 */

import { randomUUID } from 'node:crypto';
import { Result, DomainError } from '@intelliflow/domain';
import type {
  StripeConfig,
  StripeSubscription,
  StripeCreateSubscriptionParams,
  StripeUpdateSubscriptionParams,
} from '../types';
import { StripeConnectionError } from '../errors';
import { makeRequest } from '../http-client';
import { mapToSubscription } from '../mappers';

/** The exact form of a new subscription. Kept by checkout, so that it can be sent again unchanged. */
export function subscriptionForm(params: StripeCreateSubscriptionParams): string {
  const body = new URLSearchParams();
  body.append('customer', params.customerId);
  body.append('items[0][price]', params.priceId);
  // Without it Stripe returns the invoice's id only, and a bank approval is never asked for (#1237).
  body.append('expand[0]', 'latest_invoice.payment_intent');

  if (params.quantity) body.append('items[0][quantity]', params.quantity.toString());
  if (params.trialPeriodDays) body.append('trial_period_days', params.trialPeriodDays.toString());
  if (params.cancelAtPeriodEnd) body.append('cancel_at_period_end', 'true');
  if (params.promotionCodeId) body.append('discounts[0][promotion_code]', params.promotionCodeId);
  if (params.defaultPaymentMethodId) {
    body.append('default_payment_method', params.defaultPaymentMethodId);
  }
  for (const [key, value] of Object.entries(params.metadata ?? {})) {
    body.append(`metadata[${key}]`, value);
  }
  return body.toString();
}

/** Asks for a subscription, which charges the card. Stripe does it once per key. */
export async function sendSubscription(
  config: StripeConfig,
  form: string,
  idempotencyKey: string
): Promise<Result<StripeSubscription, DomainError>> {
  try {
    const body = new URLSearchParams(form);
    const response = await makeRequest(config, 'POST', '/subscriptions', body, idempotencyKey);
    if (response.isFailure) return Result.fail(response.error);

    return Result.ok(mapToSubscription(response.value));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

export function createSubscription(
  config: StripeConfig,
  params: StripeCreateSubscriptionParams
): Promise<Result<StripeSubscription, DomainError>> {
  return sendSubscription(config, subscriptionForm(params), randomUUID());
}

export async function updateSubscription(
  config: StripeConfig,
  subscriptionId: string,
  params: StripeUpdateSubscriptionParams
): Promise<Result<StripeSubscription, DomainError>> {
  try {
    const body = new URLSearchParams();

    // Naming the existing item makes Stripe change it; without the id, items[0] is a NEW item
    // and the customer would pay for both plans (#1239).
    if ((params.priceId || params.quantity) && params.itemId) {
      body.append('items[0][id]', params.itemId);
    }
    if (params.priceId) body.append('items[0][price]', params.priceId);
    if (params.quantity) body.append('items[0][quantity]', params.quantity.toString());
    // A change that costs money now happens only when it is paid: otherwise Stripe makes the change
    // and leaves its invoice open. With this it answers 402 and leaves the subscription as it was.
    if (params.priceId || params.quantity) {
      body.append('payment_behavior', 'error_if_incomplete');
    }
    if (params.cancelAtPeriodEnd !== undefined) {
      body.append('cancel_at_period_end', params.cancelAtPeriodEnd.toString());
    }

    if (params.defaultPaymentMethodId !== undefined) {
      body.append('default_payment_method', params.defaultPaymentMethodId ?? '');
    }

    if (params.metadata) {
      Object.entries(params.metadata).forEach(([key, value]) => {
        body.append(`metadata[${key}]`, value);
      });
    }

    const response = await makeRequest(config, 'POST', `/subscriptions/${subscriptionId}`, body);
    if (response.isFailure) return Result.fail(response.error);

    return Result.ok(mapToSubscription(response.value));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

export async function cancelSubscription(
  config: StripeConfig,
  subscriptionId: string,
  atPeriodEnd: boolean = false
): Promise<Result<StripeSubscription, DomainError>> {
  try {
    if (atPeriodEnd) {
      const body = new URLSearchParams();
      body.append('cancel_at_period_end', 'true');

      const response = await makeRequest(config, 'POST', `/subscriptions/${subscriptionId}`, body);
      if (response.isFailure) return Result.fail(response.error);

      return Result.ok(mapToSubscription(response.value));
    } else {
      const response = await makeRequest(config, 'DELETE', `/subscriptions/${subscriptionId}`);
      if (response.isFailure) return Result.fail(response.error);

      return Result.ok(mapToSubscription(response.value));
    }
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

export interface PauseOptions {
  /** Names on the subscription. An empty value takes one off. */
  metadata?: Partial<Record<string, string>>;
  idempotencyKey?: string;
}

async function changePause(
  config: StripeConfig,
  subscriptionId: string,
  body: URLSearchParams,
  { metadata = {}, idempotencyKey }: PauseOptions
): Promise<Result<StripeSubscription, DomainError>> {
  try {
    for (const [name, value = ''] of Object.entries(metadata)) {
      body.append(`metadata[${name}]`, value);
    }
    const path = `/subscriptions/${subscriptionId}`;
    const response = await makeRequest(config, 'POST', path, body, idempotencyKey);
    if (response.isFailure) return Result.fail(response.error);
    return Result.ok(mapToSubscription(response.value));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

/** Every bill Stripe makes until then is void: no card is charged, and nothing is owed later. */
export function pauseSubscription(
  config: StripeConfig,
  subscriptionId: string,
  resumesAt: Date,
  options: PauseOptions = {}
): Promise<Result<StripeSubscription, DomainError>> {
  const body = new URLSearchParams({
    'pause_collection[behavior]': 'void',
    'pause_collection[resumes_at]': Math.floor(resumesAt.getTime() / 1000).toString(),
  });
  return changePause(config, subscriptionId, body, options);
}

/** Bills are taken again. With `cancelAtPeriodEnd` the subscription ends before the next one. */
export function endPause(
  config: StripeConfig,
  subscriptionId: string,
  { cancelAtPeriodEnd, ...options }: PauseOptions & { cancelAtPeriodEnd?: true } = {}
): Promise<Result<StripeSubscription, DomainError>> {
  const body = new URLSearchParams({ pause_collection: '' });
  if (cancelAtPeriodEnd) body.append('cancel_at_period_end', 'true');
  return changePause(config, subscriptionId, body, options);
}

export async function getSubscription(
  config: StripeConfig,
  subscriptionId: string
): Promise<Result<StripeSubscription | null, DomainError>> {
  try {
    // With the first payment, or one that waits for the bank looks like a refused card.
    const params = new URLSearchParams({ 'expand[]': 'latest_invoice.payment_intent' });
    params.append('expand[]', 'schedule');
    const response = await makeRequest(config, 'GET', `/subscriptions/${subscriptionId}?${params}`);

    if (response.isFailure) {
      if (response.error.code === 'STRIPE_INVALID_REQUEST') {
        return Result.ok(null);
      }
      return Result.fail(response.error);
    }

    return Result.ok(mapToSubscription(response.value));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

/** More pages than any real customer has: past it the list is refused, never cut short. */
const MAX_PAGES = 20;

export async function listSubscriptions(
  config: StripeConfig,
  customerId: string,
  options: { withPayment?: boolean; ended?: boolean } = {}
): Promise<Result<StripeSubscription[], DomainError>> {
  try {
    const found: StripeSubscription[] = [];
    let after = '';
    for (let page = 0; page < MAX_PAGES; page++) {
      const params = new URLSearchParams({ customer: customerId, limit: '100' });
      // Only checkout needs the first payment's state.
      if (options.withPayment) params.append('expand[]', 'data.latest_invoice.payment_intent');
      params.append('expand[]', 'data.schedule');
      if (options.ended) params.append('status', 'all');
      if (after) params.append('starting_after', after);
      const response = await makeRequest(config, 'GET', `/subscriptions?${params}`);
      if (response.isFailure) return Result.fail(response.error);

      const { data = [], has_more: more } = response.value as {
        data?: Record<string, unknown>[];
        has_more?: boolean;
      };
      found.push(...data.map((item) => mapToSubscription(item)));
      if (!more || data.length === 0) return Result.ok(found);
      after = found.at(-1)!.id;
    }
    return Result.fail(new StripeConnectionError('Too many subscriptions to read'));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}
