import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { monthPrices, type NextBill } from '../pause-price';

const APRIL = new Date('2027-04-01T00:00:00Z');
const MARCH = new Date('2027-03-15T00:00:00Z');
const MAY = new Date('2027-05-01T00:00:00Z');
const plan = {
  id: 'sub_1',
  priceId: 'price_1',
  quantity: 3,
  currentPeriodEnd: APRIL,
};
const bill = (total: number, amountDue = total): NextBill => ({
  ...{ total, amountDue, currency: 'GBP' },
});
const ok = <T>(value: T) => ({ isFailure: false as const, value });
const off = (discount: object) => ({ isOnce: false, ...discount });

interface Given {
  discounts?: object[];
  ofCustomer?: object[];
  unitAmount?: number | null;
  balance?: number;
}
function prices(next: NextBill, given: Given) {
  const { discounts = [], ofCustomer = [], unitAmount = 1_000, balance = 0 } = given;
  const stripe = {
    getPrice: async () => ok({ unitAmount, currency: 'GBP' }),
    getReductions: async () =>
      ok({ ofPlan: discounts.map(off), ofCustomer: ofCustomer.map(off), balance }),
  };
  return monthPrices(stripe, plan, next, [MARCH, MAY]);
}

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('the price of a month on another day', () => {
  it.each([
    ['nothing taken off', bill(3_000), [], [3_000, 3_000]],
    ['a discount for ever', bill(2_700), [{ percentOff: 10 }], [2_700, 2_700]],
    [
      'one that has ended before the next bill',
      bill(3_000),
      [{ percentOff: 10, endsAt: APRIL }],
      [2_700, 3_000],
    ],
    [
      'an amount off',
      bill(2_500),
      [{ amountOff: 500, currency: 'GBP', endsAt: MAY }],
      [2_500, 3_000],
    ],
    [
      'two, one after the other',
      bill(2_250),
      [
        { amountOff: 500, currency: 'GBP' },
        { percentOff: 10, endsAt: MAY },
      ],
      [2_250, 2_500],
    ],
  ])('follows %s', async (_name, next, discounts, expected) => {
    const found = await prices(next, { discounts });
    expect(found.map((price) => price?.amount)).toEqual(expected);
  });

  it.each([
    [-1_000, { amount: 1_700, fromCredit: 1_000 }, { amount: 2_000, fromCredit: 1_000 }],
    [-9_000, { amount: 0, fromCredit: 2_700 }, { amount: 0, fromCredit: 3_000 }],
    [500, { amount: 3_200, fromCredit: 0 }, { amount: 3_500, fromCredit: 0 }],
  ])('counts what the customer has with us: %d', async (balance, before, after) => {
    const discounts = [{ percentOff: 10, endsAt: MAY }];
    const next = bill(2_700, Math.max(0, 2_700 + balance));
    expect(await prices(next, { discounts, balance })).toMatchObject([before, after]);
  });

  it('uses the discount of the customer while the plan has none of its own', async () => {
    const ofCustomer = [{ percentOff: 50, endsAt: MAY }];
    const amounts = async (discounts: object[], total: number) =>
      (await prices(bill(total), { discounts, ofCustomer })).map((price) => price?.amount);
    expect(await amounts([], 1_500)).toEqual([1_500, 3_000]);
    expect(await amounts([{ percentOff: 10 }], 2_700)).toEqual([2_700, 2_700]);
    // The plan's own ends while the customer still has one: nobody can say if that is used then.
    const ending = [{ percentOff: 10, endsAt: APRIL }];
    expect(await amounts(ending, 3_000)).toEqual([undefined, undefined]);
  });

  it('says none when the credit is not what Stripe takes off the next bill', async () => {
    expect(await prices(bill(3_000, 2_000), { balance: -500 })).toEqual([null, null]);
  });

  it.each([
    ['our sum is not what Stripe asks for the next bill', bill(3_100), [], 1_000],
    [
      'a discount is good for one bill only',
      bill(2_700),
      [{ percentOff: 10, isOnce: true }],
      1_000,
    ],
    ['a discount is in other money', bill(3_000), [{ amountOff: 500, currency: 'USD' }], 1_000],
    ['the price is not one amount per seat', bill(3_000), [], null],
  ])('says none when %s', async (_name, next, discounts, unitAmount) => {
    expect(await prices(next, { discounts, unitAmount })).toEqual([null, null]);
  });

  it.each(['getPrice', 'getReductions'])('says none without %s', async (name) => {
    const lost = async () => ({ isFailure: true, error: { message: 'lost' } });
    const stripe = {
      getPrice: async () => ok({ unitAmount: 1_000, currency: 'GBP' }),
      getReductions: async () => ok({ ofPlan: [], ofCustomer: [], balance: 0 }),
      [name]: lost,
    };
    expect(await monthPrices(stripe, plan, bill(3_000), [MAY])).toEqual([null]);
  });
});
