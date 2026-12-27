/**
 * Pausing the plan (#1697): it starts after the paid period, skips exactly the chosen bills, and a
 * workspace has it once in twelve months. The real router, lock and Stripe adapter run. Only the
 * network and the database are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PAYER_IS_BUSY_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PAUSE_IS_OFF_MESSAGE,
  PLAN_MANAGERS_ONLY_MESSAGE,
} from '@intelliflow/validators';
import {
  BEFORE_BILL_MS,
  PAUSE_CHANGE_OPEN_MESSAGE,
  PAUSE_ENDING_MESSAGE,
  PAUSE_PLANNED_MESSAGE,
  PAUSE_RUNNING_MESSAGE,
  PAUSE_THERE_MESSAGE,
  PAUSE_TRIAL_MESSAGE,
  PAUSE_UNPAID_MESSAGE,
  PAUSE_YEARLY_MESSAGE,
} from '../pause-refusals';
import { IN_FLIGHT_MS } from '../one-subscription';
import { DAY, HOUR, MINUTE, on, pauseSetup, pauseTeardown, seconds } from './pause-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

const UNCONFIRMED = 'We could not confirm this yet. Check Billing in a few minutes.';
const toProYear = { planId: 'professional', billingCycle: 'annual' } as const;
const toStarter = { planId: 'starter', billingCycle: 'monthly' } as const;
const from = on('2027-01-20');

let t: ReturnType<typeof pauseSetup>;
beforeEach(() => void (t = pauseSetup()));
afterEach(pauseTeardown);

describe('a pause', () => {
  it('starts when the paid period ends, and the page knows its days before the customer confirms', async () => {
    expect(await t.api().previewPause()).toEqual({
      isOffered: true,
      reason: null,
      choices: [
        { months: 1, from, until: on('2027-02-20'), amountDue: 7_900 },
        { months: 2, from, until: on('2027-03-20'), amountDue: 7_900 },
        { months: 3, from, until: on('2027-04-20'), amountDue: 7_900 },
      ],
      currency: 'GBP',
    });
    const until = on('2027-02-20');
    expect(await t.pause()).toMatchObject({ pause: { state: 'planned', from, until } });
    expect(t.stripe.asked).toEqual(['PAUSE']);
    expect(t.stripe.pausedUntil).toBe(seconds(on('2027-02-19')));
    expect(t.states()).toEqual(['SETTLED']);
    expect(await t.api().getSubscription()).toMatchObject({ pause: { state: 'planned' } });
  });

  it.each([
    [1, '2027-02-20'],
    [2, '2027-03-20'],
    [3, '2027-04-20'],
  ] as const)('of %d months skips so many bills, and the next one is paid', async (months, day) => {
    await t.pause(months);
    await t.goTo(on('2027-01-20', '19:00:00'));
    expect(t.stripe.skipped).toBe(1);
    expect(await t.goTo(new Date(on(day).getTime() - MINUTE))).toMatchObject({
      pause: { state: 'running', until: on(day) },
    });
    expect(t.stripe.skipped).toBe(months);
    expect(t.stripe.paid).toEqual([]);
    expect(await t.goTo(new Date(on(day).getTime() + 30 * MINUTE))).toMatchObject({
      pause: { state: 'ended', until: on(day) },
    });
    expect(await t.goTo(new Date(on(day).getTime() + 2 * HOUR))).toMatchObject({ pause: null });
    expect(t.stripe.paid).toEqual([`pm_plan in_${months + 1} 7900`]);
    expect(t.stripe.skipped).toBe(months);
    // The bill of the month after that one is a bill like any other.
    const nextBill = new Date(t.stripe.periodEnd * 1_000 + 30 * MINUTE);
    expect(await t.goTo(nextBill)).toMatchObject({ pause: null });
    expect(t.stripe.invoice.status).toBe('draft');
  });

  it('is not set for other days than the page showed', async () => {
    const order = { durationMonths: 1, until: on('2027-02-19') } as const;
    expect(await t.run(t.api().pauseSubscription(order))).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(t.stripe.asked).toEqual([]);
  });

  it('is told to the rest of the system once, with the day of the next bill', async () => {
    await t.pause(2);
    await t.pause(2);
    expect(t.published.map(({ eventType, resumesAt }) => [eventType, resumesAt])).toEqual([
      ['subscription.paused', on('2027-03-20')],
    ]);
  });

  it('changes nothing when our dates do not fit the plan, and we hear of it', async () => {
    t.stripe.anchor = seconds(on('2026-11-20', '10:00:00'));
    expect(await t.run(t.api().previewPause())).toContain('could not work out the dates');
    expect(t.alarms()).toEqual(['The dates of a pause do not fit the plan']);
  });
});

describe('while pausing is switched off', () => {
  const order = { durationMonths: 1, until: on('2027-02-20') } as const;

  it.each([undefined, '', 'false', '1'])(
    'nobody can start one: the switch is %j',
    async (value) => {
      vi.stubEnv('BILLING_PAUSE_ENABLED', value);
      expect(await t.run(t.api().pauseSubscription(order))).toBe(PAUSE_IS_OFF_MESSAGE);
      expect(t.stripe.asked).toEqual([]);
      expect(t.states()).toEqual([]);
      expect(t.published).toEqual([]);
    }
  );

  it('the page is offered nothing and told nothing, also when Stripe does not answer', async () => {
    vi.stubEnv('BILLING_PAUSE_ENABLED', undefined);
    t.stripe.loseRequest = () => true;
    expect(await t.run(t.api().previewPause())).toEqual({
      ...{ isOffered: false, reason: null, choices: [], currency: null },
    });
  });

  it('the plan is cancelled as always', async () => {
    vi.stubEnv('BILLING_PAUSE_ENABLED', undefined);
    const ended = await t.run(t.api().cancelSubscription({ atPeriodEnd: true }));
    expect(ended).toMatchObject({ cancelAtPeriodEnd: true });
  });

  it('a pause that was made before can still be taken off', async () => {
    await t.pause();
    vi.stubEnv('BILLING_PAUSE_ENABLED', undefined);
    expect(await t.run(t.api().removePause())).toMatchObject({ pause: null });
  });

  it('the refusal for other people does not speak of a pause', () => {
    expect(PLAN_MANAGERS_ONLY_MESSAGE).not.toMatch(/paus/i);
  });
});

describe('who may, and for which workspace', () => {
  it('only an administrator', async () => {
    const order = { durationMonths: 1, until: on('2027-02-20') } as const;
    const member = t.api({ role: 'MANAGER' });
    expect(await t.run(member.pauseSubscription(order))).toBe(PLAN_MANAGERS_ONLY_MESSAGE);
    expect(await t.run(member.removePause())).toBe(PLAN_MANAGERS_ONLY_MESSAGE);
    expect(await t.run(member.previewPause())).toBe(PLAN_MANAGERS_ONLY_MESSAGE);
    expect(t.stripe.asked).toEqual([]);
  });

  it('never for the plan of another workspace', async () => {
    const order = { durationMonths: 1, until: on('2027-02-20') } as const;
    const elsewhere = t.api({ tenantId: 't2' });
    expect(await t.run(elsewhere.pauseSubscription(order))).toBe('No active subscription found.');
    expect(t.stripe.asked).toEqual([]);
  });
});

describe('a pause is refused', () => {
  /** Before anything is asked, and again when it became so after the plan was read. */
  const makeItSo: [string, () => void, string | RegExp, boolean][] = [
    [
      'for a yearly plan',
      () => void (t.stripe.plan = { price: 'price_pro_year', quantity: 1 }),
      PAUSE_YEARLY_MESSAGE,
      false,
    ],
    [
      'when a yearly plan is planned',
      () =>
        void (t.stripe.schedule = {
          id: 'sched_1',
          next: { price: 'price_starter_year', quantity: 1 },
        }),
      PAUSE_YEARLY_MESSAGE,
      false,
    ],
    ['on a trial', () => void (t.stripe.status = 'trialing'), PAUSE_TRIAL_MESSAGE, false],
    [
      'when a change is planned',
      () =>
        void (t.stripe.schedule = { id: 'sched_1', next: { price: 'price_starter', quantity: 1 } }),
      'A change to your plan is planned for 20 January 2027. Keep your current plan first, then pause.',
      true,
    ],
    [
      'when the plan is set to end',
      () => void (t.stripe.cancelAtPeriodEnd = true),
      PAUSE_ENDING_MESSAGE,
      true,
    ],
    [
      'while the last bill is open',
      () => void (t.stripe.invoice = { ...t.stripe.invoice, status: 'open' }),
      PAUSE_UNPAID_MESSAGE,
      true,
    ],
    [
      'while the last bill is a draft',
      () => void (t.stripe.invoice = { ...t.stripe.invoice, status: 'draft' }),
      PAUSE_UNPAID_MESSAGE,
      true,
    ],
    [
      'two hours before the next bill',
      () => void vi.setSystemTime(from.getTime() - BEFORE_BILL_MS),
      'Your next bill is being made. You can pause after 20 January 2027, or cancel now.',
      true,
    ],
  ];

  it.each(makeItSo)('%s, and the page hears it', async (_name, happens, message, isOffered) => {
    happens();
    expect(await t.api().previewPause()).toMatchObject({ isOffered, reason: message, choices: [] });
    const order = { durationMonths: 1, until: on('2027-02-20') } as const;
    expect(await t.run(t.api().pauseSubscription(order))).toBe(message);
    expect(t.stripe.asked).toEqual([]);
  });

  it.each(makeItSo)('%s, also when that happens after the first look', async (_name, happens) => {
    const { choices } = await t.api().previewPause();
    // It is so when the plan is read under the lock, and was not yet when it was read before that.
    let reads = 0;
    t.stripe.before = (request) => {
      if (request === 'GET /subscriptions/sub_1' && ++reads > 1) happens();
    };
    const order = { durationMonths: 1, until: choices[0]!.until } as const;
    expect(typeof (await t.run(t.api().pauseSubscription(order)))).toBe('string');
    expect(t.stripe.asked).toEqual([]);
    expect(t.states()).toEqual(['FAILED']);
  });

  it('while a change of plan waits for its payment: that is what the page and the answer name', async () => {
    t.stripe.invoice = { ...t.stripe.invoice, status: 'open' };
    t.stripe.pending = { price: 'price_starter', quantity: 1 };
    const heard = { isOffered: true, reason: PAUSE_CHANGE_OPEN_MESSAGE, choices: [] };
    expect(await t.api().previewPause()).toMatchObject(heard);
    const order = { durationMonths: 1, until: on('2027-02-20') } as const;
    expect(await t.run(t.api().pauseSubscription(order))).toBe(PAUSE_CHANGE_OPEN_MESSAGE);
    expect(t.stripe.asked).toEqual([]);
  });

  it('just before those two hours it is still possible', async () => {
    vi.setSystemTime(from.getTime() - BEFORE_BILL_MS - 5 * MINUTE);
    expect(await t.pause()).toMatchObject({ pause: { state: 'planned' } });
  });

  it('is not sent again when the time ran out while Stripe did not answer', async () => {
    const { choices } = await t.api().previewPause();
    t.stripe.loseRequest = (request) => {
      if (request !== 'PAUSE') return false;
      vi.setSystemTime(from.getTime() - HOUR);
      return true;
    };
    const order = { durationMonths: 1, until: choices[0]!.until } as const;
    // The first request may still arrive, so nobody says yes or no.
    expect(await t.run(t.api().pauseSubscription(order))).toBe(UNCONFIRMED);
    expect(t.stripe.asked).toEqual(['PAUSE']);
    expect(t.states()).toEqual(['ASKING']);
  });
});

