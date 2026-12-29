/**
 * A plan change that waits for the customer's bank, or that nobody finished (#1697). The set-up says
 * what is real and what is replaced.
 */
import { tenantUserWhere } from '@intelliflow/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OTHER_CARD_TOO_EARLY_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PLAN_CHANGE_ENDED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
} from '@intelliflow/validators';
import {
  CARD_BACK,
  CHARGE,
  MINUTE,
  RELEASE,
  STARTER,
  PRO,
  VOID,
  alarms,
  api,
  change,
  confirm,
  db,
  finish,
  later,
  look,
  run,
  shownToday,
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
    expect(new Set(switchedTo)).toEqual(new Set(['PROFESSIONAL']));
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
    expect(stripe.paid).toEqual([`bank in_2 ${shownToday}`]);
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
        // Somebody who left the workspace is not named to the people who are still in it.
        expect.objectContaining({ where: { id: 'u1', ...tenantUserWhere('t1') } })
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
      expect(await api().getEndedPlanChange()).toEqual({
        by: shown,
        planId: 'professional',
        billingCycle: 'monthly',
      });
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
      await change(toStarterYear);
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
    ['another change', () => change(toStarterYear)],
    ['a smaller plan', () => change(toStarter)],
    ['the same change by a colleague', () => change(toProYear, { person: { userId: 'u2' } })],
    ['another card', () => change(toProYear, { paymentMethodId: 'pm_typed' })],
    ['a colleague who keeps the plan', () => run(api({ userId: 'u2' }).keepPlan())],
  ])('is not ended by %s', async (_name, other) => {
    stripe.plan = { ...PRO };
    await change(toProYear);
    stripe.cards.pm_plan = 'pays';
    expect(await other()).toBe(PLAN_CHANGE_AT_BANK_MESSAGE);
    expect(stripe.asked).toEqual([CHARGE]);
    expect(stripe.invoice).toMatchObject({ status: 'open', payment: 'requires_action' });
    expect(states()).toEqual(['ASKING']);
  });

  it('does not keep the plan from being cancelled, and we are told when it is paid after that', async () => {
    await change(toPro);
    expect(await run(api().cancelSubscription({ atPeriodEnd: true }))).toMatchObject({
      cancelAtPeriodEnd: true,
    });
    expect(stripe.invoice.status).toBe('open');
    expect(states()).toEqual(['ASKING']);
    stripe.approve();
    await webhook();
    expect(alarms()).toEqual(['A plan change was paid after its plan was set to end']);
    expect(states()).toEqual(['SETTLED']);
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

describe('a change that was left open, and no event comes for it', () => {
  it('has the card of the plan put back by the next look', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.defaultCard = 'pm_admin';
    stripe.loseRequest = (request) => request === 'CARD pm_plan';
    expect(await change(toPro, { otherCardFirst: true })).toMatchObject({ status: 'changed' });
    await look();
    expect(alarms().filter((alarm) => alarm === CARD_BACK)).toHaveLength(1);
    stripe.loseRequest = () => false;
    await look();
    expect(stripe.planCard).toBe('pm_plan');
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('has its smaller plan put back when the process stopped before the charge', async () => {
    startWith(PRO);
    await change(toStarter);
    const confirmed = await confirm(toProYear);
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
    // The request that removed it had no answer, so it may still arrive.
    expect(states().at(-1)).toBe('ASKING');
    later(6 * MINUTE);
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
