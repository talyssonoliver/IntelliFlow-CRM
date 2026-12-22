/**
 * Stripe Error Types
 */

import { DomainError } from '@intelliflow/domain';

export class StripeAuthenticationError extends DomainError {
  readonly code = 'STRIPE_AUTH_ERROR';

  constructor(message: string) {
    super(message);
  }
}

export class StripeCardError extends DomainError {
  readonly code = 'STRIPE_CARD_ERROR';
  readonly declineCode?: string;

  constructor(message: string, declineCode?: string) {
    super(message);
    this.declineCode = declineCode;
  }
}

export class StripeRateLimitError extends DomainError {
  readonly code = 'STRIPE_RATE_LIMIT';
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super(`Rate limited. Retry after ${retryAfterSeconds} seconds`);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class StripeInvalidRequestError extends DomainError {
  readonly code = 'STRIPE_INVALID_REQUEST';
  /** Stripe's own code for it, e.g. `resource_missing`. */
  readonly reason?: string;

  constructor(message: string, reason?: string) {
    super(message);
    this.reason = reason;
  }
}

export class StripeConnectionError extends DomainError {
  readonly code = 'STRIPE_CONNECTION_ERROR';
  /** Stripe answered with a failure of its own (5xx): it may still finish the request later. */
  readonly stripeFailed: boolean;

  constructor(message: string, stripeFailed = false) {
    super(message);
    this.stripeFailed = stripeFailed;
  }
}
