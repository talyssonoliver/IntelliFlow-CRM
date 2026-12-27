/**
 * A smaller plan, which starts at the end of the paid period (#1697). The set-up says what is real and
 * what is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKOUT_RUNNING_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLANNED_CHANGE_STAYS_MESSAGE,
  PLAN_ALREADY_PLANNED_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
} from '@intelliflow/validators';
import { clearBillingCache } from '../billing.router';
import { NOT_CONFIRMED_MESSAGE } from '../plan-change';
import { HELD_AFTER_FAILURE_MS, IN_FLIGHT_MS } from '../one-subscription';
import { BEFORE_RENEWAL_MS } from '../before-renewal';
import {
  CHARGE,
  MINUTE,
  PLAN_LATER,
  PRO,
  RELEASE,
  STARTER,
  TWO_SEATS,
  alarms,
  api,
  change,
  confirm,
  db,
  finish,
  later,
  look,
  run,
  startWith,
  states,
  stripe,
  switchedTo,
  toPro,
  toProYear,
  toStarter,
  toStarterYear,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

describe('a smaller plan', () => {
  beforeEach(() => {
    startWith(PRO);
  });
  const BY_YEAR = { next: { price: 'price_starter_year', quantity: 1 } };

  it('starts at the end of the paid period, and costs nothing now', async () => {
    const offer = await api().previewPlanChange(toStarter);
    expect(offer).toMatchObject({ kind: 'later', amount: 2_900, amountToday: 0 });
    expect(offer.at).toBeInstanceOf(Date);
    expect(await change(toStarter)).toMatchObject({
      status: 'planned',
      subscription: { planId: 'professional', plannedChange: { planId: 'starter', quantity: 1 } },
    });
    expect(stripe.plan).toEqual(PRO);
    expect(stripe.paid).toEqual([]);
    expect(stripe.schedule).toMatchObject({ next: STARTER, card: 'pm_plan' });
    expect(switchedTo).toEqual([]);
    expect(await api().getSubscription()).toMatchObject({ plannedChange: { planId: 'starter' } });
  });

  it('can be chosen again, and taken back', async () => {
    await change(toStarter);
    expect(await api().previewPlanChange(toStarterYear)).toMatchObject({ replacesPlanned: true });
    await change(toStarterYear);
    expect(stripe.schedule).toMatchObject({ id: 'sched_1', ...BY_YEAR });
    const kept = await run(api().keepPlan());
    expect(kept).toMatchObject({ status: 'changed', subscription: { planId: 'professional' } });
    expect(stripe.schedule).toBeNull();
    expect(states()).toEqual(['SETTLED', 'SETTLED', 'SETTLED']);
  });

  it('makes way for a bigger one: removed and read back first, then charged', async () => {
    await change(toStarterYear);
    expect(await change(toProYear)).toMatchObject({ status: 'changed' });
    expect(stripe.asked.slice(-2)).toEqual([RELEASE, CHARGE]);
    expect(stripe.schedule).toBeNull();
  });

  it('is there again when the bigger one is refused', async () => {
    await change(toStarterYear);
    stripe.cards.pm_plan = 'refused';
    expect(await change(toProYear)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.schedule).toMatchObject(BY_YEAR);
    expect(await change(toProYear)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.schedule).toMatchObject(BY_YEAR);
  });

  it('is there again when the bank did not approve the bigger one', async () => {
    await change(toStarterYear);
    stripe.cards.pm_plan = 'asks the bank';
    await change(toProYear);
    expect(stripe.schedule).toBeNull();
    await finish(true);
    expect(stripe.schedule).toMatchObject(BY_YEAR);
  });

  it('is not replaced by a page that did not show it', async () => {
    const [bigger, smaller] = [await confirm(toProYear), await confirm(toStarter)];
    await change(toStarterYear);
    expect(await run(bigger())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(await run(smaller())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(stripe.schedule).toMatchObject(BY_YEAR);
    expect(stripe.paid).toEqual([]);
  });

  it.each([
    ['a bigger one', async () => run((await confirm(toProYear))())],
    ['an ended plan', () => run(api().cancelSubscription({ atPeriodEnd: true }))],
  ])('stays when a colleague planned it at the moment of %s that fails', async (_name, work) => {
    await change(toStarter);
    const rows: unknown[] = [];
    stripe.before = (request) => {
      if (request !== 'GET /subscriptions/sub_1' || rows.length) return;
      rows.push(db.attempts.at(-1)!.request);
      stripe.schedule!.next = BY_YEAR.next;
    };
    expect(await work()).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(stripe.schedule).toMatchObject(BY_YEAR);
    // Should we stop there, whoever finds the row puts nothing back that was not taken away.
    expect(rows[0]).not.toContain('"planned"');
  });

  it('is missed aloud when it cannot be put back', async () => {
    await change(toStarterYear);
    stripe.cards.pm_plan = 'refused';
    stripe.loseRequest = (request) => request === PLAN_LATER;
    expect(await change(toProYear)).toBe(
      `${PLAN_CHANGE_CARD_REFUSED_MESSAGE} ${PLANNED_CHANGE_LOST_MESSAGE}`
    );
    expect(alarms()).toContain('A planned plan change was removed and could not be put back');
  });

  it('stops the bigger one when it cannot be removed', async () => {
    await change(toStarterYear);
    stripe.loseRequest = (request) => request === RELEASE;
    expect(await change(toProYear)).toBe(PLANNED_CHANGE_STAYS_MESSAGE);
    expect(stripe.asked).not.toContain(CHARGE);
    expect(stripe.schedule).toMatchObject(BY_YEAR);
    // The request may still arrive, so what was planned is looked at again before the row ends.
    expect(states()).toEqual(['SETTLED', 'ASKING']);
    stripe.schedule = null;
    later(6 * MINUTE);
    stripe.loseRequest = () => false;
    await look();
    expect(stripe.schedule).toMatchObject(BY_YEAR);
    expect(states()).toEqual(['SETTLED', 'FAILED']);
  });

  it('is planned once when the answer of the first request was lost', async () => {
    let lost = 0;
    stripe.loseAnswerTo = (request) => request === PLAN_LATER && lost++ === 0;
    expect(await change(toStarter)).toMatchObject({ status: 'planned' });
    expect(stripe.schedule).toMatchObject({ next: STARTER });
    expect(stripe.schedules).toBe(1);
  });

  it('is planned once by two at the same moment, and the other is told', async () => {
    const [first, second] = [await confirm(toStarter), await confirm(toStarterYear)];
    const answers = await run(
      Promise.all([first(), second()].map((one) => one.catch((error: Error) => error.message)))
    );
    expect(answers).toEqual([
      expect.objectContaining({ status: 'planned' }),
      PLAN_BEING_CHANGED_MESSAGE,
    ]);
    expect(stripe.schedules).toBe(1);
    expect(stripe.schedule).toMatchObject({ next: STARTER });
  });

  it('is told apart from a payment while it is taken back', async () => {
    await change(toStarter);
    const [smaller, bigger] = [await confirm(toStarterYear), await confirm(toProYear)];
    const heard: unknown[] = [];
    stripe.before = async (request) => {
      if (request !== RELEASE) return;
      stripe.before = () => {};
      for (const second of [smaller, bigger]) {
        heard.push(await second().catch((error: Error) => error.message));
      }
    };
    expect(await run(api().keepPlan())).toMatchObject({ status: 'changed' });
    expect(heard).toEqual([PLAN_BEING_CHANGED_MESSAGE, PLAN_BEING_CHANGED_MESSAGE]);
    expect(stripe.paid).toEqual([]);
  });

  it('hears of the payment while a bigger one is paid, also when that is on already', async () => {
    const [bigger, smaller] = [await confirm(toProYear), await confirm(toStarter)];
    const heard: unknown[] = [];
    let reads = 0;
    stripe.before = async (request) => {
      const isPaid =
        stripe.plan.price === 'price_pro_year' && request === 'GET /subscriptions/sub_1';
      if (request !== CHARGE && !(isPaid && reads++ === 0)) return;
      const second = isPaid ? await confirm(toStarter) : smaller;
      heard.push(await second().catch((error: Error) => error.message));
    };
    expect(await run(bigger())).toMatchObject({ status: 'changed' });
    expect(heard).toEqual([CHECKOUT_RUNNING_MESSAGE, CHECKOUT_RUNNING_MESSAGE]);
    expect(stripe.schedule).toBeNull();
  });

  it('gives way to one that was planned elsewhere at that moment', async () => {
    stripe.before = (request) => {
      if (request === PLAN_LATER) stripe.schedule ??= { id: 'sched_9', ...BY_YEAR };
    };
    expect(await change(toStarter)).toBe(PLAN_ALREADY_PLANNED_MESSAGE);
    expect(stripe.schedule).toMatchObject({ id: 'sched_9', ...BY_YEAR });
    expect(states()).toEqual(['FAILED']);
  });

  it('says so when Stripe does not take it', async () => {
    stripe.refuseRequest = (request) => (request === PLAN_LATER ? { status: 400 } : undefined);
    expect(await change(toStarter)).toBe('Stripe does not do it');
    expect(states()).toEqual(['FAILED']);
  });

  it('gives way to a cancellation, and comes back when that fails', async () => {
    await change(toStarter);
    stripe.loseRequest = (request) => request === CHARGE;
    const cancel = () => run(api().cancelSubscription({ atPeriodEnd: true }));
    expect(await cancel()).toBe(NOT_CONFIRMED_MESSAGE);
    // While the request may still arrive, nothing is planned: Stripe would not end the plan then.
    expect(stripe.schedule).toBeNull();
    stripe.loseRequest = () => false;
    expect(await cancel()).toBe('Not cancelled yet. Try again in a few minutes.');
    later(6 * MINUTE);
    await look();
    expect(stripe.schedule).toMatchObject({ next: STARTER });
    await run(api().cancelSubscription({ atPeriodEnd: true }));
    expect(stripe.schedule).toBeNull();
    expect(stripe.cancelAtPeriodEnd).toBe(true);
  });

  it('is paid with the new card when the customer changes theirs', async () => {
    await change(toStarter);
    await run(api().updatePaymentMethod({ paymentMethodId: 'pm_typed', setAsDefault: true }));
    expect(stripe.schedule).toMatchObject({ next: STARTER, card: 'pm_typed' });
    vi.setSystemTime(stripe.periodEnd * 1_000 + 61 * MINUTE);
    clearBillingCache();
    expect(await api().getSubscription()).toMatchObject({ planId: 'starter' });
    expect(stripe.planCard).toBe('pm_typed');
    expect(stripe.paid).toEqual(['pm_typed in_1 2900']);
  });
});

describe('a bigger plan just before a planned smaller one starts', () => {
  const PERIOD_END = Date.parse('2027-01-20T09:00:00Z');
  const ONE_SEAT = { next: { price: 'price_starter', quantity: 1 } };
  const TOO_LATE =
    'The change you planned starts on 20 January 2027. You can change your plan again after that day, or press Keep my plan in Billing first and change it now.';
  const before = (ms: number) => vi.setSystemTime(PERIOD_END - ms);
  beforeEach(async () => {
    startWith(TWO_SEATS);
    vi.setSystemTime(new Date('2027-01-02T09:00:00Z'));
    stripe.periodStart = Date.parse('2026-12-20T09:00:00Z') / 1_000;
    stripe.periodEnd = PERIOD_END / 1_000;
    await change(toStarter);
    stripe.asked = [];
  });

  it('is refused, on the page and at the press, and the planned one stays', async () => {
    before(BEFORE_RENEWAL_MS + 10 * MINUTE);
    const confirmed = await confirm(toPro);
    before(BEFORE_RENEWAL_MS);
    expect(await run(confirmed())).toBe(TOO_LATE);
    for (const bigger of [toPro, toStarterYear]) {
      await expect(api().previewPlanChange(bigger)).rejects.toThrow(TOO_LATE);
    }
    expect(stripe.asked).toEqual([]);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
  });

  it('is made a minute earlier, and once the smaller one is taken back', async () => {
    before(BEFORE_RENEWAL_MS + MINUTE);
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });

  it('is made when the customer has kept their plan first', async () => {
    before(60 * MINUTE);
    await run(api().keepPlan());
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });

  it('is made when nothing is planned, and another smaller plan may still take its place', async () => {
    before(60 * MINUTE);
    await api().previewPlanChange(toStarter);
    stripe.schedule = null;
    clearBillingCache();
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });

  it('leaves time for the smaller one to come back, whatever goes wrong', () => {
    const HOURLY_LOOK_MS = 60 * MINUTE;
    expect(BEFORE_RENEWAL_MS).toBeGreaterThan(
      HELD_AFTER_FAILURE_MS + IN_FLIGHT_MS + HOURLY_LOOK_MS
    );
  });

  it('comes back in time when the bank was never answered, and starts at the period end', async () => {
    before(BEFORE_RENEWAL_MS + MINUTE);
    stripe.cards.pm_plan = 'asks the bank';
    expect(await change(toPro)).toMatchObject({ status: 'needs_approval' });
    expect(stripe.schedule).toBeNull();
    // Stripe gives the payment up after 23 hours, and the hourly look finds that.
    before(3 * 60 * MINUTE);
    await look();
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
    before(-MINUTE);
    expect(await api().getSubscription()).toMatchObject({ planId: 'starter', quantity: 1 });
    expect(stripe.paid).toEqual([]);
  });
});
