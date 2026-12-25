/**
 * A plan change and its money (#1697): the difference is charged at once and the new plan is on only
 * when that charge has gone through; a smaller plan starts at the end of the paid period. The real
 * router, attempt and Stripe adapter run. Only the network and the database are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKOUT_RUNNING_MESSAGE,
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_HELD_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLANNED_CHANGE_STAYS_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
} from '@intelliflow/validators';
import { StripeAdapter } from '@intelliflow/adapters';
import { billingRouter, clearBillingCache, followOpenPlanChange } from '../billing.router';
import { releaseHeldAttempt } from '../one-subscription';
import { captureException } from '../../../tracing/sentry';
import { checkoutDb } from './checkout-db';
import { fakeStripePlan, PRICE_ENV } from './stripe-plan-fake';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

const STARTER = { price: 'price_starter', quantity: 2 };
const PRO = { price: 'price_pro', quantity: 2 };
/** Half of the difference between two Professional and two Starter seats. */
const TODAY = 5_000;
const CHARGE = 'POST /subscriptions/sub_1';
const PAY = 'POST /invoices/in_1/pay';
const VOID = 'POST /invoices/in_1/void';
const PLAN_LATER = 'POST /subscription_schedules';
const RELEASE = 'POST /subscription_schedules/sched_1/release';
const MINUTE = 60_000;

let db: ReturnType<typeof checkoutDb>;
let stripe: ReturnType<typeof fakeStripePlan>;
let switchedTo: string[];
type Choice = { planId?: string; billingCycle?: 'monthly' | 'annual'; quantity?: number };
type Person = { role?: string; stripeCustomerId?: string | null; tenantId?: string };

const api = (person: Person = {}) =>
  billingRouter.createCaller({
    user: {
      ...{ userId: 'u1', email: 'a@example.invalid', role: 'ADMIN', tenantId: 't1' },
      ...{ stripeCustomerId: 'cus_1', emailVerified: true },
      ...person,
    },
    prisma: db,
    container: {
      get: () => ({
        syncModulesToPlan: async (_tenant: string, plan: string) => void switchedTo.push(plan),
      }),
    },
  } as never);