describe('once in twelve months', () => {
  const used = (day: string) =>
    `Your workspace has already had a pause in the last 12 months. The next one is possible from ${day}.`;

  it('counts from the day the pause started, to the day', async () => {
    await t.pause();
    await t.goTo(on('2027-03-05'));
    expect(await t.api().previewPause()).toMatchObject({
      isOffered: true,
      reason: used('20 January 2028'),
      choices: [],
    });
    expect(await t.pause()).toBe(used('20 January 2028'));
    await t.goTo(on('2028-01-19'));
    expect(await t.pause()).toBe(used('20 January 2028'));
    await t.goTo(on('2028-01-20', '20:00:00'));
    expect(await t.pause()).toMatchObject({ pause: { from: on('2028-02-20') } });
  });

  it('refuses a second one while one is planned and while it runs, whatever was a year ago', async () => {
    await t.pause();
    expect(await t.pause()).toBe(PAUSE_THERE_MESSAGE);
    await t.goTo(on('2027-02-01'));
    // Our own marks are gone: the plan at Stripe still says it.
    t.db.attempts.length = 0;
    expect(await t.pause()).toBe(PAUSE_THERE_MESSAGE);
    expect(t.stripe.asked).toEqual(['PAUSE']);
  });

  it('does not count a pause that was taken off before it began', async () => {
    await t.pause();
    expect(await t.run(t.api().removePause())).toMatchObject({ pause: null });
    expect(t.stripe.asked).toEqual(['PAUSE', 'UNPAUSE']);
    expect(t.stripe.metadata).toEqual({ tenantId: 't1' });
    await t.goTo(on('2027-01-20', '19:00:00'));
    expect(t.stripe.paid).toEqual(['pm_plan in_1 7900']);
    expect(await t.pause()).toMatchObject({ pause: { from: on('2027-02-20') } });
  });

  it('gives two clicks at once one pause', async () => {
    const order = { durationMonths: 1, until: on('2027-02-20') } as const;
    const both = [1, 2].map(() => t.run(t.api().pauseSubscription(order)));
    const answers = await Promise.all(both);
    expect(answers).toContainEqual(expect.objectContaining({ id: 'sub_1' }));
    expect(answers).toContain(PLAN_BEING_CHANGED_MESSAGE);
    expect(t.stripe.asked).toEqual(['PAUSE']);
  });
});

