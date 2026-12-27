/**
 * A write that changes a plan, a card or a bill of a plan needs the lock of the customer (#1697). One
 * without it is a fault of ours: it is found here, and never stops a customer. What the lock itself
 * does is proven on a real database, in tests/integration/billing-customer-lock.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureException } from '../../../tracing/sentry';
import { knowinglyWithoutLock, lockGuard, underCustomerLock } from '../customer-lock';
import { checkoutDb } from './checkout-db';

vi.mock('../../../tracing/sentry', () => ({ captureException: vi.fn() }));

const ask = (method: string, endpoint: string, isWrite = method !== 'GET') =>
  lockGuard.mayAsk({ id: 'key', isWrite, method, endpoint });
const alarms = () =>
  vi.mocked(captureException).mock.calls.map(([error]) => (error as Error).message);

const NEEDS_IT = [
  ['POST', '/subscriptions'],
  ['POST', '/subscriptions/sub_1'],
  ['DELETE', '/subscriptions/sub_1'],
  ['POST', '/subscription_schedules'],
  ['POST', '/subscription_schedules/sched_1/release'],
  ['POST', '/payment_methods/pm_1/attach'],
  ['POST', '/payment_methods/pm_1/detach'],
  ['POST', '/customers/cus_1'],
  ['POST', '/invoices/in_1'],
  ['POST', '/invoices/in_1/void'],
  ['POST', '/invoices/in_1/pay'],
  ['POST', '/credit_notes'],
] as const;

describe('a request to Stripe outside the lock', () => {
  beforeEach(() => {
    vi.mocked(captureException).mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(NEEDS_IT)('is an error while we build it: %s %s', async (method, endpoint) => {
    await expect(ask(method, endpoint)).rejects.toThrow('without the lock');
  });

  it.each([
    ['GET', '/subscriptions/sub_1'],
    ['POST', '/customers'],
    ['POST', '/invoiceitems'],
    ['POST', '/invoices'],
    ['POST', '/invoices/in_1/finalize'],
    ['POST', '/payment_intents'],
    ['POST', '/refunds'],
    ['POST', '/checkout/sessions'],
    ['POST', '/billing_portal/sessions'],
  ])('is as before when it changes no plan and no card: %s %s', async (method, endpoint) => {
    expect(await ask(method, endpoint)).toBe(true);
    expect(alarms()).toEqual([]);
  });

  it('is as before for a preview, which only reads', async () => {
    expect(await ask('POST', '/invoices/create_preview', false)).toBe(true);
  });

  it('is still sent in production, with one alarm for each kind', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect(await ask('POST', '/invoices/in_1/pay')).toBe(true);
    expect(await ask('POST', '/invoices/in_2/pay')).toBe(true);
    expect(await ask('DELETE', '/subscriptions/sub_1')).toBe(true);
    expect(alarms()).toEqual(Array(2).fill('A plan or a card was changed without the lock'));
  });

  it('is fine under the lock, and where we know that it needs none', async () => {
    const db = checkoutDb();
    expect(
      await underCustomerLock(db as never, 'cus_1', () => ask('POST', '/customers/cus_1'))
    ).toBe(true);
    expect(await knowinglyWithoutLock(() => ask('POST', '/customers/cus_1'))).toBe(true);
    expect(alarms()).toEqual([]);
  });
});
