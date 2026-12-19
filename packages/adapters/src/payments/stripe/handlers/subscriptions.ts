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

export async function createSubscription(
  config: StripeConfig,
  params: StripeCreateSubscriptionParams
): Promise<Result<StripeSubscription, DomainError>> {
  try {
    const body = new URLSearchParams();
    body.append('customer', params.customerId);
    body.append('items[0][price]', params.priceId);
    // Without it Stripe returns the invoice's id only, and a bank approval is never asked for (#1237).
    body.append('expand[0]', 'latest_invoice.payment_intent');

    if (params.quantity) body.append('items[0][quantity]', params.quantity.toString());
    if (params.trialPeriodDays) body.append('trial_period_days', params.trialPeriodDays.toString());
    if (params.cancelAtPeriodEnd) body.append('cancel_at_period_end', 'true');
    if (params.promotionCodeId) body.append('discounts[0][promotion_code]', params.promotionCodeId);

    if (params.metadata) {
      Object.entries(params.metadata).forEach(([key, value]) => {
        body.append(`metadata[${key}]`, value);
      });
    }

    // This charges the card. When the answer is lost it is asked again with the same key, so that the
    // customer hears what happened and is never charged twice.
    const key = randomUUID();
    const send = () =>
      makeRequest(config, 'POST', '/subscriptions', body, key).catch((error: unknown) =>
        Result.fail<Record<string, unknown>, DomainError>(
          new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
        )
      );
    let response = await send();
    if (response.isFailure && response.error.code === 'STRIPE_CONNECTION_ERROR') {
      response = await send();
    }
    if (response.isFailure) return Result.fail(response.error);

    return Result.ok(mapToSubscription(response.value));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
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
    if (params.cancelAtPeriodEnd !== undefined) {
      body.append('cancel_at_period_end', params.cancelAtPeriodEnd.toString());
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

export async function pauseSubscription(
  config: StripeConfig,
  subscriptionId: string,
  resumesAt: Date
): Promise<Result<StripeSubscription, DomainError>> {
  try {
    const body = new URLSearchParams();
    body.append('pause_collection[behavior]', 'void');
    body.append('pause_collection[resumes_at]', Math.floor(resumesAt.getTime() / 1000).toString());

    const response = await makeRequest(config, 'POST', `/subscriptions/${subscriptionId}`, body);
    if (response.isFailure) return Result.fail(response.error);

    return Result.ok(mapToSubscription(response.value));
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}

export async function getSubscription(
  config: StripeConfig,
  subscriptionId: string
): Promise<Result<StripeSubscription | null, DomainError>> {
  try {
    const response = await makeRequest(config, 'GET', `/subscriptions/${subscriptionId}`);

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

export async function listSubscriptions(
  config: StripeConfig,
  customerId: string,
  options: { withApproval?: boolean } = {}
): Promise<Result<StripeSubscription[], DomainError>> {
  try {
    const params = new URLSearchParams({ customer: customerId, limit: '100' });
    // Only checkout needs the first payment's state, to continue one the bank has not approved.
    if (options.withApproval) params.append('expand[]', 'data.latest_invoice.payment_intent');
    const response = await makeRequest(config, 'GET', `/subscriptions?${params}`);
    if (response.isFailure) return Result.fail(response.error);

    const responseData = response.value as { data?: Record<string, unknown>[] };
    const subscriptions = (responseData.data ?? []).map((sub: Record<string, unknown>) =>
      mapToSubscription(sub)
    );
    return Result.ok(subscriptions);
  } catch (error) {
    return Result.fail(
      new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error')
    );
  }
}
