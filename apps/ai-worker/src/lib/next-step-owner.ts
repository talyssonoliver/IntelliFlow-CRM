/**
 * Whether the stored next step of a lead (LeadAIInsight.nextBestAction and recommendations) is an
 * answer of the next-best-action agent. Only that agent stores an action code there; scoring,
 * qualification and our neutral text store a sentence.
 */
import { NBA_ACTION_TYPES } from '@intelliflow/domain';

/** Our own advice when the next-best-action agent has no usable answer. */
export const NEUTRAL_NEXT_STEPS: readonly string[] = ['Contact lead', 'Update contact information'];

interface LeadInsightReader {
  leadAIInsight: {
    findUnique(args: {
      where: { leadId_tenantId: { leadId: string; tenantId: string } };
      select: { nextBestAction: true; recommendations: true };
    }): Promise<{ nextBestAction?: string | null; recommendations?: unknown } | null>;
  };
}

export async function nextStepIsTheAgents(
  db: LeadInsightReader,
  leadId: string,
  tenantId: string
): Promise<boolean> {
  const stored = await db.leadAIInsight.findUnique({
    where: { leadId_tenantId: { leadId, tenantId } },
    select: { nextBestAction: true, recommendations: true },
  });
  if (!NBA_ACTION_TYPES.some((action) => action === stored?.nextBestAction)) return false;
  // Older rows hold our neutral text under the code FOLLOW_UP.
  const advice = Array.isArray(stored?.recommendations) ? stored.recommendations : [];
  return advice.join('\n') !== NEUTRAL_NEXT_STEPS.join('\n');
}
