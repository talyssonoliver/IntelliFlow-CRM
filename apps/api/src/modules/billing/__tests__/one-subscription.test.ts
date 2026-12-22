/**
 * What checkout does when Stripe does not answer, or answers something that says nothing about the
 * payment. What two checkouts do to each other is proven in tests/integration.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_NOT_CHARGED_MESSAGE,
  CHECKOUT_RUNNING_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
} from '@intelliflow/validators';
import { buyPlan, settleAttemptOf, type FoundSubscription } from '../one-subscription';
import { checkoutDb } from './checkout-db';

const ok = <T>(value: T) => ({ isFailure: false as const, value });
const failed = (code: string, more: { message?: string; retryAfterSeconds?: number } = {}) => ({
  isFailure: true as const,
  error: { message: 'no', code, ...more },
});
const silent = failed('STRIPE_CONNECTION_ERROR');

/** The subscription Stripe made for the attempt whose key this is. */
const made = (attemptId: string): FoundSubscription => ({
  id: 'sub_1',
  status: 'active',
  priceId: 'price_pro',
  currentPeriodEnd: new Date(0),
  metadata: { tenantId: 't1', attemptId },
});

function fakeStripe() {
  const inStripe: FoundSubscription[] = [];
  return {
    inStripe,
    createCustomer: vi.fn(),
    listSubscriptions: vi.fn(async () => ok([...inStripe])),
    getSubscription: vi.fn(async (id: string) => ok(inStripe.find((s) => s.id === id) ?? null)),
    cancelSubscription: vi.fn(async () => ok({})),
    voidInvoice: vi.fn(async () => ok({})),
    attachPaymentMethod: vi.fn(async () => ok({})),
    updateCustomer: vi.fn(async () => ok({})),
    subscriptionForm: vi.fn((order: object) => JSON.stringify(order)),
    sendSubscription: vi.fn(),
  };
}

const purchase = {
  userId: 'u1',
  tenantId: 't1',
  customerId: 'cus_1',
  priceId: 'price_pro',
  paymentMethodId: 'pm_1',
  planTier: 'PROFESSIONAL',
};

describe('buyPlan when Stripe gives no clear answer', () => {
  let db: ReturnType<typeof checkoutDb>;
  let stripe: ReturnType<typeof fakeStripe>;
  beforeEach(() => {
    vi.useFakeTimers();
    db = checkoutDb();
    stripe = fakeStripe();
  });
  afterEach(() => void vi.useRealTimers());

  /** Runs a checkout to its end, however long it waits for Stripe. */
  async function buy(over: Partial<typeof purchase> = {}) {
    const result = buyPlan(db as never, stripe as never, { ...purchase, ...over }).then(
      (subscription) => subscription.id,
      (error: Error) => error.message
    );
    await vi.advanceTimersByTimeAsync(120_000);
    return result;
  }
  const keys = () => stripe.sendSubscription.mock.calls.map(([, key]) => key as string);
  const forms = () => stripe.sendSubscription.mock.calls.map(([form]) => form as string);

  it.each([
    ['no answer', silent],
    ['still working on the same key, or a failure of its own', failed('STRIPE_CONNECTION_ERROR')],
    ['too many requests', failed('STRIPE_RATE_LIMIT', { retryAfterSeconds: 2 })],
    ['a refused API key', failed('STRIPE_AUTH_ERROR')],
  ])('asks again with the same key and values after %s', async (_name, answer) => {
    stripe.sendSubscription.mockResolvedValueOnce(answer).mockResolvedValue(ok(made('any')));
    expect(await buy()).toBe('sub_1');
    expect(new Set(keys()).size).toBe(1);
    expect(new Set(forms()).size).toBe(1);
    expect(keys()).toHaveLength(2);
    expect(db.attempts).toMatchObject([{ state: 'SETTLED', stripeSubscriptionId: 'sub_1' }]);
  });

  it('finds the subscription when Stripe keeps answering with a failure for that key', async () => {
    stripe.sendSubscription.mockImplementation(async (_form: string, key: string) => {
      if (stripe.inStripe.length === 0) stripe.inStripe.push(made(key));
      return silent;
    });
    expect(await buy()).toBe('sub_1');
    expect(db.attempts).toMatchObject([{ state: 'SETTLED', stripeSubscriptionId: 'sub_1' }]);
  });

  it('says it could not confirm, never "not charged", and keeps the attempt open', async () => {
    stripe.sendSubscription.mockResolvedValue(silent);
    expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    expect(new Set(keys()).size).toBe(1);
  });

  it('does not charge another choice while the first request may still arrive', async () => {
    stripe.sendSubscription.mockResolvedValue(silent);
    await buy();
    stripe.sendSubscription.mockClear();
    expect(await buy({ priceId: 'price_starter' })).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(stripe.sendSubscription).not.toHaveBeenCalled();
  });

  it('starts afresh with the new choice once the first request cannot arrive any more', async () => {
    stripe.sendSubscription.mockResolvedValue(silent);
    await buy();
    vi.setSystemTime(Date.now() + 6 * 60_000);
    stripe.sendSubscription.mockClear().mockResolvedValue(ok(made('second')));
    expect(await buy({ priceId: 'price_starter' })).toBe('sub_1');
    expect(forms()).toEqual([expect.stringContaining('price_starter')]);
    expect(db.attempts.map(({ state }) => state)).toEqual(['FAILED', 'SETTLED']);
  });

  it('closes the attempt when Stripe refuses, so the customer can try again at once', async () => {
    stripe.sendSubscription.mockResolvedValueOnce(failed('STRIPE_CARD_ERROR'));
    expect(await buy()).toBe(CARD_NOT_CHARGED_MESSAGE);
    stripe.sendSubscription.mockResolvedValue(ok(made('second')));
    expect(await buy()).toBe('sub_1');
    expect(new Set(keys()).size).toBe(2);
  });

  it('closes the attempt when the card cannot be used, before Stripe is asked', async () => {
    stripe.attachPaymentMethod.mockResolvedValue(failed('STRIPE_CARD_ERROR') as never);
    expect(await buy()).toBe(CARD_NOT_CHARGED_MESSAGE);
    expect(stripe.sendSubscription).not.toHaveBeenCalled();
    expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
  });

  it('gives the result when the webhook settled the attempt between two tries', async () => {
    stripe.sendSubscription.mockImplementation(async (_form: string, key: string) => {
      stripe.inStripe.push(made(key));
      await settleAttemptOf(db as never, 't1', { id: 'sub_1', attemptId: key });
      return silent;
    });
    expect(await buy()).toBe('sub_1');
    expect(stripe.sendSubscription).toHaveBeenCalledTimes(1);
  });

  it('cancels and starts nothing when an old try turns out paid after it was closed', async () => {
    const old = {
      ...made('old'),
      status: 'incomplete',
      latestInvoice: { id: 'in_1', status: 'open' },
    };
    stripe.listSubscriptions.mockResolvedValue(ok([old]) as never);
    stripe.getSubscription.mockResolvedValue(ok({ ...old, status: 'active' }) as never);
    expect(await buy()).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(stripe.cancelSubscription).toHaveBeenCalledWith('sub_1');
    expect(stripe.sendSubscription).not.toHaveBeenCalled();
  });
});
