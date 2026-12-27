/**
 * The other cards that may pay for a plan change (#1697): the administrator's own, and one typed for
 * one payment. The set-up says what is real and what is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_NOT_SAVED_MESSAGE,
  NO_SUCH_CARD_MESSAGE,
  OTHER_CARD_TOO_EARLY_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  PLAN_CHANGE_NOT_CLOSED_MESSAGE,
} from '@intelliflow/validators';
import { clearBillingCache } from '../billing.router';
import { requestOf } from '../plan-change-request';
import {
  ATTACH,
  CARD_BACK,
  CHARGE,
  DETACH,
  MINUTE,
  PAY,
  STARTER,
  TODAY,
  PRO,
  VOID,
  alarms,
  api,
  change,
  confirm,
  db,
  finish,
  later,
  run,
  shownToday,
  states,
  stripe,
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

/** As in production: what works for one workspace reads the attempts of that workspace only. */
vi.mock('../../../security/tenant-context', async (original) => ({
  ...(await original<object>()),
  createTenantScopedPrisma: (all: typeof db, { tenantId }: { tenantId: string }) => ({
    ...all,
    billingCheckoutAttempt: {
      ...all.billingCheckoutAttempt,
      findMany: ({ where }: { where: Record<string, unknown> }) =>
        all.billingCheckoutAttempt.findMany({ where: { ...where, tenantId } }),
    },
  }),
}));

usePlanPayments();