/** Runs it to its end, however long it waits. A refusal is its message. */
async function run<T>(work: Promise<T>): Promise<T | string> {
  const result = work.catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(120_000);
  return result;
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

/** What the page does: shows the offer, and sends back what it showed. */
async function confirm(choice: Choice, more: { paymentMethodId?: string; person?: Person } = {}) {
  const { person, ...input } = more;
  const offer = await api(person).previewPlanChange(choice);
  const { amount, currency, amountToday, prorationDate } = offer;
  const expected = { amount, currency, amountToday, prorationDate };
  return () => api(person).updateSubscription({ ...choice, ...input, expected });
}
const change = async (...order: Parameters<typeof confirm>) => run((await confirm(...order))());
const toPro = { planId: 'professional', billingCycle: 'monthly' } as const;
const toStarter = { planId: 'starter', billingCycle: 'monthly' } as const;
const states = () => db.attempts.map(({ state }) => state);
const finish = (gaveUp = false) =>
  run(api().finishPlanChange({ changeId: db.attempts.at(-1)!.id, gaveUp }));
const webhook = () => run(followOpenPlanChange(db as never, 't1'));
const alarms = () =>
  vi.mocked(captureException).mock.calls.map(([error]) => (error as Error).message);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(captureException).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  clearBillingCache();
  for (const [name, value] of Object.entries(PRICE_ENV)) vi.stubEnv(name, value);
  db = checkoutDb();
  stripe = fakeStripePlan(STARTER);
  switchedTo = [];
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('a bigger plan', () => {
  it('is charged at once, and on when that is paid', async () => {
    expect(await change(toPro)).toMatchObject({
      status: 'changed',
      subscription: { planId: 'professional', quantity: 2 },
    });
    expect(stripe.paid).toEqual([`pm_plan in_1 ${TODAY}`]);
    expect(stripe.plan).toEqual(PRO);
    expect(switchedTo).toEqual(['PROFESSIONAL']);
    expect(states()).toEqual(['SETTLED']);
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
    expect(await change(toPro, { paymentMethodId: 'pm_typed' })).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(stripe.asked).toEqual([CHARGE]);
    // It is paid after all: the webhook ends the change, and the customer has the plan.
    stripe.approve();
    await webhook();
    expect(states()).toEqual(['SETTLED']);
  });

  it('starts now for more seats and for a longer period, too', async () => {
    expect(await change({ quantity: 4 })).toMatchObject({ status: 'changed' });
    expect(await change({ planId: 'starter', billingCycle: 'annual' })).toMatchObject({
      status: 'changed',
      subscription: { billingCycle: 'annual', quantity: 4 },
    });
    expect(stripe.paid).toHaveLength(2);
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

describe('the two cards', () => {
  it("uses the administrator's own card on the same invoice when the plan's is refused", async () => {
    stripe.cards.pm_plan = 'refused';
    stripe.defaultCard = 'pm_admin';
    expect(await api().previewPlanChange(toPro)).toMatchObject({ hasBackupCard: true });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_admin in_1 ${TODAY}`]);
    expect(stripe.invoices).toBe(1);
    // It paid this difference only: the plan renews from its own card.
    expect(stripe.planCard).toBe('pm_plan');
  });

  it('leaves the second card alone when the first one pays', async () => {
    stripe.defaultCard = 'pm_admin';
    await change(toPro);
    expect(stripe.paid).toEqual([`pm_plan in_1 ${TODAY}`]);
  });

  it('does not touch the card of a colleague', async () => {
    stripe.cards.pm_plan = 'refused';
    stripe.defaultCard = 'pm_admin';
    db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_1' }] as never);
    const person = { stripeCustomerId: null };
    expect(await api(person).previewPlanChange(toPro)).toMatchObject({ hasBackupCard: false });
    expect(await change(toPro, { person })).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.asked).not.toContain(PAY);
  });

  it('charges a card typed for this payment, and only after the first was refused', async () => {
    stripe.cards.pm_plan = 'refused';
    expect(await change(toPro, { paymentMethodId: 'pm_typed' })).toMatchObject({
      status: 'changed',
    });
    expect(stripe.paid).toEqual([`pm_typed in_1 ${TODAY}`]);
    expect(stripe.asked).toEqual([CHARGE, 'POST /payment_methods/pm_typed/attach', PAY]);
  });

  it.each(['asks the bank', 'takes its time'] as const)(
    'does not try the second card when the first %s',
    async (answer) => {
      stripe.cards.pm_plan = answer;
      stripe.defaultCard = 'pm_admin';
      await change(toPro);
      expect(stripe.asked).toEqual([CHARGE]);
    }
  );

  it('does not try the second card when nobody knows what the first did', async () => {
    stripe.defaultCard = 'pm_admin';
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(stripe.asked).not.toContain(PAY);
    expect(states()).toEqual(['ASKING']);
  });

  it('keeps the old plan when both are refused', async () => {
    Object.assign(stripe.cards, { pm_plan: 'refused', pm_admin: 'refused' });
    stripe.defaultCard = 'pm_admin';
    expect(await change(toPro)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.asked).toEqual([CHARGE, PAY, VOID]);
    expect(stripe.plan).toEqual(STARTER);
  });

  it('lets the bank approve the second card', async () => {
    Object.assign(stripe.cards, { pm_plan: 'refused', pm_admin: 'asks the bank' });
    stripe.defaultCard = 'pm_admin';
    expect(await change(toPro)).toMatchObject({ status: 'needs_approval' });
    stripe.approve();
    expect(await finish()).toMatchObject({ status: 'changed' });
  });

  it('finds the payment of the second card when its answer was lost', async () => {
    stripe.cards.pm_plan = 'refused';
    stripe.defaultCard = 'pm_admin';
    stripe.loseAnswerTo = (request) => request === PAY;
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_admin in_1 ${TODAY}`]);
  });

  it('says nothing certain when the request for the second card was lost', async () => {
    stripe.cards.pm_plan = 'refused';
    stripe.defaultCard = 'pm_admin';
    stripe.loseRequest = (request) => request === PAY;
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(states()).toEqual(['ASKING']);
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

describe('a payment the bank has to approve', () => {
  beforeEach(() => {
    stripe.cards.pm_plan = 'asks the bank';
  });

  it('keeps the old plan until the bank has approved it', async () => {
    expect(await change(toPro)).toEqual({
      status: 'needs_approval',
      changeId: db.attempts[0]!.id,
      clientSecret: 'approval',
    });
    expect(stripe.plan).toEqual(STARTER);
    expect(switchedTo).toEqual([]);
    stripe.approve();
    expect(await finish()).toMatchObject({ status: 'changed' });
    expect(switchedTo).toEqual(['PROFESSIONAL']);
    // The page may ask twice.
    expect(await finish()).toMatchObject({ status: 'changed' });
  });

  it.each([
    ['the bank refused', 'requires_payment_method'],
    ['the customer closed its window', 'requires_action'],
  ])('is taken back when %s', async (_name, payment) => {
    await change(toPro);
    stripe.invoice.payment = payment;
    expect(await finish(true)).toBe(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
    expect(stripe.plan).toEqual(STARTER);
    expect(stripe.invoice.status).toBe('void');
    expect(await finish(true)).toBe(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
  });

  it('is shown again to a customer who asks for the same change', async () => {
    const confirmed = await confirm(toPro);
    const first = await run(confirmed());
    expect(await run(confirmed())).toEqual(first);
    expect(await finish()).toEqual(first);
    expect(stripe.invoices).toBe(1);
  });

  it('is taken back before another change is made', async () => {
    await change(toPro);
    stripe.cards.pm_plan = 'pays';
    expect(await change({ quantity: 3 })).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([expect.stringContaining('pm_plan in_2')]);
    expect(states()).toEqual(['FAILED', 'SETTLED']);
  });

  it('is ended by the webhook when the customer never came back', async () => {
    await change(toPro);
    await webhook();
    expect(states()).toEqual(['ASKING']);
    // Stripe gives it up after a day.
    stripe.pending = null;
    stripe.invoice.status = 'void';
    later(24 * 60 * MINUTE);
    await webhook();
    expect(states()).toEqual(['FAILED']);
  });

  it('is not known to another workspace', async () => {
    await change(toPro);
    const elsewhere = api({ tenantId: 't2' });
    const changeId = db.attempts[0]!.id;
    expect(await run(elsewhere.finishPlanChange({ changeId, gaveUp: true }))).toBe(
      'No such change.'
    );
    expect(states()).toEqual(['ASKING']);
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
    const [first, second] = [await confirm(toPro), await confirm({ quantity: 5 })];
    let answerOfSecond: unknown;
    stripe.before = async (request) => {
      if (request !== CHARGE) return;
      stripe.before = () => {};
      answerOfSecond = await second().catch((error: Error) => error.message);
    };
    expect(await run(first())).toMatchObject({ status: 'changed' });
    expect(answerOfSecond).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(await run(second())).toBe(PRICE_CHANGED_MESSAGE);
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
    expect(await change({ quantity: 9 })).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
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
    const ended = await run(releaseHeldAttempt(db as never, adapter as never, held));
    expect(ended).toMatchObject({ released: true });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });
});

describe('a smaller plan', () => {
  beforeEach(() => {
    stripe = fakeStripePlan(PRO);
  });
  const ONE_SEAT = { next: { price: 'price_pro', quantity: 1 } };

  it('starts at the end of the paid period, and costs nothing now', async () => {
    const offer = await api().previewPlanChange(toStarter);
    expect(offer).toMatchObject({ kind: 'later', amount: 5_800, amountToday: 0 });
    expect(offer.at).toBeInstanceOf(Date);
    expect(await change(toStarter)).toMatchObject({
      status: 'planned',
      subscription: { planId: 'professional', plannedChange: { planId: 'starter', quantity: 2 } },
    });
    expect(stripe.plan).toEqual(PRO);
    expect(stripe.paid).toEqual([]);
    expect(stripe.schedule).toMatchObject({ next: STARTER, card: 'pm_plan' });
    expect(switchedTo).toEqual([]);
    expect(await api().getSubscription()).toMatchObject({ plannedChange: { planId: 'starter' } });
  });

  it('can be chosen again, and taken back', async () => {
    await change(toStarter);
    expect(await api().previewPlanChange({ quantity: 1 })).toMatchObject({ replacesPlanned: true });
    await change({ quantity: 1 });
    expect(stripe.schedule).toMatchObject({ id: 'sched_1', ...ONE_SEAT });
    const kept = await run(api().keepPlan());
    expect(kept).toMatchObject({ status: 'changed', subscription: { planId: 'professional' } });
    expect(stripe.schedule).toBeNull();
    expect(states()).toEqual(['SETTLED', 'SETTLED', 'SETTLED']);
  });

  it('makes way for a bigger one: removed and read back first, then charged', async () => {
    await change({ quantity: 1 });
    expect(await change({ quantity: 3 })).toMatchObject({ status: 'changed' });
    expect(stripe.asked.slice(-2)).toEqual([RELEASE, CHARGE]);
    expect(stripe.schedule).toBeNull();
  });

  it('is there again when the bigger one is refused', async () => {
    await change({ quantity: 1 });
    stripe.cards.pm_plan = 'refused';
    expect(await change({ quantity: 3 })).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
    expect(await change({ quantity: 3 })).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
  });

  it('is there again when the bank did not approve the bigger one', async () => {
    await change({ quantity: 1 });
    stripe.cards.pm_plan = 'asks the bank';
    await change({ quantity: 3 });
    expect(stripe.schedule).toBeNull();
    await finish(true);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
  });

  it('is there again after a customer left the bank and asked for something else', async () => {
    await change({ quantity: 1 });
    Object.assign(stripe.cards, { pm_plan: 'asks the bank' });
    await change({ quantity: 3 });
    stripe.cards.pm_plan = 'refused';
    expect(await change({ quantity: 4 })).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
  });

  it('is missed aloud when it cannot be put back', async () => {
    await change({ quantity: 1 });
    stripe.cards.pm_plan = 'refused';
    stripe.loseRequest = (request) => request === PLAN_LATER;
    expect(await change({ quantity: 3 })).toBe(
      `${PLAN_CHANGE_CARD_REFUSED_MESSAGE} ${PLANNED_CHANGE_LOST_MESSAGE}`
    );
    expect(alarms()).toContain('A planned plan change was removed and could not be put back');
  });

  it('stops the bigger one when it cannot be removed', async () => {
    await change({ quantity: 1 });
    stripe.loseRequest = (request) => request === RELEASE;
    expect(await change({ quantity: 3 })).toBe(PLANNED_CHANGE_STAYS_MESSAGE);
    expect(stripe.asked).not.toContain(CHARGE);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
    expect(await run(api().keepPlan())).toBe(PLANNED_CHANGE_STAYS_MESSAGE);
  });

  it('says so when Stripe does not take it', async () => {
    stripe.loseRequest = (request) => request === PLAN_LATER;
    expect(await change(toStarter)).toBe('lost on the way');
    expect(states()).toEqual(['FAILED']);
  });

  it('gives way to a cancellation, and comes back when that fails', async () => {
    await change(toStarter);
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await run(api().cancelSubscription({ atPeriodEnd: true }))).toBe('lost on the way');
    expect(stripe.schedule).toMatchObject({ next: STARTER });
    stripe.loseRequest = () => false;
    await run(api().cancelSubscription({ atPeriodEnd: true }));
    expect(stripe.schedule).toBeNull();
    expect(stripe.cancelAtPeriodEnd).toBe(true);
  });

  it('is paid with the new card when the customer changes theirs', async () => {
    await change(toStarter);
    await run(api().updatePaymentMethod({ paymentMethodId: 'pm_typed', setAsDefault: true }));
    expect(stripe.schedule).toMatchObject({ next: STARTER, card: 'pm_typed' });
  });
});

describe('the price the page shows', () => {
  it.each([
    ['another price', { amount: 1 }],
    ['another currency', { currency: 'EUR' }],
    ['another amount for today', { amountToday: 1 }],
    ['an amount from hours ago', { prorationDate: 1_700_000_000 }],
  ])('is the one that is charged: refused with %s', async (_name, other) => {
    const { amount, currency, amountToday, prorationDate } = await api().previewPlanChange(toPro);
    const expected = { amount, currency, amountToday, prorationDate, ...other };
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

describe('a plan that is not as the page showed it', () => {
  it('is not changed when it is set to end', async () => {
    stripe.cancelAtPeriodEnd = true;
    expect(await change(toPro)).toBe(ENDING_BLOCKS_PLAN_CHANGE_MESSAGE);
    expect(await change({ quantity: 1 })).toBe(ENDING_BLOCKS_PLAN_CHANGE_MESSAGE);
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
  it.each(['previewPlanChange', 'updateSubscription', 'finishPlanChange', 'keepPlan'] as const)(
    '%s is for the owner and administrators',
    async (name) => {
      const member = api({ role: 'MANAGER' });
      const calls = {
        previewPlanChange: () => member.previewPlanChange(toPro),
        updateSubscription: () => member.updateSubscription(toPro),
        finishPlanChange: () => member.finishPlanChange({ changeId: 'any' }),
        keepPlan: () => member.keepPlan(),
      };
      await expect(calls[name]()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(stripe.asked).toEqual([]);
    }
  );

  it("does not reach another workspace's plan", async () => {
    stripe.metadata = { tenantId: 't2' };
    await expect(api().previewPlanChange(toPro)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(api().keepPlan()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
