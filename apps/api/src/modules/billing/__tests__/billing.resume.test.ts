/**
 * Ending a pause while it runs (#1697): a full month is paid today, once, and nothing else is charged
 * whatever goes wrong on the way. The real router, lock and Stripe adapter run. The made-up Stripe
 * behaves as the real one did in test mode on 25 December 2026.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PLAN_CHANGED_MEANWHILE_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PLAN_MANAGERS_ONLY_MESSAGE,
} from '@intelliflow/validators';
import { IN_FLIGHT_MS } from '../one-subscription';
import { BEFORE_RENEWAL_MS } from '../before-renewal';
import { PAUSE_PLANNED_MESSAGE } from '../pause-refusals';
import { RESEND_FOR_MS } from '../plan-change';
import { RESUME_CLOSING_MESSAGE, RESUME_ENDING_MESSAGE } from '../plan-resume';
import { clearBillingCache, workspacePauseNow } from '../billing.router';
import {
  DAY,
  HOUR,
  MINUTE,
  on,
  pauseSetup,
  pauseTeardown,
  seconds,
  type Person,
} from './pause-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

const PAYS = ['UNPAUSE', 'NEW MONTH'];
const month = { expected: { amount: 7_900, currency: 'GBP' } };
const today = on('2027-02-05', '09:00:00');
const until = on('2027-03-20');
const colleague = { userId: 'u2' };

let t: ReturnType<typeof pauseSetup>;
/** A pause of two months, in its first one: the bill of 20 January is void, 20 February comes next. */
beforeEach(async () => {
  t = pauseSetup();
  await t.pause(2);
  await t.goTo(today);
  t.stripe.asked.length = 0;
});
afterEach(pauseTeardown);

const resume = (person?: Person) => t.run(t.api(person).resumePlan(month));
const isPaused = async () => {
  const db = t.db as never;
  return (await workspacePauseNow(db, 't1')).paused;
};
const later = (ms: number) => void vi.setSystemTime(Date.now() + ms);
/** Nothing was charged, and the pause is as it was: also the renewal it skips is not taken. */
async function expectPausedAsBefore() {
  expect(t.stripe.pausedUntil).toBe(seconds(on('2027-03-19')));
  expect(await isPaused()).toBe(true);
  await t.goTo(on('2027-02-20', '20:00:00'));
  expect(t.stripe.paid).toEqual([]);
  expect(t.stripe.skipped).toBe(2);
  await t.goTo(on('2027-03-20', '20:00:00'));
  expect(t.stripe.paid).toHaveLength(1);
}

describe('ending a pause while it runs', () => {
  it('says what it costs and when the next bill comes before anyone confirms', async () => {
    expect(await t.api().previewResume()).toEqual({
      reason: null,
      month: {
        amount: 7_900,
        fromCredit: 0,
        currency: 'GBP',
        nextBillAt: on('2027-03-05', '09:00:00'),
      },
    });
    expect(t.stripe.asked).toEqual([]);
  });

  it('takes the pause off, charges one month, and the plan is on once that is paid', async () => {
    expect(await resume()).toMatchObject({ status: 'changed', subscription: { pause: null } });
    expect(t.stripe.asked).toEqual(PAYS);
    expect(t.stripe.paid).toEqual(['pm_plan in_2 7900']);
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    expect(t.switchedTo).toEqual(['PROFESSIONAL']);
    expect(await isPaused()).toBe(false);
    const { id } = t.db.attempts.at(-1)!;
    expect(t.stripe.metadata).toMatchObject({ resumeId: id });
    // The billing day has moved, the old one is no bill any more, and the next month is billed.
    await t.goTo(on('2027-02-20', '20:00:00'));
    expect(t.stripe.paid).toHaveLength(1);
    await t.goTo(on('2027-03-05', '12:00:00'));
    expect(t.stripe.paid).toHaveLength(2);
    expect(t.alarms()).toEqual([]);
  });

  it('counts as the pause of these twelve months', async () => {
    await resume();
    const { reason } = await t.api().previewPause();
    expect(reason).toContain('already had a pause in the last 12 months');
  });

  it('is written down before anything goes to Stripe', async () => {
    const before: unknown[] = [];
    t.stripe.before = (request) => {
      if (PAYS.includes(request)) before.push([request, t.states().at(-1)]);
    };
    await resume();
    expect(before).toEqual(PAYS.map((request) => [request, 'ASKING']));
  });

  it('only for administrators', async () => {
    const member = { role: 'MANAGER' };
    expect(await resume(member)).toBe(PLAN_MANAGERS_ONLY_MESSAGE);
    expect(await t.run(t.api(member).previewResume())).toBe(PLAN_MANAGERS_ONLY_MESSAGE);
    expect(t.stripe.asked).toEqual([]);
  });
});

