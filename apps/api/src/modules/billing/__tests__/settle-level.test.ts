/**
 * The level of a workspace comes from every plan that is paid for it now, whoever pays (#1697).
 * Stripe is replaced at the network only, where a real list is read.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { captureException } from '../../../tracing/sentry';
import { workspacePlansInStripe } from '../billing.router';
import { settleLevel, type PlanNow } from '../settle-plan';
import { checkoutDb } from './checkout-db';

vi.mock('../../../tracing/sentry', async (original) => ({
  ...(await original<object>()),
  captureException: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(captureException).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
  vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
  vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const plan = (priceId: string, more: Partial<PlanNow> = {}): PlanNow => ({
  ...{ priceId, status: 'active', currentPeriodEnd: new Date(0) },
  metadata: { tenantId: 't1' },
  ...more,
});
const starter = plan('price_starter');
const pro = plan('price_pro');

describe('the level of a workspace', () => {
  let count = 0;
  const settle = async (written: 'STARTER' | 'PROFESSIONAL' | undefined, ...reads: PlanNow[][]) => {
    const syncModulesToPlan = vi.fn(async (_tenant: string, _tier: string) => []);
    // A person hears of each workspace once, so every case has its own.
    const tenantId = `t_${++count}`;
    const ofIt = (one: PlanNow) =>
      one.metadata?.tenantId === 't1' ? { ...one, metadata: { ...one.metadata, tenantId } } : one;
    const readAll = vi.fn(async () => (reads.length > 1 ? reads.shift()! : reads[0]!).map(ofIt));
    await settleLevel({ syncModulesToPlan }, tenantId, written, readAll);
    return syncModulesToPlan.mock.calls.map(([, tier]) => tier);
  };

  it.each([
    ['stays when it is the one just switched on', 'STARTER', [starter], []],
    [
      'is of the plan in use when an old one was switched on',
      'PROFESSIONAL',
      [starter],
      ['STARTER'],
    ],
    ['is of the plan in use when another one has ended', undefined, [starter], ['STARTER']],
    ['is not taken away when no plan is in use', undefined, [], []],
    [
      'comes from no plan that is unpaid, ended, of a portal or of another workspace',
      'STARTER',
      [
        starter,
        ...['past_due', 'unpaid', 'paused', 'canceled', 'incomplete'].map((status) =>
          plan('price_pro', { status })
        ),
        plan('price_pro', { metadata: { tenantId: 't1', tenantSlug: 'acme' } }),
        plan('price_pro', { metadata: { tenantId: 't2' } }),
      ],
      [],
    ],
    [
      'is also of a plan on trial',
      undefined,
      [plan('price_pro', { status: 'trialing' })],
      ['PROFESSIONAL'],
    ],
    ['is not of a plan whose price we do not know', 'STARTER', [starter, plan('price_x')], []],
  ] as const)('%s', async (_name, written, plans, switched) => {
    expect(await settle(written, [...plans])).toEqual(switched);
  });

  it('is the highest when several are paid, and a person hears of it once', async () => {
    expect(await settle('STARTER', [pro, starter])).toEqual(['PROFESSIONAL']);
    const told = vi.mocked(captureException).mock.calls.map(([error]) => (error as Error).message);
    expect(told).toEqual(['A workspace pays for more than one plan: check which one it wants']);
  });

  it('follows a change that lands while it is written', async () => {
    expect(await settle('PROFESSIONAL', [starter], [pro])).toEqual(['STARTER', 'PROFESSIONAL']);
  });

  it('stays when the plans cannot be read, and the caller hears of it', async () => {
    const syncModulesToPlan = vi.fn();
    const readAll = () => Promise.reject(new Error('Stripe did not answer'));
    const work = settleLevel({ syncModulesToPlan }, 't1', undefined, readAll);
    await expect(work).rejects.toThrow('Stripe did not answer');
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });
});

describe('the plans of a workspace', () => {
  /** What Stripe answers for each customer: their plans, or an error. */
  const read = (answers: Record<string, { status: number; body: object }>) => {
    const db = checkoutDb({
      findMany: vi.fn(async () =>
        Object.keys(answers).map((stripeCustomerId) => ({ stripeCustomerId }))
      ),
    });
    vi.stubGlobal('fetch', async (input: string) => {
      const { status, body } = answers[new URL(input).searchParams.get('customer')!]!;
      return new Response(JSON.stringify(body), { status });
    });
    return workspacePlansInStripe(db as never, 't1');
  };
  const listed = (id: string) => ({
    status: 200,
    body: { data: [{ id, customer: 'cus', status: 'active', metadata: { tenantId: 't1' } }] },
  });
  const failed = (status: number, error: object) => ({ status, body: { error } });

  it('are read from everyone who pays, and a customer Stripe no longer has pays for none', async () => {
    const gone = failed(404, { code: 'resource_missing', message: 'No such customer' });
    const plans = await read({ cus_gone: gone, cus_1: listed('sub_1'), cus_2: listed('sub_2') });
    expect(plans.map(({ id }) => id)).toEqual(['sub_1', 'sub_2']);
  });

  it.each([
    ['Stripe fails', failed(500, { message: 'no' })],
    ['there were too many requests', failed(429, { message: 'no' })],
    ['the key is refused', failed(401, { message: 'no' })],
  ])('are not known when %s for one of them', async (_name, answer) => {
    await expect(read({ cus_1: listed('sub_1'), cus_2: answer })).rejects.toThrow();
  });
});
