/**
 * What is done when an answer is missing or somebody else was at the plan meanwhile (#1697): what
 * Stripe shows of the bill, the plan and the cards decides, and nothing is called done before that.
 * The set-up says what is real and what is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CARD_UNCLEAR_MESSAGE,
  PAID_FOR_OTHER_PLAN_MESSAGE,
  PAYER_IS_BUSY_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
} from '@intelliflow/validators';
import { NOT_CONFIRMED_MESSAGE } from '../plan-change';
import {
  CHARGE,
  ATTACH,
  DETACH,
  MINUTE,
  PLAN_LATER,
  PRO,
  RELEASE,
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
  startWith,
  states,
  stripe,
  switchedTo,
  toPro,
  toProYear,
  toStarter,
  usePlanPayments,
  webhook,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

const READ = 'GET /subscriptions/sub_1';
const YEAR = { price: 'price_starter_year', quantity: 1 };
const NOT_SOLD = 'A plan change was paid, and the plan is not the one that was sold';
const TYPED = { otherCardFirst: true, paymentMethodId: 'pm_typed' };
const waitAtBank = async (choice: typeof toPro | typeof toProYear = toPro) => {
  stripe.cards.pm_plan = 'asks the bank';
  expect(await change(choice)).toMatchObject({ status: 'needs_approval' });
};
/** The charge is made, and the process is gone before it can write anything down. */
const dieAfterCharge = async () => {
  let isGone = false;
  stripe.before = (request) => {
    if (isGone) throw new Error('the process is gone');
    isGone = request === CHARGE;
  };
  await change(toPro);
  stripe.before = () => {};
  expect(states()).toEqual(['ASKING']);
};

describe('a request that was held back because the lock was lost', () => {
  /** Somebody else takes every lock over at once, so no request that changes something is sent. */
  const loseLocks = () => void (stripe.before = () => db.customers.clear());

  it('is no payment without a result: nothing was asked, and the next try may start', async () => {
    const send = await confirm(toPro);
    loseLocks();
    expect(await run(send())).toBe(PAYER_IS_BUSY_MESSAGE);
    expect(stripe.asked).toEqual([]);
    expect(states()).toEqual(['FAILED']);
  });

  it('says to a person who saves a card that somebody else is at work', async () => {
    loseLocks();
    expect(await run(api().updatePaymentMethod({ paymentMethodId: 'pm_typed' }))).toBe(
      PAYER_IS_BUSY_MESSAGE
    );
    expect(stripe.asked).toEqual([]);
  });

  describe('after a payment was asked for', () => {
    const LOCK_LOST = 'The lock of a customer was lost during work at Stripe';
    /** Something happens to the lock as the charge is sent, so nothing that follows it is. */
    const afterCharge = (happens: () => void) => {
      stripe.before = (request) => void (request === CHARGE && happens());
    };
    beforeEach(() => void (stripe.cards.pm_plan = 'refused'));

    it.each([
      ['somebody else has the lock', () => db.customers.clear()],
      [
        'the database does not answer',
        () => void db.$executeRaw.mockRejectedValue(new Error('no answer')),
      ],
    ])('is no clear no, and we are told: %s', async (_name, happens) => {
      afterCharge(happens);
      expect(await change(toPro)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
      // Its bill could not be made void, so the row stays and the next look does it.
      expect(stripe.asked).toEqual([CHARGE]);
      expect(states()).toEqual(['ASKING']);
      expect(alarms()).toContain(LOCK_LOST);
    });
  });
});

describe('another card whose request had no answer', () => {
  beforeEach(async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.asked = [];
  });

  it.each([
    ['saved', ATTACH, () => void (stripe.savedBy.pm_typed = 'cus_1')],
    ['put on the plan', 'CARD pm_typed', () => void (stripe.planCard = 'pm_typed')],
  ])('is taken off again when it is %s after all', async (_name, lost, arrive) => {
    stripe.loseRequest = (request) => request === lost;
    expect(await change(toPro, TYPED)).toBe(CARD_UNCLEAR_MESSAGE);
    expect(stripe.asked).not.toContain(CHARGE);
    expect(states()).toEqual(['FAILED', 'ASKING']);
    stripe.loseRequest = () => false;
    arrive();
    await look();
    expect(stripe.planCard).toBe('pm_plan');
    expect(stripe.savedBy.pm_typed ?? null).toBeNull();
    // It could still arrive, so nothing else begins.
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect(await change(toPro)).toBe(PAYER_IS_BUSY_MESSAGE);
    later(6 * MINUTE);
    await look();
    expect(states()).toEqual(['FAILED', 'FAILED']);
  });
});

describe('a planned change that was taken away', () => {
  it('is looked for again when the plan could not be read right after that', async () => {
    startWith(PRO);
    await change(toStarter);
    stripe.loseRequest = (request) => request === READ && stripe.asked.includes(RELEASE);
    expect(await run(api().keepPlan())).toBe(NOT_CONFIRMED_MESSAGE);
    expect(states().at(-1)).toBe('ASKING');
    stripe.loseRequest = () => false;
    later(6 * MINUTE);
    await look();
    expect(states().at(-1)).toBe('SETTLED');
    expect(stripe.schedule).toBeNull();
  });
});

