/** The one answer that access asks for (#1697). */
import { describe, expect, it, vi } from 'vitest';
import { marksOf } from '../pause-dates';
import { isWorkspacePaused } from '../workspace-paused';
import { checkoutDb } from './checkout-db';

const from = new Date('2027-01-20T17:46:40Z');
const until = new Date('2027-02-20T17:46:40Z');
const paused = {
  ...{ id: 'sub_1', customerId: 'cus_1', status: 'active', pauseCollection: {} },
  currentPeriodEnd: until,
  metadata: { tenantId: 't1', ...marksOf('row_1', { from, until }) } as Record<string, string>,
};
const nobody = { paused: false, from: null, until: null };

function ask(plans: object[], now: Date, tenantId = 't1') {
  const db = checkoutDb();
  db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_1' }] as never);
  const listSubscriptions = vi.fn(async () => ({
    ...{ isFailure: false, value: plans as (typeof paused)[] },
    error: { message: '' },
  }));
  return isWorkspacePaused(db as never, { listSubscriptions }, tenantId, now);
}

describe('whether a workspace is paused now', () => {
  it('is so from the first moment of the pause to the last', async () => {
    const before = (date: Date) => new Date(date.getTime() - 1);
    expect(await ask([paused], before(from))).toEqual({ paused: false, from, until });
    expect(await ask([paused], from)).toEqual({ paused: true, from, until });
    const lastDay = { ...paused, pauseCollection: undefined };
    expect(await ask([lastDay], before(until))).toEqual({ paused: true, from, until });
    expect(await ask([lastDay], until)).toEqual(nobody);
  });

  it('is so for a trial that ended without a card', async () => {
    const trial = { ...paused, status: 'paused', metadata: { tenantId: 't1' } };
    expect(await ask([trial], from)).toEqual({ paused: true, from: null, until: null });
  });

  it('is not so without a plan, or for the plan of another workspace', async () => {
    expect(await ask([], from)).toEqual(nobody);
    expect(await ask([paused], from, 't2')).toEqual(nobody);
  });

  it('never says "not paused" when Stripe cannot be read', async () => {
    const db = checkoutDb();
    db.stripeSubscription.findMany.mockResolvedValue([{ stripeCustomerId: 'cus_1' }] as never);
    const error = { message: 'Stripe did not answer' };
    const listSubscriptions = async () => ({ isFailure: true, value: [], error });
    await expect(isWorkspacePaused(db as never, { listSubscriptions }, 't1', from)).rejects.toThrow(
      'Stripe did not answer'
    );
  });
});
