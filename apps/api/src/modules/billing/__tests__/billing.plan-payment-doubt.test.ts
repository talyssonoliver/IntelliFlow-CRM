/**
 * What is done when an answer is missing or somebody else was at the plan meanwhile (#1697): what
 * Stripe shows of the bill, the plan and the cards decides, and nothing is called done before that.
 * The set-up says what is real and what is replaced.
 */
import { describe, expect, it, vi } from 'vitest';
import { PAYER_IS_BUSY_MESSAGE } from '@intelliflow/validators';
import {
  api,
  confirm,
  db,
  run,
  states,
  stripe,
  toPro,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

describe('a request that was held back because the lock was lost', () => {
  /** Somebody else takes every lock over at once, so no request that changes something is sent. */
  const loseLocks = () => void (stripe.before = () => db.customers.clear());

  it('is no payment without a result: nothing was asked, and the next try may start', async () => {
    const send = await confirm(toPro);
    loseLocks();
    expect(await run(send())).toBe(PAYER_IS_BUSY_MESSAGE);
    expect(stripe.asked).toEqual([]);
    expect(states()).toEqual(['FAILED']);
  });

  it('says to a person who saves a card that somebody else is at work', async () => {
    loseLocks();
    expect(await run(api().updatePaymentMethod({ paymentMethodId: 'pm_typed' }))).toBe(
      PAYER_IS_BUSY_MESSAGE
    );
    expect(stripe.asked).toEqual([]);
  });
});
