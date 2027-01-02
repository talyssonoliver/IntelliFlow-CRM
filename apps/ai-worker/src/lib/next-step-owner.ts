/** Reads the stored next step of a lead. Who wrote it: isAgentNextStep and isFixedNextStep. */
import type { StoredNextStep } from '@intelliflow/domain';

interface LeadInsightReader {
  leadAIInsight: {
    findUnique(args: {
      where: { leadId_tenantId: { leadId: string; tenantId: string } };
      select: { nextBestAction: true; recommendations: true };
    }): Promise<StoredNextStep | null>;
  };
}

export function readStoredNextStep(
  db: LeadInsightReader,
  leadId: string,
  tenantId: string
): Promise<StoredNextStep | null> {
  return db.leadAIInsight.findUnique({
    where: { leadId_tenantId: { leadId, tenantId } },
    select: { nextBestAction: true, recommendations: true },
  });
}
