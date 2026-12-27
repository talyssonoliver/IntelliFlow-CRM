/**
 * Every change that was left open ends (#1697): from what Stripe shows of the plan and of the bill that
 * was made for it, once no request can be on its way any more. The set-up says what is real and what
 * is replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYMENT_HELD_MESSAGE, PLAN_CHANGE_NOT_CLOSED_MESSAGE } from '@intelliflow/validators';
import {
  CARD_BACK,
  DETACH,
  MINUTE,
  PRO,
  RELEASE,
  STARTER,
  VOID,
  alarms,
  api,
  change,
  db,
  later,
  look,
  run,
  startWith,
  states,
  stripe,
  toPro,
  toProYear,
  toStarter,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

const DAY = 24 * 60 * MINUTE;
const YEAR = { price: 'price_starter_year', quantity: 1 };
const ELSEWHERE =
  'A plan change was closed without a result, as the plan is another one or nobody can tell: nothing was put back';
const NOT_SOLD = 'A plan change was paid, and the plan is not the one that was sold';
const STRANGER = 'A plan is charged to a card of somebody else, and its payer has no other';
const TYPED_STAYS = 'A card typed for one payment could not be removed';
const count = (message: string) => alarms().filter((alarm) => alarm === message).length;
const waitAtBank = async (choice: typeof toPro | typeof toProYear = toPro) => {
  stripe.cards.pm_plan = 'asks the bank';
  expect(await change(choice)).toMatchObject({ status: 'needs_approval' });
};

describe('a change whose bill was paid', () => {
  it.each([
    ['its bill is the newest', false],
    ['a newer bill was made since', true],
  ])('is done, and we are told when the plan is another one: %s', async (_name, isOlder) => {
    await waitAtBank();
    stripe.approve();
    stripe.plan = { ...YEAR };
    if (isOlder) {
      stripe.earlier.push(stripe.invoice);
      stripe.invoice = { id: 'in_9', status: 'void', payment: 'canceled', amount: 1 };
    }
    await look();
    expect(states()).toEqual(['ASKING']);
    later(6 * MINUTE);
    await look();
    await look();
    expect(states()).toEqual(['SETTLED']);
    expect(count(NOT_SOLD)).toBe(1);
    expect(stripe.plan).toEqual(YEAR);
  });

  it('is done without a word when the plan is the one that was sold', async () => {
    await waitAtBank();
    stripe.approve();
    await look();
    expect(states()).toEqual(['SETTLED']);
    expect(alarms()).toEqual([]);
  });
});

describe('a change that was not paid', () => {
  it('is not made when the plan is as before', async () => {
    await waitAtBank();
    later(DAY);
    await look();
    expect(states()).toEqual(['FAILED']);
    expect(stripe.plan).toEqual(STARTER);
    expect(alarms()).toEqual([]);
  });

  it('is closed when the plan was changed elsewhere, and nothing is put back', async () => {
    startWith(PRO);
    await change(toStarter);
    await waitAtBank(toProYear);
    stripe.pending = null;
    stripe.invoice.status = 'void';
    stripe.plan = { ...YEAR };
    later(6 * MINUTE);
    await look();
    await look();
    expect(states().at(-1)).toBe('FAILED');
    expect(stripe.schedule).toBeNull();
    expect(stripe.plan).toEqual(YEAR);
    expect(count(ELSEWHERE)).toBe(1);
    // The workspace is free again.
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
  });

  it('leaves a smaller plan off that was planned for another plan than there is now', async () => {
    startWith(PRO);
    await change(toStarter);
    let isGone = false;
    stripe.before = (request) => {
      if (request === RELEASE) isGone = true;
      else if (isGone) throw new Error('the process is gone');
    };
    await change(toProYear);
    Object.assign(db.attempts.at(-1)!, {
      state: 'ASKING',
      askedAt: null,
      workedOnUntil: new Date(),
    });
    stripe.before = () => {};
    stripe.plan = { ...YEAR };
    later(6 * MINUTE);
    await look();
    expect(states().at(-1)).toBe('FAILED');
    expect(stripe.schedule).toBeNull();
    expect(count(ELSEWHERE)).toBe(1);
  });

  it('leaves a change alone that somebody else has begun since', async () => {
    await waitAtBank();
    stripe.earlier.push({ ...stripe.invoice, status: 'void' });
    stripe.pending = { ...PRO };
    stripe.invoice = { id: 'in_8', status: 'open', payment: 'requires_action', amount: 1 };
    stripe.asked = [];
    later(6 * MINUTE);
    await look();
    expect(states()).toEqual(['FAILED']);
    expect(stripe.asked).toEqual([]);
    expect(stripe.invoice.status).toBe('open');
  });

  it('has its bill made void when that is still open and no change waits for it', async () => {
    await waitAtBank();
    stripe.pending = null;
    stripe.plan = { ...YEAR };
    later(6 * MINUTE);
    await look();
    expect(stripe.asked).toContain(VOID);
    expect(stripe.invoice.status).toBe('void');
    expect(states()).toEqual(['FAILED']);
  });
});

describe('a change that stays unclear', () => {
  beforeEach(async () => {
    stripe.cards.pm_plan = 'takes its time';
    await change(toPro);
    stripe.pendingUntil = Infinity;
  });

  it('is closed after a day, and we are told once', async () => {
    later(DAY - 60 * MINUTE);
    await look();
    expect(states()).toEqual(['ASKING']);
    later(60 * MINUTE);
    await look();
    await look();
    expect(states()).toEqual(['FAILED']);
    expect(count(ELSEWHERE)).toBe(1);
  });

  it('is not closed while Stripe cannot be read, and we are told once', async () => {
    stripe.loseRequest = (request) => request === 'GET /subscriptions/sub_1';
    later(3 * DAY);
    await look();
    await look();
    expect(states()).toEqual(['ASKING']);
    expect(count('An open plan change could not be followed')).toBe(1);
    stripe.loseRequest = () => false;
    await look();
    expect(states()).toEqual(['FAILED']);
  });
});

describe('a card that cannot come back', () => {
  const OWN = { otherCardFirst: true };
  const TYPED = { ...OWN, paymentMethodId: 'pm_typed' };
  /** Stripe does not take these for the plan, or off its payer. */
  const refuseAll = (...requests: string[]) => {
    stripe.refuseRequest = (request) => (requests.includes(request) ? { status: 400 } : undefined);
  };
  beforeEach(async () => {
    stripe.cards.pm_plan = 'refused';
    await change(toPro);
    stripe.defaultCard = 'pm_admin';
  });

  it('leaves the plan to the default of its payer after a day', async () => {
    refuseAll('CARD pm_plan');
    expect(await change(toPro, OWN)).toMatchObject({ status: 'changed', cardNotBack: true });
    stripe.savedBy.pm_new = 'cus_1';
    stripe.defaultCard = 'pm_new';
    await look();
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect(stripe.planCard).toBe('pm_admin');
    later(DAY);
    await look();
    await look();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.planCard).toBe('pm_new');
    expect(count(CARD_BACK)).toBe(1);
  });

  it('leaves the plan to that default at once when a card typed for one payment is on it', async () => {
    refuseAll('CARD pm_plan');
    expect(await change(toPro, TYPED)).toMatchObject({ status: 'changed' });
    expect(stripe.planCard).toBe('pm_admin');
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
    expect(count(CARD_BACK)).toBe(1);
  });

  it('is told louder when the payer has no default either, and stays open', async () => {
    stripe.defaultCard = '';
    refuseAll('CARD pm_plan');
    await change(toPro, TYPED);
    later(3 * DAY);
    await look();
    await look();
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect(count(STRANGER)).toBe(1);
    expect(stripe.asked).not.toContain(DETACH);
    // Whoever hears of it gives the payer another card.
    stripe.defaultCard = 'pm_admin';
    await look();
    expect(stripe.planCard).toBe('pm_admin');
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
  });

  it('stays open for as long as a card typed for one payment is saved, and we are told once', async () => {
    refuseAll(DETACH);
    expect(await change(toPro, TYPED)).toMatchObject({ status: 'changed' });
    later(3 * DAY);
    await look();
    await look();
    expect(states()).toEqual(['FAILED', 'ASKING']);
    expect(stripe.planCard).toBe('pm_plan');
    expect(count(TYPED_STAYS)).toBe(1);
    expect(await change(toStarter)).toBe(PLAN_CHANGE_NOT_CLOSED_MESSAGE);
    // The plan can still be ended meanwhile.
    expect(await run(api().cancelSubscription({ atPeriodEnd: true }))).toMatchObject({
      cancelAtPeriodEnd: true,
    });
    stripe.savedBy.pm_typed = null;
    await look();
    expect(states()).toEqual(['FAILED', 'SETTLED']);
  });
});

describe('whoever has to wait for an open change', () => {
  it.each([PAYMENT_HELD_MESSAGE, PLAN_CHANGE_NOT_CLOSED_MESSAGE])(
    'reads until when, and how to write to us: %s',
    (message) => {
      expect(message).toMatch(/up to a day/);
      expect(message).toContain('crm@leangency.com');
    }
  );
});
