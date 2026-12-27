import { vi } from 'vitest';
import { addMonths } from '../pause-dates';

/** What a card does when it is charged. */
export type CardAnswer = 'pays' | 'refused' | 'asks the bank' | 'takes its time';

interface Invoice {
  id: string;
  status: 'draft' | 'open' | 'paid' | 'void';
  payment: string;
  /** What the card pays. The rest came from the customer's credit, and goes back with a void bill. */
  amount: number;
  fromCredit?: number;
  /** Unix seconds. The bill of the first day has none. */
  created?: number;
  isRenewal?: boolean;
  /** What credit notes gave back of it. */
  givenBack?: number;
  /** What we wrote on it. */
  metadata?: Record<string, string>;
}
interface Target {
  price: string;
  quantity: number;
}
type Form = Record<string, string>;
/** What a discount takes off, and the first moment without it, in Unix seconds. */
interface Off {
  percent?: number;
  amount?: number;
  until?: number;
  once?: boolean;
}
/** A change that waits for its payment, or a new month of the same plan. */
interface Pending extends Target {
  newMonth?: boolean;
  metadata?: Record<string, string>;
}

/** An answer that is repeated: to which request, and when it was given first. */
interface Answered {
  status: number;
  body: unknown;
  at: number;
  request: string;
}

/** How long a change waits for its payment, or until the paid period ends when that is sooner. */
const PENDING_FOR_S = 23 * 3_600;
/** A renewal's bill is a draft this long. Whether a pause is on is read when that is over. */
const DRAFT_FOR_S = 3_600;
/** Stripe repeats its answer to a key for about a day, and then does the work again. */
const KEY_FOR_MS = 24 * 3_600_000;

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
 * network is replaced, so the real adapter runs. What a pause does was read at Stripe's test mode on
 * 25 December 2026.
 */
