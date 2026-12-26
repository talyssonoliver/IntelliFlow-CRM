/**
 * The amounts around a pause (#1697): each one is what Stripe charges on the day it is named for, also
 * when a discount ends on the way. The plan was bought on 1 January with 20 % off for three months.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { on, pauseSetup, pauseTeardown, seconds } from './pause-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

const FULL = 7_900;
const LESS = 6_320;
const endOfOff = seconds(on('2027-04-01'));
const march = on('2027-03-15', '09:00:00');
const shown = (amount: number) => ({ expected: { amount, currency: 'GBP' } });

let t: ReturnType<typeof pauseSetup>;
beforeEach(() => {
  t = pauseSetup();
  t.stripe.anchor = seconds(on('2027-01-01'));
  t.stripe.periodStart = t.stripe.anchor;
  t.stripe.periodEnd = seconds(on('2027-02-01'));
  t.stripe.offPlan = [{ percent: 20, until: endOfOff }];
  vi.setSystemTime(on('2027-01-20'));
});
afterEach(pauseTeardown);

const resume = (order: Parameters<ReturnType<typeof t.api>['resumePlan']>[0]) =>
  t.run(t.api().resumePlan(order));

describe('the first bill after a pause', () => {
  it('has its own price for each length of the pause', async () => {
    const { choices, currency } = await t.api().previewPause();
    expect(currency).toBe('GBP');
    expect(choices.map(({ until, amountDue }) => [until, amountDue])).toEqual([
      [on('2027-03-01'), LESS],
      [on('2027-04-01'), FULL],
      [on('2027-05-01'), FULL],
    ]);
  });

  it.each([
    [1, '2027-03-01', LESS],
    [2, '2027-04-01', FULL],
  ] as const)('of %d months is what is charged on that day', async (months, day, amountDue) => {
    await t.pause(months);
    const next = { amountDue, currency: 'GBP', at: on(day) };
    expect(await t.api().getUpcomingInvoice({})).toEqual(next);
    await t.goTo(on('2027-02-10'));
    expect(await t.api().getUpcomingInvoice({})).toEqual(next);
    await t.goTo(on(day, '20:00:00'));
    expect(t.stripe.paid).toEqual([expect.stringMatching(new RegExp(` ${amountDue}$`))]);
  });

  /** Whatever is said for the day after a pause is what is charged on it, to the second. */
  type Off = (typeof t.stripe.offPlan)[number];
  const forEver = { percent: 10 };
  it.each<[string, { plan?: Off[]; customer?: Off; seats?: number; credit?: number }, number]>([
    ['with a discount that ends a second after it', { plan: [{ percent: 20, until: 1 }] }, LESS],
    ['with a discount that ends at that second', { plan: [{ percent: 20, until: 0 }] }, FULL],
    ['with a discount that never ends', { plan: [forEver] }, 7_110],
    ['with an amount off that has ended', { plan: [{ amount: 1_000, until: -1 }] }, FULL],
    ['with an amount off that goes on', { plan: [{ amount: 1_000 }] }, 6_900],
    [
      'with two, of which one ends',
      { plan: [{ amount: 1_000 }, { percent: 20, until: 0 }] },
      6_900,
    ],
    ['with two that go on', { plan: [{ amount: 1_000 }, { percent: 20 }] }, 5_520],
    ['with a discount of the customer that goes on', { customer: { percent: 20 } }, LESS],
    ['with a discount of the customer that ends', { customer: { percent: 20, until: 0 } }, FULL],
    [
      'with one of the plan and one of the customer',
      { plan: [forEver], customer: { percent: 50 } },
      7_110,
    ],
    ['for three seats', { plan: [{ percent: 20, until: 0 }], seats: 3 }, 23_700],
    ['for three seats with 33 % off', { plan: [{ percent: 33 }], seats: 3 }, 15_879],
    ['with credit', { plan: [{ percent: 20, until: 0 }], credit: 2_500 }, 5_400],
  ])('is right %s', async (_name, given, amountDue) => {
    const { plan = [], customer = null, seats = 1, credit = 0 } = given;
    // The ends are given from the moment of the first bill after the pause.
    const from = ({ until, ...off }: Off): Off =>
      until === undefined ? off : { ...off, until: endOfOff + until };
    t.stripe.offPlan = plan.map(from);
    t.stripe.offCustomer = customer && from(customer);
    Object.assign(t.stripe, { credit, plan: { ...t.stripe.plan, quantity: seats } });
    expect((await t.api().previewPause()).choices[1]).toMatchObject({ amountDue });
    await t.pause(2);
    expect(await t.api().getUpcomingInvoice({})).toMatchObject({ amountDue });
    await t.goTo(on('2027-04-01', '20:00:00'));
    expect(t.stripe.paid).toEqual([`pm_plan in_3 ${amountDue}`]);
  });

  it.each([
    [
      'the discount of the plan ends and the customer has one, too',
      () => void (t.stripe.offCustomer = { percent: 50 }),
    ],
    [
      'a discount is for one bill only',
      () => void (t.stripe.offPlan = [{ percent: 20, once: true }]),
    ],
  ])('has no price when %s', async (_name, happens) => {
    happens();
    const { choices } = await t.api().previewPause();
    expect(choices[1]).toMatchObject({ amountDue: null });
  });

  it.each([
    ['a bill has something on it that we cannot explain', () => void (t.stripe.extra = 100)],
    [
      'the discounts cannot be read',
      () => void (t.stripe.loseRequest = (request) => request === 'DISCOUNTS'),
    ],
  ])('has no price when %s', async (_name, happens) => {
    happens();
    const { choices } = await t.api().previewPause();
    expect(choices.map(({ amountDue }) => amountDue)).toEqual([null, null, null]);
    await t.pause(2);
    expect(await t.api().getUpcomingInvoice({})).toMatchObject({
      ...{ amountDue: null, at: on('2027-04-01') },
    });
  });
});

