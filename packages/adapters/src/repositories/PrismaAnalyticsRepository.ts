import { PrismaClient, Prisma, AuditAction, ACTIVE_OPPORTUNITY } from '@intelliflow/db';
import type {
  AnalyticsRepository,
  OpportunityGroupByResult,
  LeadGroupByResult,
  DateRangeQuery,
  ActivityItem,
} from '@intelliflow/application';

/**
 * Prisma Analytics Repository
 * Implements AnalyticsRepository port using Prisma ORM
 * Handles complex aggregation queries for dashboard metrics
 */
export class PrismaAnalyticsRepository implements AnalyticsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async getDealsWonByMonth(tenantId: string, months: number): Promise<OpportunityGroupByResult[]> {
    const monthsAgo = new Date();
    monthsAgo.setUTCMonth(monthsAgo.getUTCMonth() - months);

    const result = await this.prisma.opportunity.groupBy({
      by: ['closedAt'],
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: 'CLOSED_WON',
        closedAt: {
          gte: monthsAgo,
        },
      },
      _count: true,
      _sum: {
        value: true,
      },
    });

    return result.map((r) => ({
      closedAt: r.closedAt,
      _count: r._count,
      _sum: {
        value: r._sum.value ? Number(r._sum.value) : null,
      },
    }));
  }

  async getMonthlyRevenue(tenantId: string, dateRange: DateRangeQuery): Promise<number> {
    const result = await this.prisma.opportunity.aggregate({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: 'CLOSED_WON',
        closedAt: {
          gte: dateRange.startDate,
          lte: dateRange.endDate,
        },
      },
      _sum: {
        value: true,
      },
    });

    return result._sum.value ? Number(result._sum.value) : 0;
  }

  async countLeadsInRange(tenantId: string, dateRange: DateRangeQuery): Promise<number> {
    return this.prisma.lead.count({
      where: {
        tenantId,
        createdAt: {
          gte: dateRange.startDate,
          lte: dateRange.endDate,
        },
      },
    });
  }

  async countOpportunitiesInRange(tenantId: string, dateRange: DateRangeQuery): Promise<number> {
    return this.prisma.opportunity.count({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        createdAt: {
          gte: dateRange.startDate,
          lte: dateRange.endDate,
        },
      },
    });
  }

  async countOpenOpportunities(tenantId: string): Promise<number> {
    return this.prisma.opportunity.count({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: { notIn: ['CLOSED_WON', 'CLOSED_LOST'] },
      },
    });
  }

  async countOpenOpportunitiesAsOf(tenantId: string, asOf: Date): Promise<number> {
    return this.prisma.opportunity.count({
      where: {
        tenantId,
        createdAt: { lte: asOf },
        AND: [
          { OR: [{ deletedAt: null }, { deletedAt: { gt: asOf } }] },
          // Archived at asOf = an archive period that had begun and not yet ended by then; a deal
          // archived and restored since is still counted as archived over that period.
          {
            archivePeriods: {
              none: {
                archivedAt: { lte: asOf },
                OR: [{ unarchivedAt: null }, { unarchivedAt: { gt: asOf } }],
              },
            },
          },
          // A deal archived before the periods were recorded has no row: its archivedAt decides.
          {
            OR: [
              { archivedAt: null },
              { archivedAt: { gt: asOf } },
              { archivePeriods: { some: {} } },
            ],
          },
          {
            OR: [{ stage: { notIn: ['CLOSED_WON', 'CLOSED_LOST'] } }, { closedAt: { gt: asOf } }],
          },
        ],
      },
    });
  }

  async countContactsInRange(tenantId: string, dateRange: DateRangeQuery): Promise<number> {
    return this.prisma.contact.count({
      where: {
        tenantId,
        createdAt: {
          gte: dateRange.startDate,
          lte: dateRange.endDate,
        },
      },
    });
  }

  async getLeadsBySource(tenantId: string): Promise<LeadGroupByResult[]> {
    const result = await this.prisma.lead.groupBy({
      by: ['source'],
      where: {
        tenantId,
      },
      _count: true,
    });

    return result.map((r) => ({
      source: r.source,
      _count: r._count,
    }));
  }

  async getRecentAuditLogs(
    tenantId: string,
    limit: number,
    actions?: string[]
  ): Promise<ActivityItem[]> {
    const activities = await this.prisma.auditLogEntry.findMany({
      where: {
        tenantId,
        ...(actions && actions.length > 0
          ? {
              action: {
                in: actions as AuditAction[],
              },
            }
          : {}),
      },
      include: {
        user: { select: { name: true } },
      },
      orderBy: {
        timestamp: 'desc',
      },
      take: limit,
    });

    return activities.map((activity) => ({
      id: activity.id,
      action: activity.action,
      eventType: activity.eventType,
      icon: this.getIconForAction(activity.action),
      description: this.getDescriptionForAction(activity.action, activity.metadata, {
        resourceType: activity.resourceType,
        resourceId: activity.resourceId,
      }),
      actorName: activity.user?.name ?? null,
      createdAt: activity.timestamp,
      metadata:
        typeof activity.metadata === 'object' && activity.metadata !== null
          ? (activity.metadata as Record<string, unknown>)
          : {},
    }));
  }

  async countTotalLeads(tenantId: string): Promise<number> {
    return this.prisma.lead.count({
      where: {
        tenantId,
      },
    });
  }

  async countLeadsThisMonth(tenantId: string): Promise<number> {
    const now = new Date();
    const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

    return this.prisma.lead.count({
      where: {
        tenantId,
        createdAt: {
          gte: startOfMonth,
        },
      },
    });
  }

  // ============================================
  // IFC-190: Sales Metrics
  // ============================================

  async countClosedWonInRange(
    tenantId: string,
    dateRange: DateRangeQuery,
    ownerId?: string
  ): Promise<number> {
    return this.prisma.opportunity.count({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: 'CLOSED_WON',
        closedAt: { gte: dateRange.startDate, lte: dateRange.endDate },
        ...(ownerId ? { ownerId } : {}),
      },
    });
  }

  async countClosedLostInRange(
    tenantId: string,
    dateRange: DateRangeQuery,
    ownerId?: string
  ): Promise<number> {
    return this.prisma.opportunity.count({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: 'CLOSED_LOST',
        closedAt: { gte: dateRange.startDate, lte: dateRange.endDate },
        ...(ownerId ? { ownerId } : {}),
      },
    });
  }

  async getPipelineValue(
    tenantId: string,
    dateRange: DateRangeQuery,
    ownerId?: string
  ): Promise<number> {
    const result = await this.prisma.opportunity.aggregate({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: { notIn: ['CLOSED_WON', 'CLOSED_LOST'] },
        createdAt: { gte: dateRange.startDate, lte: dateRange.endDate },
        ...(ownerId ? { ownerId } : {}),
      },
      _sum: { value: true },
    });
    return result._sum.value ? Number(result._sum.value) : 0;
  }

  async getAvgSalesCycleLength(
    tenantId: string,
    dateRange: DateRangeQuery,
    ownerId?: string
  ): Promise<number | null> {
    const ownerFilter = ownerId ? Prisma.sql` AND "ownerId" = ${ownerId}` : Prisma.empty;

    const result = await this.prisma.$queryRaw<Array<{ avg_days: number | null }>>(
      Prisma.sql`SELECT AVG(EXTRACT(EPOCH FROM ("closedAt" - "createdAt")) / 86400) as avg_days
        FROM "opportunities"
        WHERE "tenantId" = ${tenantId}
          AND stage = 'CLOSED_WON'
          AND "closedAt" IS NOT NULL
          AND "archivedAt" IS NULL
          AND "deletedAt" IS NULL
          AND "closedAt" >= ${dateRange.startDate}
          AND "closedAt" <= ${dateRange.endDate}${ownerFilter}`
    );

    const avgDays = result[0]?.avg_days;
    return avgDays == null ? null : Math.round(avgDays * 10) / 10;
  }

  async getRevenueInRange(
    tenantId: string,
    dateRange: DateRangeQuery,
    ownerId?: string
  ): Promise<number> {
    const result = await this.prisma.opportunity.aggregate({
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        stage: 'CLOSED_WON',
        closedAt: { gte: dateRange.startDate, lte: dateRange.endDate },
        ...(ownerId ? { ownerId } : {}),
      },
      _sum: { value: true },
    });
    return result._sum.value ? Number(result._sum.value) : 0;
  }

  // ============================================
  // IFC-190: Lead Metrics
  // ============================================

  async getLeadsBySourceInRange(
    tenantId: string,
    dateRange: DateRangeQuery
  ): Promise<LeadGroupByResult[]> {
    const result = await this.prisma.lead.groupBy({
      by: ['source'],
      where: {
        tenantId,
        createdAt: { gte: dateRange.startDate, lte: dateRange.endDate },
      },
      _count: true,
    });
    return result.map((r) => ({ source: r.source, _count: r._count }));
  }

  async getLeadsByStatus(
    tenantId: string,
    dateRange: DateRangeQuery
  ): Promise<Array<{ status: string; _count: number }>> {
    const result = await this.prisma.lead.groupBy({
      by: ['status'],
      where: {
        tenantId,
        createdAt: { gte: dateRange.startDate, lte: dateRange.endDate },
      },
      _count: true,
    });
    return result.map((r) => ({ status: r.status, _count: r._count }));
  }

  async countConvertedLeadsInRange(tenantId: string, dateRange: DateRangeQuery): Promise<number> {
    return this.prisma.lead.count({
      where: {
        tenantId,
        status: 'CONVERTED',
        createdAt: { gte: dateRange.startDate, lte: dateRange.endDate },
      },
    });
  }

  // ============================================
  // IFC-190: Conversion Funnel
  // ============================================

  async getOpportunitiesByStageInRange(
    tenantId: string,
    dateRange: DateRangeQuery
  ): Promise<Array<{ stage: string; _count: number; _sum: { value: number | null } }>> {
    const result = await this.prisma.opportunity.groupBy({
      by: ['stage'],
      where: {
        tenantId,
        ...ACTIVE_OPPORTUNITY,
        createdAt: { gte: dateRange.startDate, lte: dateRange.endDate },
      },
      _count: true,
      _sum: { value: true },
    });
    return result.map((r) => ({
      stage: r.stage,
      _count: r._count,
      _sum: { value: r._sum.value ? Number(r._sum.value) : null },
    }));
  }

  // ============================================
  // PRIVATE HELPERS
  // ============================================

  private getIconForAction(action: string): string {
    const iconMap: Record<string, string> = {
      CREATE: 'add_circle',
      QUALIFY: 'check_circle',
      CONVERT: 'swap_horiz',
      UPDATE: 'edit',
      DELETE: 'delete',
      'lead.created': 'person_add',
      'lead.qualified': 'check_circle',
      'lead.converted': 'swap_horiz',
      'opportunity.created': 'handshake',
      'opportunity.won': 'celebration',
      'contact.created': 'contacts',
      'task.completed': 'task_alt',
    };

    return iconMap[action] || 'event';
  }

  /**
   * One line for the activity feed, from the real audit row. When the row carries no name (or
   * title) the line names the record by its type and id instead; nothing is made up, and a row
   * with neither keeps just the verb ("Updated").
   */
  private getDescriptionForAction(
    action: string,
    metadata: unknown,
    record: { resourceType?: string | null; resourceId?: string | null } = {}
  ): string {
    try {
      const data =
        typeof metadata === 'string'
          ? JSON.parse(metadata)
          : (metadata as Record<string, unknown>) || {};

      const named = (verb: string, label: unknown): string => {
        if (typeof label === 'string' && label.trim() !== '') return `${verb}: ${label}`;
        if (record.resourceId) {
          return `${verb}: ${record.resourceType ?? 'record'} ${record.resourceId}`;
        }
        return verb;
      };

      switch (action) {
        case 'CREATE':
          return named(`New ${data.resourceType || record.resourceType || 'item'}`, data.name);
        case 'QUALIFY':
          return named('Qualified', data.name);
        case 'CONVERT':
          return named('Converted', data.name);
        case 'UPDATE':
          return named('Updated', data.name);
        case 'lead.created':
          return named('New lead', data.name);
        case 'lead.qualified':
          return named('Lead qualified', data.name);
        case 'lead.converted':
          return named('Lead converted to contact', data.name);
        case 'opportunity.created':
          return named('New deal', data.name);
        case 'opportunity.won':
          return `${named('Deal won', data.name)} (£${Number(data.value || 0).toLocaleString('en-GB')})`;
        case 'contact.created':
          return named('New contact', data.name);
        case 'task.completed':
          return named('Task completed', data.title);
        default:
          return action;
      }
    } catch {
      return action;
    }
  }
}
