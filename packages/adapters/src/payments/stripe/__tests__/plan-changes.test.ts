/**
 * What is sent to Stripe for a plan change, and what its answers become (#1697). Only the network is
 * replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeAdapter } from '../client';

const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16), apiVersion: '2024-12-18.acacia' });
const change = { itemId: 'si_1', priceId: 'price_pro', quantity: 3, prorationDate: 1_700_000_000 };

type Reply = [status: number, body: unknown];
let sent: { method: string; path: string; form: Record<string, string>; key?: string }[];
let replies: Record<string, Reply>;

beforeEach(() => {
  sent = [];
  replies = {};
  vi.stubGlobal(
    'fetch',
    async (
      input: string,
      init: { method: string; body?: string; headers: Record<string, string> }
    ) => {
      const path = new URL(input).pathname.replace('/v1', '');
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
      sent.push({ method: init.method, path, form, key: init.headers['Idempotency-Key'] });
      const [status, body] = replies[`${init.method} ${path}`] ?? [200, {}];
      return new Response(JSON.stringify(body), { status });
    }
  );
});
afterEach(() => vi.unstubAllGlobals());

describe('the plan as it is', () => {
  it('keeps the label of the price', async () => {
    const price = { id: 'price_by_hand', metadata: { planTier: 'enterprise' } };
    replies['GET /subscriptions/sub_1'] = [200, { id: 'sub_1', items: { data: [{ price }] } }];
    expect((await adapter.getSubscription('sub_1')).value).toMatchObject({
      priceId: 'price_by_hand',
      priceMetadata: { planTier: 'enterprise' },
    });
  });
});

describe('what was set up by hand', () => {
  const item = { id: 'si_1', price: { id: 'price_pro' }, discounts: [], tax_rates: [] };
  const sold = {
    ...{ id: 'sub_1', currency: 'gbp', collection_method: 'charge_automatically' },
    ...{ items: { data: [item] }, default_tax_rates: [], automatic_tax: { enabled: false } },
  };
  const handMadeOf = async (more: object) => {
    replies['GET /subscriptions/sub_1'] = [200, { ...sold, ...more }];
    return (await adapter.getSubscription('sub_1')).value?.handMade;
  };

  it('is nothing on a plan as checkout makes it, with or without a promotion code', async () => {
    expect(await handMadeOf({})).toBeUndefined();
    expect(await handMadeOf({ discounts: ['di_1'] })).toBeUndefined();
    const own = { id: 'sched_1', current_phase: { start_date: 5, end_date: 9 } };
    const phases = [{ start_date: 1 }, { start_date: 5 }, { start_date: 9 }];
    expect(await handMadeOf({ schedule: { ...own, phases } })).toBeUndefined();
  });

  it('names everything that no plan sold here has', async () => {
    const found = await handMadeOf({
      ...{ currency: 'usd', collection_method: 'send_invoice', automatic_tax: { enabled: true } },
      items: { data: [{ ...item, discounts: ['di_2'] }, item] },
    });
    expect(found).toEqual([
      'several items',
      'another currency',
      'bills that are sent',
      'tax',
      'a discount on an item',
    ]);
  });
});

describe('what a price costs', () => {
  it.each([
    [{ interval: 'month', interval_count: 1 }, 'monthly'],
    [{ interval: 'year' }, 'annual'],
    [{ interval: 'month', interval_count: 3 }, undefined],
    [null, undefined],
  ])('reads the amount, the currency and the period %j', async (recurring, billingCycle) => {
    replies['GET /prices/price_pro'] = [
      200,
      { id: 'price_pro', unit_amount: 7900, currency: 'gbp', recurring },
    ];
    expect((await adapter.getPrice('price_pro')).value).toEqual({
      id: 'price_pro',
      unitAmount: 7900,
      currency: 'GBP',
      billingCycle,
    });
  });

  it('has no amount for a price that is not one amount per seat', async () => {
    replies['GET /prices/price_pro'] = [200, { id: 'price_pro', unit_amount: null }];
    expect((await adapter.getPrice('price_pro')).value).toMatchObject({ unitAmount: null });
  });

  it('previews exactly the change that is charged later', async () => {
    replies['POST /invoices/create_preview'] = [
      200,
      { amount_due: 0, total: -1200, currency: 'gbp' },
    ];
    const preview = await adapter.previewPlanChange('sub_1', change);
    expect(preview.value).toEqual({ amountDue: 0, total: -1200, currency: 'GBP' });
    expect(sent[0]!.form).toEqual({
      subscription: 'sub_1',
      'subscription_details[items][0][id]': 'si_1',
      'subscription_details[items][0][price]': 'price_pro',
      'subscription_details[items][0][quantity]': '3',
      'subscription_details[proration_behavior]': 'always_invoice',
      'subscription_details[proration_date]': '1700000000',
    });
  });

  it.each([
    [{ type: 'invoiceitem', proration: false }, true],
    [{ type: 'invoiceitem', proration: true }, undefined],
    [{ type: 'subscription', proration: false }, undefined],
  ])('says whether the bill has something added by hand: %j', async (line, hasOneOff) => {
    const bill = { amount_due: 1, total: 1, currency: 'gbp', lines: { data: [line] } };
    replies['POST /invoices/create_preview'] = [200, bill];
    const preview = await adapter.previewPlanChange('sub_1', change);
    expect(preview.value?.hasOneOff).toBe(hasOneOff);
  });
});

describe('what the bills to come are', () => {
  const bill = { amount_due: 5000, total: 5200, currency: 'gbp' };

  it('asks for one whole period of a plan, with nothing for the days until then', async () => {
    replies['POST /invoices/create_preview'] = [200, bill];
    const target = { itemId: 'si_1', priceId: 'price_pro', quantity: 3 };
    const preview = await adapter.previewNextPeriod('sub_1', target);
    expect(preview.value).toEqual({ amountDue: 5000, total: 5200, currency: 'GBP' });
    expect(sent[0]!.form).toEqual({
      subscription: 'sub_1',
      'subscription_details[items][0][id]': 'si_1',
      'subscription_details[items][0][price]': 'price_pro',
      'subscription_details[items][0][quantity]': '3',
      'subscription_details[proration_behavior]': 'none',
    });
  });

  it.each([
    [{ id: 'sub_1' }, { subscription: 'sub_1' }],
    [{ id: 'sub_1', scheduleId: 'sched_1' }, { schedule: 'sched_1' }],
  ])('asks for the next bill of %j', async (plan, form) => {
    replies['POST /invoices/create_preview'] = [200, bill];
    expect((await adapter.previewNextBill(plan)).value).toMatchObject({ amountDue: 5000 });
    expect(sent[0]!.form).toEqual(form);
  });

  it.each([
    ['none is coming', { code: 'invoice_upcoming_none' }, true],
    ['Stripe refuses', { code: 'other' }, false],
  ])('has no next bill only when %s', async (_case, error, isNone) => {
    replies['POST /invoices/create_preview'] = [404, { error: { message: 'no', ...error } }];
    const answer = await adapter.previewNextBill({ id: 'sub_1' });
    expect(answer.isSuccess).toBe(isNone);
    if (isNone) expect(answer.value).toBeNull();
  });

  it('is a failure without an amount, never a zero', async () => {
    replies['POST /invoices/create_preview'] = [200, { currency: 'gbp' }];
    expect((await adapter.previewNextBill({ id: 'sub_1' })).isFailure).toBe(true);
    expect((await adapter.previewPlanChange('sub_1', change)).isFailure).toBe(true);
  });
});

describe('the discounts of a plan', () => {
  const given = (discounts: unknown, customer: unknown = { id: 'cus_1', balance: 0 }) => {
    replies['GET /subscriptions/sub_1'] = [200, { id: 'sub_1', discounts, customer }];
    return adapter.getReductions('sub_1');
  };

  it('says what each takes off, and when it ends', async () => {
    const percent = { percent_off: 20, amount_off: null, duration: 'repeating' };
    const amount = { percent_off: null, amount_off: 500, currency: 'gbp', duration: 'once' };
    const { value } = await given([
      { id: 'di_1', end: 1_700_000_000, coupon: percent },
      { id: 'di_2', end: null, coupon: amount },
    ]);
    expect(value).toEqual({
      ofPlan: [
        { percentOff: 20, isOnce: false, endsAt: new Date(1_700_000_000_000) },
        { amountOff: 500, currency: 'GBP', isOnce: true },
      ],
      ...{ ofCustomer: [], balance: 0 },
    });
  });

  it('come with the customer: their own discount, and the credit they have', async () => {
    const discount = { id: 'di_3', end: null, coupon: { percent_off: 10, duration: 'forever' } };
    const { value } = await given([], { id: 'cus_1', balance: -700, discount });
    const ofCustomer = [{ percentOff: 10, isOnce: false }];
    expect(value).toEqual({ ofPlan: [], ofCustomer, balance: -700 });
  });

  it('are none for a plan without any', async () => {
    const none = { ofPlan: [], ofCustomer: [], balance: 0 };
    expect((await given(null)).value).toEqual(none);
    expect((await given([])).value).toEqual(none);
  });

  it('are a failure when Stripe does not write one out, never left out', async () => {
    expect((await given(['di_1'])).isFailure).toBe(true);
    expect((await given([{ id: 'di_1', end: null }])).isFailure).toBe(true);
    expect((await given([], { balance: 0, discount: 'di_1' })).isFailure).toBe(true);
    // Without the customer nobody knows of their credit.
    expect((await given([], 'cus_1')).isFailure).toBe(true);
    expect((await given([], { id: 'cus_1', deleted: true })).isFailure).toBe(true);
  });
});

describe('what waits for the next bill of a customer', () => {
  const waiting = (data: unknown, more: object = {}) => {
    replies['GET /invoiceitems'] = [200, { data, ...more }];
    return adapter.hasWaitingItem('cus_1');
  };

  it.each([
    ['nothing', [], false],
    ['an amount', [{ amount: 500, subscription: null }], true],
    ['only something that makes it cheaper', [{ amount: -500 }], false],
    ['only an item of another subscription', [{ amount: 500, subscription: 'sub_1' }], false],
  ])('is %s', async (_name, items, expected) => {
    const fetches = vi.spyOn(globalThis, 'fetch');
    expect((await waiting(items)).value).toBe(expected);
    const { searchParams } = new URL(String(fetches.mock.calls[0]![0]));
    expect(Object.fromEntries(searchParams)).toMatchObject({ customer: 'cus_1', pending: 'true' });
  });

  it('counts when there are more than one page, and is a failure without a list', async () => {
    expect((await waiting([], { has_more: true })).value).toBe(true);
    expect((await waiting(undefined)).isFailure).toBe(true);
  });
});
describe('who has a card', () => {
  it('reads the card and its customer', async () => {
    replies['GET /payment_methods/pm_1'] = [
      200,
      { id: 'pm_1', type: 'card', customer: 'cus_1', card: { last4: '4242' } },
    ];
    expect((await adapter.getPaymentMethod('pm_1')).value).toMatchObject({
      id: 'pm_1',
      customerId: 'cus_1',
    });
  });

  it.each([
    ['is null when there is no such card', 'resource_missing', true],
    ['is a failure when Stripe cannot say', 'api_error', false],
  ])('%s', async (_case, code, known) => {
    replies['GET /payment_methods/pm_1'] = [404, { error: { message: 'no', code } }];
    const answer = await adapter.getPaymentMethod('pm_1');
    expect(answer.isSuccess).toBe(known);
  });
});

describe('a change that is charged now', () => {
  it('keeps the old plan until the charge has gone through, once per key', async () => {
    replies['POST /subscriptions/sub_1'] = [
      200,
      {
        id: 'sub_1',
        status: 'active',
        items: { data: [{ id: 'si_1', quantity: 3, price: { id: 'price_starter' } }] },
        pending_update: { expires_at: 1 },
        latest_invoice: {
          id: 'in_1',
          status: 'open',
          payment_intent: { status: 'requires_payment_method' },
        },
      },
    ];
    const answer = await adapter.chargePlanChange('sub_1', change, 'key_1');
    expect(answer.value).toMatchObject({
      priceId: 'price_starter',
      hasPendingUpdate: true,
      latestInvoice: { id: 'in_1', status: 'open', paymentStatus: 'requires_payment_method' },
    });
    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/subscriptions/sub_1',
        key: 'key_1',
        form: {
          'items[0][id]': 'si_1',
          'items[0][price]': 'price_pro',
          'items[0][quantity]': '3',
          proration_behavior: 'always_invoice',
          proration_date: '1700000000',
          payment_behavior: 'pending_if_incomplete',
          'expand[0]': 'latest_invoice.payment_intent',
        },
      },
    ]);
  });

  it('says what its bill comes to before credit, and what it was made for', async () => {
    const bill = {
      id: 'in_1',
      status: 'paid',
      total: 7_900,
      billing_reason: 'subscription_create',
    };
    replies['GET /subscriptions/sub_1'] = [200, { id: 'sub_1', latest_invoice: bill }];
    const { value } = await adapter.getSubscription('sub_1');
    expect(value?.latestInvoice).toMatchObject({
      ...{ total: 7_900, billingReason: 'subscription_create' },
    });
  });
  it.each([
    ['pm_1', 'pm_1'],
    [null, ''],
  ])('puts a card on the plan, or takes it off: %s', async (card, sentAs) => {
    await adapter.updateSubscription('sub_1', { defaultPaymentMethodId: card });
    expect(sent.map(({ form }) => form)).toEqual([{ default_payment_method: sentAs }]);
  });

  it('pays the same invoice with another card', async () => {
    await adapter.payInvoiceWithCard('in_1', 'pm_2', 'key_2');
    expect(sent).toEqual([
      {
        method: 'POST',
        path: '/invoices/in_1/pay',
        key: 'key_2',
        form: { payment_method: 'pm_2' },
      },
    ]);
  });

  it.each([
    ['getPrice', () => adapter.getPrice('price_pro')],
    ['previewPlanChange', () => adapter.previewPlanChange('sub_1', change)],
    ['chargePlanChange', () => adapter.chargePlanChange('sub_1', change, 'k')],
    ['payInvoiceWithCard', () => adapter.payInvoiceWithCard('in_1', 'pm_2', 'k')],
    ['previewNextPeriod', () => adapter.previewNextPeriod('sub_1', change)],
    ['previewNextBill', () => adapter.previewNextBill({ id: 'sub_1' })],
    ['getReductions', () => adapter.getReductions('sub_1')],
    ['hasWaitingItem', () => adapter.hasWaitingItem('cus_1')],
    ['getPaymentMethod', () => adapter.getPaymentMethod('pm_1')],
    ['schedulePlanChange', () => adapter.schedulePlanChange({ id: 'sub_1' }, change)],
    ['releaseSchedule', () => adapter.releaseSchedule('sched_1')],
  ])('%s answers a lost connection and a refusal as failures', async (_name, ask) => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('lost');
    });
    expect((await ask()).error).toMatchObject({ code: 'STRIPE_CONNECTION_ERROR' });
    vi.stubGlobal('fetch', async () => new Response('{"error":{"message":"no"}}', { status: 402 }));
    expect((await ask()).error).toMatchObject({ code: 'STRIPE_CARD_ERROR' });
  });
});

describe('a change planned for the end of the period', () => {
  const schedule = {
    id: 'sched_1',
    current_phase: { start_date: 100, end_date: 200 },
    phases: [
      { start_date: 1, end_date: 100, items: [{ price: 'price_before', quantity: 1 }] },
      {
        start_date: 100,
        end_date: 200,
        items: [{ price: 'price_pro', quantity: 3 }],
        discounts: [{ discount: 'di_1', coupon: 'co_1' }, { coupon: 'co_2' }, {}],
      },
    ],
  };
  const target = { priceId: 'price_starter', quantity: 3 };

  it('keeps the plan, the discounts and the card as they are until then', async () => {
    replies['POST /subscription_schedules'] = [200, schedule];
    const answer = await adapter.schedulePlanChange(
      { id: 'sub_1', defaultPaymentMethodId: 'pm_1' },
      target,
      'key_1'
    );
    expect(answer.value).toEqual({ id: 'sched_1' });
    // Each request has its own key: asking twice makes one schedule.
    expect(sent.map(({ key }) => key)).toEqual(['key_1-schedule', 'key_1-phases']);
    expect(sent.map(({ path, form }) => [path, form])).toEqual([
      ['/subscription_schedules', { from_subscription: 'sub_1' }],
      [
        '/subscription_schedules/sched_1',
        {
          end_behavior: 'release',
          proration_behavior: 'none',
          'phases[0][start_date]': '100',
          'phases[0][end_date]': '200',
          'phases[0][items][0][price]': 'price_pro',
          'phases[0][items][0][quantity]': '3',
          'phases[0][discounts][0][discount]': 'di_1',
          'phases[0][discounts][1][coupon]': 'co_2',
          'phases[1][items][0][price]': 'price_starter',
          'phases[1][items][0][quantity]': '3',
          'phases[1][iterations]': '1',
          'phases[1][proration_behavior]': 'none',
          'phases[1][discounts][0][discount]': 'di_1',
          'phases[1][discounts][1][coupon]': 'co_2',
          'default_settings[default_payment_method]': 'pm_1',
        },
      ],
    ]);
  });

  it('changes the schedule a plan has already, and makes no second one', async () => {
    replies['GET /subscription_schedules/sched_1'] = [200, schedule];
    await adapter.schedulePlanChange({ id: 'sub_1', scheduleId: 'sched_1' }, target);
    expect(sent.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /subscription_schedules/sched_1',
      'POST /subscription_schedules/sched_1',
    ]);
  });

  it('leaves no empty schedule behind when the change is refused', async () => {
    replies['POST /subscription_schedules'] = [200, schedule];
    replies['POST /subscription_schedules/sched_1'] = [400, { error: { message: 'no' } }];
    const answer = await adapter.schedulePlanChange({ id: 'sub_1' }, target);
    expect(answer.isFailure).toBe(true);
    expect(sent.at(-1)!.path).toBe('/subscription_schedules/sched_1/release');
  });

  it.each([
    ['failed on it', [500, {}]],
    ['is still working on it', [409, { error: { message: 'busy' } }]],
    ['had too many requests', [429, {}]],
  ] as [string, Reply][])('keeps the schedule when Stripe %s', async (_name, reply) => {
    replies['POST /subscription_schedules'] = [200, schedule];
    replies['POST /subscription_schedules/sched_1'] = reply;
    const answer = await adapter.schedulePlanChange({ id: 'sub_1' }, target);
    expect(answer.isFailure).toBe(true);
    expect(sent.at(-1)!.path).toBe('/subscription_schedules/sched_1');
  });

  it('is shown with the plan', async () => {
    const plan = (value: unknown) => [200, { id: 'sub_1', schedule: value }] as Reply;
    const read = async (value: unknown) => {
      replies['GET /subscriptions/sub_1'] = plan(value);
      const { scheduleId, plannedChange } = (await adapter.getSubscription('sub_1')).value!;
      return { scheduleId, plannedChange };
    };
    const next = { start_date: 200, items: [{ price: { id: 'price_starter' } }] };
    expect(await read({ ...schedule, phases: [...schedule.phases, next] })).toEqual({
      scheduleId: 'sched_1',
      plannedChange: { priceId: 'price_starter', quantity: 1, at: new Date(200_000) },
    });
    // A schedule that plans nothing, one that is not running, and none at all.
    expect(await read(schedule)).toEqual({ scheduleId: 'sched_1', plannedChange: undefined });
    expect(await read({ id: 'sched_2', current_phase: null })).toMatchObject({
      plannedChange: undefined,
    });
    expect(await read('sched_3')).toMatchObject({ scheduleId: 'sched_3' });
    expect(await read(null)).toEqual({ scheduleId: undefined, plannedChange: undefined });
  });
});
