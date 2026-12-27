import { AsyncResource } from 'node:async_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureException } from '../../../tracing/sentry';
import { CustomerBusyError, type CustomerLock, underCustomerLock } from '../customer-lock';
import { lookAgainSoon } from '../look-again';
import {
  lookAtOpenChanges,
  lookAtPurchases,
  openChangesIntervalFromEnv,
  startOpenChangesLook,
} from '../open-changes-look';
import { requestOf } from '../plan-change-request';
import { checkoutDb } from './checkout-db';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

const HOUR = 60 * 60_000;
const change = { subscriptionId: 'sub_1', itemId: 'si_1', priceId: 'p', quantity: 1 };
const request = requestOf({ ...change, prorationDate: 0 });
const alarms = () =>
  vi.mocked(captureException).mock.calls.map(([error]) => (error as Error).message);

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(captureException).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the look at open plan changes (#1697)', () => {
  const row = (tenantId: string, more: object = {}) => ({
    ...{ id: `att_${tenantId}`, tenantId, state: 'ASKING', request },
    workedOnUntil: new Date(Date.now() - 1),
    ...more,
  });

  it('follows open changes only, and asks nothing when there is none', async () => {
    const db = checkoutDb();
    const follow = vi.fn(async () => undefined);
    await lookAtOpenChanges(db as never, follow);
    expect(follow).not.toHaveBeenCalled();
    db.attempts.push(
      row('open'),
      row('checkout', { request: 'customer=cus_1' }),
      row('done', { state: 'SETTLED' }),
      row('busy', { workedOnUntil: new Date(Date.now() + HOUR) })
    );
    await lookAtOpenChanges(db as never, follow);
    expect(follow.mock.calls).toEqual([['open']]);
  });

  it('gets to every open change, however many there are', async () => {
    const db = checkoutDb();
    const all = Array.from({ length: 120 }, (_, n) => row(`t${n}`));
    db.attempts.push(...all);
    const follow = vi.fn(async () => undefined);
    await lookAtOpenChanges(db as never, follow);
    expect(follow).toHaveBeenCalledTimes(120);
    // The first fifty are not followed again and again while the others wait.
    expect(db.billingCheckoutAttempt.findMany).toHaveBeenCalledTimes(1);
  });

  it('goes on with the next one when one fails, and raises the alarm', async () => {
    const db = checkoutDb();
    db.attempts.push(row('a'), row('b'));
    const follow = vi.fn(async (_tenantId: string): Promise<void> => undefined);
    follow.mockRejectedValueOnce(new Error('Stripe did not answer'));
    await lookAtOpenChanges(db as never, follow);
    expect(follow.mock.calls).toEqual([['a'], ['b']]);
    expect(alarms()).toEqual(['An open plan change could not be followed']);
  });
});

describe('the look at purchases (#1697)', () => {
  const bought = (id: string, more: object = {}) => ({
    ...{ id: `att_${id}`, tenantId: id, state: 'SETTLED', request: 'customer=cus_1' },
    ...{ stripeSubscriptionId: `sub_${id}`, cardSettledAt: null, workedOnUntil: new Date(0) },
    ...more,
  });

  it('settles the card of those that have none settled, and of no plan change', async () => {
    const db = checkoutDb();
    db.attempts.push(
      bought('new'),
      bought('done', { cardSettledAt: new Date() }),
      bought('change', { request }),
      bought('open', { state: 'ASKING', stripeSubscriptionId: null }),
      bought('failed', { state: 'FAILED' })
    );
    const settleCard = vi.fn(async (_id: string) => true);
    await lookAtPurchases(db as never, settleCard);
    expect(settleCard.mock.calls).toEqual([['sub_new']]);
  });

  it('goes on after one that fails, which raises the alarm, unless somebody else is at work', async () => {
    const db = checkoutDb();
    db.attempts.push(bought('a'), bought('b'), bought('c'));
    const settleCard = vi.fn(async (_id: string) => true);
    settleCard.mockRejectedValueOnce(new Error('Stripe did not answer'));
    settleCard.mockRejectedValueOnce(new CustomerBusyError());
    await lookAtPurchases(db as never, settleCard);
    expect(settleCard.mock.calls).toEqual([['sub_a'], ['sub_b'], ['sub_c']]);
    expect(alarms()).toEqual(['Which card pays for a plan could not be settled']);
  });

  it('tells us once of the one that fails at every look, until it could be settled', async () => {
    const db = checkoutDb();
    db.attempts.push(bought('again'));
    const settleCard = vi.fn(async (_id: string) => true);
    const look = () => lookAtPurchases(db as never, settleCard);
    settleCard.mockRejectedValue(new Error('Stripe did not answer'));
    await look();
    await look();
    expect(alarms()).toHaveLength(1);
    settleCard.mockResolvedValueOnce(true);
    await look();
    await look();
    expect(alarms()).toHaveLength(2);
  });
});

