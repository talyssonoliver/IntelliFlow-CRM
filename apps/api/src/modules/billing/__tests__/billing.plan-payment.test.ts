/**
 * A plan change and its money (#1697): the difference is charged at once and the new plan is on only
 * when that charge has gone through; a smaller plan starts at the end of the paid period. The real
 * router, attempt and Stripe adapter run. Only the network and the database are replaced.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  CHECKOUT_RUNNING_MESSAGE,
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_HELD_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  PRICE_UNREADABLE_MESSAGE,
} from '@intelliflow/validators';
import { StripeAdapter } from '@intelliflow/adapters';
import { clearBillingCache } from '../billing.router';
import { releaseHeldAttempt } from '../one-subscription';
import { putBack } from '../plan-change-payment';
import { kindFor } from '../plan-offer';
import { PRICE_ENV } from './stripe-plan-fake';
import {
  CHARGE,
  MINUTE,
  PRO,
  STARTER,
  TODAY,
  TWO_SEATS,
  VOID,
  api,
  change,
  confirm,
  db,
  later,
  run,
  shownOf,
  startWith,
  states,
  stripe,
  switchedTo,
  toPro,
  toProYear,
  toStarter,
  toStarterYear,
  webhook,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

describe('a bigger plan', () => {
  it('is charged at once, and on when that is paid', async () => {
    expect(await change(toPro)).toMatchObject({
      status: 'changed',
      subscription: { planId: 'professional', quantity: 1 },
    });
    expect(stripe.paid).toEqual([`pm_plan in_1 ${TODAY}`]);
    expect(stripe.plan).toEqual(PRO);
    expect(switchedTo).toEqual(['PROFESSIONAL']);
    expect(states()).toEqual(['SETTLED']);
  });

  it('leaves the newest plan on when another change ends at the same moment', async () => {
    const switchOn = switchedTo.push.bind(switchedTo);
    vi.spyOn(switchedTo, 'push').mockImplementationOnce((plan) => {
      stripe.plan = { ...STARTER };
      return switchOn(plan);
    });
    await change(toPro);
    expect([...switchedTo]).toEqual(['PROFESSIONAL', 'STARTER']);
  });

  it('stays the old one when the charge is refused, and nobody can pay it later', async () => {
    stripe.cards.pm_plan = 'refused';
    expect(await change(toPro)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.plan).toEqual(STARTER);
    expect(stripe.invoice.status).toBe('void');
    expect(stripe.paid).toEqual([]);
    expect(switchedTo).toEqual([]);
    expect(states()).toEqual(['FAILED']);
  });

  it('is on when the payment arrives at the moment we give it up', async () => {
    stripe.cards.pm_plan = 'refused';
    stripe.before = (request) => {
      if (request === VOID) stripe.approve();
    };
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.plan).toEqual(PRO);
    expect(switchedTo).toEqual(['PROFESSIONAL']);
    expect(states()).toEqual(['SETTLED']);
  });

  it('waits for a payment that takes its time, and charges nothing else meanwhile', async () => {
    stripe.cards.pm_plan = 'takes its time';
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(stripe.asked).toEqual([CHARGE]);
    // It is paid after all: the webhook ends the change, and the customer has the plan.
    stripe.approve();
    await webhook();
    expect(states()).toEqual(['SETTLED']);
  });

  it('starts now for a longer period and for more plan, too', async () => {
    expect(await change(toStarterYear)).toMatchObject({
      status: 'changed',
      subscription: { planId: 'starter', billingCycle: 'annual' },
    });
    expect(await change(toProYear)).toMatchObject({
      status: 'changed',
      subscription: { planId: 'professional', billingCycle: 'annual' },
    });
    expect(stripe.paid).toHaveLength(2);
  });

  it('is one plan, also for a workspace that was given two seats', async () => {
    startWith(TWO_SEATS);
    // Half a month of one Professional plan, less the same of two Starter ones.
    expect(await api().previewPlanChange(toPro)).toMatchObject({
      ...{ kind: 'now', amount: 7_900 },
      amountToday: 1_050,
    });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual(['pm_plan in_1 1050']);
    expect(stripe.plan).toEqual(PRO);
  });

  it('that is paid by the year starts its year today, and gives back the rest of the month', async () => {
    const today = Date.now() / 1_000;
    // A whole year, less half a month of the same plan.
    expect(await api().previewPlanChange(toStarterYear)).toMatchObject({
      amountToday: 28_900 - 1_450,
    });
    expect(await change(toStarterYear)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual(['pm_plan in_1 27450']);
    const nextYear = new Date(today * 1_000);
    nextYear.setUTCFullYear(nextYear.getUTCFullYear() + 1);
    const { currentPeriodEnd } = (await api().getSubscription())!;
    expect(currentPeriodEnd.getTime() - nextYear.getTime()).toBeLessThan(2 * MINUTE);
    expect(currentPeriodEnd.getTime()).toBeGreaterThanOrEqual(nextYear.getTime());
  });

  it('is paid by the credit first, on the page and on the bill', async () => {
    stripe.credit = 1_000;
    expect(await api().previewPlanChange(toPro)).toMatchObject({ amountToday: TODAY - 1_000 });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_plan in_1 ${TODAY - 1_000}`]);
    expect(stripe.credit).toBe(0);
  });

  it('costs nothing today when the rest of a year is worth more, and that rest pays the next bills', async () => {
    startWith({ price: 'price_starter_year', quantity: 1 });
    const { amountToday, credit } = await api().previewPlanChange(toPro);
    // Half a year of Starter, less a month of Professional.
    expect([amountToday, credit]).toEqual([0, 14_450 - 7_900]);
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual(['credit in_1 0']);
    expect(await api().getUpcomingInvoice({})).toMatchObject({ amountDue: 7_900 - 6_550 });
  });

  it('refuses the change Stripe refuses, and says why', async () => {
    const confirmed = await confirm(toPro);
    stripe.before = (request) => {
      if (request === CHARGE) delete stripe.prices.price_pro;
    };
    expect(await run(confirmed())).toBe('No such price');
    expect(states()).toEqual(['FAILED']);
  });
});

describe('the plan the page shows', () => {
  it('is read again after a change whose end nobody knows', async () => {
    expect(await api().getSubscription()).toMatchObject({ planId: 'starter' });
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    // It went through after all.
    Object.assign(stripe.plan, PRO);
    expect(await api().getSubscription()).toMatchObject({ planId: 'professional' });
  });
});

describe('Confirm pressed twice', () => {
  it('makes one change and one charge', async () => {
    const confirmed = await confirm(toPro);
    const both = await run(
      Promise.all(
        [confirmed(), confirmed()].map((one) => one.catch((error: Error) => error.message))
      )
    );
    expect(both).toContainEqual(expect.objectContaining({ status: 'changed' }));
    expect(stripe.paid).toHaveLength(1);
    expect(stripe.invoices).toBe(1);
  });

  it('makes one change from two tabs, also when the second asks for something else', async () => {
    const [first, second] = [await confirm(toPro), await confirm(toStarterYear)];
    let answerOfSecond: unknown;
    stripe.before = async (request) => {
      if (request !== CHARGE) return;
      stripe.before = () => {};
      answerOfSecond = await second().catch((error: Error) => error.message);
    };
    expect(await run(first())).toMatchObject({ status: 'changed' });
    expect(answerOfSecond).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(await run(second())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(stripe.paid).toHaveLength(1);
  });

  it('asks again with the same key when the answer was lost', async () => {
    let lost = 0;
    stripe.loseAnswerTo = (request) => request === CHARGE && lost++ === 0;
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.asked).toEqual([CHARGE, CHARGE]);
    expect(stripe.paid).toHaveLength(1);
  });

  it('finds what was charged when no answer ever came', async () => {
    stripe.loseAnswerTo = (request) => request === CHARGE;
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toHaveLength(1);
  });

  it('sends the same request again after an unclear end, within minutes', async () => {
    const confirmed = await confirm(toPro);
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await run(confirmed())).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(await change(toStarterYear)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    stripe.loseRequest = () => false;
    expect(await run(confirmed())).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toHaveLength(1);
    expect(states()).toEqual(['SETTLED']);
  });

  it('is held for a day when Stripe itself failed, and a person can end that sooner', async () => {
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init: RequestInit) =>
      init.method === 'POST' && input.endsWith('/subscriptions/sub_1')
        ? new Response('{}', { status: 500 })
        : real(input, init)
    );
    expect(await change(toPro)).toBe(PAYMENT_HELD_MESSAGE);
    vi.stubGlobal('fetch', real);
    later(60 * MINUTE);
    expect(await change(toPro)).toBe(PAYMENT_HELD_MESSAGE);
    const adapter = new StripeAdapter({ secretKey: PRICE_ENV.STRIPE_SECRET_KEY });
    const held = { tenantId: 't1', attemptId: db.attempts[0]!.id };
    const ended = await run(
      releaseHeldAttempt(db as never, adapter as never, held, async (made, wasMade, keepHold) => {
        await putBack(adapter as never, made, { attemptId: held.attemptId, wasMade, keepHold });
        return true;
      })
    );
    expect(ended).toMatchObject({ released: true });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });
});

describe('the price the page shows', () => {
  it.each([
    ['another price', { amount: 1 }],
    ['another currency', { currency: 'EUR' }],
    ['another amount for today', { amountToday: 1 }],
    ['an amount from hours ago', { prorationDate: 1_700_000_000 }],
    ['nothing said of when it starts', { kind: undefined }],
    ['nothing said of the day', { at: undefined }],
    ['nothing said of what it replaces', { replaces: undefined }],
  ])('is the one that is charged: refused with %s', async (_name, other) => {
    const expected = { ...shownOf(await api().previewPlanChange(toPro)), ...other };
    expect(await run(api().updateSubscription({ ...toPro, expected }))).toBe(PRICE_CHANGED_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('must be sent with a change', async () => {
    expect(await run(api().updateSubscription(toPro))).toBe(PRICE_CHANGED_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('is checked again when it changes after the page was opened', async () => {
    const confirmed = await confirm(toPro);
    stripe.prices.price_pro!.amount = 9_900;
    expect(await run(confirmed())).toBe(PRICE_CHANGED_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('is nothing for the plan the workspace has', async () => {
    expect(await api().previewPlanChange(toStarter)).toMatchObject({ kind: 'none' });
    expect(await change(toStarter)).toMatchObject({ status: 'changed' });
    expect(stripe.asked).toEqual([]);
  });
});

describe('every amount', () => {
  it("is Stripe's own, with the discount the subscription has", async () => {
    stripe.offPlan = [{ percent: 20 }];
    // A whole period of Professional, less a fifth.
    expect(await api().previewPlanChange(toPro)).toMatchObject({
      amount: 6_320,
      amountToday: 2_000,
    });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual(['pm_plan in_1 2000']);
    expect(await api().getUpcomingInvoice({})).toMatchObject({
      amountDue: 6_320,
      currency: 'GBP',
    });
  });

  it('is left out, and says so, when Stripe does not give it', async () => {
    const confirmed = await confirm(toPro);
    stripe.loseRequest = (request) => request.endsWith('/create_preview');
    await expect(api().previewPlanChange(toPro)).rejects.toThrow(PRICE_UNREADABLE_MESSAGE);
    await expect(api().getUpcomingInvoice({})).rejects.toThrow(PRICE_UNREADABLE_MESSAGE);
    expect(await run(confirmed())).toBe(PRICE_UNREADABLE_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it('of the next bill is that of the plan that starts then, for every payer', async () => {
    startWith(PRO);
    await change(toStarter);
    db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_1' }] as never);
    const colleague = api({ userId: 'u2', stripeCustomerId: null });
    expect(await colleague.getUpcomingInvoice({})).toMatchObject({ amountDue: 2_900 });
    stripe.schedule = null;
    stripe.cancelAtPeriodEnd = true;
    clearBillingCache();
    expect(await colleague.getUpcomingInvoice({})).toBeNull();
  });

  it.each([
    ['dearer', 3_900, 'now'],
    ['cheaper', 1_900, 'later'],
  ] as const)('of a %s price for the same plan counts', async (_name, unitAmount, kind) => {
    const prices: Record<string, number> = { old: 2_900, new: unitAmount };
    const getPrice = async (id: string) => ({
      isFailure: false as const,
      value: { unitAmount: prices[id]!, currency: 'GBP', billingCycle: 'monthly' as const },
    });
    const plan = { priceId: 'old', quantity: 1, billingCycle: 'monthly' } as never;
    expect(await kindFor({ getPrice }, plan, { priceId: 'new', quantity: 1 })).toMatchObject({
      kind,
    });
  });
});

describe('what a member of the workspace is told of the plan', () => {
  it('is not whose customer or card it is', async () => {
    const plan = await api({ role: 'USER' }).getSubscription();
    expect(plan).toMatchObject({ planId: 'starter', status: 'active' });
    expect(JSON.stringify(plan)).not.toMatch(/cus_1|pm_plan|metadata|customerId/);
  });
});

describe('a plan that is not as the page showed it', () => {
  it('is not changed when it is set to end', async () => {
    stripe.cancelAtPeriodEnd = true;
    expect(await change(toPro)).toBe(ENDING_BLOCKS_PLAN_CHANGE_MESSAGE);
    expect(await change(toStarterYear)).toBe(ENDING_BLOCKS_PLAN_CHANGE_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });

  it.each([
    ['is not charged for a bigger plan', STARTER, toPro],
    ['is not planned to be smaller', PRO, toStarter],
  ] as const)('%s when a colleague sets it to end at that moment', async (_name, plan, choice) => {
    startWith(plan);
    const confirmed = await confirm(choice);
    stripe.before = (request) => {
      if (request === 'GET /subscriptions/sub_1') stripe.cancelAtPeriodEnd = true;
    };
    expect(await run(confirmed())).toBe(ENDING_BLOCKS_PLAN_CHANGE_MESSAGE);
    expect(stripe.asked).toEqual([]);
    expect(states()).toEqual(['FAILED']);
  });

  it('is not planned to be smaller a period later than the page said', async () => {
    startWith(PRO);
    vi.setSystemTime(stripe.periodEnd * 1_000 - 10 * MINUTE);
    const confirmed = await confirm(toStarter);
    vi.setSystemTime(stripe.periodEnd * 1_000 + 10 * MINUTE);
    clearBillingCache();
    expect(await run(confirmed())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(stripe.schedule).toBeNull();
    expect(await change(toStarter)).toMatchObject({ status: 'planned' });
  });

  it.each([
    ['later, and would be now', STARTER, toPro, 'later'],
    ['now, and would be later', PRO, toStarter, 'now'],
  ] as const)('is not changed when the page said %s', async (_name, plan, choice, kind) => {
    startWith(plan);
    const expected = { ...shownOf(await api().previewPlanChange(choice)), kind };
    expect(await run(api().updateSubscription({ ...choice, expected }))).toBe(
      PLAN_CHANGED_MEANWHILE_MESSAGE
    );
    expect(stripe.asked).toEqual([]);
  });

  it('is not changed when it changed a moment ago', async () => {
    const confirmed = await confirm(toPro);
    let reads = 0;
    stripe.before = (request) => {
      if (request === 'GET /subscriptions/sub_1' && reads++ === 0) stripe.plan.quantity = 7;
    };
    expect(await run(confirmed())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(stripe.asked).toEqual([]);
    expect(states()).toEqual(['FAILED']);
  });

  it('loses a waiting change that nobody here knows of, before a new one is charged', async () => {
    stripe.pending = { price: 'price_pro_year', quantity: 1 };
    stripe.invoice = { id: 'in_9', status: 'open', payment: 'requires_payment_method', amount: 1 };
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.asked).toEqual(['POST /invoices/in_9/void', CHARGE]);
  });
});

describe('who may change a plan', () => {
  it.each([
    ...(['previewPlanChange', 'updateSubscription', 'finishPlanChange', 'keepPlan'] as const),
    ...(['getWaitingPlanChange', 'getEndedPlanChange'] as const),
  ])('%s is for the owner and administrators', async (name) => {
    const member = api({ role: 'MANAGER' });
    const calls = {
      previewPlanChange: () => member.previewPlanChange(toPro),
      updateSubscription: () => member.updateSubscription(toPro),
      finishPlanChange: () => member.finishPlanChange({ changeId: 'any' }),
      keepPlan: () => member.keepPlan(),
      getWaitingPlanChange: () => member.getWaitingPlanChange(),
      getEndedPlanChange: () => member.getEndedPlanChange(),
    };
    await expect(calls[name]()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(stripe.asked).toEqual([]);
  });

  it("does not reach another workspace's plan", async () => {
    stripe.metadata = { tenantId: 't2' };
    await expect(api().previewPlanChange(toPro)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(api().keepPlan()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
