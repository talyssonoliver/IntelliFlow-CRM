/**
 * Checkout takes the payment and switches the plan on (#1237).
 *
 * The real Stripe adapter runs here against a fake Stripe at the network edge, because the fault
 * was between the two: the router passed the card and the adapter dropped it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StripeAdapter } from '@intelliflow/adapters';
import {
  CARD_NOT_CHARGED_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  PURCHASE_BY_HAND_MESSAGE,
} from '@intelliflow/validators';
import { billingRouter, clearBillingCache } from '../billing.router';
import type { UserSession } from '../../../context';
import { captureException } from '../../../tracing/sentry';
import { SHOWN_PRICE } from './charged-change-mock';
import { checkoutDb } from './checkout-db';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

type Form = Record<string, string>;
interface Call {
  path: string;
  form: Form;
}

/** The subscription as Stripe has it now. */
let inStripe: Record<string, unknown> | undefined;
/** What the same person pays for in other workspaces. */
let elsewhere: { id: string; default_payment_method: string }[] = [];
/** What the first bill comes to, before credit. */
let firstBill = 100;
/** What the customer has to pay, less than zero for credit, and what was added to their next bill. */
let balance = 0;
let waiting: object[] | undefined = [];
/** Whose the entered card is: null for a new one, and undefined when Stripe does not know it. */
let cardOf: string | null | undefined = 'cus_1';
const pricedAt = (id: string) => ({ data: [{ id: 'si_1', quantity: 1, price: { id } }] });

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const labelsIn = (form: Form) =>
  Object.fromEntries(
    Object.entries(form).flatMap(([field, value]) => {
      const name = /^metadata\[(.+)\]$/.exec(field)?.[1];
      return name ? [[name, value]] : [];
    })
  );

