import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  _resetPendingSpend,
  assertWithinMonthlyBudget,
  billedSpendUsd,
  monthlyBudgetKey,
  recordMonthlySpend,
} from '../../lib/monthly-budget';
import { openEvalBudget, redisOptionsFromEnv, type EvalRedis } from '../enquiry-triage.budget';

function fakeRedis(total: string | null): EvalRedis & { get: ReturnType<typeof vi.fn> } {
  return {
    get: vi.fn(async () => total),
    incrby: vi.fn(async () => 0),
    expire: vi.fn(async () => 1),
    quit: vi.fn(async () => 'OK'),
  } as never;
}

afterEach(() => _resetPendingSpend());

describe('openEvalBudget', () => {
  it('registers the store before taking the baseline, from the shared month total', async () => {
    const client = fakeRedis('2500000');
    const budget = await openEvalBudget(client);
    expect(client.get).toHaveBeenCalledWith(monthlyBudgetKey());
    expect(budget.baselineUsd).toBe(2.5);
    // The guard now reads this store (it would refuse a paid call without one).
    const before = client.get.mock.calls.length;
    await assertWithinMonthlyBudget('claude-sonnet-4-5', 'anthropic');
    expect(client.get.mock.calls.length).toBeGreaterThan(before);
  });

  it('reports what this process billed since the baseline, not the shared total', async () => {
    const client = fakeRedis('1000000');
    const budget = await openEvalBudget(client);
    await recordMonthlySpend('claude-haiku-5-5', 0, 1_000_000);
    // other workers move the shared total a lot more
    client.get.mockResolvedValue('900000000');
    const billed = billedSpendUsd();
    expect(billed).toBeGreaterThan(0);
    expect(await budget.spentUsd()).toBeCloseTo(billed, 9);
  });

  it('measures from the counter at open, so earlier spend in the process is not counted', async () => {
    const client = fakeRedis('0');
    await recordMonthlySpend('claude-haiku-5-5', 0, 1_000_000);
    const budget = await openEvalBudget(client);
    expect(await budget.spentUsd()).toBe(0);
  });

  it('still measures the cost when the shared total cannot be read', async () => {
    const broken = fakeRedis(null);
    broken.get.mockRejectedValue(new Error('down'));
    const budget = await openEvalBudget(broken);
    expect(budget.baselineUsd).toBeNull();
    expect(await budget.spentUsd()).toBe(0);
  });

  it('closes the connection', async () => {
    const client = fakeRedis('0');
    await (await openEvalBudget(client)).close();
    expect(client.quit).toHaveBeenCalledTimes(1);
  });
});

describe('redisOptionsFromEnv', () => {
  it('follows the worker variables', () => {
    expect(
      redisOptionsFromEnv({
        REDIS_HOST: 'h.example.invalid',
        REDIS_PORT: '6380',
        REDIS_DB: '2',
        REDIS_TLS: 'true',
      })
    ).toEqual({ host: 'h.example.invalid', port: 6380, db: 2, tls: {} });
    expect(redisOptionsFromEnv({})).toEqual({ host: 'localhost', port: 6379 });
  });
});
