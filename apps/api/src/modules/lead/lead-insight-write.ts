import { isFixedNextStep } from '@intelliflow/domain';
import type { PrismaClient } from '@intelliflow/db';
import type { DerivedInsights } from '../../shared/lead-insight-deriver';

/**
 * Stores the insight derived from a score. Its next step is a fixed text, so advice the AI wrote
 * stays. Read and write hold the lead's row lock, as the AI worker's jobs for the same row do.
 */
export async function saveDerivedInsight(
  db: PrismaClient,
  leadId: string,
  tenantId: string,
  insights: DerivedInsights
): Promise<void> {
  const where = { leadId_tenantId: { leadId, tenantId } };
  const { nextBestAction, recommendations, ...rest } = insights;
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM leads WHERE id = ${leadId} AND "tenantId" = ${tenantId} FOR UPDATE`;
    const stored = await tx.leadAIInsight.findUnique({
      where,
      select: { nextBestAction: true, recommendations: true },
    });
    await tx.leadAIInsight.upsert({
      where,
      update: isFixedNextStep(stored) ? insights : rest,
      create: { leadId, tenantId, ...rest, nextBestAction, recommendations },
    });
  });
}
