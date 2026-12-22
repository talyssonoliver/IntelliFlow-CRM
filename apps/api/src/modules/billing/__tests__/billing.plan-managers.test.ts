/**
 * Who may change a workspace's plan, and which plan that is (#1697).
 *
 * Anyone with a confirmed email may buy; only the workspace's admins may change, pause, cancel or
 * resume. The plan is the workspace's, whoever paid for it, and never another workspace's.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_MANAGERS_ONLY_MESSAGE,
} from '@intelliflow/validators';
import { billingRouter, clearBillingCache } from '../billing.router';
import { checkoutDb } from './checkout-db';

const ok = <T>(value: T) => ({ isSuccess: true, isFailure: false, value });
const fail = (message: string, more: { code?: string; reason?: string } = {}) => ({
  isSuccess: false,
  isFailure: true,
  error: { message, ...more },
});

interface Plan {
  id: string;
  customerId: string;
  status: string;
  priceId: string;
  itemId: string;
  quantity: number;
  currentPeriodEnd: Date;
  metadata: Record<string, string>;
}

const plan = (
  id: string,
  customerId: string,
  tenantId: string,
  over: Partial<Plan> = {}
): Plan => ({
  id,
  customerId,
  status: 'active',
  priceId: 'price_starter_monthly',
  itemId: `si_${id}`,
  quantity: 3,
  currentPeriodEnd: new Date(0),
  metadata: { tenantId },
  ...over,
});

let inStripe: Plan[] = [];
const stripe = {
  listSubscriptions: vi.fn(),
  updateSubscription: vi.fn(),
  cancelSubscription: vi.fn(),
  pauseSubscription: vi.fn(),
  attachPaymentMethod: vi.fn(),
  updateCustomer: vi.fn(),
  createSubscription: vi.fn(),
};

class MockStripeAdapter {
  listSubscriptions = stripe.listSubscriptions;
  updateSubscription = stripe.updateSubscription;
  cancelSubscription = stripe.cancelSubscription;
  pauseSubscription = stripe.pauseSubscription;
  attachPaymentMethod = stripe.attachPaymentMethod;
  updateCustomer = stripe.updateCustomer;
  subscriptionForm = (order: object) => JSON.stringify(order);
  sendSubscription = (form: string) => stripe.createSubscription(JSON.parse(form));
}
vi.mock('@intelliflow/adapters', () => ({ StripeAdapter: MockStripeAdapter }));

const syncModulesToPlan = vi.fn();
const publish = vi.fn();
/** Whoever pays for a plan is in our own table, as the webhook wrote it. */
let payers: { stripeCustomerId: string }[] = [];

function caller(
  user: {
    role?: string;
    stripeCustomerId?: string;
    tenantId?: string;
    emailVerified?: boolean;
  } = {}
) {
  const db = checkoutDb();
  db.stripeSubscription.findMany.mockImplementation((async ({
    where,
  }: {
    where: { tenantId?: string };
  }) => (where.tenantId ? payers : [])) as never);
  return billingRouter.createCaller({
    user: {
      userId: 'user_1',
      email: 'person@example.invalid',
      role: 'ADMIN',
      tenantId: 'tenant_1',
      stripeCustomerId: 'cus_1',
      emailVerified: true,
      ...user,
    },
    container: { get: () => ({ syncModulesToPlan }), adapters: { eventBus: { publish } } },
    prisma: db,
  } as never);
}

type Caller = ReturnType<typeof caller>;
const ACTIONS: [string, (as: Caller) => Promise<unknown>][] = [
  ['change the plan', (as) => as.updateSubscription({ planId: 'professional' })],
  ['resume the plan', (as) => as.updateSubscription({ cancelAtPeriodEnd: false })],
  ['cancel the plan', (as) => as.cancelSubscription({ atPeriodEnd: true })],
  ['pause the plan', (as) => as.pauseSubscription({ durationMonths: 1 })],
];
const changes = () => [
  ...stripe.updateSubscription.mock.calls,
  ...stripe.cancelSubscription.mock.calls,
  ...stripe.pauseSubscription.mock.calls,
];

