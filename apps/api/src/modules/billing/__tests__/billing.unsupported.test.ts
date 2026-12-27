/**
 * A plan that someone set up by hand in Stripe, in a way we do not sell (#1697): our pages would show
 * or send something wrong for it, so it is changed by us. Every plan that can be bought here can be
 * changed here, and every plan can be cancelled.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_BY_HAND_MESSAGE } from '@intelliflow/validators';
import { whyByHand } from '../unsupported';
import { pauseSetup, pauseTeardown, on } from './pause-setup';
import {
  STARTER,
  alarms,
  api,
  change,
  confirm,
  run,
  startWith,
  stripe,
  toPro,
  toProYear,
  toStarter,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));
vi.mock('../billing-email', () => ({ sendBillingEmail: async () => ({ isFailure: false }) }));

const ALARM = 'A customer wants to change a plan that was set up by hand';
type Plan = Record<string, unknown>;
type Items = { data: Record<string, unknown>[] };
const withItem = (more: Record<string, unknown>) => (plan: Plan) => ({
  ...plan,
  items: { data: [{ ...(plan.items as Items).data[0], ...more }] },
});
const phase = (from: number) => ({ start_date: from, items: [{ price: 'price_starter' }] });

/** What someone can do to a plan by hand. */
const BY_HAND: [string, (plan: Plan) => Plan][] = [
  ['a second item', (plan) => ({ ...plan, items: { data: [...(plan.items as Items).data, {}] } })],
  ['a price of its own', withItem({ price: { id: 'price_by_hand', unit_amount: 5_000 } })],
  ['another currency', (plan) => ({ ...plan, currency: 'jpy' })],
  ['a tax rate', (plan) => ({ ...plan, default_tax_rates: [{ id: 'txr_1' }] })],
  ['automatic tax', (plan) => ({ ...plan, automatic_tax: { enabled: true } })],
  ['a tax rate on its item', withItem({ tax_rates: [{ id: 'txr_1' }] })],
  ['a discount on its item', withItem({ discounts: ['di_1'] })],
  ['bills that are sent', (plan) => ({ ...plan, collection_method: 'send_invoice' })],
  [
    'several planned steps',
    ({ schedule, ...plan }) => {
      const planned = schedule as { phases: object[] } | null;
      if (!planned) return { ...plan, schedule };
      return { ...plan, schedule: { ...planned, phases: [...planned.phases, phase(2e9)] } };
    },
  ],
];
/** A smaller plan is on the way: what is set up by hand comes on top of that. */
const planSmaller = () => void (stripe.schedule = { id: 'sched_1', next: STARTER });

describe('a plan that can be changed here', () => {
  usePlanPayments();
  beforeEach(() => {
    vi.stubEnv('STRIPE_PRICE_ENTERPRISE_MONTHLY', 'price_ent');
    vi.stubEnv('STRIPE_PRICE_ENTERPRISE_ANNUAL', 'price_ent_year');
  });
  /** A plan as our checkout makes it. */
  const bought = (price: string) => {
    startWith({ price, quantity: 1 });
    stripe.prices.price_ent = { amount: 19_900, interval: 'month' };
    stripe.prices.price_ent_year = { amount: 199_000, interval: 'year' };
  };

  it.each([
    ['price_starter', toPro, 'changed'],
    ['price_starter_year', toProYear, 'changed'],
    ['price_pro', toStarter, 'planned'],
    ['price_pro_year', toStarter, 'planned'],
    ['price_ent', toPro, 'planned'],
    ['price_ent_year', toPro, 'planned'],
  ] as const)('is every one we sell: %s', async (price, to, status) => {
    bought(price);

    expect(await change(to)).toMatchObject({ status });
  });

  it.each([
    ['price_starter', toPro, 'changed'],
    ['price_starter_year', toProYear, 'changed'],
    ['price_pro', toStarter, 'planned'],
    ['price_pro_year', toStarter, 'planned'],
    ['price_ent', toPro, 'planned'],
    ['price_ent_year', toPro, 'planned'],
  ] as const)('is every one bought with a promotion code: %s', async (price, to, status) => {
    bought(price);
    stripe.offPlan = [{ percent: 20 }];

    expect(await change(to)).toMatchObject({ status });
  });

  it('is one at a price that is no longer sold', async () => {
    bought('price_starter_2025');
    stripe.prices.price_starter_2025 = { amount: 2_500, interval: 'month' };
    vi.stubEnv('STRIPE_PRICE_STARTER_OLD', 'price_starter_2025');

    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });

  it('is one with two seats given by hand', async () => {
    startWith({ price: 'price_starter', quantity: 2 });

    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });

  it('is one with a smaller plan on the way', async () => {
    startWith({ price: 'price_pro', quantity: 1 });
    await change(toStarter);

    expect(await change(toProYear)).toMatchObject({ status: 'changed' });
  });
});

