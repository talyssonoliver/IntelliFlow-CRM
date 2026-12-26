/**
 * A plan change and its money (#1697): the difference is charged at once and the new plan is on only
 * when that charge has gone through; a smaller plan starts at the end of the paid period. The real
 * router, attempt and Stripe adapter run. Only the network and the database are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKOUT_RUNNING_MESSAGE,
  CARD_FOR_ONE_PAYMENT_MESSAGE,
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  OTHER_CARD_TOO_EARLY_MESSAGE,
  PAYMENT_HELD_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLANNED_CHANGE_STAYS_MESSAGE,
  PLAN_ALREADY_PLANNED_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
  PLAN_CHANGE_ENDED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PLAN_CHANGE_NOT_CLOSED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
  PRICE_UNREADABLE_MESSAGE,
} from '@intelliflow/validators';
import { StripeAdapter } from '@intelliflow/adapters';
import { billingRouter, clearBillingCache, followOpenPlanChange } from '../billing.router';
import { HELD_AFTER_FAILURE_MS, IN_FLIGHT_MS, releaseHeldAttempt } from '../one-subscription';
import { lookAtOpenChanges } from '../open-changes-look';
import { putBack } from '../plan-change';
import { kindFor } from '../plan-offer';
import { BEFORE_RENEWAL_MS } from '../before-renewal';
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
const ATTACH = 'POST /payment_methods/pm_typed/attach';
const DETACH = 'POST /payment_methods/pm_typed/detach';
const MINUTE = 60_000;
/** The alarm for a plan that does not have its own card yet. */
const CARD_BACK = 'The card of a plan could not be put back after a plan change';

let db: ReturnType<typeof checkoutDb>;
let stripe: ReturnType<typeof fakeStripePlan>;
let switchedTo: string[];
type Choice = { planId?: string; billingCycle?: 'monthly' | 'annual'; quantity?: number };
type Person = {
  userId?: string;
  role?: string;
  stripeCustomerId?: string | null;
  tenantId?: string;
};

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
type More = { paymentMethodId?: string; otherCardFirst?: boolean; person?: Person };
async function confirm(choice: Choice, more: More = {}) {
  const { person, ...input } = more;
  const offer = await api(person).previewPlanChange(choice);
  const { amount, currency, amountToday, prorationDate, replaces } = offer;
  const expected = { amount, currency, amountToday, prorationDate, replaces };
  return () => api(person).updateSubscription({ ...choice, ...input, expected });
}
const change = async (...order: Parameters<typeof confirm>) => run((await confirm(...order))());
const toPro = { planId: 'professional', billingCycle: 'monthly' } as const;
const toStarter = { planId: 'starter', billingCycle: 'monthly' } as const;
const states = () => db.attempts.map(({ state }) => state);
const finish = (gaveUp = false) =>
  run(api().finishPlanChange({ changeId: db.attempts.at(-1)!.id, gaveUp }));
