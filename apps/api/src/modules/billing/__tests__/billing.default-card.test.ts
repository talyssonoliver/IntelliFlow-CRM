/**
 * One card pays for everything a customer has: their default in Stripe and the plans that name a
 * card, also when it is changed twice at the same moment (#1697). Stripe is faked at the network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billingRouter, clearBillingCache } from '../billing.router';
import { checkoutDb } from './checkout-db';

interface Plan {
  id: string;
  status: string;
  default_payment_method: string;
  metadata?: Record<string, string>;
}

/** `before` runs ahead of an answer: what another request does at that moment. */
function fakeStripe(plans: Plan[], cards = ['pm_old', 'pm_a', 'pm_b']) {
  const state = {
    plans,
    cards,
    defaultCard: 'pm_old',
    before: async (_method: string, _path: string) => {},
  };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const answer = (method: string, path: string, form: URLSearchParams): Response => {
    const [, kind, id, action] = path.split('/');
    if (kind === 'payment_methods') {
      if (action === 'detach') state.cards = state.cards.filter((card) => card !== id);
      return reply({ id, type: 'card' });
    }
    if (kind === 'customers' && action === 'payment_methods') {
      return reply({ data: state.cards.map((card) => ({ id: card, type: 'card' })) });
    }
    if (kind === 'customers') {
      state.defaultCard = form.get('invoice_settings[default_payment_method]') ?? state.defaultCard;
      return reply({ id, invoice_settings: { default_payment_method: state.defaultCard } });
    }
    if (method === 'GET') return reply({ data: state.plans });
    const plan = state.plans.find((one) => one.id === id)!;
    if (plan.status === 'incomplete' || plan.status === 'canceled') {
      return reply({ error: { message: `A subscription that is ${plan.status} cannot` } }, 400);
    }
    plan.default_payment_method = form.get('default_payment_method')!;
    return reply(plan);
  };
  vi.stubGlobal('fetch', async (input: string, init: { method: string; body?: string }) => {
    const url = new URL(input);
    const path = url.pathname.replace('/v1', '');
    await state.before(init.method, path);
    if (path === '/payment_methods') {
      return answer(init.method, '/customers/cus_1/payment_methods', new URLSearchParams());
    }
    return answer(init.method, path, new URLSearchParams(init.body ?? ''));
  });
  return state;
}

const caller = () =>
  billingRouter.createCaller({
    user: {
      userId: 'u1',
      email: 'a@example.invalid',
      role: 'ADMIN',
      tenantId: 't1',
      stripeCustomerId: 'cus_1',
      emailVerified: true,
    },
    prisma: checkoutDb(),
  } as never);
const makeDefault = (paymentMethodId: string) =>
  caller().updatePaymentMethod({ paymentMethodId, setAsDefault: true });
const plan = (id: string, status = 'active'): Plan => ({
  id,
  status,
  default_payment_method: 'pm_old',
});
const cardsOf = ({ plans }: { plans: Plan[] }) => plans.map((one) => one.default_payment_method);

describe('the card a customer pays with', () => {
  beforeEach(() => {
    clearBillingCache();
    vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ['before its first plan is moved', '/subscriptions/sub_1'],
    ['between two plans', '/subscriptions/sub_2'],
  ])('is the same everywhere when another change runs %s', async (_name, moment) => {
    const stripe = fakeStripe([plan('sub_1'), plan('sub_2')]);
    stripe.before = async (method, path) => {
      if (method !== 'POST' || path !== moment) return;
      stripe.before = async () => {};
      await makeDefault('pm_b');
    };
    await makeDefault('pm_a');
    expect(stripe.defaultCard).toBe('pm_b');
    expect(cardsOf(stripe)).toEqual(['pm_b', 'pm_b']);
  });

  it('says so when the changes do not come to an end', async () => {
    const stripe = fakeStripe([plan('sub_1')]);
    let turn = 0;
    stripe.before = async (method, path) => {
      if (method === 'POST' && path === '/subscriptions/sub_1') {
        stripe.defaultCard = turn++ % 2 ? 'pm_a' : 'pm_b';
      }
    };
    await expect(makeDefault('pm_a')).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('is changed when a checkout was left unfinished, which Stripe does not let us change', async () => {
    const stripe = fakeStripe([plan('sub_open', 'incomplete'), plan('sub_1')]);
    await expect(makeDefault('pm_a')).resolves.toMatchObject({ success: true });
    expect(cardsOf(stripe)).toEqual(['pm_old', 'pm_a']);
  });

  it('is changed for the other plans when one cannot be, and the customer hears of it', async () => {
    const stripe = fakeStripe([plan('sub_1'), plan('sub_2')]);
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
      input.endsWith('/subscriptions/sub_1')
        ? new Response(JSON.stringify({ error: { message: 'not now' } }), { status: 500 })
        : real(input, init)
    );
    await expect(makeDefault('pm_a')).rejects.toThrow('not now');
    expect(cardsOf(stripe)).toEqual(['pm_old', 'pm_a']);
  });

  it('is not removed when it becomes the default at that moment', async () => {
    const stripe = fakeStripe([{ ...plan('sub_1'), default_payment_method: 'pm_a' }]);
    stripe.before = async (method, path) => {
      if (method !== 'POST' || path !== '/subscriptions/sub_1') return;
      stripe.before = async () => {};
      await makeDefault('pm_a');
    };
    await expect(caller().removePaymentMethod({ paymentMethodId: 'pm_a' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(stripe.cards).toContain('pm_a');
    expect(stripe.defaultCard).toBe('pm_a');
  });
});
