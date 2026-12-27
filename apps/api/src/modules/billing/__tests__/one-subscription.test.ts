/**
 * What checkout does when Stripe does not answer, or answers something that says nothing about the
 * payment. What two checkouts do to each other is proven in tests/integration.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ALREADY_SUBSCRIBED_MESSAGE,
  CARD_NOT_CHARGED_MESSAGE,
  CHECKOUT_RUNNING_MESSAGE,
  EARLIER_CHANGE_NOT_CLOSED_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  PAYMENT_HELD_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PURCHASE_BY_HAND_MESSAGE,
  UNKNOWN_SUBSCRIPTION_MESSAGE,
} from '@intelliflow/validators';
import { StripeAdapter } from '@intelliflow/adapters';
import {
  buyPlan,
  customerOf,
  mayHaveCharged,
  reportPaidWithoutWorkspace,
  settleAttemptOf,
  valueOf,
  type FoundSubscription,
  type SubscriptionOrder,
} from '../one-subscription';
import { requestOf } from '../plan-change-request';
import { releaseByHand } from '../plan-change-release';
import { captureException } from '../../../tracing/sentry';
import { checkoutDb } from './checkout-db';

vi.mock('../../../tracing/sentry', () => ({ captureException: vi.fn() }));

const ok = <T>(value: T) => ({ isFailure: false as const, value });
const failed = (
  code: string,
  more: { message?: string; retryAfterSeconds?: number; stripeFailed?: boolean } = {}
) => ({
  isFailure: true as const,
  error: { message: 'no', code, ...more },
});
const silent = failed('STRIPE_CONNECTION_ERROR');
/** Stripe's own failure (5xx): it may still finish the request. */
const broken = failed('STRIPE_CONNECTION_ERROR', { stripeFailed: true });
const alarms = () => vi.mocked(captureException).mock.calls.map(([error]) => error.message);

/** The subscription Stripe made for the attempt whose key this is. */
const made = (attemptId: string): FoundSubscription => ({
  id: 'sub_1',
  status: 'active',
  priceId: 'price_pro',
  currentPeriodEnd: new Date(0),
  defaultPaymentMethodId: 'pm_1',
  metadata: { tenantId: 't1', attemptId },
});

function fakeStripe() {
  const inStripe: FoundSubscription[] = [];
  const sendSubscription = vi.fn();
  /** What Stripe said it made is there as well. */
  const answered = () =>
    sendSubscription.mock.settledResults.flatMap(({ value }) =>
      value && !value.isFailure ? [value.value as FoundSubscription] : []
    );
  return {
    inStripe,
    createCustomer: vi.fn(),
    listSubscriptions: vi.fn(async () => ok([...inStripe])),
    getSubscription: vi.fn(async (id: string) =>
      ok([...inStripe, ...answered()].find((one) => one.id === id) ?? null)
    ),
    cancelSubscription: vi.fn(async () => ok({})),
    voidInvoice: vi.fn(async () => ok({})),
    hasWaitingItem: vi.fn(async () => ok(false)),
    getPaymentMethod: vi.fn(async () => ok({})),
    attachPaymentMethod: vi.fn(async () => ok({})),
    getCustomer: vi.fn(
      async (id: string): Promise<{ isFailure: false; value: object }> => ok({ id })
    ),
    subscriptionForm: vi.fn((order: object) => JSON.stringify(order)),
    sendSubscription,
  };
}

const purchase = {
  userId: 'u1',
  tenantId: 't1',
  customerId: 'cus_1',
  priceId: 'price_pro',
  paymentMethodId: 'pm_1',
  checkPrice: async () => 7_900,
  endPlanChange: async () => {},
  planTier: 'PROFESSIONAL',
};

