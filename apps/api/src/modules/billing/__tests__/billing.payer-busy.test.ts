/**
 * Somebody else works for the customer who pays, and does not come to an end (#1697). The set-up says
 * what is real and what is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYER_IS_BUSY_MESSAGE, PAYMENT_UNCONFIRMED_MESSAGE } from '@intelliflow/validators';
import { startOpenChangesLook } from '../open-changes-look';
import {
  CARD_BACK,
  CHARGE,
  MINUTE,
  PRO,
  alarms,
  api,
  change,
  confirm,
  db,
  finish,
  keepBusy,
  later,
  look,
  lookOnce,
  run,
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

const NOT_CANCELLED =
  'Something else is still being finished for this plan, so it was not cancelled yet. Try again in a few minutes.';
const cancel = () => run(api().cancelSubscription({ atPeriodEnd: true }));

describe('while the customer who pays is busy', () => {
  it.each([
    ['a bigger plan', () => change(toProYear), PAYER_IS_BUSY_MESSAGE],
    ['a smaller plan', () => change(toStarter), PAYER_IS_BUSY_MESSAGE],
    ['a cancellation', cancel, NOT_CANCELLED],
  ])('%s is refused, and the workspace is free again at once', async (_name, work, message) => {
    startWith(PRO);
    keepBusy();
    expect(await work()).toBe(message);
    expect(stripe.asked).toEqual([]);
    expect(states()).toEqual(['FAILED']);
    expect(db.attempts[0]!.workedOnUntil.getTime()).toBeLessThanOrEqual(Date.now());
    db.customers.clear();
    expect(typeof (await work())).toBe('object');
  });

  describe('a payment at the bank', () => {
    beforeEach(async () => {
      stripe.cards.pm_plan = 'asks the bank';
      await change(toPro);
      keepBusy();
    });

    it('is asked for again', async () => {
      expect(await finish()).toMatchObject({ status: 'needs_approval' });
    });

    it('is not taken back', async () => {
      expect(await finish(true)).toBe(PAYER_IS_BUSY_MESSAGE);
      expect(stripe.invoice.status).toBe('open');
      expect(states()).toEqual(['ASKING']);
    });

    it.each([
      ['the page', finish],
      ['an event', webhook],
      ['the hourly look', look],
      ['the next change', async () => run((await confirm(toStarterYear))())],
    ])('gives its plan at once when it is paid, whoever finds it: %s', async (_name, found) => {
      stripe.approve();
      await found();
      expect(switchedTo).toContain('PROFESSIONAL');
      expect(stripe.paid).toHaveLength(1);
    });

    it('does not become a cancelled plan, nor is it noted as one', async () => {
      const { request } = db.attempts[0]!;
      expect(await cancel()).toBe(NOT_CANCELLED);
      expect(db.attempts[0]!.request).toBe(request);
      expect(stripe.cancelAtPeriodEnd).toBe(false);
    });
  });

  it('a paid change with another card is on, and its cards are put back later', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.cards.pm_typed = 'asks the bank';
    await change(toPro, { otherCardFirst: true, paymentMethodId: 'pm_typed' });
    stripe.approve();
    keepBusy();
    expect(await finish()).toMatchObject({ status: 'changed', cardNotBack: true });
    expect(switchedTo).toContain('PROFESSIONAL');
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect(alarms()).not.toContain(CARD_BACK);
    db.customers.clear();
    await look();
    expect(stripe.planCard).toBe('pm_plan');
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
  });

  it('a paid change is ended within minutes by itself, without another event', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.cards.pm_typed = 'asks the bank';
    await change(toPro, { otherCardFirst: true, paymentMethodId: 'pm_typed' });
    stripe.approve();
    const stop = startOpenChangesLook({ intervalMs: 60 * MINUTE, run: lookOnce });
    keepBusy();
    // Past the look after the start, which could not do more either.
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    await webhook();
    expect(states()).toEqual(['FAILED', 'ASKING']);
    db.customers.clear();
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.planCard).toBe('pm_plan');
    stop();
  });

  it('a payment without a result is looked at when no request can be on its way', async () => {
    const stop = startOpenChangesLook({ intervalMs: 60 * MINUTE, run: lookOnce });
    await vi.advanceTimersByTimeAsync(MINUTE);
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    stripe.loseRequest = () => false;
    await vi.advanceTimersByTimeAsync(7 * MINUTE);
    expect(states()).toEqual(['FAILED']);
    stop();
  });

  it('a payment without a result stays one', async () => {
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    keepBusy();
    expect(await finish()).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(states()).toEqual(['ASKING']);
  });
});

describe('after a request without an answer', () => {
  beforeEach(async () => {
    startWith(PRO);
    stripe.loseRequest = (request) => request.startsWith('POST /subscription_schedules');
    await change(toStarter);
    stripe.loseRequest = () => false;
  });

  it('nothing else is asked for five minutes: Stripe may still do it', async () => {
    // `run` lets two minutes pass each time.
    expect(await change(toStarterYear)).toBe(PAYER_IS_BUSY_MESSAGE);
    expect(await cancel()).toBe(NOT_CANCELLED);
    later(MINUTE);
    expect(await change(toStarterYear)).toMatchObject({ status: 'planned' });
  });
});