export function fakeStripePlan(
  plan: Target = { price: 'price_starter', quantity: 2 },
  payer = 'cus_1'
) {
  const state = {
    plan: { ...plan },
    status: 'active',
    cancelAtPeriodEnd: false,
    /** Off: Stripe sends the plan without an item we can read. */
    hasItem: true,
    pending: null as Pending | null,
    /** Unix seconds: from then on the change that waits is given up and its invoice is void. */
    pendingUntil: Infinity,
    invoice: { id: 'in_0', status: 'paid', payment: 'succeeded', amount: 0 } as Invoice,
    invoices: 0,
    /** The bills before the newest one. */
    earlier: [] as Invoice[],
    /** Every credit note: the bill, what goes to its card and what to the customer's credit. */
    givenBack: [] as string[],
    schedule: null as { id: string; next: Target | null; card?: string } | null,
    schedules: 0,
    periodStart: 1_897_580_800,
    periodEnd: 1_900_000_000,
    /** The first day of the plan, from which its months are counted. Null: the period's end. */
    anchor: null as number | null,
    trialEnd: null as number | null,
    /** Unix seconds: renewal bills are skipped until then. Infinity: until someone ends it. */
    pausedUntil: null as number | null,
    /** When the renewal's bill stops being a draft. */
    draftUntil: Infinity,
    /** Renewal bills that Stripe made void. */
    skipped: 0,
    /** The discounts of the plan, in their order. While none is on, the customer's own counts. */
    offPlan: [] as Off[],
    offCustomer: null as Off | null,
    /** What the customer has left with us. A bill takes it when it is no draft any more. */
    credit: 0,
    /** What every bill has on top that nothing on the plan explains. */
    extra: 0,
    /** What someone added by hand to the customer's next bill. */
    oneOff: 0,
    /** What someone changed on the plan by hand, on top of what Stripe says of it. */
    byHand: (plan: Record<string, unknown>): Record<string, unknown> => plan,
    planCard: 'pm_plan' as string | null,
    /** Who has each card saved. A card that was taken off a customer can never be saved again. */
    savedBy: { pm_plan: payer, pm_admin: payer } as Record<string, string | null>,
    defaultCard: 'pm_plan',
    customerMetadata: {} as Record<string, string>,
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
    /** Stripe says no to these requests, or fails on them, and repeats that for the same key. */
    refuseRequest: (_request: string): { status: number; code?: string } | undefined => undefined,
    /** The bank approved the payment the customer was asked for. */
    approve: () => finishPayment('bank'),
    /**
     * The customer closed the bank's window with its own button, or the bank said no: Stripe shows
     * the same for both. The bill stays open, and can be paid with this card or another. Only a
     * browser that was closed leaves the bank's question open.
     */
    leaveBank: () => void (state.invoice.payment = 'requires_payment_method'),
  };
  const answers = new Map<string, Answered>();

  function finishPayment(card: string) {
    if (state.invoice.status !== 'open') throw new Refused(400, 'Invoice is not open');
    state.invoice = { ...state.invoice, status: 'paid', payment: 'succeeded' };
    state.paid.push(`${card} ${state.invoice.id} ${state.invoice.amount}`);
    const { pending } = state;
    if (!pending) return;
    state.pending = null;
    const isNewPeriod = pending.newMonth || stepOf(pending) !== stepOf(state.plan);
    state.plan = { price: pending.price, quantity: pending.quantity };
    label(pending.metadata ?? {});
    if (!isNewPeriod) return;
    // A year instead of a month, or the other way round, starts today: so does its billing day.
    state.anchor = nowS();
    state.periodStart = state.anchor;
    state.periodEnd = monthsAfter(state.anchor, stepOf(state.plan));
  }
  /** How many months one period of a plan has. */
  const stepOf = ({ price }: Target) => (state.prices[price]?.interval === 'year' ? 12 : 1);
  const nowS = () => Math.floor(Date.now() / 1_000);
  const monthsAfter = (from: number, months: number) =>
    addMonths(new Date(from * 1_000), months).getTime() / 1_000;
  /** The next day that is whole months after the plan's first one. */
  function nextPeriodEnd() {
    const anchor = state.anchor ?? state.periodEnd;
    const step = stepOf(state.plan);
    let months = step;
    while (monthsAfter(anchor, months) <= state.periodEnd) months += step;
    return monthsAfter(anchor, months);
  }
  /** An empty value takes the name away. */
  function label(metadata: Record<string, string>) {
    const all = Object.entries({ ...state.metadata, ...metadata });
    state.metadata = Object.fromEntries(all.filter(([, value]) => value !== ''));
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
  /**
   * What a change costs that counts from this moment. The old plan gives back what is left of its
   * period, by the second. The new one takes the same part, or a whole period when it has another
   * length and so starts now.
   */
  function amountFor(target: Target, from: number) {
    const { periodStart, periodEnd, plan: before } = state;
    if (from < periodStart || from > periodEnd) {
      throw new Refused(400, 'The proration date must be within the current period');
    }
    const left = (periodEnd - from) / (periodEnd - periodStart);
    const taken = stepOf(target) === stepOf(before) ? left : 1;
    return Math.round(wholeOf(target) * taken) - Math.round(wholeOf(before) * left);
  }
  const periodOf = (target: Target, at = nowS()) => wholeOf(target, at) + state.extra;
  /** One whole period, as Stripe bills it on a day: with the discount of that day. */
  function wholeOf({ price, quantity }: Target, at = nowS()) {
    const isOn = ({ until = Infinity }: Off) => at < until;
    const customers = state.offCustomer ? [state.offCustomer] : [];
    const counts = state.offPlan.some(isOn) ? state.offPlan : customers;
    let amount = state.prices[price]!.amount * quantity;
    for (const { percent = 0, amount: off = 0 } of counts.filter(isOn)) {
      amount = Math.max(0, amount - off - Math.round((amount * percent) / 100));
    }
    return amount;
  }
  const price = (id: string) => {
    const known = state.prices[id];
    if (!known) throw new Refused(404, 'No such price');
    const recurring = { interval: known.interval, interval_count: 1 };
    return { id, unit_amount: known.amount, currency: 'gbp', recurring };
  };
  const voidBill = () => {
    const { fromCredit = 0, id, created, isRenewal } = state.invoice;
    state.credit += fromCredit;
    // A void bill asks for nothing, as if the credit had paid it.
    state.invoice = { id, created, isRenewal, status: 'void', payment: 'canceled', amount: 0 };
    if (state.status === 'past_due') state.status = 'active';
  };
  function newBill(bill: Omit<Invoice, 'id' | 'payment'>) {
    state.earlier.push(state.invoice);
    const id = `in_${++state.invoices}`;
    state.invoice = { ...bill, id, payment: 'requires_payment_method' };
  }
  const dueOf = (total: number) => ({ amount_due: Math.max(0, total - state.credit), total });
  /**
   * The bill is no draft any more: the credit goes first, and the card pays the rest. A bill below
   * nothing asks no card, and adds to the credit.
   */
  function collect() {
    const { amount } = state.invoice;
    const fromCredit = Math.min(state.credit, amount);
    state.credit -= fromCredit;
    state.invoice = { ...state.invoice, status: 'open', amount: amount - fromCredit, fromCredit };
    if (fromCredit === amount) finishPayment('credit');
    else pay(state.planCard ?? state.defaultCard);
  }
  /** The paid period is over: the next one starts, and its bill is a draft for an hour. */
  function renew() {
    if (state.cancelAtPeriodEnd) {
      state.status = 'canceled';
      state.periodEnd = Infinity;
      return;
    }
    startPhase();
    state.anchor ??= state.periodEnd;
    const amount = periodOf(state.plan, state.periodEnd);
    newBill({ status: 'draft', amount, created: state.periodEnd, isRenewal: true });
    state.draftUntil = state.periodEnd + DRAFT_FOR_S;
    state.periodStart = state.periodEnd;
    state.periodEnd = nextPeriodEnd();
  }
  /** What was planned for the end of the period is on, with the card the schedule names. */
  function startPhase() {
    const { schedule: planned, plan: before } = state;
    state.schedule = null;
    if (!planned?.next) return;
    state.plan = planned.next;
    state.planCard = planned.card ?? null;
    if (stepOf(state.plan) !== stepOf(before)) state.anchor = state.periodEnd;
  }
  function finishDraft() {
    state.draftUntil = Infinity;
    if (state.pausedUntil !== null) {
      state.skipped++;
      return voidBill();
    }
    collect();
    if (state.invoice.payment === 'requires_payment_method') state.status = 'past_due';
  }
  /** What Stripe does on its own as time goes by, in the order it happens. */
  function passTime() {
    for (;;) {
      const due = [
        { at: state.pending ? state.pendingUntil : Infinity, happens: giveUp },
        { at: state.pausedUntil ?? Infinity, happens: () => void (state.pausedUntil = null) },
        { at: state.draftUntil, happens: finishDraft },
        { at: state.periodEnd, happens: renew },
      ].sort((a, b) => a.at - b.at)[0]!;
      if (due.at > Date.now() / 1_000) return;
      due.happens();
    }
  }
  function giveUp() {
    state.pending = null;
    voidBill();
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
  const discount = ({ percent, amount, until, once }: Off) => ({
    id: 'di_1',
    coupon: {
      ...{ percent_off: percent ?? null, amount_off: amount ?? null },
      ...{ currency: amount ? 'gbp' : null, duration: once ? 'once' : 'repeating' },
    },
    end: until ?? null,
  });
  const customerNow = () => ({
    id: payer,
    balance: -state.credit,
    discount: state.offCustomer && discount(state.offCustomer),
    invoice_settings: { default_payment_method: state.defaultCard },
    metadata: state.customerMetadata,
  });
  const subscription = () => state.byHand(planNow());
  const planNow = () => ({
    id: 'sub_1',
    discounts: state.offPlan.map(() => 'di_1'),
    customer: payer,
    status: state.status,
    cancel_at_period_end: state.cancelAtPeriodEnd,
    current_period_start: state.periodStart,
    current_period_end: state.periodEnd,
    billing_cycle_anchor: state.anchor ?? state.periodEnd,
    trial_end: state.trialEnd,
    pause_collection: state.pausedUntil !== null && {
      behavior: 'void',
      resumes_at: Number.isFinite(state.pausedUntil) ? state.pausedUntil : null,
    },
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
      billing_reason: state.invoice.isRenewal ? 'subscription_cycle' : 'subscription_update',
      id: state.invoice.id,
      status: state.invoice.status,
      total: totalOf(state.invoice),
      post_payment_credit_notes_amount: state.invoice.givenBack ?? 0,
      metadata: state.invoice.metadata ?? {},
      payment_intent:
        state.invoice.status === 'draft'
          ? null
          : { status: state.invoice.payment, client_secret: secret() },
    },
    schedule: state.schedule && schedule(),
  });

  const PAUSED = 'You cannot create a new invoice for a paused subscription';
  const metadataIn = (form: Form) =>
    Object.fromEntries(
      Object.entries(form).flatMap(([field, value]) => {
        const name = /^metadata\[(.+)\]$/.exec(field)?.[1];
        return name ? [[name, value]] : [];
      })
    );
  /** Makes the bill of a change and charges it. The change waits for that, for 23 hours at most. */
  function waitForPayment(change: Pending, amount: number) {
    if (state.pending) voidBill();
    state.pending = change;
    state.pendingUntil = Math.min(Date.now() / 1_000 + PENDING_FOR_S, state.periodEnd);
    newBill({ status: 'open', amount, created: nowS() });
    collect();
    return subscription();
  }
  function startNewMonth(form: Form) {
    if ('pause_collection' in form) {
      throw new Refused(400, `pause_collection is not supported with pending_if_incomplete`);
    }
    if (state.pausedUntil !== null) throw new Refused(400, PAUSED);
    if (form.payment_behavior !== 'pending_if_incomplete' || form.proration_behavior !== 'none') {
      throw new Error('A new month must wait for its payment and give nothing back');
    }
    const change = { ...state.plan, newMonth: true, metadata: metadataIn(form) };
    return waitForPayment(change, periodOf(state.plan));
  }
  function changePlan(form: Form) {
    if (state.schedule) throw new Refused(400, 'The subscription is managed by a schedule');
    const target = {
      price: form['items[0][price]']!,
      quantity: Number(form['items[0][quantity]']),
    };
    price(target.price);
    return waitForPayment(target, amountFor(target, Number(form.proration_date)));
  }
  function updateSubscription(form: Form) {
    if (form['items[0][price]']) return changePlan(form);
    if (form.billing_cycle_anchor === 'now') return startNewMonth(form);
    if (form['pause_collection[behavior]']) {
      state.pausedUntil = Number(form['pause_collection[resumes_at]'] ?? Infinity);
    }
    if (form.pause_collection === '') state.pausedUntil = null;
    label(metadataIn(form));
    if ('default_payment_method' in form) state.planCard = form.default_payment_method || null;
    if (form.cancel_at_period_end) {
      if (state.schedule) throw new Refused(400, 'The subscription is managed by a schedule');
      state.cancelAtPeriodEnd = form.cancel_at_period_end === 'true';
    }
    return subscription();
  }
  const totalOf = ({ amount, fromCredit = 0 }: Invoice) => amount + fromCredit;
  const invoice = (one: Invoice) => ({
    ...{ id: one.id, status: one.status, created: one.created ?? 0, currency: 'gbp' },
    ...{ customer: payer, subscription: 'sub_1' },
    billing_reason: one.isRenewal ? 'subscription_cycle' : 'subscription_update',
    ...{ total: totalOf(one), amount_due: one.amount },
    amount_paid: one.status === 'paid' ? one.amount : 0,
    post_payment_credit_notes_amount: one.givenBack ?? 0,
    ...{ number: `A-${one.id}`, customer_email: 'payer@example.invalid' },
    metadata: one.metadata ?? {},
  });
  function invoices(form: Form) {
    const from = Number(form['created[gte]'] ?? 0);
    const until = Number(form['created[lt]'] ?? Infinity);
    const all = [...state.earlier, state.invoice].reverse();
    const isIn = ({ created = 0 }: Invoice) => created >= from && created < until;
    return { data: all.filter(isIn).map(invoice) };
  }
  /** Gives back what was paid: to the card, to the customer's credit, or some to each. */
  function creditNote(form: Form) {
    const of = [state.invoice, ...state.earlier].find(({ id }) => id === form.invoice);
    if (of?.status !== 'paid') throw new Refused(400, 'Only a paid invoice is given back here');
    const [amount = 0, refund = 0, credit = 0] = ['amount', 'refund_amount', 'credit_amount'].map(
      (field) => Number(form[field] ?? 0)
    );
    if (refund + credit !== amount) throw new Refused(400, 'The parts must add up to the amount');
    const { givenBack = 0 } = of;
    if (refund > of.amount || givenBack + amount > totalOf(of)) {
      throw new Refused(400, 'More than was paid');
    }
    of.givenBack = givenBack + amount;
    state.credit += credit;
    state.givenBack.push(`${of.id} card ${refund} credit ${credit}`);
    return { id: 'cn_1' };
  }
  function invoiceAction(id: string, action: string, form: Form) {
    if (!action) {
      const of = [state.invoice, ...state.earlier].find((one) => one.id === id);
      if (!of) throw new Refused(404, 'No such invoice', 'resource_missing');
      of.metadata = { ...of.metadata, ...metadataIn(form) };
      return invoice(of);
    }
    if (action === 'void') {
      if (state.invoice.status !== 'open') throw new Refused(400, 'Only an open invoice is voided');
      voidBill();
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
      state.schedule = { id: 'sched_1', next: null, card: state.planCard ?? undefined };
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
      state.schedule.card = form['default_settings[default_payment_method]'] ?? state.schedule.card;
    }
    return schedule();
  }
  function nextBill(form: Form) {
    if (state.cancelAtPeriodEnd) {
      throw new Refused(404, 'No upcoming invoice', 'invoice_upcoming_none');
    }
    const next = (form.schedule && state.schedule?.next) || state.plan;
    const total = periodOf(next, state.periodEnd);
    return { ...dueOf(total), currency: 'gbp' };
  }
  function preview(form: Form) {
    if (form['subscription_details[billing_cycle_anchor]'] === 'now') {
      if (state.pausedUntil !== null) throw new Refused(400, PAUSED);
      const month = periodOf(state.plan);
      return { ...dueOf(month), currency: 'gbp' };
    }
    if (!form['subscription_details[items][0][price]']) return nextBill(form);
    const at = (field: string) => form[`subscription_details[items][0][${field}]`]!;
    price(at('price'));
    const target = { price: at('price'), quantity: Number(at('quantity')) };
    const isWhole = form['subscription_details[proration_behavior]'] === 'none';
    const from = Number(form['subscription_details[proration_date]']);
    const total = (isWhole ? periodOf(target) : amountFor(target, from)) + state.oneOff;
    const own = { type: isWhole ? 'subscription' : 'invoiceitem', proration: !isWhole };
    const added = state.oneOff ? [{ type: 'invoiceitem', proration: false }] : [];
    return { ...dueOf(total), currency: 'gbp', lines: { data: [own, ...added] } };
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
    state.customerMetadata = { ...state.customerMetadata, ...metadataIn(form) };
    return customerNow();
  }

  function answer(method: string, path: string, form: Form): unknown {
    const [, kind, id, action = ''] = path.split('/');
    if (kind === 'prices') return price(id!);
    if (path === '/invoiceitems') return { data: state.oneOff ? [{ amount: state.oneOff }] : [] };
    if (path === '/invoices/create_preview') return preview(form);
    if (kind === 'invoices') return id ? invoiceAction(id, action, form) : invoices(form);
    if (kind === 'credit_notes') return creditNote(form);
    if (kind === 'subscription_schedules') return schedules(method, id, action, form);
    if (kind === 'payment_methods') return paymentMethods(id, action, form);
    if (kind === 'customers') return customer(form);
    if (!id) return { data: [subscription()] };
    if (method === 'POST') return updateSubscription(form);
    if (form['expand[1]'] !== 'customer') return subscription();
    return { ...subscription(), discounts: state.offPlan.map(discount), customer: customerNow() };
  }
  /** Stripe does the work once per key, and repeats its answer to the same request only. */
  function answerOnce(key: string | undefined, request: string, work: () => unknown): Answered {
    const at = Date.now();
    const known = key ? answers.get(key) : undefined;
    if (known && at - known.at < KEY_FOR_MS) {
      if (known.request === request) return known;
      const message = 'The key was used before with other values';
      const error = { message, type: 'idempotency_error' };
      return { status: 400, body: { error }, at, request };
    }
    let given: Answered;
    try {
      given = { status: 200, body: structuredClone(work()), at, request };
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const { status, message, code } = error;
      given = { status, body: { error: { message, code } }, at, request };
    }
    if (key) answers.set(key, given);
    return given;
  }

  /** What a request is called in `asked`: those on the plan by what they are for. */
  function nameOf(method: string, path: string, form: Form): string {
    if (!path.startsWith('/subscriptions/')) return `${method} ${path}`;
    if (form['expand[1]'] === 'customer') return 'DISCOUNTS';
    if (form.default_payment_method !== undefined) return `CARD ${form.default_payment_method}`;
    if (form.billing_cycle_anchor) return 'NEW MONTH';
    if (form['pause_collection[behavior]']) return 'PAUSE';
    if (form.pause_collection === '')
      return form.cancel_at_period_end ? 'END WITH PAUSE' : 'UNPAUSE';
    return `${method} ${path}`;
  }

  vi.stubGlobal(
    'fetch',
    async (
      input: string,
      init: { method: string; body?: string; headers: Record<string, string> }
    ) => {
      const { pathname, search } = new URL(input);
      const path = pathname.replace('/v1', '');
      const form = Object.fromEntries(new URLSearchParams(init.body ?? search));
      const request = nameOf(init.method, path, form);
      await state.before(request);
      passTime();
      if (init.method !== 'GET' && !path.endsWith('create_preview')) state.asked.push(request);
      if (state.loseRequest(request)) throw new Error('lost on the way');
      const sent = `${init.method} ${path} ${init.body ?? ''}`;
      const { status, body } = answerOnce(init.headers['Idempotency-Key'], sent, () => {
        const no = state.refuseRequest(request);
        if (no) throw new Refused(no.status, 'Stripe does not do it', no.code);
        return answer(init.method, path, form);
      });
      if (state.loseAnswerTo(request)) throw new Error('lost on the way back');
      return new Response(JSON.stringify(body), { status });
    }
  );
  return state;
}