describe('buyPlan when Stripe gives no clear answer', () => {
  let db: ReturnType<typeof checkoutDb>;
  let stripe: ReturnType<typeof fakeStripe>;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(captureException).mockClear();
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

  it('tells us once of a customer who has an amount to settle, however often they press', async () => {
    stripe.hasWaitingItem.mockResolvedValue(ok(true));
    const press = () => buy({ customerId: 'cus_owes' });
    expect([await press(), await press()]).toEqual(Array(2).fill(PURCHASE_BY_HAND_MESSAGE));
    expect(alarms()).toEqual(['A customer wants to buy a plan and has an amount to settle first']);
    expect(stripe.attachPaymentMethod).not.toHaveBeenCalled();
  });
  describe('when Stripe repeats the answer it gave first', () => {
    const buyAll = async () => {
      const result = buyPlan(db as never, stripe as never, purchase).catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(120_000);
      return result;
    };
    /** The first answer is lost. The second one is the same, though the plan has changed since. */
    const repeatOnce = () =>
      stripe.sendSubscription
        .mockImplementationOnce(async (_form: string, key: string) => {
          stripe.inStripe.push({ ...made(key), priceId: 'price_starter' });
          return silent;
        })
        .mockImplementationOnce(async (_form: string, key: string) =>
          ok({ ...made(key), status: 'incomplete' })
        );

    it('returns the plan as it is now', async () => {
      repeatOnce();
      expect(await buyAll()).toMatchObject({ status: 'active', priceId: 'price_starter' });
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });

    it.each([
      ['does not answer', async () => silent],
      ['is not reached', async () => Promise.reject(new Error('network'))],
      ['does not know it', async () => ok(null)],
    ])('says that nothing is confirmed when Stripe %s', async (_name, answer) => {
      repeatOnce();
      stripe.getSubscription.mockImplementation(answer as never);
      expect(await buyAll()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });

    it('takes the only answer there was when the plan cannot be read again', async () => {
      stripe.sendSubscription.mockImplementation(async (_form: string, key: string) =>
        ok(made(key))
      );
      stripe.getSubscription.mockResolvedValue(silent as never);
      expect(await buyAll()).toMatchObject({ id: 'sub_1', status: 'active' });
    });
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

  it('gives the plan to a customer whose database write failed after the charge', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockImplementation(async (_form: string, key: string) => {
      db.billingCheckoutAttempt.updateMany.mockRejectedValueOnce(new Error('database gone'));
      return ok(made(key));
    });
    expect(await buy()).toBe('sub_1');
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });

  it('never says "try again" when our own database fails while Stripe may have charged', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockImplementation(async () => {
      db.billingCheckoutAttempt.updateMany.mockRejectedValueOnce(new Error('database gone'));
      return silent;
    });
    expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    log.mockRestore();
  });

  it('never says "try again" when our database fails around a payment found later', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockResolvedValue(silent);
    await buy();
    stripe.inStripe.push(made(db.attempts[0]!.id));
    // It is taken over, and then the result cannot be written down.
    db.billingCheckoutAttempt.updateMany.mockImplementationOnce(async () => ({ count: 1 }));
    db.billingCheckoutAttempt.updateMany.mockRejectedValueOnce(new Error('database gone'));
    stripe.subscriptionForm.mockImplementation(() => db.attempts[0]!.request as string);
    expect(await buy()).toBe('sub_1');
    db.billingCheckoutAttempt.updateMany.mockRejectedValueOnce(new Error('database gone'));
    expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    log.mockRestore();
  });

  it('does not call a code invalid that the payment it finds has used up', async () => {
    stripe.sendSubscription.mockResolvedValue(silent);
    await buy();
    stripe.inStripe.push(made(db.attempts[0]!.id));
    const usedUp = vi.fn(async () => Promise.reject(new Error('code not valid')));
    expect(await buy({ promotionCodeId: usedUp } as never)).toBe(ALREADY_SUBSCRIBED_MESSAGE);
    expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
  });

  it('says it could not confirm when the open attempt cannot be looked up', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockResolvedValue(silent);
    await buy();
    stripe.listSubscriptions.mockResolvedValue(silent as never);
    expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    log.mockRestore();
  });

  describe('when a refusal follows a request nobody got an answer to', () => {
    const refusals = [
      ['a refused card', failed('STRIPE_CARD_ERROR')],
      ['a refused request', failed('STRIPE_INVALID_REQUEST')],
    ] as const;

    it.each(refusals)('stays open for five minutes after a timeout and %s', async (_name, no) => {
      stripe.sendSubscription.mockResolvedValue(no).mockResolvedValueOnce(silent);
      expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(db.attempts).toMatchObject([{ state: 'ASKING', stripeFailedAt: null }]);
      stripe.sendSubscription.mockClear();
      expect(await buy({ priceId: 'price_starter' })).toBe(CHECKOUT_RUNNING_MESSAGE);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
    });

    it.each(refusals)('gives the plan that is in Stripe after a 409 and %s', async (_name, no) => {
      stripe.sendSubscription
        .mockResolvedValueOnce(failed('STRIPE_CONNECTION_ERROR', { message: 'in use' }))
        .mockImplementationOnce(async (_form: string, key: string) => {
          stripe.inStripe.push(made(key));
          return no;
        });
      expect(await buy()).toBe('sub_1');
      expect(db.attempts).toMatchObject([{ state: 'SETTLED', stripeSubscriptionId: 'sub_1' }]);
    });

    it('says what the webhook brought when that comes just before the refusal', async () => {
      stripe.sendSubscription.mockImplementation(async (_form: string, key: string) => {
        stripe.inStripe.push(made(key));
        await settleAttemptOf(db as never, 't1', { id: 'sub_1', attemptId: key });
        return failed('STRIPE_CARD_ERROR');
      });
      expect(await buy()).toBe('sub_1');
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });

    it('says what the webhook brought while we looked and found nothing', async () => {
      stripe.sendSubscription.mockResolvedValue(silent);
      stripe.listSubscriptions.mockImplementation(async () => {
        const open = db.attempts[0];
        if (open?.askedAt && stripe.inStripe.length === 0) {
          stripe.inStripe.push(made(open.id));
          await settleAttemptOf(db as never, 't1', { id: 'sub_1', attemptId: open.id });
        }
        return ok([]);
      });
      expect(await buy()).toBe('sub_1');
    });

    it('starts nothing when the webhook settles an old attempt as it is given up', async () => {
      stripe.sendSubscription.mockResolvedValue(silent);
      await buy();
      vi.setSystemTime(Date.now() + 6 * 60_000);
      stripe.sendSubscription.mockClear();
      stripe.listSubscriptions.mockImplementationOnce(async () => {
        await settleAttemptOf(db as never, 't1', { id: 'sub_1', attemptId: db.attempts[0]!.id });
        return ok([]);
      });
      expect(await buy({ priceId: 'price_starter' })).toBe(CHECKOUT_RUNNING_MESSAGE);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });

    it.each(['STRIPE_RATE_LIMIT', 'STRIPE_AUTH_ERROR'])(
      'still says why at once when Stripe had not taken the request before (%s)',
      async (code) => {
        stripe.sendSubscription
          .mockResolvedValue(failed('STRIPE_CARD_ERROR'))
          .mockResolvedValueOnce(failed(code));
        expect(await buy()).toBe(CARD_NOT_CHARGED_MESSAGE);
        expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
      }
    );
  });

  describe('when this process stops while Stripe is asked', () => {
    const MINUTE = 60_000;
    let log: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      log = vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => log.mockRestore());
    /** The request goes out, and nothing of ours runs after it. */
    async function stop(comeBackAfter: number) {
      stripe.sendSubscription.mockImplementationOnce(() => new Promise(() => {}));
      void buyPlan(db as never, stripe as never, purchase);
      await vi.advanceTimersByTimeAsync(0);
      expect(stripe.sendSubscription).toHaveBeenCalledTimes(1);
      vi.setSystemTime(Date.now() + comeBackAfter);
      stripe.sendSubscription.mockClear();
    }

    it('holds the workspace for a day, and tells us once when someone comes back', async () => {
      await stop(60 * MINUTE);
      expect(alarms()).toEqual([]);
      for (let i = 0; i < 2; i++) {
        expect(await buy({ priceId: 'price_starter' })).toBe(PAYMENT_HELD_MESSAGE);
      }
      expect(alarms()).toEqual([expect.stringContaining('checkout is held')]);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 23 * 60 * MINUTE);
      stripe.sendSubscription.mockResolvedValue(ok(made('second')));
      expect(await buy({ priceId: 'price_starter' })).toBe('sub_1');
      expect(db.attempts.map(({ state }) => state)).toEqual(['FAILED', 'SETTLED']);
    });

    it('can be released by hand', async () => {
      await stop(60 * MINUTE);
      const names = { tenantId: 't1', attemptId: db.attempts[0]!.id };
      const answer = await releaseByHand(
        db as never,
        stripe as never,
        names,
        async () => undefined
      );
      expect(answer).toMatchObject({ released: true });
    });

    it('stays held when the same request is sent again and gets no answer either', async () => {
      await stop(2 * MINUTE);
      stripe.subscriptionForm.mockImplementation(() => db.attempts[0]!.request as string);
      stripe.sendSubscription.mockResolvedValue(silent);
      expect(await buy()).toBe(PAYMENT_HELD_MESSAGE);
      expect(new Set(keys())).toEqual(new Set([db.attempts[0]!.id]));
      vi.setSystemTime(Date.now() + 60 * MINUTE);
      expect(await buy()).toBe(PAYMENT_HELD_MESSAGE);
      expect(alarms()).toHaveLength(1);
    });
  });

  describe('when Stripe has a subscription nobody can place', () => {
    const unlabelled = (over: Partial<FoundSubscription>): FoundSubscription => ({
      ...made('x'),
      status: 'incomplete',
      metadata: {},
      ...over,
    });
    const payment = (paymentStatus: string, status = 'open') => ({
      latestInvoice: { id: 'in_1', status, paymentStatus },
    });
    it.each([
      ['is being paid', payment('processing'), CHECKOUT_RUNNING_MESSAGE],
      ['was paid a moment ago', payment('succeeded', 'paid'), CHECKOUT_RUNNING_MESSAGE],
      ['can still be paid', payment('requires_action'), UNKNOWN_SUBSCRIPTION_MESSAGE],
    ])('starts nothing while it %s', async (_name, over, message) => {
      stripe.inStripe.push(unlabelled(over));
      stripe.sendSubscription.mockResolvedValue(ok(made('second')));
      expect(await buy()).toBe(message);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
    });

    it('sells when that one has expired', async () => {
      stripe.inStripe.push(unlabelled({ status: 'incomplete_expired' }));
      stripe.sendSubscription.mockResolvedValue(ok(made('second')));
      expect(await buy()).toBe('sub_1');
    });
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

  it('raises an alarm when a payment that was given up goes through after all', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockResolvedValueOnce(failed('STRIPE_CARD_ERROR'));
    await buy();
    const attemptId = db.attempts[0]!.id;
    await settleAttemptOf(db as never, 't1', { id: 'sub_9', attemptId, status: 'incomplete' });
    expect(alarms()).toEqual([]);
    const paid = { id: 'sub_9', attemptId, status: 'active' };
    await settleAttemptOf(db as never, 't1', paid);
    expect(alarms()).toEqual([expect.stringContaining('went through')]);
    // Its renewals are not news.
    await settleAttemptOf(db as never, 't1', paid);
    expect(alarms()).toHaveLength(1);
    log.mockRestore();
  });

  it('raises that alarm also when writing it down fails, and again when Stripe repeats it', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockResolvedValueOnce(failed('STRIPE_CARD_ERROR'));
    await buy();
    const paid = { id: 'sub_9', attemptId: db.attempts[0]!.id, status: 'active' };
    const { updateMany } = db.billingCheckoutAttempt;
    const real = updateMany.getMockImplementation()!;
    updateMany
      .mockImplementationOnce(real)
      .mockImplementationOnce(real)
      .mockRejectedValueOnce(new Error('database gone'));
    await expect(settleAttemptOf(db as never, 't1', paid)).rejects.toThrow('database gone');
    expect(alarms()).toHaveLength(1);
    // Nobody can be sure yet that we were told, so Stripe has to send it again.
    await expect(settleAttemptOf(db as never, 't1', paid)).rejects.toThrow('sent again');
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await settleAttemptOf(db as never, 't1', paid);
    expect(alarms()).toHaveLength(2);
    log.mockRestore();
  });

  it('raises that alarm once when two events of it come at the same moment', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    stripe.sendSubscription.mockResolvedValueOnce(failed('STRIPE_CARD_ERROR'));
    await buy();
    const paid = { id: 'sub_9', attemptId: db.attempts[0]!.id, status: 'active' };
    const event = () => settleAttemptOf(db as never, 't1', paid);
    await Promise.allSettled([event(), event()]);
    expect(alarms()).toHaveLength(1);
    await event();
    expect(alarms()).toHaveLength(1);
    expect(db.attempts).toMatchObject([{ state: 'FAILED', stripeSubscriptionId: 'sub_9' }]);
    log.mockRestore();
  });

  describe('after Stripe itself failed', () => {
    const HOUR = 60 * 60_000;
    let log: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      log = vi.spyOn(console, 'error').mockImplementation(() => {});
      stripe.sendSubscription.mockResolvedValue(broken);
    });
    afterEach(() => log.mockRestore());
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
    const release = () =>
      releaseByHand(
        db as never,
        stripe as never,
        { tenantId: 't1', attemptId: db.attempts[0]!.id },
        async () => undefined
      );

    it('tells us at once, and the customer that it takes longer than minutes', async () => {
      expect(await buy()).toBe(PAYMENT_HELD_MESSAGE);
      expect(alarms()).toEqual([expect.stringContaining('checkout is held')]);
      expect(vi.mocked(captureException).mock.calls[0]![1]).toMatchObject({
        extra: { tenantId: 't1', attemptId: db.attempts[0]!.id, stripeCustomerId: 'cus_1' },
      });
    });

    it('holds also when the answers after the failure were lost', async () => {
      stripe.sendSubscription.mockResolvedValue(silent).mockResolvedValueOnce(broken);
      expect(await buy()).toBe(PAYMENT_HELD_MESSAGE);
    });

    it.each([
      ['a refused request', failed('STRIPE_INVALID_REQUEST')],
      ['a refused card', failed('STRIPE_CARD_ERROR')],
    ])(
      'stays held when the next try gets %s: that says nothing about the first',
      async (_n, no) => {
        stripe.sendSubscription.mockResolvedValue(no).mockResolvedValueOnce(broken);
        expect(await buy()).toBe(PAYMENT_HELD_MESSAGE);
        expect(stripe.sendSubscription).toHaveBeenCalledTimes(2);
        later(HOUR);
        expect(await buy({ priceId: 'price_starter' })).toBe(PAYMENT_HELD_MESSAGE);
        expect(stripe.sendSubscription).toHaveBeenCalledTimes(2);
        expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
        // Stripe finished the first request after all: that is the plan, and there is no second one.
        stripe.inStripe.push(made(db.attempts[0]!.id));
        stripe.subscriptionForm.mockImplementation(() => db.attempts[0]!.request as string);
        expect(await buy()).toBe('sub_1');
      }
    );

    it('gives the plan when the refusal came because the first request had gone through', async () => {
      stripe.sendSubscription
        .mockResolvedValueOnce(broken)
        .mockImplementationOnce(async (_form: string, key: string) => {
          stripe.inStripe.push(made(key));
          return failed('STRIPE_INVALID_REQUEST');
        });
      expect(await buy()).toBe('sub_1');
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });

    it('tells us before the next try, which may still go through', async () => {
      stripe.sendSubscription.mockResolvedValueOnce(broken).mockImplementation(async () => {
        expect(alarms()).toHaveLength(1);
        return ok(made('any'));
      });
      expect(await buy()).toBe('sub_1');
      expect(alarms()).toHaveLength(1);
    });

    it('holds also when our database is gone from that moment on, however long', async () => {
      const { updateMany } = db.billingCheckoutAttempt;
      const real = updateMany.getMockImplementation()!;
      stripe.sendSubscription.mockImplementationOnce(async () => {
        updateMany.mockRejectedValue(new Error('database gone'));
        return broken;
      });
      expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      updateMany.mockImplementation(real);
      later(HOUR);
      stripe.sendSubscription.mockClear();
      expect(await buy({ priceId: 'price_starter' })).toBe(PAYMENT_HELD_MESSAGE);
      later(22 * HOUR);
      expect(await buy({ priceId: 'price_starter' })).toBe(PAYMENT_HELD_MESSAGE);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    });

    it('says which attempt it is when our database is gone at that moment', async () => {
      stripe.sendSubscription.mockImplementationOnce(async () => {
        db.billingCheckoutAttempt.updateMany.mockRejectedValueOnce(new Error('database gone'));
        return broken;
      });
      expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(alarms()).toEqual([
        expect.stringContaining('checkout is held'),
        expect.stringContaining('without a known result'),
      ]);
      expect(vi.mocked(captureException).mock.calls[1]![1]).toMatchObject({
        extra: { tenantId: 't1', attemptId: db.attempts[0]!.id, stripeCustomerId: 'cus_1' },
      });
    });

    it('sends nothing for a day, whatever is chosen, and then starts afresh', async () => {
      await buy();
      stripe.sendSubscription.mockClear().mockResolvedValue(ok(made('second')));
      expect(await buy({ priceId: 'price_starter' })).toBe(PAYMENT_HELD_MESSAGE);
      later(22 * HOUR);
      expect(await buy({ priceId: 'price_starter' })).toBe(PAYMENT_HELD_MESSAGE);
      stripe.subscriptionForm.mockImplementationOnce(() => db.attempts[0]!.request as string);
      expect(await buy()).toBe(PAYMENT_HELD_MESSAGE);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(alarms()).toHaveLength(1);
      later(2 * HOUR);
      expect(await buy({ priceId: 'price_starter' })).toBe('sub_1');
      expect(db.attempts.map(({ state }) => state)).toEqual(['FAILED', 'SETTLED']);
    });

    it('gives the plan when Stripe finished the request hours later', async () => {
      await buy();
      later(5 * HOUR);
      stripe.inStripe.push(made(db.attempts[0]!.id));
      stripe.subscriptionForm.mockImplementation(() => db.attempts[0]!.request as string);
      expect(await buy()).toBe('sub_1');
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });

    it('can be released by hand, and a payment that comes later raises the alarm', async () => {
      await buy();
      await expect(release()).rejects.toMatchObject({ code: 'CONFLICT' });
      later(HOUR);
      expect(await release()).toMatchObject({ released: true, subscription: undefined });
      const attemptId = db.attempts[0]!.id;
      stripe.sendSubscription.mockResolvedValue(ok(made('second')));
      expect(await buy()).toBe('sub_1');
      vi.mocked(captureException).mockClear();
      await settleAttemptOf(db as never, 't1', { id: 'sub_9', attemptId, status: 'active' });
      expect(alarms()).toEqual([expect.stringContaining('went through')]);
    });

    it('is not released when the subscription is there after all', async () => {
      await buy();
      later(HOUR);
      stripe.inStripe.push(made(db.attempts[0]!.id));
      expect(await release()).toMatchObject({ released: false, subscription: { id: 'sub_1' } });
      expect(db.attempts).toMatchObject([{ state: 'SETTLED', stripeSubscriptionId: 'sub_1' }]);
    });

    it.each([
      ['was never paid', { status: 'incomplete' }, true],
      ['has expired unpaid', { status: 'incomplete_expired' }, true],
      ['has ended', { status: 'canceled' }, true],
      ['is overdue', { status: 'past_due' }, false],
      [
        'is being paid now',
        {
          status: 'incomplete',
          latestInvoice: { id: 'in_1', status: 'open', paymentStatus: 'processing' },
        },
        false,
      ],
    ])(
      'says whether the workspace can buy again when the one it finds %s',
      async (_n, as, free) => {
        await buy();
        later(HOUR);
        stripe.inStripe.push({ ...made(db.attempts[0]!.id), ...as });
        expect(await release()).toMatchObject({ released: free, subscription: as });
        expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
      }
    );

    it('stays held when Stripe cannot be asked at the release', async () => {
      await buy();
      later(HOUR);
      stripe.listSubscriptions.mockResolvedValue(silent as never);
      await expect(release()).rejects.toThrow();
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    });

    it('releases only what is held', async () => {
      stripe.sendSubscription.mockResolvedValue(silent);
      await buy();
      later(HOUR);
      await expect(release()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  it('closes the attempt when Stripe refuses, so the customer can try again at once', async () => {
    stripe.sendSubscription.mockResolvedValueOnce(failed('STRIPE_CARD_ERROR'));
    expect(await buy()).toBe(CARD_NOT_CHARGED_MESSAGE);
    stripe.sendSubscription.mockResolvedValue(ok(made('second')));
    expect(await buy()).toBe('sub_1');
    expect(new Set(keys()).size).toBe(2);
  });

  describe('the card the customer pays other bills with', () => {
    it.each([
      ['pm_old', 'pm_old'],
      [undefined, 'none'],
    ])('is written down before anything is charged (%s)', async (card, label) => {
      stripe.getCustomer.mockResolvedValue(ok({ id: 'cus_1', defaultPaymentMethodId: card }));
      stripe.sendSubscription.mockResolvedValue(ok(made('any')));
      expect(await buy()).toBe('sub_1');
      expect(JSON.parse(forms()[0]!)).toMatchObject({ metadata: { defaultCardBefore: label } });
    });

    it('does not make a second try another purchase when it was changed in between', async () => {
      const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16) } as never);
      stripe.subscriptionForm.mockImplementation(((order: SubscriptionOrder) =>
        adapter.subscriptionForm(order)) as never);
      stripe.sendSubscription.mockResolvedValue(silent);
      await buy();
      const chosen = { metadata: { defaultCardChoice: 'choice_2' } };
      stripe.getCustomer.mockResolvedValue(
        ok({ id: 'cus_1', defaultPaymentMethodId: 'pm_new', ...chosen })
      );
      stripe.sendSubscription
        .mockClear()
        .mockImplementation(async (_form: string, key: string) => ok(made(key)));
      const [{ request }] = db.attempts as { request?: unknown }[] as [{ request: string }];
      expect(await buy()).toBe('sub_1');
      // The same request goes out again, as it was written down.
      expect(forms()).toEqual([request]);
    });
  });

  describe('a subscription of a workspace that no longer exists', () => {
    const gone = {
      tenantId: 't_gone',
      stripeSubscriptionId: 'sub_9',
      stripeCustomerId: 'cus_9',
      attemptId: 'attempt_9',
      status: 'active',
    };

    it('raises an alarm that says where the money is', () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      reportPaidWithoutWorkspace(gone);
      expect(alarms()).toEqual([expect.stringContaining('no longer exists')]);
      expect(vi.mocked(captureException).mock.calls[0]![1]).toMatchObject({
        extra: { tenantId: 't_gone', stripeSubscriptionId: 'sub_9', stripeCustomerId: 'cus_9' },
      });
      log.mockRestore();
    });

    it.each([
      ['was never paid', { status: 'incomplete' }],
      ['has ended', { status: 'canceled' }],
      ['was not sold by our checkout', { attemptId: undefined }],
    ])('is not news when it %s', (_name, over) => {
      reportPaidWithoutWorkspace({ ...gone, ...over });
      expect(alarms()).toEqual([]);
    });
  });

  describe('beside other work for the customer who pays', () => {
    const keepBusy = (customer: string) =>
      void db.customers.set(customer, { holder: '/other', until: Infinity, askedAt: null });

    it('touches no card, and can be tried again at once', async () => {
      keepBusy('cus_1');
      expect(await buy()).toBe(PAYER_IS_BUSY_MESSAGE);
      expect(stripe.attachPaymentMethod).not.toHaveBeenCalled();
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
      db.customers.clear();
      stripe.sendSubscription.mockResolvedValue(ok(made('any')));
      expect(await buy()).toBe('sub_1');
    });

    it('still says that nothing is confirmed about a payment without an answer', async () => {
      stripe.sendSubscription.mockResolvedValue(silent);
      await buy();
      stripe.subscriptionForm.mockImplementation(() => db.attempts[0]!.request as string);
      stripe.sendSubscription.mockClear();
      keepBusy('cus_1');
      expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    });

    it("closes another payer's unpaid plan in their turn, and then buys in the buyer's", async () => {
      const latestInvoice = { id: 'in_1', status: 'open' };
      const unpaid = { ...made('old'), id: 'sub_old', status: 'incomplete', latestInvoice };
      db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_2' }] as never);
      const listed = (async (id: string) => ok(id === 'cus_2' ? [unpaid] : [])) as never;
      stripe.listSubscriptions.mockImplementation(listed);
      const turns: string[][] = [];
      const note = async () => (turns.push([...db.customers.keys()]), ok({}));
      stripe.voidInvoice.mockImplementation(note);
      stripe.attachPaymentMethod.mockImplementation(note);
      stripe.sendSubscription.mockResolvedValue(ok(made('any')));
      expect(await buy()).toBe('sub_1');
      expect(turns).toEqual([['cus_2'], ['cus_1']]);
    });
  });

  it('closes the attempt when the card cannot be used, before Stripe is asked', async () => {
    stripe.attachPaymentMethod.mockResolvedValue(failed('STRIPE_CARD_ERROR') as never);
    expect(await buy()).toBe(CARD_NOT_CHARGED_MESSAGE);
    expect(stripe.sendSubscription).not.toHaveBeenCalled();
    expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
  });

  describe('what an open plan change holds', () => {
    const wanted = { itemId: 'si_1', priceId: 'price_pro', quantity: 1, prorationDate: 1 };
    const cards = { paying: 'pm_1', ofPlan: 'pm_old', typed: true };
    const openChange = (tenantId: string) =>
      db.attempts.push({
        ...{ id: 'change_1', tenantId, state: 'ASKING', stripeCustomerId: 'cus_1' },
        ...{ askedAt: null, stripeFailedAt: null, workedOnUntil: new Date(0) },
        request: requestOf({ subscriptionId: 'sub_old', ...wanted, cards }),
      });

    it('is not paid with: the card typed for it buys nothing in another workspace', async () => {
      openChange('t2');
      expect(await buy()).toBe(CARD_NOT_CHARGED_MESSAGE);
      expect(stripe.attachPaymentMethod).not.toHaveBeenCalled();
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }, { state: 'FAILED' }]);
    });

    it('is named without saying whose it was, when a purchase has to wait for it', async () => {
      openChange('t1');
      expect(await buy()).toBe(EARLIER_CHANGE_NOT_CLOSED_MESSAGE);
      expect(stripe.sendSubscription).not.toHaveBeenCalled();
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    });
  });

  describe('a request that was held back', () => {
    const heldBack = failed('STRIPE_NOT_SENT', { message: 'The request was not sent to Stripe' });
    const payment = (charged: boolean) => ({
      ...{ id: 'attempt_1', tenantId: 't1', customerId: 'cus_1', request: '', until: new Date(0) },
      ...{ askedAt: null, stripeFailedAt: null, told: false, unclear: false, charged },
    });

    it.each([
      ['a clear no before anything could charge', false, PAYER_IS_BUSY_MESSAGE, 0],
      ['no clear no once a payment was asked for', true, PAYMENT_UNCONFIRMED_MESSAGE, 1],
    ])('is %s', async (_name, charged, message, times) => {
      const work = mayHaveCharged(payment(charged), async () => valueOf(heldBack));
      await expect(work).rejects.toThrow(message);
      const told = alarms().filter((one) => one === 'A checkout ended without a known result');
      expect(told).toHaveLength(times);
    });

    it('says nothing about the earlier request for the same payment', async () => {
      stripe.sendSubscription.mockResolvedValue(silent);
      await buy();
      stripe.subscriptionForm.mockImplementation(() => db.attempts[0]!.request as string);
      stripe.sendSubscription.mockResolvedValue(heldBack);
      expect(await buy()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    });
  });

  it.each([
    ['the card', 'attachPaymentMethod'],
    ['the purchase', 'sendSubscription'],
  ] as const)('starts nothing when the request for %s was held back', async (_name, request) => {
    const heldBack = failed('STRIPE_NOT_SENT', { message: 'The request was not sent to Stripe' });
    stripe[request].mockResolvedValue(heldBack as never);
    expect(await buy()).toBe(PAYER_IS_BUSY_MESSAGE);
    // Nothing was asked, so nobody waits for an answer.
    expect(stripe.sendSubscription.mock.calls.length).toBeLessThan(2);
    expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
    expect(alarms()).toEqual([]);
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

  describe('the customer', () => {
    const buyer = { userId: 'u1', tenantId: 't1', email: 'a@example.invalid' };
    const customer = async () => {
      const result = customerOf(db as never, stripe as never, buyer).catch((e: Error) => e.message);
      await vi.advanceTimersByTimeAsync(5_000);
      return result;
    };

    it('is asked for with one key by two checkouts at once, so Stripe makes one', async () => {
      const byKey = new Map<string, string>();
      stripe.createCustomer.mockImplementation(async (_params: object, key: string) => {
        if (!byKey.has(key)) byKey.set(key, `cus_${byKey.size + 1}`);
        return ok({ id: byKey.get(key)! });
      });
      expect(await Promise.all([customer(), customer()])).toEqual(['cus_1', 'cus_1']);
      expect(stripe.createCustomer).toHaveBeenCalledTimes(2);
      expect(byKey.size).toBe(1);
    });

    it('is asked for with a new key when Stripe failed, which repeats itself for the old one', async () => {
      stripe.createCustomer.mockResolvedValueOnce(silent).mockResolvedValue(ok({ id: 'cus_2' }));
      expect(await customer()).toBe('cus_2');
      const used = stripe.createCustomer.mock.calls.map(([, key]) => key);
      expect(new Set(used).size).toBe(2);
    });

    it('is the one another tab stored meanwhile', async () => {
      stripe.createCustomer.mockResolvedValue(silent);
      db.user.findUnique
        .mockResolvedValueOnce(null)
        .mockResolvedValue({ stripeCustomerId: 'cus_1' } as never);
      expect(await customer()).toBe('cus_1');
      expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
    });

    it('is not asked for twice when Stripe refuses it', async () => {
      stripe.createCustomer.mockResolvedValue(failed('STRIPE_INVALID_REQUEST'));
      expect(await customer()).toBe('no');
      expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
    });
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