const originalKey = process.env.STRIPE_SECRET_KEY;
beforeAll(() => {
  // Never reaches Stripe: the adapter is mocked.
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
  vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro_monthly');
  syncModulesToPlan.mockResolvedValue([]);
  payers = [];
  inStripe = [plan('sub_mine', 'cus_1', 'tenant_1')];
  stripe.listSubscriptions.mockImplementation(async (customer: string) =>
    ok(inStripe.filter(({ customerId }) => customerId === customer))
  );
  const changed = async (id: string) => ok(inStripe.find((one) => one.id === id));
  stripe.updateSubscription.mockImplementation(changed);
  stripe.cancelSubscription.mockImplementation(changed);
  stripe.pauseSubscription.mockImplementation(changed);
  stripe.attachPaymentMethod.mockResolvedValue(ok({}));
  stripe.updateCustomer.mockResolvedValue(ok({}));
});

describe('who may do it', () => {
  const others = ['USER', 'SALES_REP', 'MANAGER'];
  it.each(ACTIONS.flatMap(([name, act]) => others.map((role) => [role, name, act] as const)))(
    'a %s may not %s, and hears who can',
    async (role, _name, act) => {
      await expect(act(caller({ role }))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: PLAN_MANAGERS_ONLY_MESSAGE,
      });
      expect(changes()).toEqual([]);
    }
  );

  it.each(ACTIONS)('an admin without a confirmed email may not %s', async (_name, act) => {
    await expect(act(caller({ emailVerified: false }))).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringContaining('verify your email'),
    });
    expect(changes()).toEqual([]);
  });

  it.each(ACTIONS)('an admin may %s', async (_name, act) => {
    await act(caller());
    expect(changes().map(([id]) => id)).toEqual(['sub_mine']);
  });

  it('anyone with a confirmed email may buy', async () => {
    inStripe = [];
    stripe.createSubscription.mockResolvedValue(ok(plan('sub_new', 'cus_1', 'tenant_1')));
    await expect(
      caller({ role: 'USER' }).createCheckoutSubscription({
        planId: 'professional',
        billingCycle: 'monthly',
        paymentMethodId: 'pm_card',
      })
    ).resolves.toMatchObject({ status: 'active' });
  });
});

describe('which plan it is', () => {
  it.each(ACTIONS)(
    'leaves the plan of another workspace alone when asked to %s',
    async (_name, act) => {
      inStripe = [
        plan('sub_elsewhere', 'cus_1', 'tenant_2'),
        plan('sub_mine', 'cus_1', 'tenant_1'),
      ];
      await act(caller());
      expect(changes().map(([id]) => id)).toEqual(['sub_mine']);
    }
  );

  it.each(ACTIONS)(
    'changes nothing when only another workspace has a plan and asked to %s',
    async (_name, act) => {
      inStripe = [plan('sub_elsewhere', 'cus_1', 'tenant_2')];
      await expect(act(caller())).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(changes()).toEqual([]);
    }
  );

  it.each(ACTIONS)(
    'lets an admin %s that a colleague bought, whether or not they pay for one themselves',
    async (_name, act) => {
      payers = [{ stripeCustomerId: 'cus_colleague' }];
      inStripe = [
        plan('sub_elsewhere', 'cus_1', 'tenant_2'),
        plan('sub_theirs', 'cus_colleague', 'tenant_1'),
      ];
      await act(caller());
      await act(caller({ stripeCustomerId: undefined }));
      expect(changes().map(([id]) => id)).toEqual(['sub_theirs', 'sub_theirs']);
    }
  );

  it('names the payer, not the admin, in what it publishes', async () => {
    payers = [{ stripeCustomerId: 'cus_colleague' }];
    inStripe = [plan('sub_theirs', 'cus_colleague', 'tenant_1')];
    await caller().cancelSubscription({ atPeriodEnd: true });
    await caller().pauseSubscription({ durationMonths: 1 });
    expect(publish.mock.calls.map(([event]) => event.customerId)).toEqual([
      'cus_colleague',
      'cus_colleague',
    ]);
  });
});

