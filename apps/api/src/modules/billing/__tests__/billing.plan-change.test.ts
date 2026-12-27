/**
 * Plan changes (#1239): the server resolves plan + billing period to the Stripe price,
 * refuses a raw price that isn't a plan, and refuses a plan change while the last payment
 * hasn't gone through. Also: Stripe's refusal of a promotion code reads as an invalid code.
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import {
  INVALID_PROMOTION_CODE_MESSAGE,
  PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE,
} from '@intelliflow/validators';
import { billingRouter, clearBillingCache, planTierForPriceId } from '../billing.router';
import type { UserSession } from '../../../context';
import { chargedChanges, SHOWN_PRICE, shownFor } from './charged-change-mock';
import { checkoutDb } from './checkout-db';

const ok = <T>(value: T) => ({ isSuccess: true, isFailure: false, value });
/** Stripe read the request and refused it. Without a code the outcome is unknown. */
const fail = (message: string, code = 'STRIPE_INVALID_REQUEST') => ({
  isSuccess: false,
  isFailure: true,
  error: { message, code },
});

const stripe = {
  listSubscriptions: vi.fn(),
  updateSubscription: vi.fn(),
  attachPaymentMethod: vi.fn(),
  updateCustomer: vi.fn(),
  createSubscription: vi.fn(),
  findActivePromotionCode: vi.fn(),
  getPriceProductId: vi.fn(),
};

const charged = chargedChanges(stripe);
class MockStripeAdapter {
  getPrice = charged.getPrice;
  previewPlanChange = charged.previewPlanChange;
  previewNextPeriod = charged.previewNextPeriod;
  getSubscription = charged.getSubscription;
  chargePlanChange = charged.chargePlanChange;
  listSubscriptions = stripe.listSubscriptions;
  updateSubscription = stripe.updateSubscription;
  getPaymentMethod = async () => ok({});
  attachPaymentMethod = stripe.attachPaymentMethod;
  updateCustomer = stripe.updateCustomer;
  getCustomer = async (id: string) => ok({ id });
  hasWaitingItem = async () => ok(false);
  // What checkout sends reaches createSubscription as the order it was made from.
  subscriptionForm = (order: object) => JSON.stringify(order);
  sendSubscription = (form: string) => stripe.createSubscription(JSON.parse(form));
  findActivePromotionCode = stripe.findActivePromotionCode;
  getPriceProductId = stripe.getPriceProductId;
}

vi.mock('@intelliflow/adapters', () => ({ StripeAdapter: MockStripeAdapter }));

const caller = () =>
  billingRouter.createCaller({
    user: {
      userId: 'user_1',
      email: 'owner@example.invalid',
      role: 'ADMIN',
      tenantId: 'tenant_1',
      stripeCustomerId: 'cus_1',
      emailVerified: true,
    } as UserSession,
    prisma: checkoutDb(),
  } as never);

const sub = (status: string, itemId: string | null = 'si_1') => ({
  id: 'sub_1',
  status,
  customerId: 'cus_1',
  priceId: 'price_starter_monthly',
  itemId: itemId ?? undefined,
  quantity: 5,
  metadata: { tenantId: 'tenant_1' },
});

