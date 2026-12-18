/**
 * Pipeline Configuration Router
 *
 * IFC-063: FLOW-007 Pipeline Stage Customization
 *
 * Provides type-safe tRPC endpoints for pipeline stage configuration:
 * - Get current pipeline configuration (with defaults if not customized)
 * - Update individual stage configuration
 * - Batch update all stages
 * - Reset to defaults
 *
 * Target: <100ms save operations
 */

import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';
import { TRPCError } from '@trpc/server';
import { createTRPCRouter, tenantProcedure } from '../../trpc';
import {
  updatePipelineStageConfigSchema,
  updatePipelineConfigSchema,
  DEFAULT_STAGE_COLORS,
  DEFAULT_STAGE_PROBABILITIES,
  DEFAULT_STAGE_NAMES,
  validateStageDeactivation,
} from '@intelliflow/validators/opportunity';
import { OPPORTUNITY_STAGES } from '@intelliflow/domain';
import { getTenantContext } from '../../security/tenant-context';
import { getAuditLogger } from '../../security/audit-logger';

/**
 * IFC-282 B-10: `validateStageDeactivation` (in @intelliflow/validators, a pure
 * zod+domain package) throws a plain Error on a protected-stage deactivation,
 * which tRPC surfaces as 500. Map it to a 400 here — HTTP-status mapping belongs
 * in the router, not the framework-free validators package.
 */
function assertStageDeactivationAllowed(stageKey: string, isActive: boolean): void {
  try {
    validateStageDeactivation(stageKey, isActive);
  } catch (err) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: err instanceof Error ? err.message : `Cannot deactivate terminal stage: ${stageKey}`,
    });
  }
}

/**
 * Get default configuration for a stage
 */
function getDefaultStageConfig(stageKey: string, order: number) {
  return {
    stageKey,
    displayName: DEFAULT_STAGE_NAMES[stageKey] || stageKey,
    color: DEFAULT_STAGE_COLORS[stageKey] || '#6366f1',
    order,
    probability: DEFAULT_STAGE_PROBABILITIES[stageKey] || 0,
    isActive: true,
  };
}

