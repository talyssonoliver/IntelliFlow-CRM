/** Who may end a held checkout by hand. What it does is in one-subscription.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billingRouter } from '../billing.router';
import { createTenantScopedPrisma } from '../../../security/tenant-context';
import { requestOf } from '../plan-change-request';
import { PAYMENT_HELD_MESSAGE, PLAN_CHANGE_NOT_CLOSED_MESSAGE } from '@intelliflow/validators';
import { checkoutDb } from './checkout-db';
import { fakeStripePlan } from './stripe-plan-fake';

// The scoped client is the plain one in unit tests, so what is asked for is what can be checked.
vi.mock('../../../security/tenant-context', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../security/tenant-context')>();
  return { ...actual, createTenantScopedPrisma: vi.fn(actual.createTenantScopedPrisma) };
});

const OPERATOR = 'operator@example.invalid';
/** A workspace id of the right format. */
const workspace = (n: number) => `c${String(n).repeat(24)}`;
const held = { tenantId: workspace(1), attemptId: 'attempt_1' };

const syncModulesToPlan = vi.fn();

function caller(email: string, db: ReturnType<typeof checkoutDb>, more: object = {}) {
  const own = { tenantId: workspace(9), emailVerified: true };
  const user = { userId: 'u9', email, role: 'ADMIN', ...own, ...more };
  const container = { get: () => ({ syncModulesToPlan }) };
  return billingRouter.createCaller({ user, prisma: db, container } as never);
}

/** What Stripe has for the attempt. */
function stripeHas(status: string) {
  const subscription = {
    id: 'sub_1',
    status,
    customer: 'cus_1',
    current_period_end: 1_800_000_000,
    items: { data: [{ id: 'si_1', price: { id: 'price_pro' } }] },
    metadata: { tenantId: held.tenantId, attemptId: held.attemptId },
  };
  vi.mocked(fetch).mockImplementation(async (url) => {
    const isOne = String(url).includes('/subscriptions/sub_1');
    return new Response(JSON.stringify(isOne ? subscription : { data: [subscription] }));
  });
  return subscription;
}

