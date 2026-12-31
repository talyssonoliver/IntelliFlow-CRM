import { describe, expect, it } from 'vitest';
import {
  DERIVED_NEXT_STEPS,
  isAgentNextStep,
  isFixedNextStep,
  NEUTRAL_NEXT_STEPS,
  SCORING_NEXT_STEPS,
} from '../next-step';

const FIXED = [SCORING_NEXT_STEPS, DERIVED_NEXT_STEPS, NEUTRAL_NEXT_STEPS].flatMap((texts) =>
  Object.values(texts)
);

describe('who wrote the stored next step of a lead', () => {
  it.each([
    ['an answer of the agent', 'CALL', ['Call Ana: Ask about the quote'], true, false],
    ['the same without advice', 'CALL', null, true, false],
    ['a title that starts like ours', 'CALL', ['Contact lead by phone: Today'], true, false],
    ['the advice of a qualification', 'Send the brochure', ['Send the brochure'], false, false],
    [
      'rules under an action code',
      'NURTURE',
      ['Add to nurture sequence: Lead score is low - add'],
      false,
      true,
    ],
    ['neutral text under an action code', 'FOLLOW_UP', ['Contact lead'], false, true],
    ['short advice of a qualification', 'Follow up', ['Follow up'], false, false],
    ['an empty next step', null, [], false, true],
  ])('%s', (_name, nextBestAction, recommendations, agent, fixed) => {
    const stored = { nextBestAction, recommendations };
    expect(isAgentNextStep(stored)).toBe(agent);
    expect(isFixedNextStep(stored)).toBe(fixed);
  });

  it.each(FIXED)('our own text: %s', (nextBestAction) => {
    expect(isFixedNextStep({ nextBestAction, recommendations: [nextBestAction] })).toBe(true);
  });

  it.each([
    'Standard follow-up: Send a follow-up message to maintain momentum.',
    'Re-engagement campaign: No contact in 40 days - send a value-add email.',
    'Send personalized follow-up',
    'Review prediction results',
    'Review churn risk assessment',
    'Schedule a customer check-in call',
    'Qualification: NEEDS_REVIEW',
    'Review lead',
  ])('our own text as the next step itself: %s', (nextBestAction) => {
    expect(isFixedNextStep({ nextBestAction, recommendations: [nextBestAction] })).toBe(true);
    expect(isAgentNextStep({ nextBestAction, recommendations: [nextBestAction] })).toBe(false);
  });

  it('nothing stored', () => {
    expect(isAgentNextStep(null)).toBe(false);
    expect(isFixedNextStep(null)).toBe(true);
  });
});
