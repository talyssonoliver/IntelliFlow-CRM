/** The time limits of a checkout. The locks are proven in tests/integration. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startOnce } from '../one-subscription';
import { checkoutDb } from './checkout-db';

const stripe = {
  createCustomer: vi.fn(),
  listSubscriptions: async () => ({ isFailure: false as const, value: [] }),
  voidInvoice: vi.fn(),
};
const purchase = { tenantId: 't1', customerId: 'cus_1' };
const run = (db: unknown, start: (stillInTime: () => void) => Promise<string>) =>
  startOnce(db as never, stripe, purchase, start);

describe('startOnce', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('starts nothing once the lock could end before Stripe answers', async () => {
    const charged = vi.fn();
    const late = run(checkoutDb(), async (stillInTime) => {
      vi.setSystemTime(Date.now() + 46_000);
      stillInTime();
      charged();
      return 'sub_1';
    });
    await expect(late).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(charged).not.toHaveBeenCalled();
  });

  it('reports the payment when only the end of the transaction is lost', async () => {
    const db = checkoutDb();
    const lost = {
      $transaction: async (work: (tx: unknown) => unknown) => {
        await work(db);
        throw new Error('connection lost');
      },
    };
    await expect(run(lost, async () => 'sub_1')).resolves.toBe('sub_1');
  });

  it('runs two at once, lets the next wait its turn, and gives up in time', async () => {
    let finish = () => {};
    const slow = () => new Promise<string>((resolve) => (finish = () => resolve('sub')));
    const first = run(checkoutDb(), slow);
    const second = run(checkoutDb(), () => new Promise<string>(() => {}));
    void second;
    await vi.advanceTimersByTimeAsync(0);
    const third = run(checkoutDb(), async () => 'third');
    const fourth = run(checkoutDb(), async () => 'fourth');
    const gaveUp = expect(fourth).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    const thirdGaveUp = expect(third).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    await vi.advanceTimersByTimeAsync(15_000);
    await gaveUp;
    await thirdGaveUp;
    const fifth = run(checkoutDb(), async () => 'fifth');
    finish();
    await first;
    await expect(fifth).resolves.toBe('fifth');
  });
});
