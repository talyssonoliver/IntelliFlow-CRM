/** Who may end a held checkout by hand. What it does is in one-subscription.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billingRouter } from '../billing.router';
import { checkoutDb } from './checkout-db';

const OPERATOR = 'operator@example.invalid';
const held = { tenantId: 't1', attemptId: 'attempt_1' };

const syncModulesToPlan = vi.fn();

function caller(email: string, db: ReturnType<typeof checkoutDb>) {
  const user = { userId: 'u9', email, role: 'ADMIN', tenantId: 't9', emailVerified: true };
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
  vi.mocked(fetch).mockImplementation(
    async () => new Response(JSON.stringify({ data: [subscription] }))
  );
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

  it('switches the plan on when the payment had gone through', async () => {
    stripeHas('active');
    await expect(caller(OPERATOR, db).releaseHeldCheckout(held)).resolves.toEqual({
      released: false,
      stripeSubscriptionId: 'sub_1',
      status: 'active',
      planSwitchedOn: true,
    });
    expect(syncModulesToPlan).toHaveBeenCalledWith('t1', 'PROFESSIONAL');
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
    });
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it("refuses a workspace's own admin", async () => {
    await expect(
      caller('admin@example.invalid', db).releaseHeldCheckout(held)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.attempts).toMatchObject([{ state: 'ASKING' }]);
  });
});
