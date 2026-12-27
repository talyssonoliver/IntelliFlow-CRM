/**
 * The bills Stripe made for the renewals of a plan, and giving one back (#1697).
 */

import { Result, DomainError } from '@intelliflow/domain';
import type { StripeConfig } from '../types';
import { StripeConnectionError } from '../errors';
import { makeRequest } from '../http-client';

/** Amounts are in minor units. */
export interface RenewalBill {
  id: string;
  status: string;
  total: number;
  /** What a card paid. The rest of a paid bill came from the customer's credit. */
  paidByCard: number;
  /** What was given back already, by a credit note or by hand. */
  givenBack: number;
}

const numberIn = (value: unknown): number => (typeof value === 'number' ? value : 0);

function billOf(data: Record<string, unknown>): RenewalBill {
  const { id, status, charge } = data;
  const refunded = (charge as { amount_refunded?: unknown } | null | undefined)?.amount_refunded;
  return {
    id: typeof id === 'string' ? id : '',
    status: typeof status === 'string' ? status : '',
    total: numberIn(data.total),
    paidByCard: numberIn(data.amount_paid),
    givenBack: Math.max(numberIn(data.post_payment_credit_notes_amount), numberIn(refunded)),
  };
}

const failed = (error: unknown) =>
  new StripeConnectionError(error instanceof Error ? error.message : 'Unknown error');

/** The renewals of a plan that were billed from one moment until just before another. */
export async function listRenewalBills(
  config: StripeConfig,
  subscriptionId: string,
  { from, until }: { from: Date; until: Date }
): Promise<Result<RenewalBill[], DomainError>> {
  const seconds = (date: Date) => String(Math.floor(date.getTime() / 1_000));
  const params = new URLSearchParams({
    subscription: subscriptionId,
    'created[gte]': seconds(from),
    'created[lt]': seconds(until),
    limit: '100',
    'expand[]': 'data.charge',
  });
  try {
    const response = await makeRequest(config, 'GET', `/invoices?${params}`);
    if (response.isFailure) return Result.fail(response.error);
    const { data } = response.value as { data?: unknown };
    if (!Array.isArray(data)) return Result.fail(failed(new Error('No list of invoices came')));
    const bills = data as Record<string, unknown>[];
    return Result.ok(
      bills.filter((bill) => bill.billing_reason === 'subscription_cycle').map(billOf)
    );
  } catch (error) {
    return Result.fail(failed(error));
  }
}

/** Gives a paid bill back in full: to the card what it paid, and the rest to the customer's credit. */
export async function giveBillBack(
  config: StripeConfig,
  { id, total, paidByCard }: Pick<RenewalBill, 'id' | 'total' | 'paidByCard'>,
  idempotencyKey: string
): Promise<Result<{ id: string }, DomainError>> {
  const refund = Math.min(paidByCard, total);
  const body = new URLSearchParams({ invoice: id, amount: String(total), email_type: 'none' });
  if (refund > 0) body.set('refund_amount', String(refund));
  if (total > refund) body.set('credit_amount', String(total - refund));
  try {
    const response = await makeRequest(config, 'POST', '/credit_notes', body, idempotencyKey);
    if (response.isFailure) return Result.fail(response.error);
    const { id: note } = response.value;
    return Result.ok({ id: typeof note === 'string' ? note : '' });
  } catch (error) {
    return Result.fail(failed(error));
  }
}