describe('without a clear answer', () => {
  it('is set once when the answer is lost, and the customer hears that it is set', async () => {
    t.stripe.loseAnswerTo = (request) => request === 'PAUSE';
    expect(await t.pause()).toMatchObject({ pause: { state: 'planned' } });
    expect(t.states()).toEqual(['SETTLED']);
  });

  it('is found by the look when Stripe could not be read afterwards', async () => {
    let isDown = false;
    t.stripe.loseAnswerTo = (request) => (isDown ||= request === 'PAUSE');
    expect(await t.pause()).toBe(UNCONFIRMED);
    expect(t.states()).toEqual(['ASKING']);
    t.stripe.loseAnswerTo = () => false;
    await t.look();
    expect(t.states()).toEqual(['SETTLED']);
    // The very mark that a second pause is refused with.
    expect(await t.pause()).toBe(PAUSE_THERE_MESSAGE);
    expect(t.alarms()).toEqual([]);
  });

  it('is no pause, and not used, when the request never arrived. The look never sends one', async () => {
    let isDown = false;
    t.stripe.loseRequest = (request) => (isDown ||= request === 'PAUSE');
    expect(await t.pause()).toBe(UNCONFIRMED);
    t.stripe.loseRequest = () => false;
    const asked = [...t.stripe.asked];
    await t.look();
    // It could still be on its way.
    expect(t.states()).toEqual(['ASKING']);
    vi.setSystemTime(Date.now() + IN_FLIGHT_MS);
    await t.look();
    expect(t.states()).toEqual(['FAILED']);
    expect(t.stripe.asked).toEqual(asked);
    expect(await t.pause()).toMatchObject({ pause: { state: 'planned' } });
  });

  it('is found also when nothing else could be done after it was sent', async () => {
    const { updateMany } = t.db.billingCheckoutAttempt;
    const works = updateMany.getMockImplementation()!;
    t.stripe.before = (request) => {
      // This process stops here.
      if (request === 'PAUSE') updateMany.mockRejectedValue(new Error('gone'));
    };
    await t.pause();
    expect(t.states()).toEqual(['ASKING']);
    t.stripe.before = () => {};
    updateMany.mockImplementation(works);
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    await t.look();
    expect(t.states()).toEqual(['SETTLED']);
  });
});

