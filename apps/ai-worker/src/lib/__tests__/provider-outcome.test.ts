import { describe, expect, it } from 'vitest';
import { outcomeOfAgentResult, outcomeOfChurnResult, outcomeOfError } from '../provider-outcome';

const named = (name: string, extra: object = {}) =>
  Object.assign(new Error('test error'), { name, ...extra });
const coded = (code: string) => Object.assign(new Error('test error'), { code });

describe('outcomeOfError', () => {
  it.each([
    ['an answer our checks rejected', named('OutputRejectedError')],
    ['an answer in the wrong shape', named('ZodError')],
    [
      'an answer that could not be read',
      Object.assign(new Error('test error'), { lc_error_code: 'OUTPUT_PARSING_FAILURE' }),
    ],
    ['an inconclusive score', named('ScoringInconclusiveError')],
    ['a content refusal', named('AnthropicIncompleteResponseError', { stopReason: 'refusal' })],
  ])('%s: the provider answered', (_label, error) => {
    expect(outcomeOfError(error)).toBe('answered');
  });

  it.each(['PURPOSE_CEILING_REACHED', 'AI_MONTHLY_BUDGET_EXCEEDED', 'AI_ACTIONS_EXHAUSTED'])(
    '%s: the provider was not called',
    (code) => {
      expect(outcomeOfError(coded(code))).toBe('ignored');
    }
  );

  it.each([
    ['a server error', new Error('503')],
    ['a cut-off answer', named('AnthropicIncompleteResponseError', { stopReason: 'max_tokens' })],
    ['a thrown string', 'boom'],
    ['nothing', undefined],
  ])('%s: a provider failure', (_label, error) => {
    expect(outcomeOfError(error)).toBe('failed');
  });
});

describe('results that hide an error', () => {
  it('an agent failure is not a provider answer', () => {
    expect(outcomeOfAgentResult({ success: true })).toBe('answered');
    expect(outcomeOfAgentResult({ success: false })).toBe('ignored');
    expect(
      outcomeOfAgentResult({ success: true, output: { modelVersion: 'fallback:heuristic:v1' } })
    ).toBe('ignored');
  });

  it('a heuristic churn result is not a provider answer', () => {
    expect(outcomeOfChurnResult({ modelVersion: 'openrouter:churn-risk:v2' })).toBe('answered');
    expect(outcomeOfChurnResult({ modelVersion: 'fallback:heuristic:v2' })).toBe('ignored');
  });
});
