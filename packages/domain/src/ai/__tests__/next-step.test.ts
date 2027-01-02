import { describe, expect, it } from 'vitest';
import {
  DERIVED_NEXT_STEPS,
  isAgentNextStep,
  isFixedNextStep,
  NEUTRAL_NEXT_STEPS,
  SCORING_NEXT_STEPS,
  withNextStepInWords,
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
      [
        'Add to nurture sequence: Lead score is low - add to automated nurture sequence to warm up.',
      ],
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
    'Re-engagement campaign: No contact in 40 days - send a value-add email to restart conversation.',
    'Send personalized follow-up',
    'Review prediction results',
    'Review churn risk assessment',
    'Schedule a customer check-in call',
    'Qualification: NEEDS_REVIEW',
    'Review lead',
    'Prioritize for immediate sales outreach',
    'Add to nurture campaign',
  ])('our own text as the next step itself: %s', (nextBestAction) => {
    expect(isFixedNextStep({ nextBestAction, recommendations: [nextBestAction] })).toBe(true);
    expect(isAgentNextStep({ nextBestAction, recommendations: [nextBestAction] })).toBe(false);
  });

  it.each([
    'Re-engagement campaign: No contact in 45 days, so send Ana the dental case study',
    'Qualification: confirm budget with Ana before Friday',
  ])('advice of the AI that only starts like ours: %s', (text) => {
    expect(isFixedNextStep({ nextBestAction: text, recommendations: [text] })).toBe(false);
    expect(isAgentNextStep({ nextBestAction: 'RE_ENGAGE', recommendations: [text] })).toBe(true);
  });

  it('nothing stored', () => {
    expect(isAgentNextStep(null)).toBe(false);
    expect(isFixedNextStep(null)).toBe(true);
  });
});

describe('the next step in words', () => {
  it.each([
    [
      'RE_ENGAGE',
      ['Write to Ana: Ask about the quote', 'Wait'],
      'Write to Ana: Ask about the quote',
    ],
    ['SCHEDULE_MEETING', null, 'Schedule meeting'],
    ['CALL', [''], 'Call'],
  ])('%s with %j', (nextStepCode, recommendations, words) => {
    const row = { id: 'insight-1', nextBestAction: nextStepCode, recommendations };
    expect(withNextStepInWords(row)).toEqual({ ...row, nextBestAction: words, nextStepCode });
  });

  it.each(['Send the brochure', null])('stays as it is without a code: %s', (nextBestAction) => {
    const row = { id: 'insight-1', nextBestAction, recommendations: ['Something else'] };
    expect(withNextStepInWords(row)).toBe(row);
  });
});
