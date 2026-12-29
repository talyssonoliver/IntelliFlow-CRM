import { PAYMENT_UNCONFIRMED_MESSAGE } from '@intelliflow/validators';

/** Our server's answers carry data, its refusals too. A lost connection or a gateway's page has none. */
function isAnswer(error: unknown): boolean {
  return typeof error === 'object' && error !== null && !!(error as { data?: unknown }).data;
}

/**
 * Waits for the checkout request. When the connection is lost on the way the payment may have gone
 * through, so the customer hears that, and never "try again" (#1697).
 */
export async function checkoutAnswer<T>(request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (isAnswer(error)) throw error;
    throw new Error(PAYMENT_UNCONFIRMED_MESSAGE, { cause: error });
  }
}
