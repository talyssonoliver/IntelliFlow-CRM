/**
 * A month that was charged although the plan was paused is given back (#1697): the customer hears of
 * it once. The set-up is that of the other tests of a pause: Stripe is replaced at the network, and so is the sender of emails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendBillingEmail } from '../billing-email';
import { on, pauseSetup, pauseTeardown } from './pause-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));
vi.mock('../billing-email', () => ({ sendBillingEmail: vi.fn() }));

const NOTE = 'POST /credit_notes';
const GIVEN_BACK = 'A paused plan was charged on its old day, and the money was given back';
const NOT_BACK = 'A paused plan was charged on its old day, and the money is not back yet';
const BY_HAND =
  'A paused plan was charged on its old day, and Stripe does not give the money back: settle it by hand';

let t: ReturnType<typeof pauseSetup>;
const mails = () => vi.mocked(sendBillingEmail).mock.calls.map(([mail]) => mail);
const month = { expected: { amount: 7_900, currency: 'GBP' } };
const resume = () => t.run(t.api().resumePlan(month));

/** The bank was asked and nobody answered, so the pause was off on the plan's old day. */
beforeEach(async () => {
  t = pauseSetup();
  vi.mocked(sendBillingEmail).mockReset().mockResolvedValue({ isFailure: false, messageId: 'm1' });
  await t.pause(2);
  await t.goTo(on('2027-02-05', '09:00:00'));
  t.stripe.cards.pm_plan = 'asks the bank';
  await resume();
  t.stripe.cards.pm_plan = 'pays';
  await t.goTo(on('2027-02-20', '23:00:00'));
});
afterEach(pauseTeardown);

describe('the customer', () => {
  it('hears once that the bill is given back, how much and where to', async () => {
    await t.look();
    await t.look();
    await t.webhook();
    expect(mails()).toHaveLength(1);
    const [{ to, textBody, htmlBody, subject }] = mails() as [
      Parameters<typeof sendBillingEmail>[0],
    ];
    expect(to).toBe('payer@example.invalid');
    expect(subject).toContain('£79.00');
    for (const body of [textBody, htmlBody]) {
      expect(body).toContain('£79.00');
      expect(body).toContain('A-in_3');
      expect(body).toMatch(/while your plan was paused/);
      expect(body).toMatch(/to your card/);
    }
  });

  it('hears of the part that goes to the credit', async () => {
    t.stripe.invoice.amount = 6_900;
    t.stripe.invoice.fromCredit = 1_000;
    await t.look();
    expect(mails()[0]!.textBody).toMatch(/£69\.00 .*to your card/);
    expect(mails()[0]!.textBody).toMatch(/£10\.00 .*next bills/);
  });

  it('hears of it also when the answer to that was lost at first', async () => {
    t.stripe.loseAnswerTo = (request) => request === NOTE;
    await t.look();
    expect(mails()).toEqual([]);
    t.stripe.loseAnswerTo = () => false;
    await t.look();
    await t.look();
    expect(mails()).toHaveLength(1);
    expect(t.stripe.givenBack).toHaveLength(1);
  });

  it('has the money and the plan also when the email fails, and we are told', async () => {
    vi.mocked(sendBillingEmail).mockResolvedValue({ isFailure: true, error: { message: 'no' } });
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    expect(t.alarms()).toEqual([
      GIVEN_BACK,
      'A customer could not be told that a bill was given back',
    ]);
  });
});

describe('a bill that Stripe never gives back', () => {
  it.each(['charge_disputed', 'refund_disputed_payment'])(
    'ends the work with one alarm, and the plan can be used: %s',
    async (code) => {
      t.stripe.refuseRequest = (request) => (request === NOTE ? { status: 400, code } : undefined);
      await t.look();
      expect(t.states()).toEqual(['SETTLED', 'FAILED']);
      expect(t.alarms()).toEqual([BY_HAND]);
      expect(mails()).toEqual([]);
      await t.look();
      expect(t.alarms()).toHaveLength(1);
      await t.goTo(on('2027-02-22', '09:00:00'));
      expect(await resume()).toMatchObject({ status: 'changed' });
    }
  );

  it('is tried again when our Stripe balance was only too low', async () => {
    const low = { status: 400, code: 'balance_insufficient' };
    t.stripe.refuseRequest = (request) => (request === NOTE ? low : undefined);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
    expect(t.alarms()).toEqual([NOT_BACK]);
  });
});
