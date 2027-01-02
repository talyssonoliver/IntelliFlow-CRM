/**
 * The shared LLM circuit breaker: what counts as a provider failure, and when the count resets.
 * The bring-your-own-key rules are tested in lib/__tests__/byok.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const errorLog = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock('./logger', () => ({
  createLogger: () => ({
    info: () => undefined,
    error: (_fields: unknown, message: string) => {
      errorLog.lines.push(message);
    },
  }),
}));

import { CircuitBreaker, type OutcomeRules } from './circuit-breaker';

const THRESHOLD = 5;
const RESET_MS = 60_000;

const providerError = () => Promise.reject(new Error('provider returned 503'));
const rejectedAnswer = () => Promise.reject(new Error('answer rejected by our own check'));
const answered: OutcomeRules<never> = { ofError: () => 'answered' };
const ignored: OutcomeRules<never> = { ofError: () => 'ignored' };

describe('CircuitBreaker', () => {
  let breaker: CircuitBreaker;

  beforeEach(() => {
    errorLog.lines.length = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    breaker = new CircuitBreaker(THRESHOLD, RESET_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function fail(times: number): Promise<void> {
    for (let i = 0; i < times; i++) {
      await expect(breaker.execute(providerError)).rejects.toThrow('provider returned 503');
    }
  }

  it('opens after 5 provider errors in a row, and logs it at error level once', async () => {
    await fail(THRESHOLD - 1);
    expect(breaker.getState().state).toBe('CLOSED');
    await fail(1);
    expect(breaker.getState().state).toBe('OPEN');
    expect(errorLog.lines).toEqual(['Circuit breaker opened due to too many failures']);

    const next = vi.fn(async () => 'x');
    await expect(breaker.execute(next)).rejects.toThrow(/OPEN/);
    expect(next).not.toHaveBeenCalled();
  });

  it('stays closed after 4 failures, a success and 1 failure', async () => {
    await fail(4);
    await expect(breaker.execute(async () => 'ok')).resolves.toBe('ok');
    expect(breaker.getState().failureCount).toBe(0);
    await fail(1);
    expect(breaker.getState()).toMatchObject({ state: 'CLOSED', failureCount: 1 });
  });

  it('stays closed after 5 rejected answers, which are still rethrown and log no error', async () => {
    for (let i = 0; i < THRESHOLD; i++) {
      await expect(breaker.execute(rejectedAnswer, answered)).rejects.toThrow(
        'answer rejected by our own check'
      );
    }
    expect(breaker.getState()).toMatchObject({ state: 'CLOSED', failureCount: 0 });
    expect(errorLog.lines).toEqual([]);
  });

  it('a rejected answer shows the provider is up, so it resets the count', async () => {
    await fail(4);
    await expect(breaker.execute(rejectedAnswer, answered)).rejects.toThrow();
    await fail(1);
    expect(breaker.getState()).toMatchObject({ state: 'CLOSED', failureCount: 1 });
  });

  it('an ignored error or result neither counts nor resets the count', async () => {
    await fail(4);
    await expect(breaker.execute(rejectedAnswer, ignored)).rejects.toThrow();
    await breaker.execute(async () => 'heuristic', { ofResult: () => 'ignored' });
    expect(breaker.getState()).toMatchObject({ state: 'CLOSED', failureCount: 4 });
    await fail(1);
    expect(breaker.getState().state).toBe('OPEN');
  });

  it('half open: an ignored result leaves it as it was, a rejected answer closes it', async () => {
    await fail(THRESHOLD);
    vi.setSystemTime(Date.now() + RESET_MS + 1);
    await breaker.execute(async () => 'heuristic', { ofResult: () => 'ignored' });
    expect(breaker.getState().state).toBe('HALF_OPEN');
    await expect(breaker.execute(rejectedAnswer, answered)).rejects.toThrow();
    expect(breaker.getState().state).toBe('CLOSED');
  });

  it('a call that started before the breaker opened does not close it when it succeeds', async () => {
    let finish: (value: string) => void = () => undefined;
    const slow = breaker.execute(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        })
    );
    await fail(THRESHOLD);
    finish('late');
    await expect(slow).resolves.toBe('late');
    expect(breaker.getState()).toMatchObject({ state: 'OPEN', failureCount: THRESHOLD });
  });
});