export const pipelineConfigRouter = createTRPCRouter({
  /**
   * Get all pipeline stage configurations for the current tenant
   * Returns default values for stages that haven't been customized
   */
  getAll: tenantProcedure.query(async ({ ctx }) => {
    const typedCtx = getTenantContext(ctx);
    const { tenantId } = typedCtx.tenant;

    // Get all existing configs for this tenant
    const existingConfigs = await typedCtx.prismaWithTenant.pipelineStageConfig.findMany({
      where: { tenantId },
      orderBy: { order: 'asc' },
    });

    // Create a map for quick lookup
    const configMap = new Map(existingConfigs.map((config) => [config.stageKey, config]));

    // Build complete config array with defaults for missing stages
    const stages = OPPORTUNITY_STAGES.map((stageKey, index) => {
      const existing = configMap.get(stageKey);
      if (existing) {
        return {
          id: existing.id,
          stageKey: existing.stageKey,
          displayName: existing.displayName,
          color: existing.color,
          order: existing.order,
          probability: existing.probability,
          isActive: existing.isActive,
          createdAt: existing.createdAt,
          updatedAt: existing.updatedAt,
        };
      }
      // No custom configuration found — return built-in default for this stage.
      // The id prefix "default-" distinguishes these from persisted configs.
      return {
        id: `default-${stageKey}`,
        ...getDefaultStageConfig(stageKey, index),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
    });

    // Sort by order
    stages.sort((a, b) => a.order - b.order);

    return { stages };
  }),

  /**
   * Update a single pipeline stage configuration
   */
  updateStage: tenantProcedure
    .input(updatePipelineStageConfigSchema)
    .mutation(async ({ ctx, input }) => {
      const typedCtx = getTenantContext(ctx);
      const { tenantId } = typedCtx.tenant;
      const { stage, sortOrder, ...updateData } = input;
      const stageKey = stage; // stage enum value serves as the key

      // Validate protected stage deactivation
      if (input.isActive === false) {
        assertStageDeactivationAllowed(stageKey, input.isActive);
      }

      // Check if config exists for this stage
      const existingConfig = await typedCtx.prismaWithTenant.pipelineStageConfig.findUnique({
        where: {
          tenantId_stageKey: {
            tenantId,
            stageKey,
          },
        },
      });

      let configResult;
      if (existingConfig) {
        // Update existing config
        configResult = await typedCtx.prismaWithTenant.pipelineStageConfig.update({
          where: {
            tenantId_stageKey: {
              tenantId,
              stageKey,
            },
          },
          data: {
            ...updateData,
            ...(sortOrder !== undefined && { order: sortOrder }),
          },
        });
      } else {
        // Create new config with defaults merged with input
        const stageIndex = OPPORTUNITY_STAGES.indexOf(stageKey);
        const defaults = getDefaultStageConfig(stageKey, stageIndex);
        configResult = await typedCtx.prismaWithTenant.pipelineStageConfig.create({
          data: {
            tenantId,
            stageKey,
            displayName: updateData.displayName ?? defaults.displayName,
            color: updateData.color ?? defaults.color,
            order: sortOrder ?? defaults.order,
            probability: updateData.probability ?? defaults.probability,
            isActive: updateData.isActive ?? defaults.isActive,
          },
        });
      }

      // IFC-281: Fire-and-forget audit logging
      const auditLogger = getAuditLogger(ctx.prisma);
      auditLogger
        .logAction('UPDATE', 'pipeline_config', stageKey, tenantId, {
          actorId: typedCtx.tenant.userId,
          afterState: {
            displayName: configResult.displayName,
            color: configResult.color,
            probability: configResult.probability,
          },
        })
        .catch((err) => console.error('[pipeline-config.router] Audit log failed:', err));

      return configResult;
    }),

  /**
   * Batch update all pipeline stages
   * Used for drag-and-drop reordering and bulk edits
   */
  updateAll: tenantProcedure.input(updatePipelineConfigSchema).mutation(async ({ ctx, input }) => {
    const typedCtx = getTenantContext(ctx);
    const { tenantId } = typedCtx.tenant;

    // Validate protected stage deactivation for all stages
    for (const stageInput of input.stages) {
      if (stageInput.isActive === false) {
        assertStageDeactivationAllowed(stageInput.stage, stageInput.isActive);
      }
    }

    // Use transaction to ensure atomicity
    const results = await typedCtx.prismaWithTenant.$transaction(
      input.stages.map((stageInput) => {
        const stageKey = stageInput.stage; // Use stage enum as key
        return typedCtx.prismaWithTenant.pipelineStageConfig.upsert({
          where: {
            tenantId_stageKey: {
              tenantId,
              stageKey,
            },
          },
          create: {
            tenantId,
            stageKey,
            displayName: stageInput.displayName ?? DEFAULT_STAGE_NAMES[stageKey] ?? stageKey,
            color: stageInput.color ?? DEFAULT_STAGE_COLORS[stageKey] ?? '#6366f1',
            order: stageInput.sortOrder ?? OPPORTUNITY_STAGES.indexOf(stageKey),
            probability: stageInput.probability ?? DEFAULT_STAGE_PROBABILITIES[stageKey] ?? 0,
            isActive: stageInput.isActive ?? true,
          },
          update: {
            ...(stageInput.displayName !== undefined && { displayName: stageInput.displayName }),
            ...(stageInput.color !== undefined && { color: stageInput.color }),
            ...(stageInput.sortOrder !== undefined && { order: stageInput.sortOrder }),
            ...(stageInput.probability !== undefined && { probability: stageInput.probability }),
            ...(stageInput.isActive !== undefined && { isActive: stageInput.isActive }),
          },
        });
      })
    );

    // IFC-281: Fire-and-forget audit logging for bulk update
    const auditLogger = getAuditLogger(ctx.prisma);
    const stageKeys = input.stages.map((s) => s.stage);
    auditLogger
      .logBulkOperation('BULK_UPDATE', 'pipeline_config', stageKeys, tenantId, {
        actorId: typedCtx.tenant.userId,
      })
      .catch((err) => console.error('[pipeline-config.router] Audit log failed:', err));

    return { success: true, updatedCount: results.length };
  }),

  /**
   * Reset all pipeline stages to defaults
   * Deletes all custom configurations for the tenant
   */
  resetToDefaults: tenantProcedure.mutation(async ({ ctx }) => {
    const typedCtx = getTenantContext(ctx);
    const { tenantId } = typedCtx.tenant;

    // Delete all custom configs for this tenant
    const { count } = await typedCtx.prismaWithTenant.pipelineStageConfig.deleteMany({
      where: { tenantId },
    });

    // IFC-281: Fire-and-forget audit logging
    const auditLogger = getAuditLogger(ctx.prisma);
    auditLogger
      .logAction('DELETE', 'pipeline_config', 'all', tenantId, {
        actorId: typedCtx.tenant.userId,
        metadata: { deletedCount: count },
      })
      .catch((err) => console.error('[pipeline-config.router] Audit log failed:', err));

    return { success: true, deletedCount: count };
  }),

  /**
   * Get pipeline stage statistics
   * Returns count of deals per stage for the current tenant
   */
  getStats: tenantProcedure.query(async ({ ctx }) => {
    const typedCtx = getTenantContext(ctx);

    // Deal counts per stage, over live deals only: not archived and not in the trash.
    const stageStats = await typedCtx.prismaWithTenant.opportunity.groupBy({
      by: ['stage'],
      where: { ...ACTIVE_OPPORTUNITY, deletedAt: null },
      _count: true,
      _sum: { value: true },
    });

    // Get pipeline configs
    const configs = await typedCtx.prismaWithTenant.pipelineStageConfig.findMany({
      where: { tenantId: typedCtx.tenant.tenantId },
      orderBy: { order: 'asc' },
    });

    // Build complete stats with defaults
    const stats = OPPORTUNITY_STAGES.map((stageKey, index) => {
      const config = configs.find((c) => c.stageKey === stageKey);
      const stageStat = stageStats.find((s) => s.stage === stageKey);

      return {
        stageKey,
        displayName: config?.displayName ?? DEFAULT_STAGE_NAMES[stageKey],
        color: config?.color ?? DEFAULT_STAGE_COLORS[stageKey],
        order: config?.order ?? index,
        dealCount: stageStat?._count ?? 0,
        totalValue: stageStat?._sum.value?.toString() ?? '0',
        isActive: config?.isActive ?? true,
      };
    });

    // Sort by order
    stats.sort((a, b) => a.order - b.order);

    return { stats };
  }),
});