describe('when it looks', () => {
  it('needs the Stripe key, and has nothing to do with the background jobs', () => {
    const env = (more: object) => ({ NODE_ENV: 'production', ...more }) as NodeJS.ProcessEnv;
    const withKey = { STRIPE_SECRET_KEY: 'set' };
    expect(openChangesIntervalFromEnv(env({}))).toBe(0);
    expect(openChangesIntervalFromEnv(env(withKey))).toBe(HOUR);
    expect(openChangesIntervalFromEnv(env({ ...withKey, API_BACKGROUND_JOBS: 'off' }))).toBe(HOUR);
    expect(openChangesIntervalFromEnv(env({ ...withKey, VERCEL: '1' }))).toBe(0);
    expect(openChangesIntervalFromEnv(env({ ...withKey, NODE_ENV: 'test' }))).toBe(0);
  });

  it('is a minute after the start, then an hour after each look has ended', async () => {
    let end = (): void => undefined;
    const run = vi.fn(() => new Promise<void>((resolve) => (end = resolve)));
    const stop = startOpenChangesLook({ intervalMs: HOUR, run });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run).toHaveBeenCalledTimes(1);
    // It takes long: no second one starts beside it.
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(run).toHaveBeenCalledTimes(1);
    end();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
    end();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('raises the alarm when a look fails, and looks again', async () => {
    const run = vi.fn(async (): Promise<void> => undefined);
    run.mockRejectedValueOnce(new Error('no database'));
    const stop = startOpenChangesLook({ intervalMs: HOUR, run });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(alarms()).toEqual(['The look at open plan changes failed']);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  const MINUTE = 60_000;
  /** Started, and past its first look. */
  const started = async (run: () => Promise<void>) => {
    const stop = startOpenChangesLook({ intervalMs: HOUR, run });
    await vi.advanceTimersByTimeAsync(MINUTE);
    vi.mocked(run).mockClear();
    return stop;
  };

  it('is after one and after six minutes when something was left open, however much it was', async () => {
    const run = vi.fn(async (): Promise<void> => undefined);
    const stop = await started(run);
    for (let i = 0; i < 20; i++) lookAgainSoon();
    await vi.advanceTimersByTimeAsync(MINUTE - 1);
    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4 * MINUTE - 1);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(40 * MINUTE);
    expect(run).toHaveBeenCalledTimes(2);
    stop();
  });

  it('takes its own locks, also when it was asked for by work that has one', async () => {
    // A real timer runs in the setting it was started in. The replaced one does not.
    const start = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((then: () => void, ms?: number) =>
      start(AsyncResource.bind(then), ms)) as typeof setTimeout);
    const db = checkoutDb() as never;
    const locks: [string, CustomerLock][] = [];
    const take = (id: string) =>
      underCustomerLock(db, id, async (lock) => void locks.push([id, lock]));
    const run = vi.fn(async () => {
      if (locks.length !== 1) return;
      await take('cus_2');
      await take('cus_1');
    });
    const stop = await started(run);
    await underCustomerLock(db, 'cus_1', async (lock) => {
      locks.push(['cus_1', lock]);
      lookAgainSoon();
    });
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(alarms()).toEqual([]);
    expect(locks.map(([id]) => id)).toEqual(['cus_1', 'cus_2', 'cus_1']);
    expect(locks[2]![1]).not.toBe(locks[0]![1]);
    stop();
  });

  it('does not look again and again at what a look itself leaves open', async () => {
    const run = vi.fn(async () => lookAgainSoon());
    const stop = await started(run);
    await vi.advanceTimersByTimeAsync(50 * MINUTE);
    expect(run).not.toHaveBeenCalled();
    stop();
  });

  it('loses only time when the server starts again: what was left open is found', async () => {
    const db = checkoutDb();
    const follow = vi.fn(async (_tenantId: string): Promise<void> => undefined);
    const run = () => lookAtOpenChanges(db as never, follow);
    const stop = startOpenChangesLook({ intervalMs: HOUR, run });
    await vi.advanceTimersByTimeAsync(MINUTE);
    const workedOnUntil = new Date(Date.now() - 1);
    db.attempts.push({ id: 'att', tenantId: 'left', state: 'ASKING', request, workedOnUntil });
    lookAgainSoon();
    stop();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(follow).not.toHaveBeenCalled();
    const stopNext = startOpenChangesLook({ intervalMs: HOUR, run });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(follow.mock.calls).toEqual([['left']]);
    stopNext();
  });

  it('is never when it is off', async () => {
    const run = vi.fn(async () => undefined);
    startOpenChangesLook({ intervalMs: 0, run })();
    lookAgainSoon();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(run).not.toHaveBeenCalled();
  });
});
