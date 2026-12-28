/**
 * One piece of work at a time for one Stripe customer (#1697) — real database, two connections.
 * Only a real database can show who is first, and that its clock decides and not ours.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PAYER_IS_BUSY_MESSAGE } from '../../packages/validators/src/billing';
import { createIsolatedTestPrismaClient } from './setup';
import {
  takeCustomer,
  underCustomerLock,
  type CustomerLock,
  type StripeRequest,
} from '../../apps/api/src/modules/billing/customer-lock';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const TAG = `cus_lock_${Date.now()}`;
const MINUTE = 60_000;
const read: StripeRequest = { id: 'read', isWrite: false };
const write: StripeRequest = { id: 'write', isWrite: true };

describeDb('the lock of a Stripe customer (real database)', () => {
  let one: any;
  let two: any;
  let customer = '';
  let count = 0;

  const row = () => one.billingCustomerLock.findUnique({ where: { stripeCustomerId: customer } });
  const takes = async (db: unknown) => (await takeCustomer(db as never, customer)) !== null;
  const held = async (db: unknown): Promise<CustomerLock> =>
    (await takeCustomer(db as never, customer))!;
  /** Lets time pass for the row alone: its times move back. */
  const pass = (ms: number) =>
    one.$executeRaw`UPDATE "billing_customer_locks" SET
      "heldUntil" = "heldUntil" - ${ms}::int * interval '1 millisecond',
      "askedAt" = "askedAt" - ${ms}::int * interval '1 millisecond'
      WHERE "stripeCustomerId" = ${customer}`;

  beforeAll(() => {
    one = createIsolatedTestPrismaClient();
    two = createIsolatedTestPrismaClient();
  });
  beforeEach(() => {
    customer = `${TAG}_${++count}`;
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    if (!one) return;
    await one.billingCustomerLock.deleteMany({ where: { stripeCustomerId: { startsWith: TAG } } });
    await Promise.all([one.$disconnect(), two.$disconnect()]);
  });

  it('is given to one of many who ask at the same moment', async () => {
    const asked = Array.from({ length: 20 }, (_, at) => takes(at % 2 ? one : two));
    const got = await Promise.all(asked);
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('keeps no one waiting who asks for another customer', async () => {
    await held(one);
    customer = `${TAG}_${++count}`;
    expect(await takes(two)).toBe(true);
  });

  it('is free for the next one at once when given back, and leaves no row', async () => {
    const lock = await held(one);
    expect(await takes(two)).toBe(false);
    await lock.mayAsk(write);
    lock.answered(write, 'done');
    await lock.release();
    expect(await row()).toBeNull();
    expect(await takes(two)).toBe(true);
  });

  it('goes to the next one when its holder is gone', async () => {
    await held(one);
    await pass(70_000);
    expect(await takes(two)).toBe(false);
    await pass(6_000);
    expect(await takes(two)).toBe(true);
  });

  it('is given to one of many when its holder is gone', async () => {
    await held(one);
    await pass(2 * MINUTE);
    const got = await Promise.all(Array.from({ length: 20 }, (_, at) => takes(at % 2 ? one : two)));
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it('is held through a step that lasts longer than one turn', async () => {
    const lock = await held(one);
    for (let call = 0; call < 6; call++) {
      await pass(MINUTE);
      expect(await lock.mayAsk(call % 2 ? { id: `write${call}`, isWrite: true } : read)).toBe(true);
      expect(await takes(two)).toBe(false);
    }
  });

  it('lets a holder that comes back too late ask nothing', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lock = await held(one);
    await pass(2 * MINUTE);
    expect(await lock.mayAsk(write)).toBe(false);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('lets a holder ask nothing and give nothing back that is another one’s by now', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const asks = await held(one);
    const first = customer;
    customer = `${TAG}_${++count}`;
    const givesBack = await held(one);
    await pass(2 * MINUTE);
    const nextOfSecond = await held(two);
    await givesBack.release();
    expect(await nextOfSecond.mayAsk(write)).toBe(true);
    customer = first;
    await pass(2 * MINUTE);
    const nextOfFirst = await held(two);
    expect(await asks.mayAsk(read)).toBe(false);
    expect(await asks.mayAsk(write)).toBe(false);
    await asks.release();
    expect(await nextOfFirst.mayAsk(write)).toBe(true);
    // Once for each of the two.
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('asks nothing when the database took so long that the turn may end during the request', async () => {
    let now = 0;
    const clock = () => now;
    const lock = (await takeCustomer(one, customer, { clock }))!;
    const slow = (ms: number) =>
      vi.spyOn(one, '$executeRaw').mockImplementationOnce(async () => {
        now += ms;
        return 1;
      });
    slow(51_000);
    expect(await lock.mayAsk(write)).toBe(false);
    slow(49_000);
    expect(await lock.mayAsk(write)).toBe(true);
  });

  it('asks nothing when the database does not answer, and may ask again when it does', async () => {
    const report = vi.spyOn(console, 'error').mockImplementation(() => {});
    const lock = await held(one);
    vi.spyOn(one, '$executeRaw').mockRejectedValueOnce(new Error('no database'));
    expect(await lock.mayAsk(write)).toBe(false);
    expect(report).toHaveBeenCalled();
    expect(await lock.mayAsk(write)).toBe(true);
  });

  it.each([
    ['its holder is gone', false],
    ['its holder has given it back', true],
  ])('is not taken for 5 minutes after a request without an answer, when %s', async (_c, back) => {
    const lock = await held(one);
    await lock.mayAsk(write);
    lock.answered(write, 'unknown');
    if (back) await lock.release();
    await pass(4 * MINUTE + 50_000);
    expect(await takes(two)).toBe(false);
    await pass(11_000);
    expect(await takes(two)).toBe(true);
    // The next one starts without the old question.
    expect((await row()).askedAt).toBeNull();
  });

  describe('with a request that has no answer', () => {
    const again = (workId: string) => takeCustomer(two, customer, { workId });
    beforeEach(async () => {
      const lock = (await takeCustomer(one, customer, { workId: 'row1' }))!;
      await lock.mayAsk(write);
      lock.answered(write, 'unknown');
      expect(await again('row1')).toBeNull();
      await lock.release();
    });

    it('is given to the same piece of work, and to no other', async () => {
      expect(await again('row2')).toBeNull();
      expect(await again('')).toBeNull();
      expect(await again('row1')).not.toBeNull();
    });

    it('still waits for that answer when the work has gone on', async () => {
      const next = (await again('row1'))!;
      await next.mayAsk(read);
      await next.release();
      expect(await again('row2')).toBeNull();
      await pass(6 * MINUTE);
      expect(await again('row2')).not.toBeNull();
      expect((await row()).askedAt).toBeNull();
    });
  });

  it('is not taken for 5 minutes when its holder is gone during a request', async () => {
    const lock = await held(one);
    await lock.mayAsk(write);
    await pass(4 * MINUTE + 50_000);
    expect(await takes(two)).toBe(false);
    await pass(11_000);
    expect(await takes(two)).toBe(true);
  });

  it('is free after a clear answer to the same request sent again', async () => {
    const lock = await held(one);
    for (const outcome of ['unknown', 'done'] as const) {
      expect(await lock.mayAsk(write)).toBe(true);
      lock.answered(write, outcome);
    }
    await lock.release();
    expect(await takes(two)).toBe(true);
  });

  it.each([
    ['another request is answered', { id: 'other', isWrite: true }, 'done'],
    ['the same request is refused the second time', write, 'refused'],
    ['something is read', read, 'done'],
  ] as const)('still waits for the first answer when %s', async (_c, next, outcome) => {
    const lock = await held(one);
    await lock.mayAsk(write);
    lock.answered(write, 'unknown');
    await lock.mayAsk(next);
    lock.answered(next, outcome);
    await lock.release();
    expect(await takes(two)).toBe(false);
  });

  it('is free after a request that Stripe refused, and after a read without an answer', async () => {
    const lock = await held(one);
    await lock.mayAsk(write);
    lock.answered(write, 'refused');
    await lock.mayAsk(read);
    lock.answered(read, 'unknown');
    await lock.release();
    expect(await takes(two)).toBe(true);
  });

  it('forgets an answered request with the next one, when its holder is gone after that', async () => {
    const lock = await held(one);
    await lock.mayAsk(write);
    lock.answered(write, 'done');
    await lock.mayAsk(read);
    await pass(76_000);
    expect(await takes(two)).toBe(true);
  });

  it.each([-10, 10])('goes by the clock of the database, with ours %i minutes off', async (off) => {
    const real = Date.now;
    vi.spyOn(Date, 'now').mockImplementation(() => real() + off * MINUTE);
    const lock = await held(one);
    expect(await lock.mayAsk(write)).toBe(true);
    lock.answered(write, 'done');
    vi.restoreAllMocks();
    expect(await takes(two)).toBe(false);
    await lock.mayAsk(read);
    await pass(76_000);
    vi.spyOn(Date, 'now').mockImplementation(() => real() - off * MINUTE);
    expect(await takes(two)).toBe(true);
  });

  it('asks nothing once it was given back', async () => {
    const lock = await held(one);
    await lock.release();
    expect(await lock.mayAsk(read)).toBe(false);
    expect(await row()).toBeNull();
  });

  describe('work under it', () => {
    it('waits a moment for the one before, then goes on', async () => {
      const first = await held(one);
      const givenBack = new Promise((resolve) => setTimeout(resolve, 700)).then(first.release);
      expect(await underCustomerLock(two, customer, async () => 'done')).toBe('done');
      await givenBack;
      expect(await row()).toBeNull();
    });

    it('is refused in a sentence when the one before stays, and nothing of it runs', async () => {
      await held(one);
      const work = vi.fn(async () => {});
      const started = performance.now();
      await expect(underCustomerLock(two, customer, work)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: PAYER_IS_BUSY_MESSAGE,
      });
      expect(performance.now() - started).toBeLessThan(6_000);
      expect(work).not.toHaveBeenCalled();
    });

    it('gives the lock back when it fails, and says what the work said', async () => {
      const work = async () => {
        throw new Error('the card was refused');
      };
      await expect(underCustomerLock(one, customer, work)).rejects.toThrow('the card was refused');
      expect(await takes(two)).toBe(true);
    });

    it('has its result although the lock cannot be given back', async () => {
      const report = vi.spyOn(console, 'error').mockImplementation(() => {});
      const work = async () => {
        vi.spyOn(one, '$executeRaw').mockRejectedValueOnce(new Error('no database'));
        return 'paid';
      };
      expect(await underCustomerLock(one, customer, work)).toBe('paid');
      expect(report).toHaveBeenCalled();
    });
  });
});
