import { vi } from 'vitest';

/** What a card does when it is charged. */
export type CardAnswer = 'pays' | 'refused' | 'asks the bank' | 'takes its time';

interface Invoice {
  id: string;
  status: 'open' | 'paid' | 'void';
  payment: string;
  amount: number;
}
interface Target {
  price: string;
  quantity: number;
}
type Form = Record<string, string>;

/** How long a change waits for its payment, or until the paid period ends when that is sooner. */
const PENDING_FOR_S = 23 * 3_600;
const MONTH_S = 30 * 86_400;

const PRICES: Record<string, { amount: number; interval: 'month' | 'year' }> = {
  price_starter: { amount: 2_900, interval: 'month' },
  price_starter_year: { amount: 28_900, interval: 'year' },
  price_pro: { amount: 7_900, interval: 'month' },
  price_pro_year: { amount: 78_900, interval: 'year' },
};
export const PRICE_ENV = {
  STRIPE_SECRET_KEY: 'x'.repeat(16),
  STRIPE_PRICE_STARTER_MONTHLY: 'price_starter',
  STRIPE_PRICE_STARTER_ANNUAL: 'price_starter_year',
  STRIPE_PRICE_PROFESSIONAL_MONTHLY: 'price_pro',
  STRIPE_PRICE_PROFESSIONAL_ANNUAL: 'price_pro_year',
};

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
  }
}

/**
 * One customer (cus_1) with one plan at a Stripe that behaves as its documentation says: a change
 * waits for its payment as a pending update, and is refused while a schedule is attached. Only the
 * network is replaced, so the real adapter runs.
 */
