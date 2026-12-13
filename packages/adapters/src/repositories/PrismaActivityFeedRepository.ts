/**
 * Prisma Activity Feed Repository
 * IFC-069: Unified Activity Feed Service
 *
 * Implements ActivityFeedRepositoryPort using Prisma ORM.
 * Queries 7 activity tables in parallel, merge-sorts by timestamp DESC,
 * and applies cursor-based pagination for efficient feed loading.
 */

import {
  PrismaClient,
  Prisma,
  emailActivitySql,
  emailActivityWhere,
  emailVisibilityWhere,
  loggedPersonalMailIds,
  type MailViewer,
} from '@intelliflow/db';
import type {
  ActivityFeedOperation,
  ActivityFeedRepositoryPort,
  ActivityFeedTelemetryPort,
} from '@intelliflow/application';
import type {
  UnifiedActivityItem,
  ActivityFeedCursor,
  ActivityFeedFilters,
  ActivityFeedViewer,
  ActivityFeedSource,
  ActivityFeedType,
  ActivityFeedStats,
  ActivityFeedEntityType,
} from '@intelliflow/domain';
import {
  LEAD_ACTIVITY_TYPE_MAP,
  CONTACT_ACTIVITY_TYPE_MAP,
  OPPORTUNITY_EVENT_TYPE_MAP,
  TICKET_ACTIVITY_TYPE_MAP,
  sourceServesType,
  sourceTypeWhere,
} from './activity-feed-type-maps';
import { toTicketActivityItem } from './ticket-activity-item';

/** A viewer id no user has: with no viewer the feed shows only mail that belongs to nobody. */
const NO_VIEWER_ID = 'no-viewer:nobody';

/**
 * Lead label in the feed: person, then company, then email (#1223). Synced
 * COA leads carry a company and no person name, so the email was shown before.
 */
export function leadEntityLabel(lead: {
  firstName: string | null;
  lastName: string | null;
  company?: string | null;
  email: string;
}): string {
  const person = [lead.firstName, lead.lastName]
    .map((part) => part?.trim())
    .filter(Boolean)
    .join(' ');
  return person || lead.company?.trim() || lead.email;
}

export class PrismaActivityFeedRepository implements ActivityFeedRepositoryPort {
  /**
   * @param telemetry IFC-204: receives one measurement per source query and one per call.
   *   Optional: without it the repository measures nothing and behaves as before.
   */
  constructor(
    private readonly prisma: PrismaClient,
    private readonly telemetry?: ActivityFeedTelemetryPort
  ) {}

  /** Report one event. Telemetry can never fail or slow a feed response, so a throw is dropped. */
  private emit(event: Parameters<ActivityFeedTelemetryPort['record']>[0]): void {
    try {
      this.telemetry?.record(event);
    } catch {
      // A broken sink must not change the feed.
    }
  }

  /** Time one source query (performance.now) and report it, also when it fails. */
  private async timeSource<T>(
    operation: ActivityFeedOperation,
    tenantId: string,
    source: string,
    run: () => Promise<T>,
    rowsOf: (result: T) => number
  ): Promise<T> {
    const startedAt = performance.now();
    try {
      const result = await run();
      this.emit({
        event: 'activity_feed.source_query',
        tenantId,
        operation,
        source,
        durationMs: performance.now() - startedAt,
        rowCount: rowsOf(result),
        ok: true,
      });
      return result;
    } catch (error) {
      this.emit({
        event: 'activity_feed.source_query',
        tenantId,
        operation,
        source,
        durationMs: performance.now() - startedAt,
        rowCount: 0,
        ok: false,
      });
      throw error;
    }
  }

  /** Time a whole repository call: every source query it fans out to, end to end. */
  private async timeCall<T>(
    operation: ActivityFeedOperation,
    tenantId: string,
    sourceCount: number,
    run: () => Promise<T>,
    itemsOf: (result: T) => number
  ): Promise<T> {
    const startedAt = performance.now();
    try {
      const result = await run();
      this.emit({
        event: 'activity_feed.query',
        tenantId,
        operation,
        durationMs: performance.now() - startedAt,
        sourceCount,
        itemCount: itemsOf(result),
        ok: true,
      });
      return result;
    } catch (error) {
      this.emit({
        event: 'activity_feed.query',
        tenantId,
        operation,
        durationMs: performance.now() - startedAt,
        sourceCount,
        itemCount: 0,
        ok: false,
      });
      throw error;
    }
  }

  async getUnifiedFeed(
    tenantId: string,
    limit: number,
    cursor: ActivityFeedCursor | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    // Determine which sources to query
    const sourcesToQuery = filters.sources?.length
      ? filters.sources
      : ([
          'LEAD_ACTIVITY',
          'CONTACT_ACTIVITY',
          'OPPORTUNITY_EVENT',
          'TICKET_ACTIVITY',
          'EMAIL',
          'CALL',
          'CHAT',
        ] as ActivityFeedSource[]);

    // If filtering by entity type, only query relevant sources
    const filteredSources = filters.entityType
      ? this.filterSourcesByEntityType(sourcesToQuery, filters.entityType)
      : sourcesToQuery;

    // Build cursor condition for each query
    const cursorCondition = cursor ? { timestamp: cursor.timestamp, id: cursor.id } : null;

    // Execute all source queries in parallel, each one timed (IFC-204)
    return this.timeCall(
      'unified',
      tenantId,
      filteredSources.length,
      async () => {
        const queries = filteredSources.map((source) =>
          this.timeSource(
            'unified',
            tenantId,
            source,
            () => this.querySource(source, tenantId, limit, cursorCondition, filters),
            (rows) => rows.length
          )
        );

        const results = await Promise.all(queries);

        // Merge sort all results by timestamp DESC
        const merged = results.flat();
        merged.sort((a, b) => {
          const timeDiff = b.timestamp.getTime() - a.timestamp.getTime();
          if (timeDiff !== 0) return timeDiff;
          return b.id.localeCompare(a.id); // Deterministic tie-breaking
        });

        return merged.slice(0, limit);
      },
      (items) => items.length
    );
  }