describe('it is refused, with the pause as it was', () => {
  it.each([
    [
      'while the bill of this month is a draft',
      () => t.goTo(on('2027-02-20', '18:00:00')),
      RESUME_CLOSING_MESSAGE,
    ],
    [
      'when a bill comes too soon for the payment to be over before it',
      () => t.goTo(new Date(on('2027-02-20').getTime() - BEFORE_RENEWAL_MS + 1)),
      'Your next month starts on 20 February 2027. You can resume after that day.',
    ],
    [
      'shortly before the pause ends',
      () => t.goTo(new Date(until.getTime() - BEFORE_RENEWAL_MS + 1)),
      'Your plan starts again on 20 March 2027 by itself.',
    ],
    [
      'when the plan is set to end',
      async () => void (t.stripe.cancelAtPeriodEnd = true),
      RESUME_ENDING_MESSAGE,
    ],
  ])('%s', async (_name, happens, message) => {
    await happens();
    expect(await t.api().previewResume()).toEqual({ reason: message, month: null });
    expect(await resume()).toBe(message);
    expect(t.stripe.asked).toEqual([]);
  });

  it('before it has begun, and for a pause made at Stripe by hand', async () => {
    vi.setSystemTime(on('2027-01-10'));
    expect(await resume()).toBe(PLAN_CHANGED_MEANWHILE_MESSAGE);
    expect(PAUSE_PLANNED_MESSAGE).toContain('Remove it first');
    vi.setSystemTime(today);
    t.stripe.metadata = { tenantId: 't1' };
    expect(await resume()).toContain('Contact us');
    expect(t.stripe.asked).toEqual([]);
  });

  it('for another amount than the page showed: the pause goes back on and nothing is charged', async () => {
    const other = { expected: { ...month.expected, amount: 2_900 } };
    expect(await t.run(t.api().resumePlan(other))).toEqual({
      ...{ status: 'price_changed', month: { ...month.expected, fromCredit: 0 } },
    });
    expect(t.stripe.asked).toEqual(['UNPAUSE', 'PAUSE']);
    await expectPausedAsBefore();
  });
});

describe('one attempt is one payment', () => {
  it('for two clicks at once', async () => {
    await Promise.all([resume(), resume(), resume(colleague)]);
    expect(t.stripe.paid).toHaveLength(1);
    expect(t.stripe.asked).toEqual(PAYS);
  });

  it.each([
    ['the same person after a reload', undefined],
    ['a second administrator', colleague],
  ])('for %s, when nobody knew the end of the first', async (_name, person) => {
    // The request never arrives, and then nothing can be read.
    let isDown = false;
    t.stripe.loseRequest = (request) => (isDown ||= request === 'NEW MONTH');
    expect(await resume()).toContain('could not confirm');
    expect(await isPausedAfter(() => (t.stripe.loseRequest = () => false))).toBe(true);
    later(MINUTE);
    expect(await resume(person)).toMatchObject({ status: 'changed' });
    expect(t.stripe.paid).toHaveLength(1);
    // One attempt, and one key: the row that was open is the one that is settled.
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    expect(t.stripe.metadata.resumeId).toBe(t.db.attempts[1]!.id);
  });
  async function isPausedAfter(happens: () => void) {
    happens();
    return isPaused();
  }

  it('is found when only the answer was lost, also by the look, and never sent again', async () => {
    let isDown = false;
    t.stripe.loseAnswerTo = (request) => (isDown ||= request === 'NEW MONTH');
    await resume();
    t.stripe.loseAnswerTo = () => false;
    const asked = [...t.stripe.asked];
    later(MINUTE);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    expect(t.stripe.asked).toEqual(asked);
    expect(t.stripe.paid).toHaveLength(1);
    expect(await isPaused()).toBe(false);
  });

  it('is not sent again once Stripe may have forgotten its key: the pause goes back on', async () => {
    let isDown = false;
    t.stripe.loseRequest = (request) => (isDown ||= request === 'NEW MONTH');
    await resume();
    t.stripe.loseRequest = () => false;
    t.stripe.asked.length = 0;
    later(RESEND_FOR_MS + MINUTE);
    await t.look();
    expect(t.stripe.asked).toEqual(['PAUSE']);
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    await expectPausedAsBefore();
  });

  it('does not keep anyone from ending the plan. Paid after that, we hear of it once', async () => {
    let isDown = false;
    t.stripe.loseAnswerTo = (request) => (isDown ||= request === 'NEW MONTH');
    t.stripe.cards.pm_plan = 'takes its time';
    await resume();
    t.stripe.loseAnswerTo = () => false;
    later(IN_FLIGHT_MS + MINUTE);
    const ended = await t.run(t.api(colleague).cancelSubscription({ atPeriodEnd: true }));
    expect(ended).toMatchObject({ cancelAtPeriodEnd: true, pause: { state: 'running' } });
    t.stripe.approve();
    await t.look();
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    const paidAfter = 'A plan change was paid after its plan was set to end';
    expect(t.alarms().filter((message) => message === paidAfter)).toHaveLength(1);
  });

  it('gets a new id only after the bill of the first is void', async () => {
    t.stripe.cards.pm_plan = 'refused';
    await resume();
    const first = t.db.attempts.at(-1)!.id;
    expect(t.stripe.invoice.status).toBe('void');
    t.stripe.cards.pm_plan = 'pays';
    expect(await resume()).toMatchObject({ status: 'changed' });
    expect(t.stripe.metadata.resumeId).not.toBe(first);
    expect(t.stripe.paid).toHaveLength(1);
  });
});