describe('a plan set up by hand', () => {
  usePlanPayments();

  it.each(BY_HAND)('is not priced or changed here: %s', async (_what, byHand) => {
    startWith({ price: 'price_pro', quantity: 1 });
    planSmaller();
    const send = await confirm(toProYear);
    stripe.byHand = byHand;

    expect(await run(api().previewPlanChange(toProYear))).toBe(PLAN_BY_HAND_MESSAGE);
    expect(await run(send())).toBe(PLAN_BY_HAND_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('is refused also when it was set up a moment ago', async () => {
    const send = await confirm(toPro);
    let reads = 0;
    stripe.before = (request) => {
      if (request === 'GET /subscriptions/sub_1' && ++reads === 1) stripe.byHand = BY_HAND[3]![1];
    };

    expect(await run(send())).toBe(PLAN_BY_HAND_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('is refused while something else waits for the next bill', async () => {
    const send = await confirm(toPro);
    stripe.oneOff = 5_000;

    expect(await run(api().previewPlanChange(toPro))).toBe(PLAN_BY_HAND_MESSAGE);
    expect(await run(send())).toBe(PLAN_BY_HAND_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('gets no smaller plan planned on a trial, which the plan would end', async () => {
    startWith({ price: 'price_pro', quantity: 1 });
    stripe.status = 'trialing';
    stripe.trialEnd = stripe.periodEnd;

    expect(await run(api().previewPlanChange(toStarter))).toBe(PLAN_BY_HAND_MESSAGE);
    expect(await change(toProYear)).toMatchObject({ status: 'changed' });
  });

  it.each(BY_HAND)('can always be cancelled and kept: %s', async (_what, byHand) => {
    planSmaller();
    stripe.byHand = byHand;

    expect(await run(api().updateSubscription({ cancelAtPeriodEnd: true }))).toMatchObject({
      status: 'changed',
    });
    expect(stripe.cancelAtPeriodEnd).toBe(true);
    expect(await run(api().updateSubscription({ cancelAtPeriodEnd: false }))).toMatchObject({
      status: 'changed',
    });
  });

  it('names our address, and tells us once for each plan', () => {
    const plan = { id: 'sub_told', priceId: 'price_starter', handMade: ['tax'] };
    expect(whyByHand(plan)).toBe(PLAN_BY_HAND_MESSAGE);
    expect(whyByHand(plan)).toBe(PLAN_BY_HAND_MESSAGE);
    whyByHand({ ...plan, id: 'sub_other' });

    expect(alarms()).toEqual([ALARM, ALARM]);
    expect(PLAN_BY_HAND_MESSAGE).toContain('crm@leangency.com');
  });
});

describe('a pause of a plan set up by hand', () => {
  let t: ReturnType<typeof pauseSetup>;
  beforeEach(() => void (t = pauseSetup()));
  afterEach(pauseTeardown);

  it('is not offered', async () => {
    t.stripe.byHand = BY_HAND[3]![1];

    expect(await t.api().previewPause()).toMatchObject({
      ...{ isOffered: false, reason: PLAN_BY_HAND_MESSAGE },
    });
  });

  it('is not ended by a payment here', async () => {
    await t.pause(2);
    await t.goTo(on('2027-02-05', '09:00:00'));
    t.stripe.byHand = BY_HAND[3]![1];
    t.stripe.asked.length = 0;

    expect(await t.api().previewResume()).toMatchObject({ reason: PLAN_BY_HAND_MESSAGE });
    const month = { expected: { amount: 7_900, currency: 'GBP' } };
    expect(await t.run(t.api().resumePlan(month))).toBe(PLAN_BY_HAND_MESSAGE);
    expect(t.stripe.asked).toEqual([]);
  });
});