describe('which cards a person can name', () => {
  // The answer is the same for all of them.
  const OTHERS = [
    ['another customer', 'cus_9'],
    ['a colleague who pays for this plan', 'cus_1'],
    ['no one, and Stripe does not know it', undefined],
  ] as const;
  const person = { userId: 'u2', stripeCustomerId: 'cus_2' };
  const paymentMethodId = 'pm_other';
  const isWith = (customer: string | undefined) => {
    if (!customer) return;
    stripe.cards[paymentMethodId] = 'pays';
    stripe.savedBy[paymentMethodId] = customer;
  };

  it.each(OTHERS)('not one of %s', async (_name, customer) => {
    isWith(customer);
    const names = { paymentMethodId };
    expect(await run(api(person).removePaymentMethod(names))).toBe(NO_SUCH_CARD_MESSAGE);
    for (const setAsDefault of [true, false]) {
      const kept = await run(api(person).updatePaymentMethod({ ...names, setAsDefault }));
      expect(kept).toBe(CARD_NOT_SAVED_MESSAGE);
    }
    stripe.cards.pm_plan = 'refused';
    await change(toPro, { person });
    stripe.asked = [];
    expect(await change(toPro, { ...names, person })).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
    expect(stripe.asked).toEqual([]);
    expect(stripe.savedBy[paymentMethodId]).toBe(customer);
    expect(stripe.planCard).toBe('pm_plan');
  });

  it('a new one can be saved, but there is nothing to remove yet', async () => {
    stripe.cards[paymentMethodId] = 'pays';
    const names = { paymentMethodId };
    expect(await run(api().removePaymentMethod(names))).toBe(NO_SUCH_CARD_MESSAGE);
    expect(stripe.asked).toEqual([]);
    await api().updatePaymentMethod({ ...names, setAsDefault: false });
    expect(stripe.savedBy[paymentMethodId]).toBe('cus_1');
    expect(await run(api().removePaymentMethod(names))).toEqual({ success: true });
  });

  it('Stripe can still say no to a new one, in our words', async () => {
    // It was saved and removed before: nobody has it, and Stripe does not save it again.
    stripe.cards[paymentMethodId] = 'pays';
    stripe.savedBy[paymentMethodId] = null;
    const kept = await run(api().updatePaymentMethod({ paymentMethodId, setAsDefault: false }));
    expect(kept).toBe(CARD_NOT_SAVED_MESSAGE);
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
    expect(await change(toStarterYear, TYPED)).toBe(OTHER_CARD_TOO_EARLY_MESSAGE);
    stripe.asked = [];
    expect(await change(toPro, { paymentMethodId: 'pm_typed' })).toMatchObject({
      status: 'changed',
    });
    expect(stripe.paid).toEqual([`pm_typed in_2 ${shownToday}`]);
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
    stripe.plan = { ...PRO };
    await change(toStarter);
    Object.assign(stripe.cards, { pm_plan: 'refused', pm_admin: 'refused' });
    expect(await change(toProYear)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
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
    expect(stripe.paid).toEqual([`${card} in_2 ${shownToday}`]);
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
    expect(stripe.paid).toEqual([`pm_typed in_2 ${shownToday}`]);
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
    expect(await change(toProYear, OWN)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    expect(stripe.asked).toContain('CARD pm_admin');
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 }, card: 'pm_plan' });
  });

  it('charges nothing when there is no other card, or it cannot be used', async () => {
    // No payment was tried, so nobody reads that one did not go through.
    stripe.defaultCard = 'pm_plan';
    expect(await change(toPro, OWN)).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
    const unknown = { ...TYPED, paymentMethodId: 'pm_unknown' };
    expect(await change(toPro, unknown)).not.toContain('did not go through');
    stripe.refuseRequest = (request) => (request === 'CARD pm_typed' ? { status: 400 } : undefined);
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
    expect(await change(toProYear, OWN)).toBe(
      `${PLAN_CHANGE_CARD_REFUSED_MESSAGE} ${PLAN_CARD_NOT_BACK_MESSAGE}`
    );
    expect(alarms()).toContain(CARD_BACK);
    // The smaller plan is there again, and renews from the card the plan had before.
    expect(stripe.schedule).toMatchObject({ next: { quantity: 1 }, card: 'pm_plan' });
    // The change stays open: every event and every next step tries again, and none is made before.
    expect(states().at(-1)).toBe('ASKING');
    await webhook();
    expect(await run(api().keepPlan())).toBe(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
    expect(alarms().filter((alarm) => alarm === CARD_BACK)).toHaveLength(1);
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
    expect(await change(toProYear, TYPED)).toContain(PLAN_CARD_NOT_BACK_MESSAGE);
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
    stripe.periodStart = Date.parse('2026-12-20T09:00:00Z') / 1_000;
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

describe('a default card chosen while a change waits at the bank', () => {
  const choose = (paymentMethodId: string) =>
    run(api().updatePaymentMethod({ paymentMethodId, setAsDefault: true }));
  const OWN = { otherCardFirst: true };

  it.each([
    ['another one, and the change is paid', 'pm_admin', true, 'pm_admin'],
    ['another one, and the change is given up', 'pm_admin', false, 'pm_admin'],
    ['the same one again', 'pm_plan', true, 'pm_plan'],
  ])('is on the plan when the change is over: %s', async (_name, card, isPaid, after) => {
    stripe.cards.pm_plan = 'asks the bank';
    await change(toPro);
    stripe.asked = [];
    expect(await choose(card)).toMatchObject({ success: true });
    // Stripe would charge the change that waits to a card put on the plan now.
    expect(stripe.asked.filter((request) => request.startsWith('CARD'))).toEqual([]);
    if (isPaid) stripe.approve();
    await finish(!isPaid);
    expect(stripe.planCard).toBe(after);
    expect(states()).toEqual([isPaid ? 'SETTLED' : 'FAILED']);
  });

  it('stays on the plan when the change was paid with that very card', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.defaultCard = 'pm_admin';
    stripe.cards.pm_admin = 'asks the bank';
    await change(toPro, OWN);
    await choose('pm_admin');
    stripe.approve();
    await webhook();
    expect(stripe.planCard).toBe('pm_admin');
  });

  it('keeps a card from being removed that the plan still names', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    await change(toPro);
    await choose('pm_admin');
    expect(await run(api().removePaymentMethod({ paymentMethodId: 'pm_plan' }))).toBe(
      PLAN_CHANGE_AT_BANK_MESSAGE
    );
    expect(stripe.savedBy.pm_plan).toBe('cus_1');
    stripe.approve();
    await finish();
    await run(api().removePaymentMethod({ paymentMethodId: 'pm_plan' }));
    expect(stripe.savedBy.pm_plan).toBeNull();
    expect(stripe.planCard).toBe('pm_admin');
  });

  it('finds the plan and its planned change again when only one of the two took it', async () => {
    stripe.plan = { ...PRO };
    await change(toStarter);
    stripe.loseRequest = (request) => request.startsWith('CARD');
    await choose('pm_admin');
    expect(stripe.planCard).toBe('pm_plan');
    stripe.loseRequest = () => false;
    later(5 * MINUTE);
    expect(await choose('pm_admin')).toMatchObject({ success: true });
    expect(stripe.planCard).toBe('pm_admin');
    expect(stripe.schedule).toMatchObject({ card: 'pm_admin', next: { quantity: 1 } });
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
      CARD_NOT_SAVED_MESSAGE
    );
    // The change still needs both of them. One is not in the list of this person.
    for (const [inUse, answer] of [
      ['pm_typed', NO_SUCH_CARD_MESSAGE],
      ['pm_plan', PLAN_BEING_CHANGED_MESSAGE],
    ] as const) {
      expect(await run(api().removePaymentMethod({ paymentMethodId: inUse }))).toBe(answer);
    }
    expect(stripe.defaultCard).toBe('pm_plan');
  });

  it('is not shown by a list that was read just before it was taken off', async () => {
    await change(toPro, TYPED);
    stripe.savedBy.pm_typed = 'cus_1';
    clearBillingCache();
    expect((await api().getPaymentMethods()).map(({ id }) => id)).toEqual(['pm_plan', 'pm_admin']);
  });

  it('is tried again when it could not be taken off', async () => {
    stripe.loseRequest = (request) => request === DETACH;
    expect(await change(toPro, TYPED)).toMatchObject({ status: 'changed' });
    expect(alarms()).toContain(TYPED_STAYS);
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect((await api().getPaymentMethods()).map(({ id }) => id)).not.toContain('pm_typed');
    expect(await change(toStarterYear)).toBe(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
    stripe.loseRequest = () => false;
    await webhook();
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('is written down before Stripe saves it, so a lost answer leaves nothing behind', async () => {
    stripe.loseAnswerTo = (request) => request === ATTACH;
    expect(await change(toPro, TYPED)).toBe(PAYER_IS_BUSY_MESSAGE);
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(stripe.asked).not.toContain(CHARGE);
  });

  it('stays with whoever saved it at the moment it was typed here', async () => {
    stripe.before = (request) => {
      if (request === ATTACH) stripe.savedBy.pm_typed = 'cus_2';
    };
    stripe.refuseRequest = (request) => (request === ATTACH ? { status: 400 } : undefined);
    expect(await change(toPro, TYPED)).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
    expect(stripe.savedBy.pm_typed).toBe('cus_2');
    expect(stripe.asked).not.toContain(DETACH);
    expect(states()).toEqual(['FAILED', 'FAILED']);
  });

  it.each([
    ['the same payer', 'cus_1', 'cus_1', false],
    ['another payer', 'cus_2', 'cus_2', false],
    ['another payer, before Stripe has saved it', 'cus_2', null, false],
    ['another payer, who has only just begun', 'cus_2', null, true],
  ])(
    'is not taken for a second change beside one of %s',
    async (_name, customer, savedBy, isNew) => {
      const cards = isNew ? undefined : { paying: 'pm_typed', ofPlan: 'pm_theirs', typed: true };
      const wanted = { itemId: 'si_2', priceId: 'price_pro', quantity: 1, prorationDate: 1 };
      db.attempts.unshift({
        ...{ id: 'attempt_t2', tenantId: 't2', state: 'ASKING', stripeCustomerId: customer },
        request: requestOf({ subscriptionId: 'sub_2', ...wanted, otherCard: 'pm_typed', cards }),
        workedOnUntil: new Date(Date.now() - 1),
      });
      stripe.savedBy.pm_typed = savedBy;
      expect(await change(toPro, TYPED)).toBe(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
      expect(stripe.asked).toEqual([]);
      expect(stripe.savedBy.pm_typed).toBe(savedBy);
      expect(states()).toEqual(['ASKING', 'FAILED', 'FAILED']);
    }
  );

  it('may be followed by another one when it is refused, too', async () => {
    stripe.cards.pm_typed = 'refused';
    expect(await change(toPro, TYPED)).toBe(PLAN_CHANGE_CARD_REFUSED_MESSAGE);
    stripe.cards.pm_next = 'pays';
    const paymentMethodId = 'pm_next';
    expect(await change(toPro, { ...TYPED, paymentMethodId })).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_next in_3 ${shownToday}`]);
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