const BILL = { paid: 'paid', declined: 'open', 'bank-approval': 'open' };
/** A Stripe that charges a new subscription only when it, or the customer, names a card. */
function fakeStripe(
  outcome: 'paid' | 'declined' | 'bank-approval' = 'paid',
  metadata: Record<string, string> = {},
  customersCard?: string,
  chosenCard?: string
) {
  const calls: Call[] = [];
  let defaultCard: string | undefined = customersCard;
  inStripe = undefined;
  elsewhere = [];
  const customer = () => ({
    id: 'cus_1',
    balance,
    invoice_settings: { default_payment_method: defaultCard ?? null },
    metadata: chosenCard ? { defaultCardChoice: 'choice_2' } : {},
  });
  const read = (path: string) => {
    if (path === '/subscriptions/sub_1') return reply(inStripe);
    if (path === '/customers/cus_1') return reply(customer());
    if (path === '/invoiceitems') return reply({ data: waiting });
    if (path === '/payment_methods/pm_card') {
      if (cardOf === undefined) return reply({ error: { code: 'resource_missing' } }, 404);
      return reply({ id: 'pm_card', type: 'card', customer: cardOf });
    }
    return reply({ data: [...elsewhere, ...(inStripe ? [inStripe] : [])] });
  };
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string }) => {
    const path = new URL(url).pathname.replace('/v1', '');
    const form = Object.fromEntries(new URLSearchParams(init.body ?? '')) as Form;
    if (path.startsWith('/prices/')) {
      const recurring = { interval: 'month', interval_count: 1 };
      return reply({ id: path.slice(8), unit_amount: 100, currency: 'gbp', recurring });
    }
    if (init.method === 'GET') return read(path);
    calls.push({ path, form });
    if (path.startsWith('/payment_methods/')) return reply({ id: 'pm_card', type: 'card' });
    if (path === '/customers/cus_1') {
      defaultCard = form['invoice_settings[default_payment_method]'] ?? defaultCard;
      return reply(customer());
    }
    const other = elsewhere.find(({ id }) => path === `/subscriptions/${id}`);
    if (other) {
      other.default_payment_method = form.default_payment_method!;
      return reply(other);
    }
    if (path === '/subscriptions/sub_1') return reply(inStripe);
    if (path === '/subscriptions') {
      const card = form.default_payment_method ?? defaultCard;
      if (!card) {
        return reply({ error: { message: 'This customer has no attached payment source' } }, 400);
      }
      const intent = {
        paid: { status: 'succeeded', client_secret: 'pi_1_s' },
        declined: { status: 'requires_payment_method', client_secret: 'pi_1_s' },
        'bank-approval': { status: 'requires_action', client_secret: 'pi_1_s' },
      }[outcome];
      const expanded = Object.values(form).includes('latest_invoice.payment_intent');
      inStripe = {
        id: 'sub_1',
        customer: 'cus_1',
        default_payment_method: card,
        metadata: { ...labelsIn(form), ...metadata },
        status: outcome === 'paid' ? 'active' : 'incomplete',
        items: pricedAt(form['items[0][price]']!),
        current_period_end: 1_800_000_000,
        latest_invoice: expanded
          ? {
              ...{
                id: 'in_1',
                status: BILL[outcome],
                payment_intent: intent,
              },
              ...{ billing_reason: 'subscription_create', total: firstBill },
            }
          : 'in_1',
      };
      return reply(inStripe);
    }
    return reply({ error: { message: `unexpected ${path}` } }, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const syncModulesToPlan = vi.fn();
const caller = (prisma = checkoutDb()) =>
  billingRouter.createCaller({
    user: {
      userId: 'user_1',
      email: 'owner@example.invalid',
      name: 'Owner',
      role: 'ADMIN',
      tenantId: 'tenant_1',
      stripeCustomerId: 'cus_1',
      emailVerified: true,
    } as UserSession,
    container: { get: () => ({ syncModulesToPlan }) },
    prisma,
  } as never);
const checkout = (planId = 'professional', prisma = checkoutDb()) =>
  caller(prisma).createCheckoutSubscription({
    planId,
    billingCycle: 'monthly',
    paymentMethodId: 'pm_card',
    expected: SHOWN_PRICE,
  });
const created = (calls: Call[]) => calls.filter((call) => call.path === '/subscriptions');

describe('createCheckoutSubscription takes the payment (#1237)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearBillingCache();
    firstBill = 100;
    balance = 0;
    waiting = [];
    cardOf = 'cus_1';
    syncModulesToPlan.mockResolvedValue([]);
    // Never reaches Stripe: the network is faked above.
    vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
    vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it('charges the entered card, and makes it the default only once it paid', async () => {
    const calls = fakeStripe();
    const result = await checkout();
    expect(result).toMatchObject({ subscriptionId: 'sub_1', status: 'active' });
    expect(calls.map((call) => call.path)).toEqual([
      '/payment_methods/pm_card/attach',
      '/subscriptions',
      '/customers/cus_1',
    ]);
    expect(calls[1].form.default_payment_method).toBe('pm_card');
    expect(calls[2].form['invoice_settings[default_payment_method]']).toBe('pm_card');
  });

  it.each([
    ['is new', null, 1],
    ['is the one of another customer', 'cus_9', 0],
    ['is the one of a colleague', 'cus_2', 0],
    ['is not known to Stripe', undefined, 0],
  ])('pays with a card that %s: %s', async (_name, customer, plans) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    cardOf = customer;
    const calls = fakeStripe();
    const answer = await checkout().catch((error: Error) => error.message);
    if (plans === 0) {
      expect(answer).toBe(CARD_NOT_CHARGED_MESSAGE);
      expect(calls).toEqual([]);
    }
    expect(created(calls)).toHaveLength(plans);
  });

  it.each([
    ['higher than', 130, ['A bill was higher than the customer confirmed']],
    ['the same as', 100, []],
    ['lower, with a promotion code, than', 80, []],
  ] as const)('tells us when the first bill is %s the price shown', async (_name, total, told) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    firstBill = total;
    const calls = fakeStripe();
    await expect(checkout()).resolves.toMatchObject({ status: 'active' });
    expect(created(calls)[0]!.form['metadata[confirmedTotal]']).toBe('100');
    const said = vi.mocked(captureException).mock.calls;
    expect(said.map(([error]) => (error as Error).message)).toEqual(told);
    if (told.length === 0) return;
    for (const part of ['tenant_1', 'in_1', '100', '130']) {
      expect(JSON.stringify(said[0]!.slice(1))).toContain(part);
    }
  });
  /** A plan the same person pays for in another workspace. */
  const otherPlan = (id: string, more: object = {}) => ({
    ...{ id, customer: 'cus_1', status: 'active', default_payment_method: 'pm_old' },
    ...{ metadata: { tenantId: 'tenant_2' }, items: pricedAt('price_pro') },
    ...more,
  });

  it('leaves the plans of other workspaces on their card, and the default card too', async () => {
    const calls = fakeStripe('paid', {}, 'pm_old');
    elsewhere.push(otherPlan('sub_other'));
    await checkout();
    expect(calls.map(({ path }) => path)).toEqual([
      '/payment_methods/pm_card/attach',
      '/subscriptions',
    ]);
    expect(calls[1]!.form.default_payment_method).toBe('pm_card');
  });

  it('keeps the card the customer chose while the payment was made', async () => {
    const before = { defaultCardBefore: 'pm_older', defaultCardChoice: 'choice_1' };
    fakeStripe('paid', before, 'pm_newest', 'pm_newest');
    const calls = vi.mocked(fetch).mock.calls as unknown as [string, { body?: string }][];
    await checkout();
    const moved = calls.filter(([url, { body }]) => body && url.endsWith('/subscriptions/sub_1'));
    expect(moved.map(([, { body }]) => body)).toEqual(['default_payment_method=pm_newest']);
    expect(calls.some(([url, { body }]) => body && url.endsWith('/customers/cus_1'))).toBe(false);
  });

  it.each(['declined', 'bank-approval'] as const)(
    'leaves the default card alone when the payment is %s',
    async (outcome) => {
      const calls = fakeStripe(outcome);
      await checkout().catch(() => undefined);
      expect(created(calls)).toHaveLength(1);
      expect(calls.filter(({ path }) => path === '/customers/cus_1')).toEqual([]);
    }
  );

  it.each([
    ['amount', { amount: 99, currency: 'GBP' }, 'monthly'],
    ['currency', { amount: 100, currency: 'USD' }, 'monthly'],
    ['period', { amount: 100, currency: 'GBP' }, 'annual'],
  ] as const)(
    'charges nothing when the %s in Stripe is not what the page shows',
    async (_what, expected, billingCycle) => {
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_ANNUAL', 'price_wrong_period');
      const calls = fakeStripe();
      await expect(
        caller().createCheckoutSubscription({
          ...{ planId: 'professional', billingCycle, paymentMethodId: 'pm_card' },
          expected,
        })
      ).rejects.toThrow(PRICE_CHANGED_MESSAGE);
      expect(calls).toEqual([]);
    }
  );

  it.each([
    ['an amount to pay', 500, []],
    ['something added to the next bill', 0, [{ amount: 500, subscription: null }]],
  ])(
    'sells nothing to a customer who has %s, before the card is touched',
    async (_n, owed, items) => {
      const calls = fakeStripe();
      balance = owed;
      waiting = items;
      const db = checkoutDb();
      await expect(checkout('professional', db)).rejects.toThrow(PURCHASE_BY_HAND_MESSAGE);
      expect(PURCHASE_BY_HAND_MESSAGE).toContain('crm@leangency.com');
      expect(calls).toEqual([]);
      expect(db.attempts).toMatchObject([{ state: 'FAILED' }]);
      // The next try does not have to wait.
      balance = 0;
      waiting = [];
      await expect(checkout('professional', db)).resolves.toMatchObject({ status: 'active' });
    }
  );

  it('sells to a customer who has credit', async () => {
    fakeStripe();
    balance = -500;
    await expect(checkout()).resolves.toMatchObject({ status: 'active' });
  });

  it('charges nothing when Stripe does not say what the customer owes', async () => {
    const calls = fakeStripe();
    waiting = undefined;
    await expect(checkout()).rejects.toThrow();
    expect(calls).toEqual([]);
  });
  it('switches the plan on as soon as the payment went through', async () => {
    fakeStripe();
    await checkout();
    expect(syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'PROFESSIONAL');
  });

  it('leaves the newest plan on when another change ends while it switches this one on', async () => {
    fakeStripe();
    syncModulesToPlan.mockImplementationOnce(async () => {
      inStripe = { ...inStripe, items: pricedAt('price_starter') };
      return [];
    });
    await checkout();
    expect(syncModulesToPlan.mock.calls.at(-1)).toEqual(['tenant_1', 'STARTER']);
  });

  it('never takes the plan of a workspace away while a new one replaces one that ended', async () => {
    const old = { status: 'canceled', items: pricedAt('price_starter') };
    const mine = otherPlan('sub_old', { ...old, metadata: { tenantId: 'tenant_1' } });
    fakeStripe('bank-approval');
    elsewhere.push(mine);
    const db = checkoutDb();
    await expect(checkout('professional', db)).resolves.toMatchObject({ status: 'incomplete' });
    // The export of the workspace starts with the event of an end only: nothing here asks for one.
    expect(syncModulesToPlan).not.toHaveBeenCalled();
    fakeStripe();
    elsewhere.push(mine);
    await checkout('professional', checkoutDb());
    const levels = syncModulesToPlan.mock.calls.map(([, level]) => level);
    expect(new Set(levels)).toEqual(new Set(['PROFESSIONAL']));
  });
  it('gives no plan to this workspace when Stripe names another one', async () => {
    fakeStripe('paid', { tenantId: 'tenant_2' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(checkout()).resolves.toMatchObject({ status: 'active' });
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  describe('when an earlier try turns out to have made the subscription', () => {
    /** The professional plan was asked for a moment ago; Stripe has it as `now`. */
    function madeBefore(now: { status: string; price: string; invoice?: object }) {
      const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16) } as never);
      const metadata = {
        userId: 'user_1',
        tenantId: 'tenant_1',
        planTier: 'PROFESSIONAL',
        attemptId: 'attempt_1',
      };
      const db = checkoutDb();
      const aMomentAgo = new Date(Date.now() - 1_000);
      db.attempts.push({
        id: 'attempt_1',
        tenantId: 'tenant_1',
        state: 'ASKING',
        stripeCustomerId: 'cus_1',
        request: adapter.subscriptionForm({
          customerId: 'cus_1',
          priceId: 'price_pro',
          defaultPaymentMethodId: 'pm_card',
          metadata,
        }),
        workedOnUntil: aMomentAgo,
        askedAt: aMomentAgo,
        stripeFailedAt: null,
      });
      const subscription = {
        id: 'sub_1',
        customer: 'cus_1',
        status: now.status,
        metadata,
        items: pricedAt(now.price),
        current_period_end: 1_800_000_000,
        latest_invoice: now.invoice,
      };
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const isOne = url.includes('/subscriptions/sub_1');
          return new Response(JSON.stringify(isOne ? subscription : { data: [subscription] }));
        })
      );
      return db;
    }

    it('switches on the plan it has now, not the one that was asked for', async () => {
      const db = madeBefore({ status: 'active', price: 'price_starter' });
      await expect(checkout('professional', db)).resolves.toMatchObject({ status: 'active' });
      expect(syncModulesToPlan.mock.calls).toEqual([['tenant_1', 'STARTER']]);
    });

    it('never says "not charged" about one that was paid and is overdue now', async () => {
      const db = madeBefore({ status: 'past_due', price: 'price_pro' });
      await expect(checkout('professional', db)).rejects.toMatchObject({
        message: PAYMENT_UNCONFIRMED_MESSAGE,
      });
      expect(syncModulesToPlan).not.toHaveBeenCalled();
    });

    it('never reports an overdue plan as bought when its renewal waits for the bank', async () => {
      const intent = { status: 'requires_action', client_secret: 'approval' };
      const invoice = { id: 'in_2', status: 'open', payment_intent: intent };
      const db = madeBefore({ status: 'past_due', price: 'price_pro', invoice });
      await expect(checkout('professional', db)).rejects.toMatchObject({
        message: PAYMENT_UNCONFIRMED_MESSAGE,
      });
      expect(syncModulesToPlan).not.toHaveBeenCalled();
    });
  });

  it('still reports the payment when switching the plan on fails: the webhook retries it', async () => {
    fakeStripe();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    syncModulesToPlan.mockRejectedValue(new Error('db down'));
    await expect(checkout()).resolves.toMatchObject({ status: 'active' });
  });

  it('hands over the secret when the bank asks for approval, and keeps the plan off', async () => {
    fakeStripe('bank-approval');
    await expect(checkout()).resolves.toMatchObject({
      status: 'incomplete',
      clientSecret: 'pi_1_s',
    });
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('says the card was not charged when the payment is declined, never success', async () => {
    fakeStripe('declined');
    await expect(checkout()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('was not charged'),
    });
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('refuses before touching the card when a price would not lead back to its plan', async () => {
    // Two plans share a price: a paid subscription could not say which one was bought.
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_starter');
    const calls = fakeStripe();
    await expect(checkout()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(calls).toEqual([]);
  });

  /** Stripe refuses every request to addresses that end with this. */
  function refuseAt(ending: string) {
    const real = globalThis.fetch as unknown as (url: string, init: object) => Promise<Response>;
    vi.stubGlobal('fetch', async (url: string, init: object) =>
      url.endsWith(ending)
        ? new Response(JSON.stringify({ error: { message: 'refused' } }), { status: 400 })
        : real(url, init)
    );
  }

  it('creates nothing when the card cannot be used', async () => {
    const calls = fakeStripe();
    refuseAt('/attach');
    await expect(checkout()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(created(calls)).toEqual([]);
  });

  it('keeps the plan it sold when the card cannot be made the default', async () => {
    fakeStripe();
    refuseAt('/customers/cus_1');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(checkout()).resolves.toMatchObject({ status: 'active' });
    expect(syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'PROFESSIONAL');
  });
});
