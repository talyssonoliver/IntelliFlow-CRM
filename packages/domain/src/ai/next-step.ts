/**
 * Who wrote the stored next step of a lead (LeadAIInsight.nextBestAction and recommendations).
 * Several writers share that one field and nothing else on the row names the writer, so it is told
 * from the text: the next-best-action agent stores an action code, and our fixed texts are listed
 * here, where their writers take them from.
 */
import { NBA_ACTION_TYPES, type NBAActionType } from './AIConstants';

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
  // Older rows: no current writer stores these.
  'Assign to sales manager for manual qualification',
  'Manual review recommended due to analysis error',
  'Manual qualification review required',
  'Prioritize for immediate sales outreach',
  'Add to active pipeline',
  'Add to nurture campaign',
  'Add to awareness campaign',
  'Archive for future reference',
]);

/** The advice the next-best-action agent's own rules write when the model has no answer. */
const RULE_ADVICE: ReadonlySet<string> = new Set([
  'Personal outreach call: Make a direct phone call to address concerns and build relationship.',
  'Re-engagement campaign: No contact in N days - send a value-add email to restart conversation.',
  'Add to nurture sequence: Lead score is low - add to automated nurture sequence to warm up.',
  'Push for close: Opportunity is in late stage - focus on overcoming final objections.',
  'Standard follow-up: Send a follow-up message to maintain momentum.',
]);

function isRuleAdvice(text: string): boolean {
  return RULE_ADVICE.has(text.replace(/No contact in \d+ days/, 'No contact in N days'));
}

function isActionCode(action: string | null | undefined): action is NBAActionType {
  return NBA_ACTION_TYPES.some((code) => code === action);
}

function firstAdvice(stored: StoredNextStep): unknown {
  return Array.isArray(stored.recommendations) ? stored.recommendations[0] : undefined;
}

/** An answer of the next-best-action agent's model: only another answer of that agent replaces it. */
export function isAgentNextStep(stored: StoredNextStep | null | undefined): boolean {
  if (!stored || !isActionCode(stored.nextBestAction)) return false;
  // Older rows hold our neutral text, or the text of our rules, under an action code.
  const first = firstAdvice(stored);
  if (typeof first !== 'string') return true;
  return first !== NEUTRAL_NEXT_STEPS.NEXT_BEST_ACTION && !isRuleAdvice(first);
}

/** Nothing, or a fixed text of ours: other fixed text may replace it. AI-written advice may not be. */
export function isFixedNextStep(stored: StoredNextStep | null | undefined): boolean {
  const action = stored?.nextBestAction;
  if (!action || FIXED_TEXTS.has(action) || isRuleAdvice(action)) return true;
  // A qualification without any advice stores its status only.
  if (/^Qualification: [A-Z_]+$/.test(action)) return true;
  return isActionCode(action) && !isAgentNextStep(stored);
}

/**
 * The row as people read it: an action code gives way to its advice, or to the code in words.
 * The code goes along, because the kind of step cannot be told from the words.
 */
export function withNextStepInWords<T extends StoredNextStep>(
  stored: T
): T & { nextStepCode?: NBAActionType } {
  const code = stored.nextBestAction;
  if (!isActionCode(code)) return stored;
  const advice = firstAdvice(stored);
  const label = code[0] + code.slice(1).toLowerCase().replaceAll('_', ' ');
  const words = typeof advice === 'string' && advice ? advice : label;
  return { ...stored, nextBestAction: words, nextStepCode: code };
}
