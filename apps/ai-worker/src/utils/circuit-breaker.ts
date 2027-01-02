/**
 * CircuitBreaker — zero-dependency implementation.
 *
 * Extracted from retry.ts so it can be imported by llm-factory.ts without
 * triggering retry.ts's module-level aiConfig read (which fails in tests
 * that mock ai.config via vi.doMock).
 *
 * @module ai-worker/utils/circuit-breaker
 * @task H9 (2026-04-17 audit remediation)
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type pino from 'pino';
import { createLogger } from './logger';

// Lazy-initialized logger — avoids triggering pino.stdTimeFunctions at import
// time in test environments that use a minimal pino mock.
let _logger: pino.Logger | null = null;
function getLogger(): pino.Logger {
  if (!_logger) _logger = createLogger('circuit-breaker');
  return _logger;
}

/**
 * What a finished call says about the provider:
 * - `answered`: the provider replied, even if the caller then rejected the reply.
 * - `failed`: the provider did not give an answer.
 * - `ignored`: it says nothing about the provider (for example, it was never called).
 */
export type ProviderOutcome = 'answered' | 'failed' | 'ignored';

/** How to read a call's outcome. By default a result is `answered` and an error is `failed`. */
export interface OutcomeRules<T> {
  ofResult?: (result: T) => ProviderOutcome;
  ofError?: (error: unknown) => ProviderOutcome;
}

/**
 * Circuit breaker pattern for preventing cascading failures.
 * States: CLOSED (normal) → OPEN (failing) → HALF_OPEN (probing reset).
 * Only failures in a row open it: an answer from the provider resets the count.
 *
 * @param failureThreshold - failures before tripping (default 5)
 * @param resetTimeout     - ms before attempting HALF_OPEN reset (default 60 s)
 */
export class CircuitBreaker {
  /**
   * Failures that say nothing about the provider this breaker guards (for example a tenant's
   * own BYOK key being rejected, registered by lib/byok.ts): they are rethrown and never
   * counted, in every breaker, so no caller can forget the exemption. Breakers are shared by
   * every tenant, so counting one customer's failure would stop the others.
   */
  private static readonly ignoredFailures: Array<(error: unknown) => boolean> = [];

  /**
   * Per-call scope: a call that ended up answered by something other than the platform
   * provider this breaker guards (a tenant's own BYOK model, lib/byok.ts) marks itself with
   * `markCallNotPlatform(true)`, so its outcome is not counted either way: its success cannot
   * close a half-open breaker. The mark is cleared (`false`) if the call then falls back to the
   * platform, whose answer is the one that counts.
   */
  private static readonly callScope = new AsyncLocalStorage<{
    notPlatform: boolean;
    bypassedOpen: boolean;
  }>();

  /**
   * Asked when this breaker is OPEN, before it refuses a call: true means the call will run on
   * something other than the platform provider (a tenant's own BYOK key, registered by
   * lib/byok.ts), so the platform outage is no reason to refuse it. Such a call runs unaccounted
   * and must not fall back to the platform while the breaker is OPEN
   * (`callBypassedOpenBreaker`). A predicate that throws means "refuse as usual".
   */
  private static readonly openBypasses: Array<() => boolean | Promise<boolean>> = [];

  static bypassWhenOpen(predicate: () => boolean | Promise<boolean>): void {
    if (!CircuitBreaker.openBypasses.includes(predicate))
      CircuitBreaker.openBypasses.push(predicate);
  }

  private static async shouldBypassOpen(): Promise<boolean> {
    for (const bypass of CircuitBreaker.openBypasses) {
      try {
        if (await bypass()) return true;
      } catch {
        // Refused as usual.
      }
    }
    return false;
  }

  /** True inside a call that was let through an OPEN breaker: it must not call the platform. */
  static callBypassedOpenBreaker(): boolean {
    return CircuitBreaker.callScope.getStore()?.bypassedOpen === true;
  }

  static markCallNotPlatform(notPlatform: boolean): void {
    const scope = CircuitBreaker.callScope.getStore();
    if (scope) scope.notPlatform = notPlatform;
  }

  static ignoreFailuresMatching(predicate: (error: unknown) => boolean): void {
    if (!CircuitBreaker.ignoredFailures.includes(predicate)) {
      CircuitBreaker.ignoredFailures.push(predicate);
    }
  }

  private failureCount = 0;
  private lastFailureTime = 0;
  private state: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';

  constructor(
    private readonly failureThreshold = 5,
    private readonly resetTimeout = 60_000 // 1 minute
  ) {}

  /** Runs `fn` and returns its result or rethrows its error unchanged, whatever `rules` say. */
  async execute<T>(fn: () => Promise<T>, rules: OutcomeRules<T> = {}): Promise<T> {
    // Check if circuit should attempt reset
    if (this.state === 'OPEN' && Date.now() - this.lastFailureTime > this.resetTimeout) {
      getLogger().info('Circuit breaker entering HALF_OPEN state');
      this.state = 'HALF_OPEN';
      this.failureCount = 0;
    }

    // Reject immediately when open, unless the call does not touch the platform provider
    if (this.state === 'OPEN') {
      if (CircuitBreaker.openBypasses.length === 0 || !(await CircuitBreaker.shouldBypassOpen())) {
        throw new Error('Circuit breaker is OPEN - too many failures');
      }
      return CircuitBreaker.callScope.run({ notPlatform: true, bypassedOpen: true }, fn);
    }

    const scope = { notPlatform: false, bypassedOpen: false };
    let result: T;
    try {
      result = await CircuitBreaker.callScope.run(scope, fn);
    } catch (error) {
      if (!scope.notPlatform && !CircuitBreaker.ignoredFailures.some((matches) => matches(error))) {
        this.record(rules.ofError?.(error) ?? 'failed');
      }
      throw error;
    }
    // Only the platform's own answer counts
    if (!scope.notPlatform) this.record(rules.ofResult?.(result) ?? 'answered');
    return result;
  }

  private record(outcome: ProviderOutcome): void {
    if (outcome === 'answered') this.recordAnswer();
    else if (outcome === 'failed') this.recordFailure();
  }

  private recordAnswer(): void {
    // A call that started before the breaker opened does not close it: HALF_OPEN does.
    if (this.state === 'OPEN') return;
    if (this.state === 'HALF_OPEN') {
      getLogger().info('Circuit breaker reset to CLOSED state');
      this.state = 'CLOSED';
    }
    this.failureCount = 0;
  }

  private recordFailure(): void {
    this.failureCount++;
    this.lastFailureTime = Date.now();

    if (this.failureCount >= this.failureThreshold) {
      getLogger().error(
        { failureCount: this.failureCount, threshold: this.failureThreshold },
        'Circuit breaker opened due to too many failures'
      );
      this.state = 'OPEN';
    }
  }

  getState() {
    return {
      state: this.state,
      failureCount: this.failureCount,
      lastFailureTime: this.lastFailureTime,
    };
  }

  reset() {
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.lastFailureTime = 0;
  }
}