describe('the card', () => {
  it('is refused: the bill is void before the pause goes back on, with its old end', async () => {
    t.stripe.cards.pm_plan = 'refused';
    const refused = 'The payment was refused. Your plan is still paused and nothing was charged.';
    expect(await resume()).toBe(refused);
    expect(t.stripe.asked).toEqual([...PAYS, 'POST /invoices/in_2/void', 'PAUSE']);
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    t.stripe.cards.pm_plan = 'pays';
    await expectPausedAsBefore();
  });

  it('is refused, and the bill is paid just before it can be made void: then it is paid', async () => {
    t.stripe.cards.pm_plan = 'refused';
    t.stripe.before = (request) => {
      if (request.endsWith('/void')) t.stripe.approve();
    };
    expect(await resume()).toMatchObject({ status: 'changed', subscription: { pause: null } });
    expect(t.stripe.pausedUntil).toBeNull();
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
  });

  it('is refused and the pause cannot be put back: we hear of it and the next look does it', async () => {
    t.stripe.cards.pm_plan = 'refused';
    let isDown = true;
    t.stripe.loseRequest = (request) => isDown && request === 'PAUSE';
    expect(await resume()).toContain('We are still putting your pause back');
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
    expect(t.alarms()).toContain('A pause could not be put back: the next bill would be taken');
    isDown = false;
    t.stripe.cards.pm_plan = 'pays';
    later(HOUR);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    await expectPausedAsBefore();
  });
});

