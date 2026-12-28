/**
 * A month that was charged although the plan was paused is given back (#1697): the customer hears of
 * it once. The set-up is that of the other tests of a pause: Stripe is replaced at the network, and so is the sender of emails.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeAdapter } from '@intelliflow/adapters';
import { sendBillingEmail } from '../billing-email';
import { releaseByHand } from '../plan-change-release';
import { HOUR, on, pauseSetup, pauseTeardown } from './pause-setup';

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

  it('is not closed before the bill says that a person settles it', async () => {
    const bill = 'POST /invoices/in_3';
    const disputed = { status: 400, code: 'charge_disputed' };
    let noted = false;
    t.stripe.refuseRequest = (request) => {
      if (request === bill && !noted) return { status: 500 };
      return request === NOTE ? disputed : undefined;
    };
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
    expect(t.alarms()).toEqual([BY_HAND, NOT_BACK]);
    noted = true;
    vi.setSystemTime(Date.now() + HOUR);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    expect(t.stripe.givenBack).toEqual([]);
  });

  it('is tried again when our Stripe balance was only too low', async () => {
    const low = { status: 400, code: 'balance_insufficient' };
    t.stripe.refuseRequest = (request) => (request === NOTE ? low : undefined);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
    expect(t.alarms()).toEqual([NOT_BACK]);
  });
});

describe('Stripe fails on giving it back', () => {
  const release = () => {
    const stripe = new StripeAdapter({
      ...{ secretKey: 'x'.repeat(16), apiVersion: '2024-12-18.acacia' },
    });
    const attemptId = t.db.attempts.at(-1)!.id;
    const names = { tenantId: 't1', attemptId };
    return t.run(releaseByHand(t.db as never, stripe as never, names, async () => undefined));
  };
  beforeEach(async () => {
    t.stripe.refuseRequest = (request) => (request === NOTE ? { status: 500 } : undefined);
    await t.look();
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
  });

  it('repeats that for the key, so the look alone does not help on the same day', async () => {
    t.stripe.refuseRequest = () => undefined;
    vi.setSystemTime(Date.now() + HOUR);
    await t.look();
    expect(t.stripe.givenBack).toEqual([]);
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
  });

  it('is asked anew when the operator releases it', async () => {
    t.stripe.refuseRequest = () => undefined;
    expect(await release()).toMatchObject({ released: true });
    expect(t.stripe.givenBack).toEqual(['in_3 card 7900 credit 0']);
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    expect(mails()).toHaveLength(1);
  });

  it('is over with the release also when Stripe fails again: a person settles that bill', async () => {
    expect(await release()).toMatchObject({ released: true });
    expect(t.stripe.givenBack).toEqual([]);
    expect(t.states()).toEqual(['SETTLED', 'FAILED']);
    expect(t.alarms()).toEqual([NOT_BACK, BY_HAND]);
  });

  it('stays open when nobody reached Stripe', async () => {
    t.stripe.refuseRequest = () => undefined;
    t.stripe.loseRequest = (request) => request === NOTE;
    expect(await release()).toEqual(expect.any(String));
    expect(t.states()).toEqual(['SETTLED', 'ASKING']);
  });
});
