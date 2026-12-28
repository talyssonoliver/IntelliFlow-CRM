/**
 * Stripe HTTP Client
 */

import { randomUUID } from 'node:crypto';
import { Result, DomainError } from '@intelliflow/domain';
import type { StripeConfig, StripeOutcome } from './types';
import {
  StripeAuthenticationError,
  StripeCardError,
  StripeRateLimitError,
  StripeInvalidRequestError,
  StripeConnectionError,
  StripeNotSentError,
} from './errors';

const API_BASE_URL = 'https://api.stripe.com/v1';

/** No answer by then counts as a lost connection. Checkout adds these up: see one-subscription.ts. */
export const STRIPE_TIMEOUT_MS = 20_000;

type Reply = Result<Record<string, unknown>, DomainError>;

/** What Stripe only answers and never changes, although it is asked for by POST. */
const READS_BY_POST: ReadonlySet<string> = new Set(['/invoices/create_preview']);

const mayChange = (method: string, endpoint: string): boolean =>
  method !== 'GET' && !READS_BY_POST.has(endpoint);

/** Every request of the adapter goes through here, and past the guard when there is one. */
export async function makeRequest(
  config: StripeConfig,
  method: string,
  endpoint: string,
  body?: URLSearchParams,
  /** Stripe does the work once per key, however often the request is sent. */
  idempotencyKey?: string
): Promise<Reply> {
  const { guard } = config;
  if (!guard) return send(config, method, endpoint, body, idempotencyKey);
  const isWrite = mayChange(method, endpoint);
  const request = { id: idempotencyKey ?? randomUUID(), isWrite, method, endpoint };
  // Returned and not thrown: the adapter takes a thrown error for a lost connection.
  if (!(await guard.mayAsk(request))) return Result.fail(new StripeNotSentError());
  let outcome: StripeOutcome = 'unknown';
  try {
    const reply = await send(config, method, endpoint, body, idempotencyKey);
    outcome = outcomeOf(reply);
    return reply;
  } finally {
    guard.answered(request, outcome);
  }
}

function outcomeOf(reply: Reply): StripeOutcome {
  if (reply.isSuccess) return 'done';
  return reply.error instanceof StripeConnectionError ? 'unknown' : 'refused';
}

async function send(
  config: StripeConfig,
  method: string,
  endpoint: string,
  body?: URLSearchParams,
  idempotencyKey?: string
): Promise<Reply> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${config.secretKey}`,
    'Content-Type': 'application/x-www-form-urlencoded',
  };

  if (config.apiVersion) {
    headers['Stripe-Version'] = config.apiVersion;
  }

  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;

  const response = await fetch(`${API_BASE_URL}${endpoint}`, {
    method,
    headers,
    body: body?.toString(),
    signal: AbortSignal.timeout(STRIPE_TIMEOUT_MS),
  });

  if (!response.ok) {
    return handleErrorResponse(response);
  }

  // Stripe took the request. An answer that is no object does not say what became of it.
  const data = asObject(await response.json());
  return data
    ? Result.ok(data)
    : Result.fail(new StripeConnectionError('Stripe gave no clear answer'));
}

/** Stripe answers with an object. `null`, a list or a word is as good as no answer. */
function asObject(body: unknown): Record<string, unknown> | undefined {
  const isObject = typeof body === 'object' && body !== null && !Array.isArray(body);
  return isObject ? (body as Record<string, unknown>) : undefined;
}

async function handleErrorResponse(
  response: Response
): Promise<Result<Record<string, unknown>, DomainError>> {
  // The status alone says what happened when there is nothing to read.
  const data = (asObject(await response.json().catch(() => undefined)) ?? {}) as {
    error?: {
      message?: string;
      type?: string;
      decline_code?: string;
      code?: string;
      param?: string;
    } | null;
  };
  const error = data.error ?? {};

  // Stripe failed, still works on the same key, or was sent the key with other values: none of them
  // says what became of the request that used the key first.
  const unknown = response.status >= 500 || response.status === 409;
  if (unknown || error.type === 'idempotency_error') {
    return Result.fail(
      new StripeConnectionError(error.message ?? 'Stripe failed', response.status >= 500)
    );
  }
  switch (response.status) {
    // About our key, not about the request: neither says what became of one sent before.
    case 401:
    case 403:
      return Result.fail(new StripeAuthenticationError(error.message ?? 'Invalid API key'));
    case 429: {
      const retryAfter = Number.parseInt(response.headers.get('Retry-After') ?? '60');
      return Result.fail(new StripeRateLimitError(retryAfter));
    }
    case 402:
      return Result.fail(new StripeCardError(error.message ?? 'Card declined', error.decline_code));
    case 400:
    case 404:
      return Result.fail(
        new StripeInvalidRequestError(error.message ?? 'Request failed', error.code)
      );
    default:
      return Result.fail(new StripeConnectionError(error.message ?? 'Stripe gave no clear answer'));
  }
}