describe('getSubscription', () => {
  it('shows the plan of this workspace, not another one the person pays for', async () => {
    inStripe = [plan('sub_elsewhere', 'cus_1', 'tenant_2'), plan('sub_mine', 'cus_1', 'tenant_1')];
    expect(await caller().getSubscription()).toMatchObject({ id: 'sub_mine' });
  });

  it('keeps the workspaces of one person apart in its cache', async () => {
    inStripe = [plan('sub_elsewhere', 'cus_1', 'tenant_2'), plan('sub_mine', 'cus_1', 'tenant_1')];
    expect(await caller().getSubscription()).toMatchObject({ id: 'sub_mine' });
    expect(await caller({ tenantId: 'tenant_2' }).getSubscription()).toMatchObject({
      id: 'sub_elsewhere',
    });
    stripe.listSubscriptions.mockClear();
    expect(await caller().getSubscription()).toMatchObject({ id: 'sub_mine' });
    expect(stripe.listSubscriptions).not.toHaveBeenCalled();
  });

  it('shows nothing when the person pays only for another workspace', async () => {
    inStripe = [plan('sub_elsewhere', 'cus_1', 'tenant_2')];
    expect(await caller().getSubscription()).toBeNull();
  });

  it('shows the plan a colleague bought, and the change an admin made to it', async () => {
    payers = [{ stripeCustomerId: 'cus_colleague' }];
    inStripe = [plan('sub_theirs', 'cus_colleague', 'tenant_1')];
    const member = caller({ role: 'USER', stripeCustomerId: undefined });
    expect(await member.getSubscription()).toMatchObject({ id: 'sub_theirs' });
    await caller().updateSubscription({ planId: 'professional' });
    inStripe[0]!.priceId = 'price_pro_monthly';
    expect(await member.getSubscription()).toMatchObject({ priceId: 'price_pro_monthly' });
  });

  it('prefers a plan in use to a first payment that was never made', async () => {
    payers = [{ stripeCustomerId: 'cus_colleague' }];
    inStripe = [
      plan('sub_unfinished', 'cus_1', 'tenant_1', { status: 'incomplete' }),
      plan('sub_overdue', 'cus_colleague', 'tenant_1', { status: 'past_due' }),
    ];
    expect(await caller().getSubscription()).toMatchObject({ id: 'sub_overdue' });
  });

  it('says nothing of a payment a colleague left unfinished: this person can still buy', async () => {
    payers = [{ stripeCustomerId: 'cus_colleague' }];
    inStripe = [plan('sub_unfinished', 'cus_colleague', 'tenant_1', { status: 'incomplete' })];
    expect(await caller().getSubscription()).toBeNull();
  });

  it('is not stopped by a payer from another Stripe account', async () => {
    payers = [{ stripeCustomerId: 'cus_unknown' }];
    stripe.listSubscriptions.mockImplementation(async (customer: string) =>
      customer === 'cus_unknown'
        ? fail('No such customer', { reason: 'resource_missing' })
        : ok(inStripe)
    );
    expect(await caller().getSubscription()).toMatchObject({ id: 'sub_mine' });
  });
});

describe('a plan change whose charge fails', () => {
  it('does not switch the plan on when the card is refused, and says so', async () => {
    stripe.updateSubscription.mockResolvedValue(
      fail('Your card was declined.', { code: 'STRIPE_CARD_ERROR' })
    );
    await expect(caller().updateSubscription({ planId: 'professional' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: PLAN_CHANGE_CARD_REFUSED_MESSAGE,
    });
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it.each(['past_due', 'unpaid', 'incomplete'])(
    'does not switch the plan on when Stripe answers that it is %s',
    async (status) => {
      stripe.updateSubscription.mockResolvedValue(
        ok(plan('sub_mine', 'cus_1', 'tenant_1', { status }))
      );
      await expect(caller().updateSubscription({ planId: 'professional' })).rejects.toMatchObject({
        message: PLAN_CHANGE_CARD_REFUSED_MESSAGE,
      });
      expect(syncModulesToPlan).not.toHaveBeenCalled();
    }
  );

  it.each(['active', 'trialing'])('switches it on when it is %s', async (status) => {
    stripe.updateSubscription.mockResolvedValue(
      ok(plan('sub_mine', 'cus_1', 'tenant_1', { status }))
    );
    await caller().updateSubscription({ planId: 'professional' });
    expect(syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'PROFESSIONAL');
  });

  it('reads the plan again after a change without a clear answer', async () => {
    await caller().getSubscription();
    stripe.updateSubscription.mockResolvedValue(fail('no answer'));
    await expect(caller().updateSubscription({ planId: 'professional' })).rejects.toThrow();
    inStripe[0]!.priceId = 'price_pro_monthly';
    expect(await caller().getSubscription()).toMatchObject({ priceId: 'price_pro_monthly' });
  });
});
