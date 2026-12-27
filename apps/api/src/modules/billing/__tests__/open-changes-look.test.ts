import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureException } from '../../../tracing/sentry';
import {
  lookAtOpenChanges,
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

  it('is never when it is off', async () => {
    const run = vi.fn(async () => undefined);
    startOpenChangesLook({ intervalMs: 0, run })();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(run).not.toHaveBeenCalled();
  });
});
