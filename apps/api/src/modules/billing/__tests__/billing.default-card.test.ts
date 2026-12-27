/**
 * One card pays for everything a customer has: their default in Stripe and the plans that name a
 * card, also when it is changed twice at the same moment (#1697). Stripe is faked at the network.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYER_IS_BUSY_MESSAGE } from '@intelliflow/validators';
import { captureException } from '../../../tracing/sentry';
import {
  billingRouter,
  clearBillingCache,
  settleCardOf,
  settleCardOrLater,
} from '../billing.router';
import { requestOf } from '../plan-change-request';
import { checkoutDb } from './checkout-db';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

interface Plan {
  id: string;
  customer: string;
  status: string;
  default_payment_method?: string;
  pending_update?: object;
  latest_invoice?: object;
  metadata?: Record<string, string>;
}

/** `before` runs ahead of an answer: what another request does at that moment. */
function fakeStripe(plans: Plan[], cards = ['pm_old', 'pm_a', 'pm_b']) {
  const state = {
    plans,
    cards,
    defaultCard: 'pm_old',
    /** What the last choice of a default card left on the customer. */
    metadata: { defaultCardChoice: 'choice_1' } as Record<string, string>,
    before: async (_method: string, _path: string) => {},
  };
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const answer = (method: string, path: string, form: URLSearchParams): Response => {
    const [, kind, id, action] = path.split('/');
    if (kind === 'payment_methods') {
      if (action === 'detach') state.cards = state.cards.filter((card) => card !== id);
      return reply({ id, type: 'card', customer: state.cards.includes(id!) ? 'cus_1' : null });
    }
    if (kind === 'customers' && action === 'payment_methods') {
      return reply({ data: state.cards.map((card) => ({ id: card, type: 'card' })) });
    }
    if (kind === 'customers') {
      state.defaultCard = form.get('invoice_settings[default_payment_method]') ?? state.defaultCard;
      const choice = form.get('metadata[defaultCardChoice]');
      if (choice) state.metadata = { defaultCardChoice: choice };
      const settings = { default_payment_method: state.defaultCard };
      return reply({ id, invoice_settings: settings, metadata: state.metadata });
    }
    if (method === 'GET' && !id) return reply({ data: state.plans });
    const plan = state.plans.find((one) => one.id === id)!;
    if (method === 'GET') return reply(plan);
    if (plan.status === 'incomplete' || plan.status === 'canceled') {
      return reply({ error: { message: `A subscription that is ${plan.status} cannot` } }, 400);
    }
    plan.default_payment_method = form.get('default_payment_method') ?? plan.default_payment_method;
    const label = form.get('metadata[defaultCardBefore]');
    if (label !== null) plan.metadata = { ...plan.metadata, defaultCardBefore: label };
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

/** What somebody else asks for when Stripe hears of this path, and what they are told. */
function whileAt(
  stripe: ReturnType<typeof fakeStripe>,
  moment: string,
  ask: () => Promise<unknown>
) {
  let heard: unknown;
  // Another request: it is not part of the work that Stripe is doing at that moment.
  const elsewhere = AsyncLocalStorage.snapshot();
  stripe.before = async (method, path) => {
    if (method !== 'POST' || path !== moment) return;
    stripe.before = async () => {};
    heard = await elsewhere(ask).catch((error: Error) => error.message);
  };
  return () => heard;
}

let db: ReturnType<typeof checkoutDb>;
const caller = (session: { stripeCustomerId?: string } = { stripeCustomerId: 'cus_1' }) =>
  billingRouter.createCaller({
    user: {
      userId: 'u1',
      email: 'a@example.invalid',
      role: 'ADMIN',
      tenantId: 't1',
      emailVerified: true,
      ...session,
    },
    prisma: db,
  } as never);
const makeDefault = (paymentMethodId: string) =>
  caller().updatePaymentMethod({ paymentMethodId, setAsDefault: true });
const plan = (id: string, status = 'active'): Plan => ({
  ...{ id, customer: 'cus_1' },
  status,
  default_payment_method: 'pm_old',
});
const cardsOf = ({ plans }: { plans: Plan[] }) => plans.map((one) => one.default_payment_method);

describe('the card a customer pays with', () => {
  beforeEach(() => {
    db = checkoutDb();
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
  ])('is the same everywhere: another choice waits its turn %s', async (_name, moment) => {
    const stripe = fakeStripe([plan('sub_1'), plan('sub_2')]);
    const second = whileAt(stripe, moment, () => makeDefault('pm_b'));
    await makeDefault('pm_a');
    expect(second()).toBe(PAYER_IS_BUSY_MESSAGE);
    expect(stripe.defaultCard).toBe('pm_a');
    expect(cardsOf(stripe)).toEqual(['pm_a', 'pm_a']);
    await makeDefault('pm_b');
    expect(cardsOf(stripe)).toEqual(['pm_b', 'pm_b']);
  });

  it.each(['pm_a', 'pm_b'])(
    'is not chosen while a card is removed from the plans: %s',
    async (chosen) => {
      const stripe = fakeStripe([{ ...plan('sub_1'), default_payment_method: 'pm_a' }]);
      const second = whileAt(stripe, '/subscriptions/sub_1', () => makeDefault(chosen));
      await caller().removePaymentMethod({ paymentMethodId: 'pm_a' });
      expect(second()).toBe(PAYER_IS_BUSY_MESSAGE);
      expect(stripe.defaultCard).toBe('pm_old');
      expect(cardsOf(stripe)).toEqual(['pm_old']);
      expect(stripe.cards).not.toContain('pm_a');
    }
  );
  describe('of a purchase the bank has approved', () => {
    /** The plan was bought with pm_a, when the default card was `before`. */
    const bought = (before?: string, more: Record<string, string> = {}): Plan => ({
      ...plan('sub_new'),
      default_payment_method: 'pm_a',
      metadata: {
        ...{ tenantId: 't1', attemptId: 'attempt_new' },
        ...(before && { defaultCardBefore: before, defaultCardChoice: 'choice_1' }),
        ...more,
      },
    });
    const settleCard = () => settleCardOf(db as never, 'sub_new');

    it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused'])(
      'pays for that plan only, and the default stays, beside a plan that is %s',
      async (status) => {
        const stripe = fakeStripe([bought('pm_old'), plan('sub_1', status)]);
        await settleCard();
        expect(stripe.defaultCard).toBe('pm_old');
        expect(cardsOf(stripe)).toEqual(['pm_a', 'pm_old']);
      }
    );

    it('becomes the default when there is no other plan, and a client portal stays as it is', async () => {
      const portal = { ...plan('sub_portal'), metadata: { tenantSlug: 'acme' } };
      const stripe = fakeStripe([
        ...[bought('pm_old'), portal, plan('sub_ended', 'canceled')],
        plan('sub_open', 'incomplete'),
      ]);
      await settleCard();
      expect(stripe.defaultCard).toBe('pm_a');
      expect(cardsOf(stripe)).toEqual(['pm_a', 'pm_old', 'pm_old', 'pm_old']);
    });

    it('is settled once: the same event again does not undo what the customer chose', async () => {
      const stripe = fakeStripe([bought('pm_old')]);
      await settleCard();
      await makeDefault('pm_old');
      await settleCard();
      expect(stripe.defaultCard).toBe('pm_old');
      expect(cardsOf(stripe)).toEqual(['pm_old']);
    });

    it('is settled when the event comes again after Stripe did not take the default', async () => {
      const stripe = fakeStripe([bought('pm_old')]);
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
        init.method === 'POST' && input.endsWith('/customers/cus_1')
          ? new Response(JSON.stringify({ error: { message: 'not now' } }), { status: 500 })
          : real(input, init)
      );
      await expect(settleCard()).rejects.toThrow('not now');
      vi.stubGlobal('fetch', real);
      await settleCard();
      expect(stripe.defaultCard).toBe('pm_a');
      expect(cardsOf(stripe)).toEqual(['pm_a']);
    });

    it.each([
      ['gives way to the one the customer chose meanwhile', 'choice_2', 'pm_b', 'pm_b'],
      ['gives way to the default chosen once more', 'choice_2', 'pm_old', 'pm_old'],
      ['stays on its plan when another purchase set the default', 'choice_1', 'pm_b', 'pm_a'],
    ])('%s', async (_name, choice, now, card) => {
      const inUse = { ...plan('sub_1'), default_payment_method: now };
      const stripe = fakeStripe([bought('pm_old'), inUse]);
      stripe.defaultCard = now;
      stripe.metadata = { defaultCardChoice: choice };
      await settleCard();
      expect(stripe.defaultCard).toBe(now);
      expect(cardsOf(stripe)).toEqual([card, now]);
    });

    it('was bought before choices had names, and one was made since', async () => {
      const stripe = fakeStripe([bought('pm_old', { defaultCardChoice: undefined as never })]);
      await makeDefault('pm_b');
      stripe.plans[0]!.default_payment_method = 'pm_a';
      await settleCard();
      expect(cardsOf(stripe)).toEqual(['pm_b']);
    });

    it('is not done while a change of that plan waits at the bank', async () => {
      const stripe = fakeStripe([{ ...bought('pm_old'), pending_update: { expires_at: 1 } }]);
      stripe.metadata = { defaultCardChoice: 'choice_2' };
      expect(await settleCard()).toBe(false);
      expect(cardsOf(stripe)).toEqual(['pm_a']);
    });

    describe('is written down as settled', () => {
      const row = (more: object = {}) =>
        db.attempts.push({
          ...{ id: 'attempt_new', tenantId: 't1', state: 'SETTLED', request: 'customer=cus_1' },
          ...{ stripeSubscriptionId: 'sub_new', cardSettledAt: null, workedOnUntil: new Date(0) },
          ...more,
        });
      const settledAt = () => db.attempts[0]!.cardSettledAt;
      const news = () => settleCardOrLater(db as never, 'sub_new');
      const keepBusy = () =>
        db.customers.set('cus_1', { holder: '/other', until: Infinity, askedAt: null });

      it('once it is done', async () => {
        fakeStripe([bought('pm_old')]);
        row();
        await news();
        expect(settledAt()).toBeInstanceOf(Date);
      });

      it('later when somebody else works for this customer: Stripe need not tell us again', async () => {
        const stripe = fakeStripe([bought('pm_old')]);
        row();
        keepBusy();
        await news();
        expect(settledAt()).toBeNull();
        expect(stripe.defaultCard).toBe('pm_old');
        db.customers.clear();
        await settleCard();
        expect(stripe.defaultCard).toBe('pm_a');
        expect(settledAt()).toBeInstanceOf(Date);
      });

      it.each([
        ['is told once when its first bill was higher than confirmed', 'subscription_create', 1],
        ['is not measured by the bill of a later change', 'subscription_update', 0],
      ])('and %s', async (_name, reason, times) => {
        vi.mocked(captureException).mockClear();
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const latest_invoice = {
          ...{ id: 'in_1', status: 'paid', billing_reason: reason, total: 8_900 },
        };
        fakeStripe([{ ...bought('pm_old', { confirmedTotal: '7900' }), latest_invoice }]);
        row();
        keepBusy();
        await news();
        expect(captureException).not.toHaveBeenCalled();
        db.customers.clear();
        await news();
        await news();
        expect(captureException).toHaveBeenCalledTimes(times);
      });
      it('once, so later news of the plan changes no card', async () => {
        const stripe = fakeStripe([bought('pm_old'), plan('sub_1')]);
        row();
        await news();
        expect(settledAt()).toBeInstanceOf(Date);
        expect(stripe.defaultCard).toBe('pm_old');
        // The other plan, which had kept the default as it was, is gone.
        stripe.plans.pop();
        await news();
        expect(stripe.defaultCard).toBe('pm_old');
      });

      it('later while another card pays for a change of that plan', async () => {
        const stripe = fakeStripe([{ ...bought('pm_old'), default_payment_method: 'pm_b' }]);
        row();
        const wanted = { itemId: 'si_1', priceId: 'price_pro', quantity: 1, prorationDate: 1 };
        const cards = { paying: 'pm_b', ofPlan: 'pm_a', typed: true };
        db.attempts.push({
          ...{ id: 'attempt_2', tenantId: 't1', state: 'ASKING', stripeCustomerId: 'cus_1' },
          request: requestOf({ subscriptionId: 'sub_new', ...wanted, cards, choice: 'choice_1' }),
          workedOnUntil: new Date(0),
        });
        await news();
        expect(stripe.defaultCard).toBe('pm_old');
        expect(settledAt()).toBeNull();
      });

      it('later while a change of that plan waits at the bank, whatever card was chosen', async () => {
        const stripe = fakeStripe([{ ...bought('pm_old'), pending_update: { expires_at: 1 } }]);
        row();
        await news();
        expect(stripe.defaultCard).toBe('pm_old');
        expect(settledAt()).toBeNull();
      });

      it('later while a change of that plan waits at the bank', async () => {
        const stripe = fakeStripe([{ ...bought('pm_old'), pending_update: { expires_at: 1 } }]);
        stripe.metadata = { defaultCardChoice: 'choice_2' };
        row();
        await news();
        expect(settledAt()).toBeNull();
      });

      it('not before the plan is paid, and at once when it never was', async () => {
        const stripe = fakeStripe([{ ...bought('pm_old'), status: 'incomplete' }]);
        row();
        expect(await settleCard()).toBe(false);
        expect(settledAt()).toBeNull();
        stripe.plans[0]!.status = 'incomplete_expired';
        expect(await settleCard()).toBe(true);
        expect(settledAt()).toBeInstanceOf(Date);
        expect(stripe.defaultCard).toBe('pm_old');
      });

      it.each([
        ['there is no row of the purchase', undefined],
        [
          'only a plan change has that plan',
          {
            request: requestOf({
              subscriptionId: 'sub_new',
              itemId: 'si_1',
              priceId: 'price_pro',
              quantity: 1,
              prorationDate: 1,
            }),
          },
        ],
      ])('by the same event, which has to come again when %s', async (_name, more) => {
        fakeStripe([bought('pm_old')]);
        if (more) row(more);
        keepBusy();
        await expect(news()).rejects.toThrow(PAYER_IS_BUSY_MESSAGE);
      });

      it('not at all when Stripe does not know the plan: the key may be wrong', async () => {
        fakeStripe([bought('pm_old')]);
        vi.stubGlobal('fetch', async () => {
          const error = { message: 'No such subscription', code: 'resource_missing' };
          return new Response(JSON.stringify({ error }), { status: 404 });
        });
        row();
        await expect(news()).rejects.toThrow();
        expect(settledAt()).toBeNull();
      });
    });

    it('was removed meanwhile, so the default card pays for the plan', async () => {
      const stripe = fakeStripe([bought('pm_old')], ['pm_old', 'pm_b']);
      await settleCard();
      expect(stripe.defaultCard).toBe('pm_old');
      expect(cardsOf(stripe)).toEqual(['pm_old']);
    });

    it('is the first default of a customer who had none', async () => {
      const stripe = fakeStripe([bought('none')]);
      stripe.defaultCard = '';
      await settleCard();
      expect(stripe.defaultCard).toBe('pm_a');
    });

    it.each([
      ['was bought before we wrote the default card down', bought()],
      ['is for a client portal', bought('pm_old', { tenantSlug: 'acme' })],
    ])('changes nothing when the plan %s', async (_name, one) => {
      const stripe = fakeStripe([one, plan('sub_1')]);
      await settleCard();
      expect(stripe.defaultCard).toBe('pm_old');
      expect(cardsOf(stripe)).toEqual(['pm_a', 'pm_old']);
    });
  });

  describe('while a plan change is paid with another card', () => {
    const cards = { paying: 'pm_typed', ofPlan: 'pm_old', typed: true };
    const wanted = { itemId: 'si_1', priceId: 'price_pro', quantity: 1, prorationDate: 1 };
    const leftOpen = (choice?: string) =>
      db.attempts.push({
        ...{ id: 'attempt_1', tenantId: 't2', state: 'ASKING', stripeCustomerId: 'cus_1' },
        request: requestOf({ subscriptionId: 'sub_1', ...wanted, cards, choice }),
        workedOnUntil: new Date(Date.now() - 1_000),
      });

    it.each([
      ['is not put on that plan, which gets it when the change ends', 'choice_1', 'pm_typed'],
      ['is put on it when the change could not know of the choice', undefined, 'pm_a'],
    ])('%s', async (_name, choice, card) => {
      const paid = { ...plan('sub_1'), default_payment_method: 'pm_typed' };
      const stripe = fakeStripe([paid, plan('sub_2')]);
      leftOpen(choice);
      await makeDefault('pm_a');
      expect(stripe.defaultCard).toBe('pm_a');
      expect(cardsOf(stripe)).toEqual([card, 'pm_a']);
    });
  });

  describe('as Billing shows it', () => {
    const paysHere = async () =>
      (await caller().getPaymentMethods()).filter((card) => card.paysForPlan).map(({ id }) => id);
    const here = (card?: string, status = 'active') => ({
      ...plan('sub_here', status),
      ...{ default_payment_method: card, metadata: { tenantId: 't1' } },
    });
    const elsewhere = { ...plan('sub_other'), metadata: { tenantId: 't2' } };

    it('is the one the plan of this workspace names, not the default', async () => {
      fakeStripe([elsewhere, here('pm_a')]);
      expect(await paysHere()).toEqual(['pm_a']);
    });

    it('is the default when the plan names none', async () => {
      fakeStripe([here()]);
      expect(await paysHere()).toEqual(['pm_old']);
    });

    it('says when another plan of theirs names it, also one that is not paid at the moment', async () => {
      fakeStripe([here('pm_a'), { ...elsewhere, status: 'past_due' }]);
      const cards = await caller().getPaymentMethods();
      expect(cards.map(({ id, paysElsewhere }) => [id, paysElsewhere])).toEqual([
        ['pm_old', true],
        ['pm_a', false],
        ['pm_b', false],
      ]);
      // Which workspace that is stays with the person who pays: nothing else is said.
      expect(JSON.stringify(cards)).not.toContain('t2');
    });

    it('says so also of a plan elsewhere that names none, which the default pays for', async () => {
      fakeStripe([here('pm_a'), { ...elsewhere, default_payment_method: undefined }]);
      const cards = await caller().getPaymentMethods();
      expect(cards.flatMap(({ id, paysElsewhere }) => (paysElsewhere ? [id] : []))).toEqual([
        'pm_old',
      ]);
    });

    it.each([
      ['has no plan', []],
      ['has a plan that has ended', [here('pm_a', 'canceled')]],
      ['has a plan that waits for its first payment', [here('pm_a', 'incomplete')]],
    ])('is none when the workspace %s', async (_name, plans) => {
      fakeStripe([elsewhere, ...plans]);
      expect(await paysHere()).toEqual([]);
    });
  });

  it('is in the list when only the plan cannot be read, and that list is not kept', async () => {
    const stripe = fakeStripe([
      { ...plan('sub_here'), ...{ default_payment_method: 'pm_a', metadata: { tenantId: 't1' } } },
    ]);
    const logged = vi.spyOn(console, 'warn').mockImplementation(() => {});
    db.stripeSubscription.findMany.mockRejectedValueOnce(new Error('lost'));
    const shown = async () =>
      (await caller().getPaymentMethods()).map(({ id, paysForPlan }) => [id, paysForPlan]);
    const all = stripe.cards;
    expect(await shown()).toEqual(all.map((id) => [id, false]));
    expect(logged).toHaveBeenCalled();
    expect(await shown()).toEqual(all.map((id) => [id, id === 'pm_a']));
    logged.mockRestore();
  });

  describe('for someone who became a customer a moment ago, which their session does not know', () => {
    beforeEach(() => {
      db.user.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_1' } as never);
    });

    it('is in the list at once', async () => {
      fakeStripe([]);
      expect((await caller({}).getPaymentMethods()).map(({ id }) => id)).toContain('pm_old');
    });

    it('can be removed at once', async () => {
      fakeStripe([]);
      expect(await caller({}).removePaymentMethod({ paymentMethodId: 'pm_a' })).toEqual({
        success: true,
      });
    });

    it('is no reason to ask Stripe when they are none', async () => {
      db.user.findUnique.mockResolvedValue({ stripeCustomerId: null } as never);
      vi.stubGlobal('fetch', vi.fn());
      expect(await caller({}).getPaymentMethods()).toEqual([]);
      expect(await caller({}).listInvoices({ page: 1, limit: 10 })).toMatchObject({ total: 0 });
      expect(await caller({}).getBillingInformation()).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it('has a new name for every choice, also of the same card', async () => {
    const stripe = fakeStripe([plan('sub_1')]);
    await makeDefault('pm_a');
    const { defaultCardChoice: first } = stripe.metadata;
    await makeDefault('pm_a');
    expect(first).toMatch(/^[\da-f-]{36}$/);
    expect(stripe.metadata.defaultCardChoice).not.toBe(first);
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

  describe('is not removed', () => {
    const remove = (paymentMethodId: string) => caller().removePaymentMethod({ paymentMethodId });

    it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused'])(
      'while it is the default and a plan is %s, which is charged to it',
      async (status) => {
        const stripe = fakeStripe([plan('sub_1', status)]);
        await expect(remove('pm_old')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
        expect(stripe.cards).toContain('pm_old');
      }
    );

    it('while another plan than the active one names it and there is no default', async () => {
      const unpaid = { ...plan('sub_1', 'past_due'), default_payment_method: 'pm_a' };
      const stripe = fakeStripe([unpaid]);
      stripe.defaultCard = '';
      await expect(remove('pm_a')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(stripe.cards).toContain('pm_a');
    });

    it('from a plan that is not paid at the moment without another card taking its place', async () => {
      const unpaid = { ...plan('sub_1', 'past_due'), default_payment_method: 'pm_a' };
      const stripe = fakeStripe([unpaid]);
      await remove('pm_a');
      expect(cardsOf(stripe)).toEqual(['pm_old']);
      expect(stripe.cards).not.toContain('pm_a');
    });

    it.each([
      ['which plans there are', '/v1/subscriptions'],
      ['which card is the default', '/v1/customers/cus_1'],
      ['which cards are saved', '/v1/payment_methods'],
    ])('when Stripe does not say %s', async (_name, path) => {
      const stripe = fakeStripe([plan('sub_1')]);
      const real = globalThis.fetch;
      vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
        new URL(input).pathname === path
          ? new Response(JSON.stringify({ error: { message: 'not now' } }), { status: 500 })
          : real(input, init)
      );
      await expect(remove('pm_a')).rejects.toThrow('not now');
      expect(stripe.cards).toContain('pm_a');
    });
  });
});