it('is what the card pays after the credit, which a skipped bill does not use', async () => {
  t.stripe.credit = 2_000;
  const { choices } = await t.api().previewPause();
  expect(choices.map(({ amountDue }) => amountDue)).toEqual([
    ...[LESS - 2_000, FULL - 2_000, FULL - 2_000],
  ]);
  await t.pause(2);
  await t.goTo(on('2027-02-10'));
  expect(await t.api().getUpcomingInvoice({})).toMatchObject({ amountDue: FULL - 2_000 });
  await t.goTo(on('2027-04-01', '20:00:00'));
  expect(t.stripe.paid).toEqual([`pm_plan in_3 ${FULL - 2_000}`]);
});

describe('the month that ends a pause', () => {
  beforeEach(async () => {
    await t.pause(2);
    await t.goTo(march);
    t.stripe.asked.length = 0;
  });

  it('costs what a month costs today, and not what the next renewal does', async () => {
    const { month } = await t.api().previewResume();
    expect(month).toMatchObject({ amount: LESS, currency: 'GBP' });
    expect(await resume(shown(month!.amount!))).toMatchObject({ status: 'changed' });
    expect(t.stripe.paid).toEqual([`pm_plan in_3 ${LESS}`]);
  });

  it('is asked for again at its new price, which can then be paid', async () => {
    const month = { amount: LESS, currency: 'GBP' };
    expect(await resume(shown(FULL))).toEqual({
      ...{ status: 'price_changed', month: { ...month, fromCredit: 0 } },
    });
    expect(t.stripe.asked).toEqual(['UNPAUSE', 'PAUSE']);
    expect(t.stripe.paid).toEqual([]);
    expect(await t.api().getSubscription()).toMatchObject({ pause: { state: 'running' } });
    expect(await resume({ expected: month })).toMatchObject({ status: 'changed' });
    expect(t.stripe.paid).toEqual([`pm_plan in_3 ${LESS}`]);
  });

  it.each([
    ['a part of it', 2_000, LESS - 2_000, 'pm_plan'],
    ['all of it', 9_000, 0, 'credit'],
  ])('says what the card pays when the credit pays %s', async (_name, credit, amount, payer) => {
    t.stripe.credit = credit;
    const { month } = await t.api().previewResume();
    expect(month).toMatchObject({ amount, fromCredit: LESS - amount });
    expect(await resume(shown(FULL))).toMatchObject({
      ...{ status: 'price_changed', month: { amount, fromCredit: LESS - amount } },
    });
    expect(await resume(shown(amount))).toMatchObject({ status: 'changed' });
    expect(t.stripe.paid).toEqual([`${payer} in_3 ${amount}`]);
  });

  it('is never charged without a price that was shown, and then has one', async () => {
    t.stripe.extra = 100;
    const { month } = await t.api().previewResume();
    expect(month).toMatchObject({ amount: null, currency: 'GBP' });
    const asked = await resume({ expected: null });
    expect(asked).toMatchObject({ status: 'price_changed', month: { amount: LESS + 100 } });
    expect(t.stripe.paid).toEqual([]);
    expect(await resume(shown(LESS + 100))).toMatchObject({ status: 'changed' });
  });
});
