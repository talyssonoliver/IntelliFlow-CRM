/**
 * Who wrote the stored next step of a lead (LeadAIInsight.nextBestAction and recommendations).
 * Several writers share that one field and nothing else on the row names the writer, so it is told
 * from the text: the next-best-action agent stores an action code, and our fixed texts are listed
 * here, where their writers take them from.
 */
import { NBA_ACTION_TYPES } from './AIConstants';

export interface StoredNextStep {
  nextBestAction?: string | null;
  recommendations?: unknown;
}

/** First advice of the scoring job, by tier. */
export const SCORING_NEXT_STEPS = {
  HOT: 'Schedule immediate follow-up call',
  WARM: 'Send personalized email sequence',
  COLD: 'Add to long-term nurture campaign',
  UNQUALIFIED: 'Archive for potential future outreach',
} as const;

/** Next step "Run AI Analysis" derives from the score. */
export const DERIVED_NEXT_STEPS = {
  PROPOSAL: 'Send a tailored proposal addressing key pain points',
  DISCOVERY_CALL: 'Schedule a discovery call to qualify needs and timeline',
  CASE_STUDIES: 'Follow up with relevant case studies and ROI analysis',
  NURTURE: 'Add to nurture campaign with educational content',
  MONITOR: 'Monitor for engagement signals before direct outreach',
} as const;

/** Our own advice when an agent has no usable answer. */
export const NEUTRAL_NEXT_STEPS = {
  NEXT_BEST_ACTION: 'Contact lead',
  QUALIFICATION: 'Review lead manually',
  CHURN_RISK: 'Review account activity manually',
} as const;

const FIXED_TEXTS: ReadonlySet<string> = new Set([
  ...Object.values(SCORING_NEXT_STEPS),
  ...Object.values(DERIVED_NEXT_STEPS),
  ...Object.values(NEUTRAL_NEXT_STEPS),
  // Written when a new insight row has no AI advice yet.
  'Send personalized follow-up',
  'Review prediction results',
  'Review churn risk assessment',
  'Schedule a customer check-in call',
  'Review lead',
  // Older rows: written when a qualification answer could not be read.
  'Assign to sales manager for manual qualification',
]);

/** Start of the advice the next-best-action agent's own rules write when the model has no answer. */
const RULE_ADVICE = [
  'Personal outreach call: Make a direct phone call to address concerns',
  'Re-engagement campaign: No contact in ',
  'Add to nurture sequence: Lead score is low',
  'Push for close: Opportunity is in late stage',
  'Standard follow-up: Send a follow-up message to maintain momentum.',
];

function isRuleAdvice(text: string): boolean {
  return RULE_ADVICE.some((start) => text.startsWith(start));
}

/** An answer of the next-best-action agent's model: only another answer of that agent replaces it. */
export function isAgentNextStep(stored: StoredNextStep | null | undefined): boolean {
  if (!NBA_ACTION_TYPES.some((action) => action === stored?.nextBestAction)) return false;
  // Older rows hold our neutral text, or the text of our rules, under an action code.
  const [first] = Array.isArray(stored?.recommendations) ? stored.recommendations : [];
  if (typeof first !== 'string') return true;
  return first !== NEUTRAL_NEXT_STEPS.NEXT_BEST_ACTION && !isRuleAdvice(first);
}

/** Nothing, or a fixed text of ours: other fixed text may replace it. AI-written advice may not be. */
export function isFixedNextStep(stored: StoredNextStep | null | undefined): boolean {
  const action = stored?.nextBestAction;
  if (!action || FIXED_TEXTS.has(action) || isRuleAdvice(action)) return true;
  // A qualification without any advice stores its status only.
  if (action.startsWith('Qualification: ')) return true;
  return NBA_ACTION_TYPES.some((code) => code === action) && !isAgentNextStep(stored);
}