  async getEntityFeed(
    tenantId: string,
    entityType: string,
    entityId: string,
    limit: number,
    cursor: ActivityFeedCursor | null,
    viewer?: ActivityFeedViewer
  ): Promise<UnifiedActivityItem[]> {
    const cursorCondition = cursor ? { timestamp: cursor.timestamp, id: cursor.id } : null;

    const filters: ActivityFeedFilters = {
      entityType: entityType as any,
      entityId,
      viewer,
    };

    // Determine which sources to query based on entity type
    const sources = this.getSourcesForEntityType(entityType);

    return this.timeCall(
      'entity',
      tenantId,
      sources.length,
      async () => {
        const queries = sources.map((source) =>
          this.timeSource(
            'entity',
            tenantId,
            source,
            () => this.querySource(source, tenantId, limit, cursorCondition, filters),
            (rows) => rows.length
          )
        );

        const results = await Promise.all(queries);
        const merged = results.flat();
        merged.sort((a, b) => {
          const timeDiff = b.timestamp.getTime() - a.timestamp.getTime();
          if (timeDiff !== 0) return timeDiff;
          return b.id.localeCompare(a.id);
        });

        return merged.slice(0, limit);
      },
      (items) => items.length
    );
  }

  // ---------------------------------------------------------------------------
  // IFC-203: Activity Feed Full-Text Search
  // ---------------------------------------------------------------------------

  async searchFeed(
    tenantId: string,
    query: string,
    limit: number,
    cursor: ActivityFeedCursor | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    // Determine which sources to query
    const sourcesToQuery = filters.sources?.length
      ? filters.sources
      : ([
          'LEAD_ACTIVITY',
          'CONTACT_ACTIVITY',
          'OPPORTUNITY_EVENT',
          'TICKET_ACTIVITY',
          'EMAIL',
          'CALL',
          'CHAT',
        ] as ActivityFeedSource[]);

    const filteredSources = filters.entityType
      ? this.filterSourcesByEntityType(sourcesToQuery, filters.entityType)
      : sourcesToQuery;

    const cursorCondition = cursor ? { timestamp: cursor.timestamp, id: cursor.id } : null;

    // Execute all source search queries in parallel, each one timed (IFC-204).
    // The search text is never part of a measurement.
    return this.timeCall(
      'search',
      tenantId,
      filteredSources.length,
      async () => {
        const queries = filteredSources.map((source) =>
          this.timeSource(
            'search',
            tenantId,
            source,
            () => this.searchSource(source, tenantId, query, limit, cursorCondition, filters),
            (rows) => rows.length
          )
        );

        const results = await Promise.all(queries);

        // Merge sort all results by timestamp DESC
        const merged = results.flat();
        merged.sort((a, b) => {
          const timeDiff = b.timestamp.getTime() - a.timestamp.getTime();
          if (timeDiff !== 0) return timeDiff;
          return b.id.localeCompare(a.id);
        });

        return merged.slice(0, limit);
      },
      (items) => items.length
    );
  }

  /** Build ILIKE search conditions for a set of fields. */
  private buildSearchConditions(query: string, fields: string[]): Record<string, unknown>[] {
    return fields.map((field) => ({
      [field]: { contains: query, mode: 'insensitive' },
    }));
  }

  /**
   * Search a single source table with ILIKE conditions.
   */
  private async searchSource(
    source: ActivityFeedSource,
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    switch (source) {
      case 'LEAD_ACTIVITY':
        return this.searchLeadActivities(tenantId, query, limit, cursor, filters);
      case 'CONTACT_ACTIVITY':
        return this.searchContactActivities(tenantId, query, limit, cursor, filters);
      case 'OPPORTUNITY_EVENT':
        return this.searchOpportunityEvents(tenantId, query, limit, cursor, filters);
      case 'TICKET_ACTIVITY':
        return this.searchTicketActivities(tenantId, query, limit, cursor, filters);
      case 'EMAIL':
        return this.searchEmailRecords(tenantId, query, limit, cursor, filters);
      case 'CALL':
        return this.searchCallRecords(tenantId, query, limit, cursor, filters);
      case 'CHAT':
        return this.searchChatMessages(tenantId, query, limit, cursor, filters);
      default:
        return [];
    }
  }