describe('updateSubscription — plan change (#1239)', () => {
  const originalKey = process.env.STRIPE_SECRET_KEY;
  beforeAll(() => {
    // Never used to reach Stripe: the adapter is mocked.
    process.env.STRIPE_SECRET_KEY = 'x'.repeat(16);
  });
  afterAll(() => {
    if (originalKey === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = originalKey;
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearBillingCache();
    vi.unstubAllEnvs();
    vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter_monthly');
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro_monthly');
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_ANNUAL', 'price_pro_annual');
    stripe.listSubscriptions.mockResolvedValue(ok([sub('active')]));
    stripe.updateSubscription.mockResolvedValue(ok({ id: 'sub_1', status: 'active' }));
  });

  it.each([
    ['monthly', 'price_pro_monthly'],
    ['annual', 'price_pro_annual'],
  ] as const)('resolves the plan and the %s period to the Stripe price', async (cycle, price) => {
    await caller().updateSubscription({
      ...{ planId: 'professional', billingCycle: cycle },
      expected: shownFor(1),
    });

    // The existing plan item is named, so Stripe replaces it instead of adding a second one.
    expect(stripe.updateSubscription).toHaveBeenCalledWith(
      'sub_1',
      expect.objectContaining({ itemId: 'si_1', priceId: price })
    );
  });

  it('brings a plan with another quantity to one with its next change', async () => {
    await caller().updateSubscription({ planId: 'professional', expected: shownFor(1) });

    expect(stripe.updateSubscription.mock.calls[0][1].quantity).toBe(1);
  });

  it('charges one plan per workspace whatever quantity is sent', async () => {
    const order = { planId: 'professional', quantity: 8, expected: shownFor(1) };
    await caller().updateSubscription(order);

    expect(stripe.updateSubscription.mock.calls[0][1].quantity).toBe(1);
  });

  it('takes a quantity alone for no change at all', async () => {
    const seats: object = { quantity: 8, expected: shownFor(8) };
    await expect(caller().updateSubscription(seats)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(caller().previewPlanChange(seats)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it('defaults to monthly when no period is given', async () => {
    await caller().updateSubscription({ planId: 'professional', expected: shownFor(1) });

    expect(stripe.updateSubscription.mock.calls[0][1].priceId).toBe('price_pro_monthly');
  });

  it('refuses a raw price that is not one of the plans', async () => {
    await expect(caller().updateSubscription({ priceId: 'price_anything' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it('refuses a raw price that is no longer sold, though its plan is still known', async () => {
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_OLD', 'price_pro_2024');
    await expect(caller().updateSubscription({ priceId: 'price_pro_2024' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
    expect(planTierForPriceId('price_pro_2024')).toBe('PROFESSIONAL');
  });

  it('still accepts a raw price that is a configured plan price', async () => {
    await caller().updateSubscription({ priceId: 'price_pro_annual', expected: shownFor(1) });

    expect(stripe.updateSubscription.mock.calls[0][1].priceId).toBe('price_pro_annual');
  });

  it('refuses both a plan and a price at once', async () => {
    await expect(
      caller().updateSubscription({ planId: 'professional', priceId: 'price_pro_monthly' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it.each(['past_due', 'unpaid', 'incomplete'])(
    'asks for the payment method first when the subscription is %s',
    async (status) => {
      stripe.listSubscriptions.mockResolvedValue(ok([sub(status)]));

      await expect(
        caller().updateSubscription({ planId: 'professional', billingCycle: 'monthly' })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE,
      });
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    }
  );

  it('sends a paused subscription to support, not to the payment method', async () => {
    stripe.listSubscriptions.mockResolvedValue(ok([sub('paused')]));

    await expect(caller().updateSubscription({ planId: 'professional' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
    });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });
  it('refuses a plan change when the subscription has no item to change, rather than adding one', async () => {
    stripe.listSubscriptions.mockResolvedValue(ok([sub('active', null)]));

    await expect(
      caller().updateSubscription({ planId: 'professional', billingCycle: 'monthly' })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it('can still cancel at period end without an item id', async () => {
    const plan = { ...sub('active', null), cancelAtPeriodEnd: false };
    stripe.listSubscriptions.mockResolvedValue(ok([plan]));
    stripe.updateSubscription.mockImplementation(async () => {
      plan.cancelAtPeriodEnd = true;
      return ok(plan);
    });

    await caller().updateSubscription({ cancelAtPeriodEnd: true });

    // The adapter reads cancelAtPeriodEnd: a snake_case key would be dropped before Stripe.
    expect(stripe.updateSubscription.mock.calls[0][1]).toMatchObject({ cancelAtPeriodEnd: true });
    expect(stripe.updateSubscription.mock.calls[0][1]).not.toHaveProperty('cancel_at_period_end');
  });

  it('passes false through to reactivate a subscription set to cancel', async () => {
    await caller().updateSubscription({ cancelAtPeriodEnd: false });

    expect(stripe.updateSubscription.mock.calls[0][1].cancelAtPeriodEnd).toBe(false);
  });
  it('still says there is no subscription when the only one has ended', async () => {
    stripe.listSubscriptions.mockResolvedValue(ok([sub('canceled')]));

    await expect(caller().updateSubscription({ planId: 'professional' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('createCheckoutSubscription — Stripe refuses the code (#1239)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearBillingCache();
    vi.unstubAllEnvs();
    process.env.STRIPE_SECRET_KEY = 'x'.repeat(16);
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro_monthly');
    stripe.attachPaymentMethod.mockResolvedValue(ok({ id: 'pm_1' }));
    stripe.updateCustomer.mockResolvedValue(ok({ id: 'cus_1' }));
    stripe.listSubscriptions.mockResolvedValue(ok([]));
    stripe.findActivePromotionCode.mockResolvedValue(
      ok({ id: 'promo_1', customerId: null, productIds: null })
    );
  });

  const checkout = (promotionCode?: string) =>
    caller().createCheckoutSubscription({
      planId: 'professional',
      billingCycle: 'monthly',
      paymentMethodId: 'pm_1',
      expected: SHOWN_PRICE,
      ...(promotionCode ? { promotionCode } : {}),
    });

  it("reads Stripe's refusal of a code as an invalid code", async () => {
    stripe.createSubscription.mockResolvedValue(
      fail(
        'This promotion code cannot be redeemed because the associated customer has prior transactions.'
      )
    );

    await expect(checkout('FIRSTONLY')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: INVALID_PROMOTION_CODE_MESSAGE,
    });
  });

  it("keeps Stripe's own message for a failure that isn't about the code", async () => {
    stripe.createSubscription.mockResolvedValue(fail('This price is not active.'));

    await expect(checkout('FOUNDING100')).rejects.toMatchObject({
      message: 'This price is not active.',
    });
  });

  it('keeps the message when no code was used, whatever it says', async () => {
    stripe.createSubscription.mockResolvedValue(fail('No such coupon on this account'));

    await expect(checkout()).rejects.toMatchObject({ message: 'No such coupon on this account' });
  });
});
