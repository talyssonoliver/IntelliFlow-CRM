/**
 * A plan change takes no more than the customer confirmed (#1697). What counts is the bill before
 * credit: which bill of a payer uses their credit first changes nothing of what they pay in all. The
 * set-up says what is real and what is replaced.
 */
import { describe, expect, it, vi } from 'vitest';
import { captureException } from '../../../tracing/sentry';
import {
  CHARGE,
  TODAY,
  alarms,
  api,
  change,
  finish,
  look,
  states,
  stripe,
  toPro,
  usePlanPayments,
} from './plan-payment-setup';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

usePlanPayments();

const HIGHER = 'A bill was higher than the customer confirmed';
/** What happens elsewhere right before Stripe makes the bill. */
const atTheCharge = (happens: () => void) => {
  stripe.before = (request) => {
    if (request === CHARGE) happens();
  };
};
/** Half of it is charged for the rest of the period. */
const dearer = () => void (stripe.prices.price_pro!.amount += 1_000);

describe('the bill of a plan change', () => {
  it('that is higher than confirmed is told once, with both amounts, and nothing is given back', async () => {
    atTheCharge(dearer);
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    await look();
    expect(alarms()).toEqual([HIGHER]);
    const said = vi.mocked(captureException).mock.calls[0]!;
    const all = JSON.stringify(said.slice(1));
    for (const part of ['t1', 'in_1', `${TODAY}`, `${TODAY + 500}`]) expect(all).toContain(part);
    expect(stripe.givenBack).toEqual([]);
    expect(states()).toEqual(['SETTLED']);
  });

  it('is compared when the bank approved it later too', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    atTheCharge(dearer);
    expect(await change(toPro)).toMatchObject({ status: 'needs_approval' });
    expect(alarms()).toEqual([]);
    stripe.approve();
    expect(await finish()).toMatchObject({ status: 'changed' });
    expect(alarms()).toEqual([HIGHER]);
  });

  it('is as confirmed when another plan of the payer used their credit first', async () => {
    stripe.credit = 1_000;
    atTheCharge(() => void (stripe.credit = 0));
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toEqual([`pm_plan in_1 ${TODAY}`]);
    expect(alarms()).toEqual([]);
  });

  it.each([
    ['nothing without credit', 0, 0, TODAY],
    ['a part', 1_000, 1_000, TODAY - 1_000],
    ['all of it, and no more', 9_000, TODAY, 0],
  ])('says before what the credit pays: %s', async (_name, credit, fromCredit, amountToday) => {
    stripe.credit = credit;
    expect(await api().previewPlanChange(toPro)).toMatchObject({ fromCredit, amountToday });
  });

  it('that is below nothing takes no credit', async () => {
    stripe.credit = 1_000;
    stripe.offPlan = [{ percent: 100 }];
    expect(await api().previewPlanChange(toPro)).toMatchObject({ fromCredit: 0, amountToday: 0 });
  });
  it('may be lower than confirmed', async () => {
    atTheCharge(() => void (stripe.prices.price_pro!.amount -= 1_000));
    expect(await change(toPro)).toMatchObject({ status: 'changed' });
    expect(alarms()).toEqual([]);
  });
});