export function fakeStripePlan(plan: Target = { price: 'price_starter', quantity: 2 }) {
  const state = {
    plan: { ...plan },
    status: 'active',
    cancelAtPeriodEnd: false,
    /** Off: Stripe sends the plan without an item we can read. */
    hasItem: true,
    pending: null as Target | null,
    /** Unix seconds: from then on the change that waits is given up and its invoice is void. */
    pendingUntil: Infinity,
    invoice: { id: 'in_0', status: 'paid', payment: 'succeeded', amount: 0 } as Invoice,
    invoices: 0,
    schedule: null as { id: string; next: Target | null; card?: string } | null,
    schedules: 0,
    periodEnd: 1_900_000_000,
    /** What the subscription's discount takes off every bill, in per cent. */
    discount: 0,
    planCard: 'pm_plan' as string | null,
    /** Who has each card saved. A card that was taken off a customer can never be saved again. */
    savedBy: { pm_plan: 'cus_1', pm_admin: 'cus_1' } as Record<string, string | null>,
    defaultCard: 'pm_plan',
    cards: { pm_plan: 'pays', pm_admin: 'pays', pm_typed: 'pays' } as Record<string, CardAnswer>,
    /** Every payment that went through: the card, the invoice and the amount. */
    paid: [] as string[],
    /** Every request that changes something, in the order it came. */
    asked: [] as string[],
    prices: structuredClone(PRICES),
    metadata: { tenantId: 't1' } as Record<string, string>,
    /** Runs before a request is answered: what happens elsewhere at that moment. */
    before: (_request: string): void | Promise<void> => {},
    /** The answer to these requests is lost, though Stripe did the work. */
    loseAnswerTo: (_request: string): boolean => false,
    /** These requests never reach Stripe. */
    loseRequest: (_request: string): boolean => false,
    /** The bank approved the payment the customer was asked for. */
    approve: () => finishPayment('bank'),
  };
  const answers = new Map<string, { status: number; body: unknown }>();

  function finishPayment(card: string) {
    if (state.invoice.status !== 'open') throw new Refused(400, 'Invoice is not open');
    state.invoice = { ...state.invoice, status: 'paid', payment: 'succeeded' };
    state.paid.push(`${card} ${state.invoice.id} ${state.invoice.amount}`);
    if (state.pending) state.plan = state.pending;
    state.pending = null;
  }
  const UNPAID = {
    refused: 'requires_payment_method',
    'asks the bank': 'requires_action',
    'takes its time': 'processing',
  };
  function pay(card: string) {
    const answer = state.cards[card] ?? 'refused';
    if (answer === 'pays') finishPayment(card);
    else state.invoice.payment = UNPAID[answer];
  }
  const amountFor = (target: Target) => {
    return Math.round((periodOf(target) - periodOf(state.plan)) / 2);
  };
  /** One whole period, as Stripe bills it: after the discount. */
  function periodOf({ price, quantity }: Target) {
    return Math.round((state.prices[price]!.amount * quantity * (100 - state.discount)) / 100);
  }
  const price = (id: string) => {
    const known = state.prices[id];
    if (!known) throw new Refused(404, 'No such price');
    const recurring = { interval: known.interval, interval_count: 1 };
    return { id, unit_amount: known.amount, currency: 'gbp', recurring };
  };
  /** What Stripe does on its own as time goes by. */
  function passTime() {
    const now = Date.now() / 1_000;
    if (state.pending && now >= state.pendingUntil) {
      state.pending = null;
      state.invoice = { ...state.invoice, status: 'void', payment: 'canceled' };
    }
    if (now < state.periodEnd) return;
    state.periodEnd += MONTH_S;
    if (state.schedule?.next) state.plan = state.schedule.next;
    state.schedule = null;
  }
  const secret = () => (state.invoice.payment === 'requires_action' ? 'approval' : null);
  const schedule = () => ({
    id: state.schedule!.id,
    current_phase: { start_date: 1, end_date: state.periodEnd },
    phases: [
      { start_date: 1, end_date: state.periodEnd, items: [{ ...state.plan }] },
      ...(state.schedule!.next
        ? [{ start_date: state.periodEnd, items: [state.schedule!.next] }]
        : []),
    ],
  });
  const subscription = () => ({
    id: 'sub_1',
    customer: 'cus_1',
    status: state.status,
    cancel_at_period_end: state.cancelAtPeriodEnd,
    current_period_end: state.periodEnd,
    default_payment_method: state.planCard,
    metadata: state.metadata,
    items: {
      data: [
        {
          id: state.hasItem ? 'si_1' : undefined,
          quantity: state.plan.quantity,
          price: price(state.plan.price),
        },
      ],
    },
    pending_update: state.pending && { expires_at: state.pendingUntil },
    latest_invoice: {
      id: state.invoice.id,
      status: state.invoice.status,
      payment_intent: { status: state.invoice.payment, client_secret: secret() },
    },
    schedule: state.schedule && schedule(),
  });

  function changePlan(form: Form) {
    if (state.schedule) throw new Refused(400, 'The subscription is managed by a schedule');
    const target = {
      price: form['items[0][price]']!,
      quantity: Number(form['items[0][quantity]']),
    };
    price(target.price);
    const amount = amountFor(target);
    state.pending = target;
    state.pendingUntil = Math.min(Date.now() / 1_000 + PENDING_FOR_S, state.periodEnd);
    const id = `in_${++state.invoices}`;
    state.invoice = { id, status: 'open', payment: 'requires_payment_method', amount };
    pay(state.planCard ?? state.defaultCard);
    return subscription();
  }
  function updateSubscription(form: Form) {
    if (form['items[0][price]']) return changePlan(form);
    if ('default_payment_method' in form) state.planCard = form.default_payment_method || null;
    if (form.cancel_at_period_end) {
      if (state.schedule) throw new Refused(400, 'The subscription is managed by a schedule');
      state.cancelAtPeriodEnd = form.cancel_at_period_end === 'true';
    }
    return subscription();
  }
  function invoiceAction(action: string, form: Form) {
    if (action === 'void') {
      if (state.invoice.status !== 'open') throw new Refused(400, 'Only an open invoice is voided');
      state.invoice = { ...state.invoice, status: 'void', payment: 'canceled' };
      state.pending = null;
      return { id: state.invoice.id };
    }
    pay(form.payment_method!);
    if (state.invoice.status !== 'paid') throw new Refused(402, 'The card was not charged');
    return { id: state.invoice.id };
  }
  function schedules(method: string, id: string | undefined, action: string, form: Form) {
    if (!id) {
      if (state.schedule) throw new Refused(400, 'The subscription has a schedule already');
      state.schedules++;
      state.schedule = { id: 'sched_1', next: null };
    }
    if (!state.schedule) throw new Refused(404, 'No such schedule');
    if (action === 'release') {
      state.schedule = null;
      return { id };
    }
    if (method === 'POST' && id) {
      state.schedule.next = {
        price: form['phases[1][items][0][price]']!,
        quantity: Number(form['phases[1][items][0][quantity]']),
      };
      state.schedule.card = form['default_settings[default_payment_method]'];
    }
    return schedule();
  }
  function nextBill(form: Form) {
    if (state.cancelAtPeriodEnd) {
      throw new Refused(404, 'No upcoming invoice', 'invoice_upcoming_none');
    }
    const total = periodOf((form.schedule && state.schedule?.next) || state.plan);
    return { amount_due: total, total, currency: 'gbp' };
  }
  function preview(form: Form) {
    if (!form['subscription_details[items][0][price]']) return nextBill(form);
    const at = (field: string) => form[`subscription_details[items][0][${field}]`]!;
    price(at('price'));
    const target = { price: at('price'), quantity: Number(at('quantity')) };
    const isWhole = form['subscription_details[proration_behavior]'] === 'none';
    const amount = isWhole ? periodOf(target) : amountFor(target);
    return { amount_due: Math.max(0, amount), total: amount, currency: 'gbp' };
  }
  const card = (id: string) => ({ id, type: 'card', customer: state.savedBy[id] ?? null });
  function paymentMethods(id: string | undefined, action: string, form: Form) {
    if (!id) {
      return {
        data: Object.keys(state.savedBy)
          .filter((one) => state.savedBy[one])
          .map(card),
      };
    }
    if (!(id in state.cards)) throw new Refused(404, 'No such payment method', 'resource_missing');
    if (action === 'attach') {
      if (state.savedBy[id] === null) throw new Refused(400, 'It was used and taken off before');
      state.savedBy[id] = form.customer!;
    }
    if (action === 'detach') {
      if (!state.savedBy[id]) throw new Refused(400, 'It is not attached to a customer');
      state.savedBy[id] = null;
    }
    return card(id);
  }
  function customer(form: Form) {
    state.defaultCard = form['invoice_settings[default_payment_method]'] ?? state.defaultCard;
    return { id: 'cus_1', invoice_settings: { default_payment_method: state.defaultCard } };
  }

  function answer(method: string, path: string, form: Form): unknown {
    const [, kind, id, action = ''] = path.split('/');
    if (kind === 'prices') return price(id!);
    if (path === '/invoices/create_preview') return preview(form);
    if (kind === 'invoices') return invoiceAction(action, form);
    if (kind === 'subscription_schedules') return schedules(method, id, action, form);
    if (kind === 'payment_methods') return paymentMethods(id, action, form);
    if (kind === 'customers') return customer(form);
    if (!id) return { data: [subscription()] };
    return method === 'POST' ? updateSubscription(form) : subscription();
  }
  /** Stripe does the work once per key, and repeats its answer. */
  function answerOnce(key: string | undefined, work: () => unknown) {
    const known = key ? answers.get(key) : undefined;
    if (known) return known;
    let given: { status: number; body: unknown };
    try {
      given = { status: 200, body: structuredClone(work()) };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const { status, message, code } = error;
      given = { status, body: { error: { message, code } } };
    }
    if (key) answers.set(key, given);
    return given;
  }

  vi.stubGlobal(
    'fetch',
    async (
      input: string,
      init: { method: string; body?: string; headers: Record<string, string> }
    ) => {
      const path = new URL(input).pathname.replace('/v1', '');
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
      const onPlan = path.startsWith('/subscriptions/') ? form.default_payment_method : undefined;
      const request = onPlan === undefined ? `${init.method} ${path}` : `CARD ${onPlan}`;
      await state.before(request);
      passTime();
      if (init.method !== 'GET' && !path.endsWith('create_preview')) state.asked.push(request);
      if (state.loseRequest(request)) throw new Error('lost on the way');
      const { status, body } = answerOnce(init.headers['Idempotency-Key'], () =>
        answer(init.method, path, form)
      );
      if (state.loseAnswerTo(request)) throw new Error('lost on the way back');
      return new Response(JSON.stringify(body), { status });
    }
  );
  return state;
}