  private async searchLeadActivities(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [{ OR: this.buildSearchConditions(query, ['title', 'description', 'userName']) }],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { timestamp: { lt: cursor.timestamp } },
          { timestamp: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId) where.leadId = filters.entityId;
    where.AND.push(emailActivityWhere('lead', filters.viewer));

    const rows = await this.prisma.leadActivity.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: {
        lead: { select: { id: true, firstName: true, lastName: true, company: true, email: true } },
      },
    });

    return rows.map((r) => ({
      id: `lead_${r.id}`,
      source: 'LEAD_ACTIVITY' as const,
      type: LEAD_ACTIVITY_TYPE_MAP[r.type] || 'SYSTEM',
      title: r.title,
      description: r.description,
      timestamp: r.timestamp,
      actor: r.userName ? { id: r.userId, name: r.userName } : null,
      entity: r.lead
        ? {
            id: r.lead.id,
            type: 'LEAD' as const,
            name: leadEntityLabel(r.lead),
          }
        : null,
      metadata: {
        ...(r.metadata as Record<string, unknown> | null),
        ...(!r.lead && r.leadId ? { actionUrl: `/leads/${r.leadId}` } : {}),
      },
    }));
  }

  private async searchContactActivities(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [{ OR: this.buildSearchConditions(query, ['title', 'description', 'userName']) }],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { timestamp: { lt: cursor.timestamp } },
          { timestamp: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId) where.contactId = filters.entityId;
    where.AND.push(emailActivityWhere('contact', filters.viewer));

    const rows = await this.prisma.contactActivity.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { contact: { select: { id: true, firstName: true, lastName: true, email: true } } },
    });

    return rows.map((r) => ({
      id: `contact_${r.id}`,
      source: 'CONTACT_ACTIVITY' as const,
      type: CONTACT_ACTIVITY_TYPE_MAP[r.type] || 'SYSTEM',
      title: r.title,
      description: r.description,
      timestamp: r.timestamp,
      actor: r.userName ? { id: r.userId, name: r.userName } : null,
      entity: r.contact
        ? {
            id: r.contact.id,
            type: 'CONTACT' as const,
            name: `${r.contact.firstName} ${r.contact.lastName}`.trim() || r.contact.email,
          }
        : null,
      metadata: r.metadata as Record<string, unknown> | null,
    }));
  }

  private async searchOpportunityEvents(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [{ OR: this.buildSearchConditions(query, ['title', 'description']) }],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { timestamp: { lt: cursor.timestamp } },
          { timestamp: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId) where.opportunityId = filters.entityId;

    const rows = await this.prisma.activityEvent.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { opportunity: { select: { id: true, name: true } } },
    });

    const names = await this.userNamesFor(rows);

    return rows.map((r) => ({
      id: `opp_${r.id}`,
      source: 'OPPORTUNITY_EVENT' as const,
      type: OPPORTUNITY_EVENT_TYPE_MAP[r.type] || 'SYSTEM',
      title: r.title,
      description: r.description,
      timestamp: r.timestamp,
      actor: r.userId
        ? { id: r.userId, name: r.agentName || names.get(r.userId) || 'System' }
        : null,
      entity: r.opportunity
        ? { id: r.opportunity.id, type: 'OPPORTUNITY' as const, name: r.opportunity.name }
        : null,
      metadata:
        r.stageFrom || r.stageTo
          ? { stageFrom: r.stageFrom, stageTo: r.stageTo, confidenceScore: r.confidenceScore }
          : null,
    }));
  }

  private async searchTicketActivities(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [{ OR: this.buildSearchConditions(query, ['content', 'authorName']) }],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { timestamp: { lt: cursor.timestamp } },
          { timestamp: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId) where.ticketId = filters.entityId;

    const rows = await this.prisma.ticketActivity.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { ticket: { select: { id: true, subject: true, ticketNumber: true } } },
    });

    return rows.map(toTicketActivityItem);
  }

  private async searchEmailRecords(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [
        { OR: this.buildSearchConditions(query, ['subject', 'fromEmail', 'toEmail']) },
        await this.emailVisibility(tenantId, filters.viewer),
      ],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { createdAt: { lt: cursor.timestamp } },
          { createdAt: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId && filters.entityType === 'CONTACT') where.contactId = filters.entityId;

    const rows = await this.prisma.emailRecord.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });

    return rows.map((r) => ({
      id: `email_${r.id}`,
      source: 'EMAIL' as const,
      type: 'EMAIL' as const,
      title: r.subject,
      description: `From: ${r.fromEmail} → To: ${r.toEmail}`,
      timestamp: r.createdAt,
      actor: r.userId ? { id: r.userId, name: r.fromEmail } : null,
      entity: r.contactId ? { id: r.contactId, type: 'CONTACT' as const, name: r.toEmail } : null,
      metadata: {
        status: r.status,
        openCount: r.openCount,
        clickCount: r.clickCount,
        actionUrl: `/email/${r.id}`,
      },
    }));
  }

  private async searchCallRecords(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [{ OR: this.buildSearchConditions(query, ['contactName', 'userName', 'summary']) }],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { startedAt: { lt: cursor.timestamp } },
          { startedAt: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId && filters.entityType === 'CONTACT') where.contactId = filters.entityId;

    const rows = await this.prisma.callRecord.findMany({
      where,
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });

    return rows.map((r) => ({
      id: `call_${r.id}`,
      source: 'CALL' as const,
      type: 'CALL' as const,
      title:
        `${r.direction === 'inbound' ? 'Incoming' : 'Outgoing'} call` +
        (r.contactName ? ` with ${r.contactName}` : ''),
      description: r.summary || r.outcome || null,
      timestamp: r.startedAt,
      actor: r.userName ? { id: r.userId, name: r.userName } : null,
      entity: r.contactId
        ? { id: r.contactId, type: 'CONTACT' as const, name: r.contactName || r.toNumber }
        : null,
      metadata: {
        duration: r.duration,
        status: r.status,
        outcome: r.outcome,
        sentiment: r.sentiment,
      },
    }));
  }

  private async searchChatMessages(
    tenantId: string,
    query: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = {
      tenantId,
      AND: [{ OR: this.buildSearchConditions(query, ['content']) }],
    };
    if (cursor) {
      where.AND.push({
        OR: [
          { createdAt: { lt: cursor.timestamp } },
          { createdAt: cursor.timestamp, id: { lt: cursor.id } },
        ],
      });
    }
    if (filters.entityId && filters.entityType === 'CONTACT') {
      where.conversation = { contactId: filters.entityId };
    }

    const rows = await this.prisma.chatMessage.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: {
        conversation: { select: { id: true, contactName: true, contactId: true, subject: true } },
      },
    });

    return rows.map((r) => ({
      id: `chat_${r.id}`,
      source: 'CHAT' as const,
      type: 'CHAT' as const,
      title: r.conversation?.subject || 'Chat message',
      description: r.content.length > 200 ? r.content.slice(0, 200) + '...' : r.content,
      timestamp: r.createdAt,
      actor: { id: r.senderId, name: r.senderName },
      entity: r.conversation?.contactId
        ? {
            id: r.conversation.contactId,
            type: 'CONTACT' as const,
            name: r.conversation.contactName || 'Unknown',
          }
        : null,
      metadata: r.metadata as Record<string, unknown> | null,
    }));
  }

  // ---------------------------------------------------------------------------
  // Private: Source-specific query methods
  // ---------------------------------------------------------------------------

  private async querySource(
    source: ActivityFeedSource,
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const items = await (async (): Promise<UnifiedActivityItem[]> => {
      switch (source) {
        case 'LEAD_ACTIVITY':
          return this.queryLeadActivities(tenantId, limit, cursor, filters);
        case 'CONTACT_ACTIVITY':
          return this.queryContactActivities(tenantId, limit, cursor, filters);
        case 'OPPORTUNITY_EVENT':
          return this.queryOpportunityEvents(tenantId, limit, cursor, filters);
        case 'TICKET_ACTIVITY':
          return this.queryTicketActivities(tenantId, limit, cursor, filters);
        case 'EMAIL':
          return this.queryEmailRecords(tenantId, limit, cursor, filters);
        case 'CALL':
          return this.queryCallRecords(tenantId, limit, cursor, filters);
        case 'CHAT':
          return this.queryChatMessages(tenantId, limit, cursor, filters);
        default:
          return [];
      }
    })();

    // Normalize source rows first, then apply type filter on unified type values.
    if (!filters.types || filters.types.length === 0) {
      return items;
    }
    const allowedTypes = new Set(filters.types);
    return items.filter((item) => allowedTypes.has(item.type));
  }

  private async queryLeadActivities(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = { tenantId };
    if (cursor) {
      where.OR = [
        { timestamp: { lt: cursor.timestamp } },
        { timestamp: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId) where.leadId = filters.entityId;
    if (filters.after) where.timestamp = { ...where.timestamp, gte: filters.after };
    if (filters.before) where.timestamp = { ...where.timestamp, lte: filters.before };

    const typeWhere = sourceTypeWhere(LEAD_ACTIVITY_TYPE_MAP, filters.types);
    if (typeWhere === null) return [];
    where.AND = [...(typeWhere ? [typeWhere] : []), emailActivityWhere('lead', filters.viewer)];
    const rows = await this.prisma.leadActivity.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: {
        lead: { select: { id: true, firstName: true, lastName: true, company: true, email: true } },
      },
    });

    return rows.map((r) => ({
      id: `lead_${r.id}`,
      source: 'LEAD_ACTIVITY' as const,
      type: LEAD_ACTIVITY_TYPE_MAP[r.type] || 'SYSTEM',
      title: r.title,
      description: r.description,
      timestamp: r.timestamp,
      actor: r.userName ? { id: r.userId, name: r.userName } : null,
      entity: r.lead
        ? {
            id: r.lead.id,
            type: 'LEAD' as const,
            name: leadEntityLabel(r.lead),
          }
        : null,
      metadata: {
        ...(r.metadata as Record<string, unknown> | null),
        ...(!r.lead && r.leadId ? { actionUrl: `/leads/${r.leadId}` } : {}),
      },
    }));
  }

  private async queryContactActivities(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = { tenantId };
    if (cursor) {
      where.OR = [
        { timestamp: { lt: cursor.timestamp } },
        { timestamp: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId) where.contactId = filters.entityId;
    if (filters.after) where.timestamp = { ...where.timestamp, gte: filters.after };
    if (filters.before) where.timestamp = { ...where.timestamp, lte: filters.before };

    const typeWhere = sourceTypeWhere(CONTACT_ACTIVITY_TYPE_MAP, filters.types);
    if (typeWhere === null) return [];
    where.AND = [...(typeWhere ? [typeWhere] : []), emailActivityWhere('contact', filters.viewer)];
    const rows = await this.prisma.contactActivity.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { contact: { select: { id: true, firstName: true, lastName: true, email: true } } },
    });

    return rows.map((r) => ({
      id: `contact_${r.id}`,
      source: 'CONTACT_ACTIVITY' as const,
      type: CONTACT_ACTIVITY_TYPE_MAP[r.type] || 'SYSTEM',
      title: r.title,
      description: r.description,
      timestamp: r.timestamp,
      actor: r.userName ? { id: r.userId, name: r.userName } : null,
      entity: r.contact
        ? {
            id: r.contact.id,
            type: 'CONTACT' as const,
            name: `${r.contact.firstName} ${r.contact.lastName}`.trim() || r.contact.email,
          }
        : null,
      metadata: r.metadata as Record<string, unknown> | null,
    }));
  }

  private async queryOpportunityEvents(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = { tenantId };
    if (cursor) {
      where.OR = [
        { timestamp: { lt: cursor.timestamp } },
        { timestamp: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId) where.opportunityId = filters.entityId;
    if (filters.after) where.timestamp = { ...where.timestamp, gte: filters.after };
    if (filters.before) where.timestamp = { ...where.timestamp, lte: filters.before };

    const typeWhere = sourceTypeWhere(OPPORTUNITY_EVENT_TYPE_MAP, filters.types);
    if (typeWhere === null) return [];
    if (typeWhere) where.AND = [typeWhere];
    const rows = await this.prisma.activityEvent.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { opportunity: { select: { id: true, name: true } } },
    });

    const names = await this.userNamesFor(rows);

    return rows.map((r) => ({
      id: `opp_${r.id}`,
      source: 'OPPORTUNITY_EVENT' as const,
      type: OPPORTUNITY_EVENT_TYPE_MAP[r.type] || 'SYSTEM',
      title: r.title,
      description: r.description,
      timestamp: r.timestamp,
      actor: r.userId
        ? { id: r.userId, name: r.agentName || names.get(r.userId) || 'System' }
        : null,
      entity: r.opportunity
        ? { id: r.opportunity.id, type: 'OPPORTUNITY' as const, name: r.opportunity.name }
        : null,
      metadata:
        r.stageFrom || r.stageTo
          ? { stageFrom: r.stageFrom, stageTo: r.stageTo, confidenceScore: r.confidenceScore }
          : null,
    }));
  }

  /**
   * Display names for the people behind opportunity events (a stage move records who moved it).
   * An agent's own name wins, so only rows without one are looked up; a failed lookup leaves the
   * actor as "System" rather than hiding the entry.
   */
  private async userNamesFor(
    rows: ReadonlyArray<{ userId: string | null; agentName: string | null }>
  ): Promise<Map<string, string>> {
    const ids = [...new Set(rows.filter((r) => r.userId && !r.agentName).map((r) => r.userId!))];
    const names = new Map<string, string>();
    if (ids.length === 0) return names;
    try {
      const users = await this.prisma.user.findMany({
        where: { id: { in: ids } },
        select: { id: true, name: true },
      });
      for (const u of users) if (u.name) names.set(u.id, u.name);
    } catch {
      // keep "System": the feed still lists the entry
    }
    return names;
  }

  private async queryTicketActivities(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    const where: any = { tenantId };
    if (cursor) {
      where.OR = [
        { timestamp: { lt: cursor.timestamp } },
        { timestamp: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId) where.ticketId = filters.entityId;
    if (filters.after) where.timestamp = { ...where.timestamp, gte: filters.after };
    if (filters.before) where.timestamp = { ...where.timestamp, lte: filters.before };

    const typeWhere = sourceTypeWhere(TICKET_ACTIVITY_TYPE_MAP, filters.types);
    if (typeWhere === null) return [];
    if (typeWhere) where.AND = [typeWhere];
    const rows = await this.prisma.ticketActivity.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { ticket: { select: { id: true, subject: true, ticketNumber: true } } },
    });

    return rows.map(toTicketActivityItem);
  }

  private async queryEmailRecords(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    if (!sourceServesType('EMAIL', filters.types)) return [];
    const where: any = { tenantId, AND: [await this.emailVisibility(tenantId, filters.viewer)] };
    if (cursor) {
      where.OR = [
        { createdAt: { lt: cursor.timestamp } },
        { createdAt: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId && filters.entityType === 'CONTACT') where.contactId = filters.entityId;
    if (filters.after) where.createdAt = { ...where.createdAt, gte: filters.after };
    if (filters.before) where.createdAt = { ...where.createdAt, lte: filters.before };

    const rows = await this.prisma.emailRecord.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });

    return rows.map((r) => ({
      id: `email_${r.id}`,
      source: 'EMAIL' as const,
      type: 'EMAIL' as const,
      title: r.subject,
      description: `From: ${r.fromEmail} → To: ${r.toEmail}`,
      timestamp: r.createdAt,
      actor: r.userId ? { id: r.userId, name: r.fromEmail } : null,
      entity: r.contactId ? { id: r.contactId, type: 'CONTACT' as const, name: r.toEmail } : null,
      metadata: {
        status: r.status,
        openCount: r.openCount,
        clickCount: r.clickCount,
        actionUrl: `/email/${r.id}`,
      },
    }));
  }

  private async queryCallRecords(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    if (!sourceServesType('CALL', filters.types)) return [];
    const where: any = { tenantId };
    if (cursor) {
      where.OR = [
        { startedAt: { lt: cursor.timestamp } },
        { startedAt: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId && filters.entityType === 'CONTACT') where.contactId = filters.entityId;
    if (filters.after) where.startedAt = { ...where.startedAt, gte: filters.after };
    if (filters.before) where.startedAt = { ...where.startedAt, lte: filters.before };

    const rows = await this.prisma.callRecord.findMany({
      where,
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: limit,
    });

    return rows.map((r) => ({
      id: `call_${r.id}`,
      source: 'CALL' as const,
      type: 'CALL' as const,
      title:
        `${r.direction === 'inbound' ? 'Incoming' : 'Outgoing'} call` +
        (r.contactName ? ` with ${r.contactName}` : ''),
      description: r.summary || r.outcome || null,
      timestamp: r.startedAt,
      actor: r.userName ? { id: r.userId, name: r.userName } : null,
      entity: r.contactId
        ? { id: r.contactId, type: 'CONTACT' as const, name: r.contactName || r.toNumber }
        : null,
      metadata: {
        duration: r.duration,
        status: r.status,
        outcome: r.outcome,
        sentiment: r.sentiment,
      },
    }));
  }

  private async queryChatMessages(
    tenantId: string,
    limit: number,
    cursor: { timestamp: Date; id: string } | null,
    filters: ActivityFeedFilters
  ): Promise<UnifiedActivityItem[]> {
    if (!sourceServesType('CHAT', filters.types)) return [];
    const where: any = { tenantId };
    if (cursor) {
      where.OR = [
        { createdAt: { lt: cursor.timestamp } },
        { createdAt: cursor.timestamp, id: { lt: cursor.id } },
      ];
    }
    if (filters.entityId && filters.entityType === 'CONTACT') {
      where.conversation = { contactId: filters.entityId };
    }
    if (filters.after) where.createdAt = { ...where.createdAt, gte: filters.after };
    if (filters.before) where.createdAt = { ...where.createdAt, lte: filters.before };

    const rows = await this.prisma.chatMessage.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit,
      include: {
        conversation: { select: { id: true, contactName: true, contactId: true, subject: true } },
      },
    });

    return rows.map((r) => ({
      id: `chat_${r.id}`,
      source: 'CHAT' as const,
      type: 'CHAT' as const,
      title: r.conversation?.subject || 'Chat message',
      description: r.content.length > 200 ? r.content.slice(0, 200) + '...' : r.content,
      timestamp: r.createdAt,
      actor: { id: r.senderId, name: r.senderName },
      entity: r.conversation?.contactId
        ? {
            id: r.conversation.contactId,
            type: 'CONTACT' as const,
            name: r.conversation.contactName || 'Unknown',
          }
        : null,
      metadata: r.metadata as Record<string, unknown> | null,
    }));
  }

  // ---------------------------------------------------------------------------
  // IFC-202: Activity Feed Stats
  // ---------------------------------------------------------------------------

  /**
   * Get aggregate stats from the activity feed across all 7 source tables.
   * Runs queries in parallel via Promise.all (NF-005: No N+1).
   *
   * Risk mitigation (Risk #4): MVP accepts heap scan within time window for
   * type grouping — existing (tenantId, timestamp) indexes cover the time filter.
   * Consider (tenantId, type, timestamp) composite indexes if performance degrades.
   *
   * Risk mitigation (Risk #6): Slight count variance across 7 parallel queries
   * is acceptable for dashboard-level aggregates; cache mitigates variance.
   */
  async getStats(
    tenantId: string,
    windowStart: Date | null,
    windowEnd: Date,
    filters: {
      sources?: ActivityFeedSource[];
      entityType?: ActivityFeedEntityType;
      viewer?: ActivityFeedViewer;
    }
  ): Promise<ActivityFeedStats> {
    // Determine which sources to query
    let sourcesToQuery: ActivityFeedSource[] = [
      'LEAD_ACTIVITY',
      'CONTACT_ACTIVITY',
      'OPPORTUNITY_EVENT',
      'TICKET_ACTIVITY',
      'EMAIL',
      'CALL',
      'CHAT',
    ];

    if (filters.sources?.length) {
      sourcesToQuery = sourcesToQuery.filter((s) => filters.sources!.includes(s));
    }

    if (filters.entityType) {
      const validSources = this.getEntitySourceMapForStats()[filters.entityType] || [];
      sourcesToQuery = sourcesToQuery.filter((s) => validSources.includes(s));
    }

    // Type maps for tables that have a 'type' column
    const typeMaps: Partial<Record<ActivityFeedSource, Record<string, ActivityFeedType>>> = {
      LEAD_ACTIVITY: LEAD_ACTIVITY_TYPE_MAP,
      CONTACT_ACTIVITY: CONTACT_ACTIVITY_TYPE_MAP,
      OPPORTUNITY_EVENT: OPPORTUNITY_EVENT_TYPE_MAP,
      TICKET_ACTIVITY: TICKET_ACTIVITY_TYPE_MAP,
    };

    // Separate sources into two groups:
    //   - "grouped" tables (have a 'type' column): unified into ONE UNION ALL query (optimization)
    //   - "single-type" tables (EMAIL, CALL, CHAT): each returns one fixed feed type
    // Original pattern: 4 separate Prisma groupBy() calls → 4×~190ms = ~760ms
    // Optimized pattern: 1 $queryRaw UNION ALL → ~200ms (single round-trip)
    const groupedSources: ActivityFeedSource[] = [];
    const singleSources: ActivityFeedSource[] = [];

    for (const source of sourcesToQuery) {
      if (
        source === 'LEAD_ACTIVITY' ||
        source === 'CONTACT_ACTIVITY' ||
        source === 'OPPORTUNITY_EVENT' ||
        source === 'TICKET_ACTIVITY'
      ) {
        groupedSources.push(source);
      } else {
        singleSources.push(source);
      }
    }

    const sourceCountMap: Record<string, number> = {};
    const typeCountMap: Record<string, number> = {};

    const queries: Promise<void>[] = [];
    const timeStats = (source: string, run: () => Promise<void>) =>
      this.timeSource('stats', tenantId, source, run, () => 0);

    // OPTIMIZATION: Replace 4 separate groupBy queries with one UNION ALL $queryRaw.
    // Each arm of the UNION emits (source, type, count) rows so the result can be
    // processed identically to the old per-table rows, keeping the return shape intact.
    if (groupedSources.length > 0) {
      queries.push(
        timeStats('GROUPED', () =>
          this.buildUnionGroupByStatsQuery(
            groupedSources,
            tenantId,
            windowStart,
            windowEnd,
            typeMaps,
            sourceCountMap,
            typeCountMap,
            filters.viewer
          )
        )
      );
    }

    for (const source of singleSources) {
      queries.push(
        timeStats(source, () =>
          this.buildSingleTypeStatsQuery(
            source,
            tenantId,
            windowStart,
            windowEnd,
            sourceCountMap,
            typeCountMap,
            filters.viewer
          )
        )
      );
    }

    await this.timeCall(
      'stats',
      tenantId,
      queries.length,
      () => Promise.all(queries),
      () => 0
    );

    // Build bySource
    const bySource = Object.entries(sourceCountMap)
      .filter(([, count]) => count > 0)
      .map(([source, count]) => ({ source: source as ActivityFeedSource, count }));

    // Build byType
    const byType = Object.entries(typeCountMap)
      .filter(([, count]) => count > 0)
      .map(([type, count]) => ({ type: type as ActivityFeedType, count }));

    // Build byEntityType — derived from bySource using entitySourceMap
    const entitySourceMap = this.getEntitySourceMapForStats();
    const entityCountMap: Record<string, number> = {};
    for (const [entityType, entitySources] of Object.entries(entitySourceMap)) {
      let entityTotal = 0;
      for (const s of entitySources) {
        entityTotal += sourceCountMap[s] || 0;
      }
      if (entityTotal > 0) {
        entityCountMap[entityType] = entityTotal;
      }
    }
    const byEntityType = Object.entries(entityCountMap).map(([entityType, count]) => ({
      entityType: entityType as ActivityFeedEntityType,
      count,
    }));

    const total = Object.values(sourceCountMap).reduce((sum, c) => sum + c, 0);

    return { total, byType, bySource, byEntityType };
  }

  private buildTimeRangeWhere(
    tenantId: string,
    timestampField: string,
    windowStart: Date | null,
    windowEnd: Date
  ): Record<string, unknown> {
    const tsWhere: Record<string, unknown> = {};
    if (windowStart) tsWhere.gte = windowStart;
    tsWhere.lte = windowEnd;
    return { tenantId, [timestampField]: tsWhere };
  }

  /**
   * OPTIMIZATION (IFC-069 perf): Replace 4 separate `groupBy` Prisma calls
   * (each ~190ms) with a single UNION ALL $queryRaw that returns all
   * (source, type, count) rows in one database round-trip (~200ms).
   *
   * Original pattern (4 queries × ~190ms ≈ 760ms wall-clock, parallel):
   *   SELECT COUNT(*) FROM lead_activities      GROUP BY type  -- 191ms
   *   SELECT COUNT(*) FROM contact_activities   GROUP BY type  -- 191ms
   *   SELECT COUNT(*) FROM activity_events      GROUP BY type  -- 193ms
   *   SELECT COUNT(*) FROM ticket_activities    GROUP BY type  -- 193ms
   *
   * New pattern (1 query ≈ 200ms):
   *   SELECT 'LEAD_ACTIVITY' AS source, type, COUNT(*) AS count FROM lead_activities ...
   *   UNION ALL
   *   SELECT 'CONTACT_ACTIVITY', type, COUNT(*) FROM contact_activities ...
   *   UNION ALL
   *   ...
   *   GROUP BY source, type
   *
   * The return shape fed into sourceCountMap / typeCountMap is identical —
   * no callers are affected.
   */
  private async buildUnionGroupByStatsQuery(
    sources: ActivityFeedSource[],
    tenantId: string,
    windowStart: Date | null,
    windowEnd: Date,
    typeMaps: Partial<Record<ActivityFeedSource, Record<string, ActivityFeedType>>>,
    sourceCountMap: Record<string, number>,
    typeCountMap: Record<string, number>,
    viewer?: ActivityFeedViewer
  ): Promise<void> {
    // Map each source to its underlying Postgres table name
    const tableForSource: Record<string, string> = {
      LEAD_ACTIVITY: 'lead_activities',
      CONTACT_ACTIVITY: 'contact_activities',
      OPPORTUNITY_EVENT: 'activity_events',
      TICKET_ACTIVITY: 'ticket_activities',
    };

    // Build one arm of the UNION ALL per requested source.
    // Each arm: SELECT '<SOURCE>' AS source, type, COUNT(*) AS count FROM <table>
    //           WHERE "tenantId" = $1 AND timestamp [>= $2 AND] <= $3
    //           GROUP BY type
    //
    // We use Prisma.sql tagged-template fragments to safely interpolate the
    // tenantId parameter and date boundaries (prevents SQL injection), while
    // only the table/source names (validated against the static map above)
    // are interpolated as literals via Prisma.raw.
    // A lead's or contact's EMAIL entries are counted only for the people the viewer can see.
    const emailScope = (source: ActivityFeedSource): Prisma.Sql => {
      if (source === 'LEAD_ACTIVITY') return emailActivitySql('lead', tenantId, viewer);
      if (source === 'CONTACT_ACTIVITY') return emailActivitySql('contact', tenantId, viewer);
      return Prisma.empty;
    };
    const arms: Prisma.Sql[] = sources.map((source) => {
      const table = tableForSource[source];
      const timeCondition = windowStart
        ? Prisma.sql`AND "timestamp" >= ${windowStart} AND "timestamp" <= ${windowEnd}`
        : Prisma.sql`AND "timestamp" <= ${windowEnd}`;
      // Cast "type" to text: each table uses its own Postgres enum type
      // (LeadActivityType, ContactActivityType, etc.) and UNION ALL cannot
      // combine different enum types without an explicit text cast.
      return Prisma.sql`
        SELECT ${Prisma.raw(`'${source}'`)} AS source, "type"::text AS type, COUNT(*) AS count
        FROM ${Prisma.raw(`"${table}"`)}
        WHERE "tenantId" = ${tenantId}
          ${timeCondition}
          ${emailScope(source)}
        GROUP BY "type"`;
    });

    // Join arms with UNION ALL
    const unionSql = arms
      .slice(1)
      .reduce((acc, arm) => Prisma.sql`${acc} UNION ALL ${arm}`, arms[0]);

    const rows =
      await this.prisma.$queryRaw<Array<{ source: string; type: string; count: bigint }>>(unionSql);

    for (const row of rows) {
      const source = row.source as ActivityFeedSource;
      const count = Number(row.count); // BigInt from COUNT(*) → number
      const typeMap = typeMaps[source];
      const normalizedType: ActivityFeedType = typeMap ? (typeMap[row.type] ?? 'SYSTEM') : 'SYSTEM';

      sourceCountMap[source] = (sourceCountMap[source] || 0) + count;
      typeCountMap[normalizedType] = (typeCountMap[normalizedType] || 0) + count;
    }
  }

  private buildSingleTypeStatsQuery(
    source: ActivityFeedSource,
    tenantId: string,
    windowStart: Date | null,
    windowEnd: Date,
    sourceCountMap: Record<string, number>,
    typeCountMap: Record<string, number>,
    viewer?: ActivityFeedViewer
  ): Promise<void> {
    const modelName = this.getModelForSource(source);
    const timestampField = source === 'CALL' ? 'startedAt' : 'createdAt'; // EMAIL and CHAT both use createdAt
    let feedType: ActivityFeedType;
    if (source === 'EMAIL') feedType = 'EMAIL';
    else if (source === 'CALL') feedType = 'CALL';
    else feedType = 'CHAT';
    const where: any = this.buildTimeRangeWhere(tenantId, timestampField, windowStart, windowEnd);
    const counted =
      source === 'EMAIL'
        ? this.emailVisibility(tenantId, viewer).then((visible) => ({
            ...where,
            AND: [...(where.AND ?? []), visible],
          }))
        : Promise.resolve(where);
    return counted
      .then((scoped) => (this.prisma as any)[modelName].count({ where: scoped }))
      .then((count: number) => {
        sourceCountMap[source] = count;
        if (count > 0) {
          typeCountMap[feedType] = (typeCountMap[feedType] || 0) + count;
        }
      });
  }

  /**
   * Register #64: email rows are read through the mail visibility policy (packages/db). With no
   * viewer the feed is fail-closed: only mail that belongs to nobody in particular is shown.
   */
  private async emailVisibility(tenantId: string, viewer?: ActivityFeedViewer) {
    if (!viewer) return emailVisibilityWhere(NO_VIEWER_ID);
    const mailViewer: MailViewer = {
      tenantId,
      userId: viewer.userId,
      role: viewer.role ?? null,
      teamMemberIds: viewer.teamMemberIds ?? null,
    };
    return emailVisibilityWhere(
      viewer.userId,
      await loggedPersonalMailIds(this.prisma as never, mailViewer)
    );
  }

  private getModelForSource(source: ActivityFeedSource): string {
    const map: Record<ActivityFeedSource, string> = {
      LEAD_ACTIVITY: 'leadActivity',
      CONTACT_ACTIVITY: 'contactActivity',
      OPPORTUNITY_EVENT: 'activityEvent',
      TICKET_ACTIVITY: 'ticketActivity',
      EMAIL: 'emailRecord',
      CALL: 'callRecord',
      CHAT: 'chatMessage',
    };
    return map[source];
  }

  private getEntitySourceMapForStats(): Record<string, ActivityFeedSource[]> {
    return {
      LEAD: ['LEAD_ACTIVITY'],
      CONTACT: ['CONTACT_ACTIVITY', 'EMAIL', 'CALL', 'CHAT'],
      OPPORTUNITY: ['OPPORTUNITY_EVENT'],
      TICKET: ['TICKET_ACTIVITY'],
      ACCOUNT: ['CONTACT_ACTIVITY', 'OPPORTUNITY_EVENT'],
      TASK: [],
      CASE: [],
      DOCUMENT: [],
    };
  }

  // ---------------------------------------------------------------------------
  // Private: Helpers
  // ---------------------------------------------------------------------------

  private filterSourcesByEntityType(
    sources: ActivityFeedSource[],
    entityType: string
  ): ActivityFeedSource[] {
    const entitySourceMap: Record<string, ActivityFeedSource[]> = {
      LEAD: ['LEAD_ACTIVITY'],
      CONTACT: ['CONTACT_ACTIVITY', 'EMAIL', 'CALL', 'CHAT'],
      OPPORTUNITY: ['OPPORTUNITY_EVENT'],
      TICKET: ['TICKET_ACTIVITY'],
      ACCOUNT: ['CONTACT_ACTIVITY', 'OPPORTUNITY_EVENT'],
      // TODO: Add backing Prisma models (CaseActivity, TaskActivity, DocumentActivity)
      // then wire CASE_ACTIVITY/TASK_ACTIVITY/DOCUMENT_ACTIVITY sources here
      TASK: [],
      CASE: [],
      DOCUMENT: [],
    };
    const validSources = entitySourceMap[entityType] || sources;
    return sources.filter((s) => validSources.includes(s));
  }

  private getSourcesForEntityType(entityType: string): ActivityFeedSource[] {
    const entitySourceMap: Record<string, ActivityFeedSource[]> = {
      LEAD: ['LEAD_ACTIVITY'],
      CONTACT: ['CONTACT_ACTIVITY', 'EMAIL', 'CALL', 'CHAT'],
      OPPORTUNITY: ['OPPORTUNITY_EVENT'],
      TICKET: ['TICKET_ACTIVITY'],
      ACCOUNT: ['CONTACT_ACTIVITY', 'OPPORTUNITY_EVENT'],
      // TODO: Add backing Prisma models (CaseActivity, TaskActivity, DocumentActivity)
      // then wire CASE_ACTIVITY/TASK_ACTIVITY/DOCUMENT_ACTIVITY sources here
      TASK: [],
      CASE: [],
      DOCUMENT: [],
    };
    return entitySourceMap[entityType] || [];
  }
}