describe('taking it off', () => {
  it('is refused in the last two hours before it starts, and once it has started', async () => {
    await t.pause();
    vi.setSystemTime(from.getTime() - BEFORE_BILL_MS);
    const soon = 'Your pause is about to start. You can resume your plan once it has started.';
    expect(await t.run(t.api().removePause())).toBe(soon);
    await t.goTo(new Date(from.getTime() + 10 * MINUTE));
    expect(await t.run(t.api().removePause())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(t.stripe.asked).toEqual(['PAUSE']);
  });

  it('is found by the look when nobody knew whether it worked', async () => {
    await t.pause();
    let isDown = false;
    t.stripe.loseAnswerTo = (request) => (isDown ||= request === 'UNPAUSE');
    expect(await t.run(t.api().removePause())).toBe(UNCONFIRMED);
    t.stripe.loseAnswerTo = () => false;
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    // Stripe may still be carrying out the request that nobody heard the end of.
    expect(await t.pause()).toBe(PAYER_IS_BUSY_MESSAGE);
    vi.setSystemTime(Date.now() + 5 * MINUTE);
    expect(await t.pause()).toMatchObject({ pause: { state: 'planned' } });
  });
});

describe('while a pause is planned or running', () => {
  const during = [
    ['planned', PAUSE_PLANNED_MESSAGE, () => on('2027-01-10')],
    ['running', PAUSE_RUNNING_MESSAGE, () => on('2027-02-01')],
    // Stripe has ended it a day before the next bill, and we have not.
    ['in its last day', PAUSE_RUNNING_MESSAGE, () => on('2027-02-20', '10:00:00')],
  ] as const;

  it.each(during)('%s: no other plan, and no price for one', async (_n, message, day) => {
    const shown = { amount: 1, currency: 'GBP', amountToday: 0, prorationDate: 1 };
    await t.pause();
    await t.goTo(day());
    for (const choice of [toProYear, toStarter]) {
      expect(await t.run(t.api().previewPlanChange(choice))).toBe(message);
      const order = { ...choice, expected: shown };
      expect(await t.run(t.api().updateSubscription(order))).toBe(message);
    }
    expect(t.stripe.asked).toEqual(['PAUSE']);
  });

  it.each([toProYear, toStarter])(
    'refuses a change to %o also when the pause came after the first look',
    async (choice) => {
      const { amount, currency, amountToday, prorationDate, replaces } = await t
        .api()
        .previewPlanChange(choice);
      const expected = { amount, currency, amountToday, prorationDate, replaces };
      let reads = 0;
      t.stripe.before = (request) => {
        if (request !== 'GET /subscriptions/sub_1' || ++reads > 1) return;
        t.stripe.pausedUntil = seconds(on('2027-02-19'));
        t.stripe.metadata = {
          ...t.stripe.metadata,
          ...{ pauseId: 'other', pauseFrom: `${seconds(from)}` },
          pauseUntil: `${seconds(on('2027-02-20'))}`,
        };
      };
      const answer = await t.run(t.api().updateSubscription({ ...choice, expected }));
      expect(answer).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
      expect(t.stripe.paid).toEqual([]);
      expect(t.stripe.schedule).toBeNull();
    }
  );

  it('says when the next payment comes: after the pause, never the bill that is skipped', async () => {
    await t.pause();
    const next = { amountDue: 7_900, currency: 'GBP', at: on('2027-02-20') };
    expect(await t.api().getUpcomingInvoice({})).toEqual(next);
    await t.goTo(on('2027-02-01'));
    expect(await t.api().getUpcomingInvoice({})).toEqual(next);
    await t.goTo(on('2027-02-20', '10:00:00'));
    expect(await t.api().getUpcomingInvoice({})).toEqual(next);
  });

  it('names no day and no amount for a pause somebody made at Stripe', async () => {
    t.stripe.pausedUntil = Infinity;
    const unknown = { state: 'running', from: null, until: null };
    expect(await t.api().getSubscription()).toMatchObject({ pause: unknown });
    expect(await t.api().getUpcomingInvoice({})).toBeNull();
    expect(await t.run(t.api().previewPlanChange(toProYear))).toContain('Contact us');
    expect(await t.run(t.api().removePause())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
  });
});

describe('ending the plan', () => {
  it('takes a planned pause with it, in one request, and that one does not count', async () => {
    await t.pause();
    expect(await t.run(t.api().cancelSubscription({ atPeriodEnd: true }))).toMatchObject({
      cancelAtPeriodEnd: true,
      pause: null,
    });
    expect(t.stripe.asked).toEqual(['PAUSE', 'END WITH PAUSE']);
    await t.run(t.api().updateSubscription({ cancelAtPeriodEnd: false }));
    expect(await t.pause()).toMatchObject({ pause: { state: 'planned' } });
  });

  /** The pause stays, so that the month of the bill that is near, or being made, is not charged. */
  const near: [string, () => void | Promise<unknown>][] = [
    ['an hour before the bill', () => t.goTo(new Date(from.getTime() - HOUR))],
    ['while the bill is made', () => t.goTo(new Date(from.getTime() + 10 * MINUTE))],
    [
      'when the bill is made after the first look',
      async () => {
        await t.goTo(new Date(from.getTime() - 2 * HOUR - MINUTE));
        // The first look reads the list of plans, the one under the lock this plan.
        t.stripe.before = (request) => {
          if (request !== 'GET /subscriptions/sub_1' || Date.now() >= from.getTime()) return;
          vi.setSystemTime(from.getTime() + 10 * MINUTE);
        };
      },
    ],
    [
      'when the bill is made after the look under the lock',
      async () => {
        await t.goTo(new Date(from.getTime() - 2 * HOUR - MINUTE));
        const { updateMany } = t.db.billingCheckoutAttempt;
        const write = updateMany.getMockImplementation()!;
        updateMany.mockImplementation(async (change) => {
          const isAsking = 'askedAt' in change.data && Date.now() < from.getTime();
          if (isAsking) vi.setSystemTime(from.getTime() + 10 * MINUTE);
          return write(change);
        });
      },
    ],
  ];

  it.each(near)('leaves the pause on %s, and charges nothing', async (_name, happens) => {
    await t.pause(1);
    await happens();
    const ended = await t.run(t.api().cancelSubscription({ atPeriodEnd: true }));
    expect(ended).toMatchObject({ cancelAtPeriodEnd: true });
    expect(t.stripe.asked).toEqual(['PAUSE', 'POST /subscriptions/sub_1']);
    await t.goTo(new Date(from.getTime() + DAY));
    await t.goTo(new Date(on('2027-02-20').getTime() + DAY));
    expect(t.stripe.paid).toEqual([]);
    expect(t.stripe.status).toBe('canceled');
    expect(t.states()).not.toContain('ASKING');
  });

  it('works during a pause: no bill, and it goes on when the ending is taken back', async () => {
    await t.pause(2);
    await t.goTo(on('2027-02-01'));
    const ended = await t.run(t.api().cancelSubscription({ atPeriodEnd: true }));
    expect(ended).toMatchObject({ cancelAtPeriodEnd: true, pause: { state: 'running' } });
    const kept = await t.run(t.api().updateSubscription({ cancelAtPeriodEnd: false }));
    expect(kept).toMatchObject({ subscription: { pause: { state: 'running' } } });
    await t.run(t.api().cancelSubscription({ atPeriodEnd: true }));
    await t.goTo(new Date(on('2027-02-20').getTime() + DAY));
    expect(t.stripe.paid).toEqual([]);
    expect(t.stripe.status).toBe('canceled');
  });
});
