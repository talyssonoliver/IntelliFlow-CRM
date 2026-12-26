/** The dates of a pause and the one answer to "is this plan paused" (#1697). */
import { describe, expect, it } from 'vitest';
import { addMonths, hasPause, marksOf, pauseDates, pauseOf } from '../pause-dates';

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const at = (day: string) => new Date(`${day}T17:46:40Z`);
const day = (date?: Date) => date?.toISOString().slice(0, 10);

describe('the dates of a pause', () => {
  // The day the plan began, the end of the paid period, and the first bill after 1, 2 and 3 months.
  it.each([
    ['2026-11-15', '2027-01-15', ['2027-02-15', '2027-03-15', '2027-04-15']],
    ['2026-11-28', '2027-01-28', ['2027-02-28', '2027-03-28', '2027-04-28']],
    ['2026-10-29', '2027-01-29', ['2027-02-28', '2027-03-29', '2027-04-29']],
    ['2026-10-30', '2027-01-30', ['2027-02-28', '2027-03-30', '2027-04-30']],
    ['2026-10-31', '2027-01-31', ['2027-02-28', '2027-03-31', '2027-04-30']],
    // The period ends on a day that was cut: the next one is the 31st again.
    ['2026-10-31', '2027-02-28', ['2027-03-31', '2027-04-30', '2027-05-31']],
    ['2026-10-31', '2026-11-30', ['2026-12-31', '2027-01-31', '2027-02-28']],
    ['2027-10-31', '2028-01-31', ['2028-02-29', '2028-03-31', '2028-04-30']],
    // Over the new year, and over both changes of the clock.
    ['2026-11-20', '2026-12-20', ['2027-01-20', '2027-02-20', '2027-03-20']],
    ['2026-11-20', '2027-03-20', ['2027-04-20', '2027-05-20', '2027-06-20']],
    ['2026-05-20', '2026-10-20', ['2026-11-20', '2026-12-20', '2027-01-20']],
  ])('of a plan from %s, paid until %s', (began, paidUntil, firstBills) => {
    const plan = { billingCycleAnchor: at(began), currentPeriodEnd: at(paidUntil) };
    for (const [index, firstBill] of firstBills.entries()) {
      const months = index + 1;
      const dates = pauseDates(plan, months)!;
      expect(dates.from).toEqual(at(paidUntil));
      expect(dates.until).toEqual(at(firstBill));
      // What Stripe does with every bill of that time: one made before `resumesAt` is skipped.
      const bills = [0, 1, 2, 3, 4].map((later) => {
        const passed = pauseDates(plan, later)!.until;
        return passed;
      });
      const skipped = bills.filter((bill) => bill.getTime() + HOUR < dates.resumesAt.getTime());
      expect(skipped).toHaveLength(months);
      const last = skipped.at(-1)!;
      expect(dates.resumesAt.getTime() - last.getTime()).toBeGreaterThanOrEqual(26 * DAY);
      expect(dates.until.getTime() - dates.resumesAt.getTime()).toBe(DAY);
    }
  });

  it('are not worked out when our sum does not give the day Stripe has', () => {
    const billingCycleAnchor = at('2026-11-15');
    expect(
      pauseDates({ billingCycleAnchor, currentPeriodEnd: at('2027-01-16') }, 1)
    ).toBeUndefined();
    const anHourOff = new Date(at('2027-01-15').getTime() + HOUR);
    expect(pauseDates({ billingCycleAnchor, currentPeriodEnd: anHourOff }, 1)).toBeUndefined();
    expect(pauseDates({ currentPeriodEnd: at('2027-01-15') }, 1)).toBeUndefined();
  });

  it('count twelve months from the 29th of February to the 28th', () => {
    expect(day(addMonths(at('2028-02-29'), 12))).toBe('2029-02-28');
  });
});

describe('whether a plan is paused', () => {
  const [from, until] = [at('2027-01-20'), at('2027-02-20')];
  const plan = {
    ...{ status: 'active', currentPeriodEnd: at('2027-03-20') },
    metadata: { tenantId: 't1', ...marksOf('row_1', { from, until }) },
    pauseCollection: {},
  };
  const bare = { status: 'active', currentPeriodEnd: at('2027-03-20') };
  const before = (date: Date) => new Date(date.getTime() - 1);

  it('is planned, then running, then over, each at its exact moment', () => {
    expect(pauseOf(plan, before(from))).toEqual({ state: 'planned', from, until });
    expect(pauseOf(plan, from)).toEqual({ state: 'running', from, until });
    const lastDay = { ...plan, pauseCollection: undefined };
    expect(pauseOf(lastDay, before(until))).toEqual({ state: 'running', from, until });
    expect(pauseOf(lastDay, until)).toBeNull();
    expect(hasPause(plan, before(from))).toBe(true);
    expect(hasPause(lastDay, until)).toBe(false);
  });

  it('says that it has ended while the first bill after it is not taken yet', () => {
    const after = { ...plan, pauseCollection: undefined };
    const withBill = (status: string) => pauseOf({ ...after, latestInvoice: { status } }, until);
    expect(withBill('draft')).toEqual({ state: 'ended', from, until });
    expect(withBill('open')).toEqual({ state: 'ended', from, until });
    expect(withBill('paid')).toBeNull();
  });

  it('says nothing of a pause that is long over when a later bill is made', () => {
    const later = { ...plan, pauseCollection: undefined, currentPeriodEnd: at('2027-04-20') };
    const withBill = (status: string) =>
      pauseOf({ ...later, latestInvoice: { status } }, at('2027-03-20'));
    expect(withBill('draft')).toBeNull();
    expect(withBill('open')).toBeNull();
  });

  it('counts the month after the pause to its end in every month', () => {
    const [start, end] = [at('2027-12-31'), at('2028-01-31')];
    const metadata = { ...marksOf('row_1', { from: start, until: end }) };
    const latestInvoice = { status: 'open' };
    const first = { status: 'active', metadata, latestInvoice, currentPeriodEnd: at('2028-02-29') };
    expect(pauseOf(first, end)).toMatchObject({ state: 'ended' });
    expect(pauseOf({ ...first, currentPeriodEnd: at('2028-03-31') }, at('2028-02-29'))).toBeNull();
  });

  it('knows a pause that was made at Stripe by hand, without dates', () => {
    const unknown = { state: 'running', from: null, until: null };
    expect(pauseOf({ ...bare, pauseCollection: {} }, from)).toEqual(unknown);
    // Ours is over, and someone set another one.
    expect(pauseOf(plan, until)).toEqual(unknown);
    // Stripe's own status: a trial that ended without a card.
    expect(pauseOf({ ...bare, status: 'paused' }, from)).toEqual(unknown);
  });

  it('is no pause when it was taken off before it began, or when the plan has ended', () => {
    expect(pauseOf({ ...plan, pauseCollection: undefined }, before(from))).toBeNull();
    expect(pauseOf({ ...plan, status: 'canceled' }, from)).toBeNull();
    expect(pauseOf(bare, from)).toBeNull();
    const unreadable = { pauseFrom: 'soon', pauseUntil: 'later' };
    expect(pauseOf({ ...bare, metadata: unreadable }, from)).toBeNull();
  });
});