describe('billing.releaseHeldCheckout', () => {
  let db: ReturnType<typeof checkoutDb>;
  beforeEach(() => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', OPERATOR);
    vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
    syncModulesToPlan.mockReset().mockResolvedValue([]);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ data: [] })))
    );
    db = checkoutDb();
    const anHourAgo = new Date(Date.now() - 60 * 60_000);
    db.attempts.push({
      id: held.attemptId,
      tenantId: held.tenantId,
      state: 'ASKING',
      stripeCustomerId: 'cus_1',
      request: '',
      workedOnUntil: anHourAgo,
      askedAt: anHourAgo,
      stripeFailedAt: anHourAgo,
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ends the hold for a platform operator, and writes down who did it', async () => {
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toMatchObject({
      released: true,
    });
    expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
    expect(console.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ by: 'u9' })
    );
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('puts back what a plan change had taken off the plan', async () => {
    const stripe = fakeStripePlan();
    stripe.planCard = 'pm_admin';
    const change = {
      ...{ subscriptionId: 'sub_1', itemId: 'si_1', priceId: 'price_pro', quantity: 1 },
      ...{ prorationDate: 1, planned: { priceId: 'price_starter', quantity: 1 } },
      ...{ otherCard: 'own', cards: { paying: 'pm_admin', ofPlan: 'pm_plan' } },
    };
    db.attempts[0]!.request = requestOf(change);
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toMatchObject({
      released: true,
    });
    expect(stripe.planCard).toBe('pm_plan');
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 }, card: 'pm_plan' });
  });

  describe('a plan change', () => {
    const target = { priceId: 'price_pro', quantity: 1 };
    const change = {
      ...{ subscriptionId: 'sub_1', itemId: 'si_1', ...target, prorationDate: 1 },
      ...{ from: { priceId: 'price_starter', quantity: 1 }, billBefore: 'in_0' },
    };
    let stripe: ReturnType<typeof fakeStripePlan>;
    beforeEach(() => {
      vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
      vi.spyOn(console, 'error').mockImplementation(() => {});
      stripe = fakeStripePlan();
      stripe.invoice = { id: 'in_1', status: 'open', payment: 'requires_action', amount: 1 };
    });

    it('that waits at the bank can not be paid after the release', async () => {
      stripe.pending = { price: 'price_pro', quantity: 1 };
      db.attempts[0]!.request = requestOf(change);
      await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toMatchObject({
        released: true,
        plannedChangeLost: false,
      });
      expect(stripe.invoice.status).toBe('void');
      expect(stripe.pending).toBeNull();
      expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
    });

    it('that is being paid at this moment stays open', async () => {
      stripe.pending = { price: 'price_pro', quantity: 1 };
      stripe.invoice.payment = 'processing';
      db.attempts[0]!.request = requestOf({
        ...change,
        prorationDate: Math.floor(Date.now() / 1_000) - 3_600,
      });
      await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).rejects.toThrow(
        PAYMENT_HELD_MESSAGE
      );
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
      expect(stripe.invoice.status).toBe('open');
    });

    it('says so when the smaller plan of the customer could not be put back', async () => {
      stripe.refuseRequest = (request) =>
        request.startsWith('POST /subscription_schedules') ? { status: 400 } : undefined;
      const planned = { priceId: 'price_starter', quantity: 1 };
      const from = { priceId: 'price_starter_year', quantity: 1 };
      stripe.plan = { price: 'price_starter_year', quantity: 1 };
      db.attempts[0]!.request = requestOf({ ...change, from, planned });
      await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toMatchObject({
        released: true,
        plannedChangeLost: true,
      });
    });

    it('gives the workspace its plan when it was paid after all', async () => {
      stripe.plan = { price: 'price_pro', quantity: 1 };
      stripe.invoice.status = 'paid';
      stripe.metadata = { tenantId: held.tenantId };
      db.attempts[0]!.request = requestOf(change);
      await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toEqual({
        ...{ released: false, stripeSubscriptionId: 'sub_1', status: 'active' },
        ...{ planSwitchedOn: true, plannedChangeLost: false },
      });
      expect(db.attempts).toMatchObject([{ state: 'SETTLED' }]);
    });
  });

  it('is not called ended while something of it is still to be put right', async () => {
    vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const stripe = fakeStripePlan({ price: 'price_pro', quantity: 1 });
    Object.assign(stripe, { metadata: { tenantId: held.tenantId }, defaultCard: 'pm_admin' });
    // The customer has chosen another card since, and Stripe does not take it for the plan.
    stripe.customerMetadata = { defaultCardChoice: 'choice_2' };
    stripe.refuseRequest = (request) => (request === 'CARD pm_admin' ? { status: 400 } : undefined);
    db.attempts[0]!.request = requestOf({
      ...{ subscriptionId: 'sub_1', itemId: 'si_1', priceId: 'price_pro', quantity: 1 },
      ...{ prorationDate: 1, billBefore: '', choice: 'choice_1' },
    });
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).rejects.toThrow(
      PLAN_CHANGE_NOT_CLOSED_MESSAGE
    );
    expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
  });

  it('switches the plan on when the payment had gone through', async () => {
    stripeHas('active');
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toEqual({
      released: false,
      stripeSubscriptionId: 'sub_1',
      status: 'active',
      planSwitchedOn: true,
      plannedChangeLost: false,
    });
    expect(syncModulesToPlan).toHaveBeenCalledWith(held.tenantId, 'PROFESSIONAL');
  });

  it('gives the plan Stripe has now when it changes during the release', async () => {
    vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
    const subscription = stripeHas('active');
    syncModulesToPlan.mockImplementationOnce(async () => {
      subscription.items.data[0]!.price.id = 'price_starter';
      return [];
    });
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toMatchObject({
      planSwitchedOn: true,
    });
    expect(syncModulesToPlan.mock.calls.at(-1)).toEqual([held.tenantId, 'STARTER']);
  });

  it('says so when the plan of a paid subscription could not be switched on', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    syncModulesToPlan.mockRejectedValue(new Error('db down'));
    stripeHas('active');
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toMatchObject({
      released: false,
      planSwitchedOn: false,
    });
  });

  it('gives no plan for a subscription that was never paid, and lets the workspace buy', async () => {
    stripeHas('incomplete');
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toEqual({
      released: true,
      stripeSubscriptionId: 'sub_1',
      status: 'incomplete',
      planSwitchedOn: false,
      plannedChangeLost: false,
    });
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('works in the workspace that is named, not in the one of the operator', async () => {
    await caller(OPERATOR, db).releaseHeldCheckout(held);
    expect(createTenantScopedPrisma).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ tenantId: held.tenantId })
    );
  });

  it.each([workspace(9), workspace(2)])('finds nothing in workspace %s', async (other) => {
    await expect(
      caller(OPERATOR, db).releaseHeldCheckout({ ...held, tenantId: other })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['acme', `${held.tenantId} `, `${held.tenantId}'`])(
    'says so when "%s" is not a workspace id',
    async (tenantId) => {
      // The scoped client steps aside under Vitest; customers get the one that checks the id.
      vi.stubEnv('VITEST', 'false');
      vi.stubEnv('NODE_ENV', 'production');
      await expect(
        caller(OPERATOR, db).releaseHeldCheckout({ ...held, tenantId })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This is not a workspace id. Copy the tenantId from the alert.',
      });
      expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
      expect(fetch).not.toHaveBeenCalled();
    }
  );

  it.each([
    ["the workspace's own admin", 'admin@example.invalid', { tenantId: held.tenantId }],
    ['the admin of another workspace', 'admin@example.invalid', {}],
    ['an operator whose email is not confirmed', OPERATOR, { emailVerified: false }],
    ['an operator who acts in another workspace', OPERATOR, { homeTenantId: workspace(8) }],
  ])('refuses %s', async (_who, email, more) => {
    await expect(caller(email, db, more).releaseHeldCheckout(held)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