const webhook = () => run(followOpenPlanChange(db as never, 't1'));
/** The hourly look, when no event came. */
const look = () =>
  run(lookAtOpenChanges(db as never, (tenantId) => followOpenPlanChange(db as never, tenantId)));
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
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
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

  it('charges a card typed for this payment alone, and only after the first was refused', async () => {
    const TYPED = { paymentMethodId: 'pm_typed', otherCardFirst: true };
    expect(await change(toPro, TYPED)).toBe(OTHER_CARD_TOO_EARLY_MESSAGE);
    expect(stripe.asked).toEqual([]);
    stripe.cards.pm_plan = 'refused';
    stripe.defaultCard = 'pm_admin';
    stripe.cards.pm_admin = 'refused';
    expect(await change(toPro)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    // Not for another change, and not hours later: the plan's own card goes first again.
    expect(await change({ quantity: 5 }, TYPED)).toBe(OTHER_CARD_TOO_EARLY_MESSAGE);
    stripe.asked = [];
    expect(await change(toPro, { paymentMethodId: 'pm_typed' })).toMatchObject({
      status: 'changed',
    });
    expect(stripe.paid).toEqual([`pm_typed in_2 ${TODAY}`]);
    expect(stripe.asked).toEqual([ATTACH, 'CARD pm_typed', CHARGE, 'CARD pm_plan', DETACH]);
  });

  it('forgets a refusal after an hour', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    later(61 * MINUTE);
    expect(await change(toPro, { paymentMethodId: 'pm_typed' })).toBe(OTHER_CARD_TOO_EARLY_MESSAGE);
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

  it('is over when its window was closed or it said no, and nobody is told which', async () => {
    await change(toPro);
    stripe.leaveBank();
    expect(await finish()).toBe(
      'The payment was not confirmed. Nothing was charged and your plan has not changed.'
    );
    expect(stripe.plan).toEqual(STARTER);
    expect(stripe.invoice.status).toBe('void');
    expect(await finish()).toBe(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
  });

  it('asks the bank again when the same card is tried once more', async () => {
    await change(toPro);
    stripe.leaveBank();
    await finish();
    expect(await change(toPro)).toMatchObject({ status: 'needs_approval' });
    stripe.approve();
    expect(await finish()).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`bank in_2 ${TODAY}`]);
  });

  it('goes on waiting when the browser was closed, also for a page opened later', async () => {
    const first = await change(toPro);
    expect(await finish()).toEqual(first);
    expect(stripe.invoice.status).toBe('open');
    const waiting = await api().getWaitingPlanChange();
    const changeId = db.attempts[0]!.id;
    expect(waiting).toEqual({
      changeId,
      isMine: true,
      startedBy: null,
      resumes: false,
      planId: 'professional',
      billingCycle: 'monthly',
    });
    // That page has the bank's question again, and the change is on once it is answered.
    expect(await run(api().finishPlanChange({ changeId }))).toEqual(first);
    stripe.approve();
    expect(await run(api().finishPlanChange({ changeId }))).toMatchObject({ status: 'changed' });
    expect(await api().getWaitingPlanChange()).toBeNull();
    expect(stripe.paid).toHaveLength(1);
  });

  describe('and another administrator', () => {
    const colleague = () => api({ userId: 'u2', stripeCustomerId: null });
    const named = (name: string | null) => db.user.findFirst.mockResolvedValue({ name } as never);
    const endIt = (gaveUp = true) =>
      run(colleague().finishPlanChange({ changeId: db.attempts[0]!.id, gaveUp }));
    beforeEach(async () => {
      db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_1' }] as never);
      await change(toPro);
    });

    it('reads who started it, and cannot go on with it', async () => {
      named('Ana Souza');
      expect(await colleague().getWaitingPlanChange()).toMatchObject({
        isMine: false,
        startedBy: 'Ana Souza',
      });
      expect(db.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: 'u1',
            OR: [{ tenantId: 't1' }, { memberships: { some: { tenantId: 't1' } } }],
          },
        })
      );
      expect(await endIt(false)).toBe(PLAN_CHANGE_AT_BANK_MESSAGE);
      expect(stripe.invoice.status).toBe('open');
      expect(states()).toEqual(['ASKING']);
    });

    it('may end it, and then cancel the plan', async () => {
      expect(await endIt()).toMatchObject({ status: 'cancelled' });
      expect(stripe.invoice.status).toBe('void');
      expect(await run(colleague().cancelSubscription({ atPeriodEnd: true }))).toMatchObject({
        cancelAtPeriodEnd: true,
      });
    });

    it.each([
      ['Ana Lima', 'Ana Lima'],
      [null, 'Another administrator'],
    ])('is named to the person who started it: %s', async (name, shown) => {
      named(name);
      await endIt();
      expect(await finish()).toBe(`${shown} ended this payment. Your plan has not changed.`);
      expect(await finish(true)).toBe(`${shown} ended this payment. Your plan has not changed.`);
      expect(await api().getEndedPlanChange()).toEqual({ by: shown, planId: 'professional' });
      // Only the person who started it, for a week, and not after the next change.
      expect(await colleague().getEndedPlanChange()).toBeNull();
      expect(await api({ tenantId: 't2' }).getEndedPlanChange()).toBeNull();
      later(7 * 24 * 60 * MINUTE);
      expect(await api().getEndedPlanChange()).toBeNull();
    });

    it('is forgotten with the next change', async () => {
      await endIt();
      expect(await api().getEndedPlanChange()).not.toBeNull();
      stripe.cards.pm_plan = 'pays';
      await change({ quantity: 3 });
      expect(await api().getEndedPlanChange()).toBeNull();
    });

    it('reads that it is paid when the bank says yes at that moment', async () => {
      stripe.before = (request) => {
        if (request === VOID) stripe.approve();
      };
      expect(await endIt()).toMatchObject({ status: 'changed' });
      expect(stripe.paid).toHaveLength(1);
      expect(await finish()).toMatchObject({ status: 'changed' });
      expect(await api().getEndedPlanChange()).toBeNull();
    });
  });

  it('is cancelled by the person who pays, and says that nothing was charged', async () => {
    await change(toPro);
    expect(await api().getEndedPlanChange()).toBeNull();
    expect(await finish(true)).toMatchObject({
      status: 'cancelled',
      subscription: { planId: 'starter' },
    });
    expect(stripe.invoice.status).toBe('void');
    expect(await finish()).toBe(PLAN_CHANGE_ENDED_MESSAGE);
    expect(await api().getEndedPlanChange()).toBeNull();
    // It was no refusal, so the plan's own card still goes first.
    expect(await change(toPro, { paymentMethodId: 'pm_typed' })).toBe(OTHER_CARD_TOO_EARLY_MESSAGE);
  });

  it('is shown again to a customer who asks for the same change', async () => {
    const confirmed = await confirm(toPro);
    const first = await run(confirmed());
    expect(await run(confirmed())).toEqual(first);
    expect(await finish()).toEqual(first);
    expect(stripe.invoices).toBe(1);
  });

  it.each([
    ['another change', () => change({ quantity: 3 })],
    ['a smaller plan', () => change({ quantity: 1 })],
    ['the same change by a colleague', () => change(toPro, { person: { userId: 'u2' } })],
    ['another card', () => change(toPro, { paymentMethodId: 'pm_typed' })],
    ['a cancellation', () => run(api().cancelSubscription({ atPeriodEnd: true }))],
    ['a colleague who keeps the plan', () => run(api({ userId: 'u2' }).keepPlan())],
  ])('is not ended by %s', async (_name, other) => {
    await change(toPro);
    stripe.cards.pm_plan = 'pays';
    expect(await other()).toBe(PLAN_CHANGE_AT_BANK_MESSAGE);
    expect(stripe.asked).toEqual([CHARGE]);
    expect(stripe.invoice).toMatchObject({ status: 'open', payment: 'requires_action' });
    expect(states()).toEqual(['ASKING']);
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

describe('the other card after the bank did not approve', () => {
  const OWN = { otherCardFirst: true };
  const TYPED = { otherCardFirst: true, paymentMethodId: 'pm_typed' };
  beforeEach(async () => {
    stripe.cards.pm_plan = 'asks the bank';
    stripe.defaultCard = 'pm_admin';
    await change(toPro);
    stripe.leaveBank();
    expect(await finish()).toBe(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
    expect(stripe.invoice.status).toBe('void');
    stripe.asked = [];
  });
  /** A smaller plan is planned, and then every card there is was refused for the bigger one. */
  const planSmallerAndBeRefused = async () => {
    await change({ quantity: 1 });
    Object.assign(stripe.cards, { pm_plan: 'refused', pm_admin: 'refused' });
    expect(await change(toPro)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 } });
    stripe.asked = [];
  };

  it.each([
    ['pm_admin', OWN],
    ['pm_typed', TYPED],
  ])('%s pays a new invoice, the only one that is paid, and renewals stay', async (card, more) => {
    expect(await change(toPro, more)).toMatchObject({
      status: 'changed',
      subscription: { planId: 'professional' },
    });
    expect(stripe.paid).toEqual([`${card} in_2 ${TODAY}`]);
    expect(stripe.planCard).toBe('pm_plan');
    expect(stripe.asked.filter((request) => !/\/(at|de)tach$/.test(request))).toEqual([
      `CARD ${card}`,
      CHARGE,
      'CARD pm_plan',
    ]);
    expect(states()).toEqual(['FAILED', 'SETTLED']);
  });

  it('leaves a plan without a card of its own without one', async () => {
    stripe.planCard = null;
    expect(await change(toPro, TYPED)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_typed in_2 ${TODAY}`]);
    expect(stripe.planCard).toBeNull();
  });

  it('is charged once when it is pressed twice', async () => {
    const pressed = await confirm(toPro, OWN);
    const press = () => pressed().catch((error: Error) => error.message);
    const both = await run(Promise.all([press(), press()]));
    expect(both).toContainEqual(expect.objectContaining({ status: 'changed' }));
    expect(stripe.paid).toHaveLength(1);
    expect(stripe.invoices).toBe(2);
    expect(stripe.planCard).toBe('pm_plan');
  });

  it('is the only one that is tried: a refusal does not go back to the first', async () => {
    stripe.cards.pm_admin = 'refused';
    expect(await change(toPro, OWN)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.asked).toEqual([
      'CARD pm_admin',
      CHARGE,
      'POST /invoices/in_2/void',
      'CARD pm_plan',
    ]);
    expect(stripe.plan).toEqual(STARTER);
  });

  it.each([true, false])('may ask its bank, too: approved %s', async (approved) => {
    stripe.cards.pm_admin = 'asks the bank';
    const pressed = await confirm(toPro, OWN);
    const first = await run(pressed());
    expect(first).toMatchObject({ status: 'needs_approval' });
    // The same press again is the same payment.
    expect(await run(pressed())).toEqual(first);
    if (approved) stripe.approve();
    expect(await finish(!approved)).toMatchObject({ status: approved ? 'changed' : 'cancelled' });
    expect(stripe.paid).toHaveLength(approved ? 1 : 0);
    expect(stripe.planCard).toBe('pm_plan');
  });

  it('is off the plan again when the customer never came back from the bank', async () => {
    stripe.cards.pm_admin = 'asks the bank';
    await change(toPro, OWN);
    stripe.pending = null;
    stripe.invoice.status = 'void';
    later(24 * 60 * MINUTE);
    await webhook();
    expect(stripe.planCard).toBe('pm_plan');
    expect(states()).toEqual(['FAILED', 'FAILED']);
  });

  it('brings a smaller plan back with the card it had', async () => {
    await planSmallerAndBeRefused();
    expect(await change(toPro, OWN)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.asked).toContain('CARD pm_admin');
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 }, card: 'pm_plan' });
  });

  it('charges nothing when there is no other card, or it cannot be used', async () => {
    // No payment was tried, so nobody reads that one did not go through.
    stripe.defaultCard = 'pm_plan';
    expect(await change(toPro, OWN)).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
    const unknown = { ...TYPED, paymentMethodId: 'pm_unknown' };
    expect(await change(toPro, unknown)).not.toContain('did not go through');
    stripe.loseRequest = (request) => request === 'CARD pm_typed';
    expect(await change(toPro, TYPED)).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
    expect(stripe.asked).not.toContain(CHARGE);
    expect(stripe.planCard).toBe('pm_plan');
    expect(states()).toEqual(['FAILED', 'FAILED', 'FAILED', 'FAILED']);
  });

  it('gives way to a card the customer chose for the plan meanwhile', async () => {
    stripe.cards.pm_admin = 'asks the bank';
    await change(toPro, OWN);
    stripe.planCard = 'pm_typed';
    await finish(true);
    expect(stripe.planCard).toBe('pm_typed');
  });

  it('says so, and is tried again, when the card of the plan cannot be put back', async () => {
    await planSmallerAndBeRefused();
    stripe.loseRequest = (request) => request === 'CARD pm_plan';
    expect(await change(toPro, OWN)).toBe(
      `${PLAN_CHANGE_CARD_REFUSED_MESSAGE} ${PLAN_CARD_NOT_BACK_MESSAGE}`
    );
    expect(alarms()).toContain(CARD_BACK);
    // The smaller plan is there again, and renews from the card the plan had before.
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 }, card: 'pm_plan' });
    // The change stays open: every event and every next step tries again, and none is made before.
    expect(states().at(-1)).toBe('ASKING');
    await webhook();
    expect(await run(api().keepPlan())).toBe(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
    expect(alarms().filter((alarm) => alarm === CARD_BACK)).toHaveLength(3);
    stripe.loseRequest = () => false;
    await webhook();
    expect(stripe.planCard).toBe('pm_plan');
    expect(states().at(-1)).toBe('FAILED');
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 }, card: 'pm_plan' });
  });

  it('is off a plan that had no card of its own, too, once Stripe answers', async () => {
    stripe.planCard = null;
    await planSmallerAndBeRefused();
    stripe.cards.pm_typed = 'refused';
    stripe.loseRequest = (request) => request === 'CARD ';
    expect(await change(toPro, TYPED)).toContain(PLAN_CARD_NOT_BACK_MESSAGE);
    // A plan that still names the typed card is not given a renewal that would copy it.
    expect(stripe.schedule).toBeNull();
    expect(stripe.asked).not.toContain(DETACH);
    stripe.loseRequest = () => false;
    await webhook();
    expect(stripe.planCard).toBeNull();
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 } });
    expect(stripe.schedule!.card).not.toBe('pm_typed');
    expect(states().at(-1)).toBe('FAILED');
  });

  it('is not left on the plan by a change that stopped before Stripe was asked to charge', async () => {
    stripe.loseRequest = (request) => request === 'CARD pm_plan';
    stripe.loseAnswerTo = (request) => request === 'CARD pm_admin';
    let reads = 0;
    stripe.before = (request) => {
      // The read that would have proven the card on the plan is lost, and the process with it.
      if (request === 'CARD pm_admin') reads = 1;
      else if (reads && request.startsWith('GET /subscriptions') && reads++ === 1) {
        stripe.planCard = 'pm_admin';
        throw new Error('lost');
      }
    };
    expect(await change(toPro, OWN)).toContain(PLAN_CARD_NOT_BACK_MESSAGE);
    expect(stripe.asked).not.toContain(CHARGE);
    stripe.loseRequest = () => false;
    await webhook();
    expect(stripe.planCard).toBe('pm_plan');
  });

  it('cannot pay just before the renewal, which would be charged to it', async () => {
    stripe.periodEnd = Date.parse('2027-01-20T09:00:00Z') / 1_000;
    vi.setSystemTime(new Date('2027-01-19T08:00:00Z'));
    // The refusal of the plan's own card was a moment ago.
    db.attempts[0]!.settledAt = new Date();
    expect(await change(toPro, OWN)).toBe(
      'Your plan renews on 20 January 2027, so another card cannot pay for this change now. Nothing was charged. Try again after that day.'
    );
    expect(stripe.asked).toEqual([]);
  });

  it('is put right by the next event when the plan is on and its card was not put back', async () => {
    stripe.loseRequest = (request) => request === 'CARD pm_plan';
    expect(await change(toPro, OWN)).toMatchObject({ status: 'changed', cardNotBack: true });
    expect(alarms()).toContain(CARD_BACK);
    expect(states()).toEqual(['FAILED', 'ASKING']);
    stripe.loseRequest = () => false;
    await webhook();
    expect(stripe.planCard).toBe('pm_plan');
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });
});

describe('a change that was left open, and no event comes for it', () => {
  it('has the card of the plan put back by the next look', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.defaultCard = 'pm_admin';
    stripe.loseRequest = (request) => request === 'CARD pm_plan';
    expect(await change(toPro, { otherCardFirst: true })).toMatchObject({ status: 'changed' });
    await look();
    expect(alarms().filter((alarm) => alarm === CARD_BACK)).toHaveLength(2);
    stripe.loseRequest = () => false;
    await look();
    expect(stripe.planCard).toBe('pm_plan');
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('has its smaller plan put back when the process stopped before the charge', async () => {
    await change({ quantity: 1 });
    const confirmed = await confirm(toPro);
    let isGone = false;
    stripe.before = (request) => {
      if (request === RELEASE) isGone = true;
      else if (isGone) throw new Error('the process is gone');
    };
    await run(confirmed());
    const row = db.attempts.at(-1)!;
    Object.assign(row, { state: 'ASKING', askedAt: null, workedOnUntil: new Date() });
    expect(stripe.schedule).toBeNull();
    stripe.before = () => {};
    await look();
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 } });
    expect(states().at(-1)).toBe('FAILED');
  });

  it('is left alone while it waits for the bank, or somebody works on it', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    await change(toPro);
    await look();
    expect(states()).toEqual(['ASKING']);
    expect(stripe.invoice.status).toBe('open');
    stripe.approve();
    db.attempts[0]!.workedOnUntil = new Date(Date.now() + 10 * MINUTE);
    await look();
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

  it('is not replaced by a page that did not show it', async () => {
    const [bigger, smaller] = [await confirm({ quantity: 3 }), await confirm(toStarter)];
    await change({ quantity: 1 });
    expect(await run(bigger())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(await run(smaller())).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(stripe.schedule).toMatchObject(ONE_SEAT);
    expect(stripe.paid).toEqual([]);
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

  it('is planned once when the answer of the first request was lost', async () => {
    let lost = 0;
    stripe.loseAnswerTo = (request) => request === PLAN_LATER && lost++ === 0;
    expect(await change(toStarter)).toMatchObject({ status: 'planned' });
    expect(stripe.schedule).toMatchObject({ next: STARTER });
    expect(stripe.schedules).toBe(1);
  });

  it('is planned once by two at the same moment, and the other is told', async () => {
    const [first, second] = [await confirm(toStarter), await confirm({ quantity: 1 })];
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
    const [smaller, bigger] = [await confirm({ quantity: 1 }), await confirm({ quantity: 3 })];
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
    const [bigger, smaller] = [await confirm({ quantity: 3 }), await confirm(toStarter)];
    const heard: unknown[] = [];
    let reads = 0;
    stripe.before = async (request) => {
      const isPaid = stripe.plan.quantity === 3 && request === 'GET /subscriptions/sub_1';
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
      if (request === PLAN_LATER) stripe.schedule ??= { id: 'sched_9', ...ONE_SEAT };
    };
    expect(await change(toStarter)).toBe(PLAN_ALREADY_PLANNED_MESSAGE);
    expect(stripe.schedule).toMatchObject({ id: 'sched_9', ...ONE_SEAT });
    expect(states()).toEqual(['FAILED']);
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

describe('ending the plan', () => {
  const END = 'POST /subscriptions/sub_1';
  const cancel = () => run(api().cancelSubscription({ atPeriodEnd: true }));
  const keepOn = () => run(api().updateSubscription({ cancelAtPeriodEnd: false }));
  const TRY_LATER =
    'We do not know yet whether the payment for your last change went through. Try to cancel again in a few minutes.';
  /** Stripe failed on the charge, and nobody knows whether it will still be made. */
  async function changeWithoutResult() {
    const confirmed = await confirm(toPro);
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await run(confirmed())).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    stripe.loseRequest = () => false;
  }

  it('is one ending for two at once, and one more is no problem', async () => {
    const both = await run(
      Promise.all(
        [1, 2].map(() =>
          api()
            .cancelSubscription({ atPeriodEnd: true })
            .catch((error: Error) => error.message)
        )
      )
    );
    expect(both).toEqual([
      expect.objectContaining({ cancelAtPeriodEnd: true }),
      PLAN_BEING_CHANGED_MESSAGE,
    ]);
    expect(stripe.asked).toEqual([END]);
    expect(await cancel()).toMatchObject({ cancelAtPeriodEnd: true });
  });

  it('is not mixed with a change that is being paid', async () => {
    const confirmed = await confirm(toPro);
    let heard: unknown;
    stripe.before = async (request) => {
      if (request !== CHARGE || heard) return;
      heard = 'asked';
      heard = await api()
        .cancelSubscription({ atPeriodEnd: true })
        .catch((error: Error) => error.message);
    };
    expect(await run(confirmed())).toMatchObject({ status: 'changed' });
    expect(heard).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(stripe.cancelAtPeriodEnd).toBe(false);
  });

  it('can be taken back, under the same lock', async () => {
    await cancel();
    expect(await keepOn()).toMatchObject({ subscription: { cancelAtPeriodEnd: false } });
    expect(stripe.cancelAtPeriodEnd).toBe(false);
    expect(states()).toEqual(['SETTLED', 'SETTLED']);
  });

  it('is believed only when Stripe shows it, also when its answer was lost', async () => {
    stripe.loseAnswerTo = (request) => request === END;
    expect(await cancel()).toMatchObject({ cancelAtPeriodEnd: true });
    stripe.loseRequest = (request) => request === END;
    expect(await keepOn()).toBe('lost on the way');
    expect(stripe.cancelAtPeriodEnd).toBe(true);
  });

  it('works for a plan whose item cannot be read', async () => {
    stripe.hasItem = false;
    expect(await cancel()).toMatchObject({ cancelAtPeriodEnd: true });
  });

  it('waits minutes for a payment without a result, not a day', async () => {
    await changeWithoutResult();
    later(MINUTE);
    expect(await cancel()).toBe(TRY_LATER);
    expect(stripe.cancelAtPeriodEnd).toBe(false);
    later(4 * MINUTE);
    db.attempts[0]!.stripeFailedAt = new Date();
    expect(await cancel()).toMatchObject({ cancelAtPeriodEnd: true });
    // Nothing else may be charged before that payment is clear.
    expect(states()).toEqual(['ASKING']);
  });

  it('tells us, once, when that payment shows up after all', async () => {
    await changeWithoutResult();
    later(6 * MINUTE);
    db.attempts[0]!.stripeFailedAt = new Date();
    await cancel();
    stripe.plan = { ...PRO };
    stripe.invoice = { id: 'in_7', status: 'paid', payment: 'succeeded', amount: TODAY };
    await webhook();
    await webhook();
    const told = vi
      .mocked(captureException)
      .mock.calls.filter(([error]) => /was paid after its plan/.test((error as Error).message));
    expect(told).toHaveLength(1);
    expect(told[0]![1]).toMatchObject({ extra: { tenantId: 't1', invoiceId: 'in_7' } });
    expect(Object.keys((told[0]![1] as { extra: object }).extra)).toEqual([
      'tenantId',
      'invoiceId',
    ]);
    expect(stripe.cancelAtPeriodEnd).toBe(true);
  });
});

describe('work that charges nothing, and is taken over by somebody else meanwhile', () => {
  /** Another process takes the row over at this moment. */
  const takeOverAfter = (request: string) => {
    const answer = stripe.loseAnswerTo;
    stripe.loseAnswerTo = (now) => {
      if (now === request) {
        const row = db.attempts.at(-1)!;
        row.workedOnUntil = new Date(Date.now() + 5 * MINUTE);
      }
      return answer(now);
    };
  };

  it.each([
    ['a smaller plan', PLAN_LATER, () => change({ quantity: 1 }), { status: 'planned' }],
    [
      'an ending',
      'POST /subscriptions/sub_1',
      () => run(api().cancelSubscription({ atPeriodEnd: true })),
      { cancelAtPeriodEnd: true },
    ],
  ])('says done when Stripe shows it: %s', async (_name, request, work, done) => {
    takeOverAfter(request);
    expect(await work()).toMatchObject(done);
  });

  it('says done when what was planned is gone', async () => {
    await change({ quantity: 1 });
    takeOverAfter(RELEASE);
    expect(await run(api().keepPlan())).toMatchObject({ status: 'changed' });
  });

  it('refuses when Stripe shows something else', async () => {
    const planned = await confirm({ quantity: 1 });
    let isTaken = false;
    stripe.before = (request) => {
      if (!isTaken && request === PLAN_LATER) {
        isTaken = true;
        db.attempts.at(-1)!.workedOnUntil = new Date(Date.now() + 5 * MINUTE);
        stripe.loseRequest = (lost) => lost.startsWith('POST /subscription_schedules');
      }
    };
    expect(await run(planned())).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(stripe.schedule).toBeNull();
  });
});

describe('a bigger plan just before a planned smaller one starts', () => {
  const PERIOD_END = Date.parse('2027-01-20T09:00:00Z');
  const ONE_SEAT = { next: { price: 'price_starter', quantity: 1 } };
  const TOO_LATE =
    'The change you planned starts on 20 January 2027. You can change your plan again after that day, or press Keep my plan in Billing first and change it now.';
  const before = (ms: number) => vi.setSystemTime(PERIOD_END - ms);
  beforeEach(async () => {
    vi.setSystemTime(new Date('2027-01-02T09:00:00Z'));
    stripe.periodEnd = PERIOD_END / 1_000;
    await change({ quantity: 1 });
    stripe.asked = [];
  });

  it('is refused, on the page and at the press, and the planned one stays', async () => {
    before(BEFORE_RENEWAL_MS + 10 * MINUTE);
    const confirmed = await confirm(toPro);
    before(BEFORE_RENEWAL_MS);
    expect(await run(confirmed())).toBe(TOO_LATE);
    for (const bigger of [toPro, { quantity: 4 }]) {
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
    await api().previewPlanChange({ planId: 'starter', billingCycle: 'monthly', quantity: 1 });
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

describe('every amount', () => {
  it("is Stripe's own, with the discount the subscription has", async () => {
    stripe.offPlan = [{ percent: 20 }];
    // A whole period of two Professional seats, less a fifth.
    expect(await api().previewPlanChange(toPro)).toMatchObject({
      amount: 12_640,
      amountToday: 4_000,
    });
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual(['pm_plan in_1 4000']);
    expect(await api().getUpcomingInvoice({})).toMatchObject({
      amountDue: 12_640,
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
    await change({ quantity: 1 });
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
    const plan = { priceId: 'old', quantity: 2, billingCycle: 'monthly' } as never;
    expect(await kindFor({ getPrice }, plan, { priceId: 'new', quantity: 2 })).toMatchObject({
      kind,
    });
  });
});

describe('a card typed for one payment', () => {
  const TYPED = { otherCardFirst: true, paymentMethodId: 'pm_typed' };
  const TYPED_STAYS = 'A card typed for one payment could not be removed';
  beforeEach(async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.asked = [];
  });

  it.each(['pays', 'refused'] as const)('is nobody’s once the change is over: %s', async (does) => {
    stripe.cards.pm_typed = does;
    await change(toPro, TYPED);
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(stripe.planCard).toBe('pm_plan');
    expect(stripe.asked.at(-1)).toBe(DETACH);
  });

  it('is not seen or used by the person who pays for the plan while the change is open', async () => {
    stripe.cards.pm_typed = 'asks the bank';
    await change(toPro, { ...TYPED, person: { userId: 'u2' } });
    expect(stripe.savedBy.pm_typed).toBe('cus_1');
    const cards = await api().getPaymentMethods();
    expect(cards.map(({ id }) => id)).toEqual(['pm_plan', 'pm_admin']);
    const paymentMethodId = 'pm_typed';
    expect(await run(api().updatePaymentMethod({ paymentMethodId, setAsDefault: true }))).toBe(
      CARD_FOR_ONE_PAYMENT_MESSAGE
    );
    // The change still needs both of them.
    for (const inUse of ['pm_typed', 'pm_plan']) {
      expect(await run(api().removePaymentMethod({ paymentMethodId: inUse }))).toBe(
        PLAN_BEING_CHANGED_MESSAGE
      );
    }
    expect(stripe.defaultCard).toBe('pm_plan');
  });

  it('is tried again when it could not be taken off', async () => {
    stripe.loseRequest = (request) => request === DETACH;
    expect(await change(toPro, TYPED)).toMatchObject({ status: 'changed' });
    expect(alarms()).toContain(TYPED_STAYS);
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect((await api().getPaymentMethods()).map(({ id }) => id)).not.toContain('pm_typed');
    expect(await change({ quantity: 5 })).toBe(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
    stripe.loseRequest = () => false;
    await webhook();
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('is written down before Stripe saves it, so a lost answer leaves nothing behind', async () => {
    stripe.loseAnswerTo = (request) => request === ATTACH;
    expect(await change(toPro, TYPED)).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(stripe.asked).not.toContain(CHARGE);
  });

  it('may be followed by another one when it is refused, too', async () => {
    stripe.cards.pm_typed = 'refused';
    expect(await change(toPro, TYPED)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    stripe.cards.pm_next = 'pays';
    const paymentMethodId = 'pm_next';
    expect(await change(toPro, { ...TYPED, paymentMethodId })).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_next in_3 ${TODAY}`]);
  });

  it('is not one that somebody else has saved, and stays saved when it is their own', async () => {
    const paymentMethodId = 'pm_admin';
    db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_1' }] as never);
    const person = { userId: 'u2', stripeCustomerId: null };
    expect(await change(toPro, { paymentMethodId, person })).toBe(
      PLAN_CHANGE_CARD_UNUSABLE_MESSAGE
    );
    expect(stripe.asked).toEqual([]);
    expect(await change(toPro, { paymentMethodId })).toMatchObject({ status: 'changed' });
    expect(stripe.savedBy.pm_admin).toBe('cus_1');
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
