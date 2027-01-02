/**
 * What a finished AI call says about the provider, for the shared circuit breakers
 * (utils/circuit-breaker.ts). The breakers are shared by every workspace, so only a real provider
 * failure may count: an answer our own checks reject means the provider is up, and a budget
 * refusal means it was never called.
 *
 * Errors are matched by name or code, so it holds across module copies and test doubles.
 */

import type { ProviderOutcome } from '../utils/circuit-breaker';
import { isAiActionsExhausted } from './ai-actions-allowance';
import { isMonthlyBudgetExceeded } from './monthly-budget';
import { isPurposeCeilingReached } from './purpose-ceiling';

function errorName(error: unknown): unknown {
  return (error as { name?: unknown } | null | undefined)?.name;
}

/** The model answered without a usable score (ScoringInconclusiveError in chains/scoring.chain). */
export function isInconclusive(error: unknown): boolean {
  return errorName(error) === 'ScoringInconclusiveError';
}

/**
 * Our own checks refused the agent's answer (OutputRejectedError in agents/base.agent), or it was
 * not in the shape we asked for (LangChain's parser, or Zod).
 */
function isRejectedAnswer(error: unknown): boolean {
  const code = (error as { lc_error_code?: unknown } | null | undefined)?.lc_error_code;
  const name = errorName(error);
  return name === 'OutputRejectedError' || name === 'ZodError' || code === 'OUTPUT_PARSING_FAILURE';
}

/** Claude declined this content (stop_reason refusal): the provider itself is fine. */
function isContentRefusal(error: unknown): boolean {
  return (
    errorName(error) === 'AnthropicIncompleteResponseError' &&
    (error as { stopReason?: unknown }).stopReason === 'refusal'
  );
}

/** A spending limit or plan allowance stopped the call. */
function isBudgetRefusal(error: unknown): boolean {
  return (
    isPurposeCeilingReached(error) || isMonthlyBudgetExceeded(error) || isAiActionsExhausted(error)
  );
}

export function outcomeOfError(error: unknown): ProviderOutcome {
  if (isRejectedAnswer(error) || isInconclusive(error) || isContentRefusal(error)) {
    return 'answered';
  }
  return isBudgetRefusal(error) ? 'ignored' : 'failed';
}

/** Rules wrote this result because the model failed or its answer could not be read. */
export function isHeuristicOutput(output: unknown): boolean {
  const version = (output as { modelVersion?: unknown } | null | undefined)?.modelVersion;
  return typeof version === 'string' && version.startsWith('fallback:');
}

/**
 * An agent turns most errors into `success: false` with only a message, or into a heuristic
 * result, so the cause (provider, budget, input) is not known here: it is not counted, and it
 * must not reset the count either.
 */
export function outcomeOfAgentResult(result: {
  success: boolean;
  output?: unknown;
}): ProviderOutcome {
  return result.success && !isHeuristicOutput(result.output) ? 'answered' : 'ignored';
}

/** The churn chain answers an error with a heuristic result: that is no provider answer. */
export function outcomeOfChurnResult(result: { modelVersion?: string }): ProviderOutcome {
  return isHeuristicOutput(result) ? 'ignored' : 'answered';
}