describe('the bank', () => {
  let changeId: string;
  beforeEach(async () => {
    t.stripe.cards.pm_plan = 'asks the bank';
    const waiting = await resume();
    expect(waiting).toMatchObject({ status: 'needs_approval' });
    changeId = (waiting as { changeId: string }).changeId;
  });

  it('is asked: the pause stays off, the workspace stays paused, and everybody can see why', async () => {
    expect(t.stripe.pausedUntil).toBeNull();
    expect(await isPaused()).toBe(true);
    await t.look();
    later(IN_FLIGHT_MS + MINUTE);
    await t.look();
    expect(t.stripe.asked).toEqual(PAYS);
    expect(await t.api().getWaitingPlanChange()).toMatchObject({ resumes: true, isMine: true });
    // The same person goes on with it. Another one hears of it, and may end it.
    expect(await resume()).toMatchObject({ status: 'needs_approval', changeId });
    expect(await resume(colleague)).toBe(PLAN_CHANGE_AT_BANK_MESSAGE);
    expect(t.stripe.asked).toEqual(PAYS);
  });

  it('is no business of a member who only looks at the plan', async () => {
    clearBillingCache();
    const shown = JSON.stringify(await t.api({ userId: 'u3', role: 'USER' }).getSubscription());
    expect(shown).toContain('running');
    for (const inner of ['approval', 'in_2', 'cus_1', 'pm_plan', changeId]) {
      expect(shown).not.toContain(inner);
    }
  });

  it('says yes, and the page or the webhook finishes it', async () => {
    t.stripe.approve();
    await t.webhook();
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    const done = await t.run(t.api().finishPlanChange({ changeId }));
    expect(done).toMatchObject({ status: 'changed', subscription: { pause: null } });
  });

  it('says yes while someone has put the pause on by hand: it goes off, or the next bill is lost', async () => {
    t.stripe.pausedUntil = seconds(on('2027-03-19'));
    t.stripe.approve();
    await t.look();
    expect(t.stripe.pausedUntil).toBeNull();
    await t.goTo(on('2027-03-05', '12:00:00'));
    expect(t.stripe.skipped).toBe(1);
  });

  it('is given up by any administrator: void, then the pause as before', async () => {
    const ended = await t.run(t.api(colleague).finishPlanChange({ changeId, gaveUp: true }));
    expect(ended).toMatchObject({
      status: 'cancelled',
      subscription: { pause: { state: 'running' } },
    });
    expect(t.stripe.asked).toEqual([...PAYS, 'POST /invoices/in_2/void', 'PAUSE']);
    t.stripe.cards.pm_plan = 'pays';
    await expectPausedAsBefore();
  });

  it('says no, or its window was closed: nothing is charged', async () => {
    t.stripe.leaveBank();
    const answer = await t.run(t.api().finishPlanChange({ changeId }));
    expect(answer).toBe(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
    t.stripe.cards.pm_plan = 'pays';
    await expectPausedAsBefore();
  });

  it('is asked again when the same card is tried once more', async () => {
    t.stripe.leaveBank();
    await t.run(t.api().finishPlanChange({ changeId }));
    expect(await resume()).toMatchObject({ status: 'needs_approval' });
    t.stripe.approve();
    await t.webhook();
    expect(t.stripe.paid).toEqual(['bank in_3 7900']);
    expect(await isPaused()).toBe(false);
  });

  it('is never answered: Stripe gives up after 23 hours and the look puts the pause back in time', async () => {
    t.stripe.cards.pm_plan = 'pays';
    later(23 * HOUR + MINUTE);
    await t.look();
    expect(t.stripe.asked.at(-1)).toBe('PAUSE');
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    await expectPausedAsBefore();
  });

  it('is never answered and nobody looks: the message about the renewal still cancels that bill', async () => {
    t.stripe.cards.pm_plan = 'pays';
    await t.goTo(on('2027-02-20', '18:00:00'));
    expect(t.stripe.invoice.status).toBe('draft');
    await t.webhook();
    expect(t.stripe.asked.at(-1)).toBe('PAUSE');
    expect(t.alarms()).toEqual([]);
    await expectPausedAsBefore();
  });

  it('is never answered and nobody came for hours: the month is charged, and we hear of it', async () => {
    t.stripe.cards.pm_plan = 'pays';
    await t.goTo(on('2027-02-20', '23:00:00'));
    expect(t.stripe.paid).toHaveLength(1);
    await t.look();
    expect(t.alarms()).toEqual([
      'A paused plan was charged on its old day, while its pause was being ended',
    ]);
    expect(t.stripe.pausedUntil).toBe(seconds(on('2027-03-19')));
  });
});

describe('the server stops on the way', () => {
  /** Nothing of ours is written or sent from this request on. */
  async function stopAt(request: string, when: 'before' | 'after') {
    let isStopped = false;
    const stop = (asked: string) => (isStopped ||= asked === request);
    if (when === 'before') t.stripe.loseRequest = stop;
    else {
      t.stripe.loseAnswerTo = stop;
      t.stripe.loseRequest = () => isStopped;
    }
    const { updateMany } = t.db.billingCheckoutAttempt;
    const works = updateMany.getMockImplementation()!;
    updateMany.mockImplementation(async (args) => {
      if (isStopped) throw new Error('The server is gone');
      return works(args);
    });
    await resume();
    t.stripe.loseRequest = () => false;
    t.stripe.loseAnswerTo = () => false;
    updateMany.mockImplementation(works);
    // Its claim runs out, and the server is back.
    later(2 * MINUTE);
  }

  it.each([
    ['before the pause is off', 'UNPAUSE', 'before'],
    ['after the pause is off, before any payment', 'UNPAUSE', 'after'],
  ] as const)('%s: the look puts everything back', async (_name, request, when) => {
    await stopAt(request, when);
    expect(await isPaused()).toBe(true);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    await expectPausedAsBefore();
  });

  it('after the payment was asked for and made: the look finds it', async () => {
    await stopAt('NEW MONTH', 'after');
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'SETTLED']);
    expect(t.stripe.paid).toHaveLength(1);
  });

  it('before the payment arrived, and nobody comes back: no charge on the old day', async () => {
    await stopAt('NEW MONTH', 'before');
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
    vi.setSystemTime(today.getTime() + DAY);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    await expectPausedAsBefore();
  });
});
