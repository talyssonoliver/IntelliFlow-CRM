/**
 * The bills Stripe made for the renewals of a plan, and giving one back (#1697).
 */

import { Result, DomainError } from '@intelliflow/domain';
import type { StripeConfig } from '../types';
import { StripeConnectionError } from '../errors';
import { makeRequest } from '../http-client';
import { refundedOf } from '../mappers';

/** Amounts are in minor units. */
export interface RenewalBill {
  id: string;
  status: string;
  total: number;
  /** What a card paid. The rest of a paid bill came from the customer's credit. */
  paidByCard: number;
  /** What was given back already, by a credit note or by hand. */
  givenBack: number;
  currency: string;
  /** What the customer knows the bill by. */
  number?: string;
  /** Whose bill it is. */
  email?: string;
  /** What we did about giving it back, written on the bill: see `noteOnBill`. */
  note?: string;
}

const numberIn = (value: unknown): number => (typeof value === 'number' ? value : 0);
const textIn = (value: unknown) => (typeof value === 'string' && value ? value : undefined);

function billOf(data: Record<string, unknown>): RenewalBill {
  return {
    id: textIn(data.id) ?? '',
    status: textIn(data.status) ?? '',
    total: numberIn(data.total),
    paidByCard: numberIn(data.amount_paid),
    givenBack: refundedOf(data),
    currency: textIn(data.currency) ?? 'gbp',
    number: textIn(data.number),
    email: textIn(data.customer_email),
    note: textIn((data.metadata as { givenBack?: unknown } | null | undefined)?.givenBack),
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

export type BillNotes = { givenBack: 'told' | 'refused' };

/** Writes on a bill what we did about it. That is allowed on a bill of any age, and lasts. */
export async function noteOnBill(
  config: StripeConfig,
  invoiceId: string,
  notes: BillNotes
): Promise<Result<true, DomainError>> {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(notes)) body.set(`metadata[${name}]`, value);
  try {
    const response = await makeRequest(config, 'POST', `/invoices/${invoiceId}`, body);
    return response.isFailure ? Result.fail(response.error) : Result.ok(true);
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
