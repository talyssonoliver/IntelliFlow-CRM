/**
 * Ending a plan, and other work on it that charges nothing (#1697). The set-up says what is real and
 * what is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKOUT_RUNNING_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
} from '@intelliflow/validators';
import { captureException } from '../../../tracing/sentry';
import {
  PRO,
  CHARGE,
  MINUTE,
  PLAN_LATER,
  RELEASE,
  TODAY,
  TWO_SEATS,
  api,
  change,
  confirm,
  db,
  later,
  run,
  startWith,
  states,
  stripe,
  toPro,
  toStarter,
  webhook,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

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

describe('ending a plan that was to become a smaller one', () => {
  const cancel = () => run(api().cancelSubscription({ atPeriodEnd: true }));
  const keepOn = () => run(api().updateSubscription({ cancelAtPeriodEnd: false }));
  const removed = { planId: 'starter', billingCycle: 'monthly' };

  it('says what was removed until the customer keeps the plan', async () => {
    startWith(PRO);
    await change(toStarter);
    expect(await cancel()).toMatchObject({ cancelAtPeriodEnd: true, removedChange: removed });
    expect(await api().getSubscription()).toMatchObject({ removedChange: removed });
    expect(await keepOn()).toMatchObject({ subscription: { cancelAtPeriodEnd: false } });
    expect((await api().getSubscription())?.removedChange).toBeUndefined();
    // Nothing of it is left for a later ending.
    expect(await cancel()).toMatchObject({ cancelAtPeriodEnd: true });
    expect((await api().getSubscription())?.removedChange).toBeUndefined();
  });

  it('says nothing of a change when none was planned', async () => {
    expect((await cancel()) as object).toMatchObject({ removedChange: undefined });
  });
});

describe('work that charges nothing, and is taken over by somebody else meanwhile', () => {
  // It goes to one seat at the end of the paid period.
  beforeEach(() => startWith(TWO_SEATS));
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
    ['a smaller plan', PLAN_LATER, () => change(toStarter), { status: 'planned' }],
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
    await change(toStarter);
    takeOverAfter(RELEASE);
    expect(await run(api().keepPlan())).toMatchObject({ status: 'changed' });
  });

  it('refuses when Stripe shows something else', async () => {
    const planned = await confirm(toStarter);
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