describe('a planned change that has to come back', () => {
  beforeEach(async () => {
    startWith(PRO);
    await change(toStarter);
  });

  it('comes back at a later look when Stripe refused it once', async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toProYear);
    stripe.cards.pm_typed = 'refused';
    stripe.refuseRequest = (request) =>
      request === `${PLAN_LATER}/sched_1` ? { status: 400 } : undefined;
    stripe.loseRequest = (request) => request === DETACH;
    await change(toProYear, TYPED);
    expect(states().at(-1)).toBe('ASKING');
    expect(stripe.schedule).toBeNull();
    Object.assign(stripe, { refuseRequest: () => undefined, loseRequest: () => false });
    await look();
    expect(stripe.schedule).toMatchObject({ next: { price: 'price_starter' } });
    expect(states().at(-1)).toBe('FAILED');
  });

  it('gives way to another one that somebody has planned since, and we are told', async () => {
    await waitAtBank(toProYear);
    stripe.schedule = { id: 'sched_9', next: { ...YEAR } };
    expect(await finish(true)).toMatchObject({ status: 'cancelled' });
    expect(stripe.schedule).toMatchObject({ id: 'sched_9', next: YEAR });
    expect(alarms()).toEqual([
      'A planned plan change was not put back, as another one is planned now',
    ]);
  });
});

describe('a change that is given up while Stripe drops it', () => {
  /** Stripe does not make the bill void at first, and at that moment the change is gone. */
  const dropAtVoid = (happens: () => void) => {
    let times = 0;
    stripe.refuseRequest = (request) => {
      if (request !== VOID || times++ > 0) return undefined;
      happens();
      return { status: 400 };
    };
  };

  it('is over only when nobody can pay its bill any more', async () => {
    await waitAtBank();
    dropAtVoid(() => void (stripe.pending = null));
    expect(await finish(true)).toMatchObject({ status: 'cancelled' });
    expect(stripe.invoice.status).toBe('void');
    expect(states()).toEqual(['FAILED']);
  });

  it('is not called cancelled when its bill was paid, and we are told', async () => {
    await waitAtBank();
    dropAtVoid(() => {
      stripe.approve();
      stripe.plan = { ...YEAR };
    });
    expect(await finish(true)).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(states()).toEqual(['ASKING']);
    later(6 * MINUTE);
    await look();
    expect(states()).toEqual(['SETTLED']);
    expect(alarms()).toContain(NOT_SOLD);
  });

  it('has its bill made void, also when nobody could write down which one that is', async () => {
    stripe.cards.pm_plan = 'refused';
    await dieAfterCharge();
    stripe.pending = null;
    expect(stripe.invoice.status).toBe('open');
    later(6 * MINUTE);
    await look();
    expect(stripe.invoice.status).toBe('void');
    expect(states()).toEqual(['FAILED']);
  });
});

describe('the bill of a change when a renewal has made a newer one', () => {
  const HIGHER = 'A bill was higher than the customer confirmed';
  /** A renewal that costs much more than this change. */
  const renew = () => {
    stripe.earlier.push(stripe.invoice);
    const renewal = { id: 'in_9', payment: 'succeeded', amount: 99_000, isRenewal: true };
    stripe.invoice = { ...renewal, status: 'paid' };
  };

  it('is still compared with what the customer confirmed', async () => {
    await waitAtBank();
    stripe.invoice.amount += 500;
    stripe.approve();
    renew();
    await webhook();
    expect(states()).toEqual(['SETTLED']);
    expect(alarms()).toEqual([HIGHER]);
  });

  it('is not mistaken for the bill of that renewal', async () => {
    await dieAfterCharge();
    renew();
    await webhook();
    expect(states()).toEqual(['SETTLED']);
    expect(alarms()).not.toContain(HIGHER);
  });
});

describe('a payment that nobody knows the end of', () => {
  it('is not gone on with by a colleague who asks for the same', async () => {
    const mine = await confirm(toPro);
    const theirs = await confirm(toPro, { person: { userId: 'u2' } });
    stripe.loseRequest = (request) => request === CHARGE;
    expect(await run(mine())).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    stripe.loseRequest = () => false;
    stripe.cards.pm_plan = 'asks the bank';
    stripe.asked = [];
    expect(await run(theirs())).toBe(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(stripe.asked).toEqual([]);
    expect(await run(mine())).toMatchObject({ status: 'needs_approval' });
  });
});

describe('a change that is paid while the plan is another one', () => {
  it('is never called done: the customer reads that a person is checking it', async () => {
    await waitAtBank();
    stripe.approve();
    stripe.plan = { ...YEAR };
    later(6 * MINUTE);
    expect(await finish()).toBe(PAID_FOR_OTHER_PLAN_MESSAGE);
    // Also when the page asks again, or was opened later.
    expect(await finish()).toBe(PAID_FOR_OTHER_PLAN_MESSAGE);
    expect(states()).toEqual(['SETTLED']);
    expect(alarms().filter((alarm) => alarm === NOT_SOLD)).toHaveLength(1);
    expect(new Set(switchedTo)).toEqual(new Set(['STARTER']));
  });
});
