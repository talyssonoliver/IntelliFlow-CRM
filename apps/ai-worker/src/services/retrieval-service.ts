/**
 * Retrieval Service with ACL Filters (IFC-155)
 *
 * Provides permissioned search across multiple data sources:
 * - Full-text search using PostgreSQL tsvector
 * - Vector/embedding search using pgvector
 * - ACL-based filtering for document access
 * - Relevance scoring and evaluation
 *
 * Security:
 * - All searches scoped to tenant
 * - ACL checks before returning results
 * - Audit logging for search operations
 *
 * Performance:
 * - Hybrid search combining BM25 + semantic similarity
 * - Result caching for frequent queries
 * - Chunked processing for large result sets
 */

import {
  PrismaClient,
  LeadStatus as PrismaLeadStatus,
  OpportunityStage as PrismaOpportunityStage,
  TicketStatus as PrismaTicketStatus,
} from '@intelliflow/db';
import { z } from 'zod';
import { isErasedEmail, normalizeSubjectEmail } from '@intelliflow/domain';
import { recordIdSchema } from '@intelliflow/validators/record-id';
import { EmbeddingChain } from '../chains/embedding.chain';
import { runWithHandledFallback } from '../lib/handled-fallback';
import { erasedSubjectEmails, restrictedEmails, type GuardPrisma } from '../lib/data-request-guard';
import { DEFAULT_RELEVANCE_CONFIG as CANONICAL_RELEVANCE_CONFIG } from '../config/relevance-config';
import type { ConversationRecordData, MessageRecordWithConversation } from '@intelliflow/domain';

// Simple type interfaces to avoid Prisma generic complexity
interface RolePermission {
  granted: boolean;
  permission: { name: string };
}

interface Role {
  name: string;
  permissions: RolePermission[];
}

interface UserRoleAssignment {
  role: Role;
}

interface UserPermission {
  permission: { name: string };
}

interface LeadRecord {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  company: string | null;
  title: string | null;
  status: string;
  score: number | null;
  source: string | null;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

interface ContactRecord {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  title: string | null;
  department: string | null;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
  account: { name: string } | null;
}

interface AccountRecord {
  id: string;
  name: string;
  website: string | null;
  industry: string | null;
  employees: number | null;
  description: string | null;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
}

interface OpportunityRecord {
  id: string;
  name: string;
  description: string | null;
  stage: string;
  value: { toString(): string };
  probability: number;
  ownerId: string;
  createdAt: Date;
  updatedAt: Date;
  account: { name: string };
  /** The deal's person, if any (PG-203 Q22: the deal follows its contact). */
  contact: { email: string } | null;
}

interface DocumentAclRecord {
  principalType: string;
  principalId: string;
  accessLevel: string;
}

interface CaseDocumentRecord {
  id: string;
  title: string;
  description: string | null;
  documentType: string;
  classification: string;
  status: string;
  versionMajor: number;
  versionMinor: number;
  versionPatch: number;
  createdBy: string;
  createdAt: Date;
  updatedAt: Date;
  acl: DocumentAclRecord[];
  // IFC-155: Search fields
  extractedText?: string | null;
  relatedCaseId?: string | null;
}

// IFC-155: FTS search result from PostgreSQL (reserved for future use)
export interface FTSSearchResult {
  id: string;
  title: string;
  description: string | null;
  rank: number;
  snippet: string;
}

// IFC-155: Vector search result from pgvector (reserved for future use)
export interface VectorSearchResult {
  id: string;
  title: string;
  description: string | null;
  similarity: number;
}

// IFC-155: Note search result from FTS
export interface NoteSearchResult {
  id: string;
  content: string;
  author: string;
  contactId: string;
  rank: number;
  snippet: string;
  createdAt: Date;
  updatedAt: Date;
}

// IFC-155: Contact note record for search (reserved for future use)
export interface ContactNoteRecord {
  id: string;
  content: string;
  author: string;
  contactId: string;
  tenantId: string;
  createdAt: Date;
  updatedAt: Date;
}

// ConversationRecord and MessageRecord types imported from @intelliflow/domain
// (ConversationRecordData, MessageRecordWithConversation)

interface TicketRecord {
  id: string;
  ticketNumber: string;
  subject: string;
  description: string | null;
  status: string;
  priority: string;
  slaStatus: string | null;
  contactName: string | null;
  contactEmail: string;
  contactId?: string | null;
  assigneeId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

// ============================================
// Types & Schemas
// ============================================

export const SearchConfigSchema = z.object({
  tenantId: z.string(),
  userId: z.string(),
  userRoles: z.array(z.string()).optional().default([]),
  query: z.string().min(1).max(1000),
  sources: z
    .array(
      z.enum([
        'leads',
        'contacts',
        'accounts',
        'opportunities',
        'documents',
        'notes',
        'conversations',
        'messages',
        'tickets',
      ])
    )
    .optional(),
  filters: z
    .object({
      dateRange: z
        .object({
          start: z.date().optional(),
          end: z.date().optional(),
        })
        .optional(),
      status: z.array(z.string()).optional(),
      owner: z.string().optional(),
      tags: z.array(z.string()).optional(),
      classification: z.array(z.string()).optional(),
      documentTypes: z.array(z.string()).optional(),
    })
    .optional(),
  // IFC-155: Case-scoped search
  caseId: recordIdSchema.optional(),
  searchType: z.enum(['fulltext', 'semantic', 'hybrid']).optional().default('hybrid'),
  limit: z.number().min(1).max(100).optional().default(20),
  offset: z.number().min(0).optional().default(0),
  includeMetadata: z.boolean().optional().default(true),
  minRelevanceScore: z.number().min(0).max(1).optional().default(0.3),
  // IFC-155: Semantic search threshold
  semanticThreshold: z.number().min(0).max(1).optional().default(0.7),
});

export type SearchConfig = z.infer<typeof SearchConfigSchema>;

export interface SearchResult {
  id: string;
  source: string;
  title: string;
  content: string;
  snippet: string;
  relevanceScore: number;
  metadata: Record<string, unknown>;
  acl: {
    viewableBy: string[];
    editableBy: string[];
  };
  createdAt: Date;
  updatedAt: Date;
}

export interface SearchResponse {
  results: SearchResult[];
  total: number;
  query: string;
  searchType: 'fulltext' | 'semantic' | 'hybrid';
  executionTimeMs: number;
  facets?: {
    sources: Record<string, number>;
    dateRanges: Record<string, number>;
  };
}

export interface ACLContext {
  userId: string;
  tenantId: string;
  roles: string[];
  permissions: string[];
}

// ============================================
// ACL Service
// ============================================

export class ACLService {
  constructor(private readonly prisma: PrismaClient) {}

  /**
   * Build ACL context for a user
   */
  async buildContext(userId: string, tenantId: string): Promise<ACLContext> {
    // Get user's roles and permissions
    const userRoles = await this.prisma.userRoleAssignment.findMany({
      where: {
        userId,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      include: {
        role: {
          include: {
            permissions: {
              include: {
                permission: true,
              },
            },
          },
        },
      },
    });

    const roles = userRoles.map((ur: UserRoleAssignment) => ur.role.name);
    const permissions = userRoles.flatMap((ur: UserRoleAssignment) =>
      ur.role.permissions
        .filter((rp: RolePermission) => rp.granted)
        .map((rp: RolePermission) => rp.permission.name)
    );

    // Get user-level permission overrides
    const userPermissions = await this.prisma.userPermission.findMany({
      where: {
        userId,
        granted: true,
        OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
      },
      include: {
        permission: true,
      },
    });

    const additionalPermissions = userPermissions.map((up: UserPermission) => up.permission.name);

    return {
      userId,
      tenantId,
      roles,
      permissions: [...new Set([...permissions, ...additionalPermissions])],
    };
  }

  /**
   * Check if user can access a resource
   */
  canAccess(
    context: ACLContext,
    resourceType: string,
    resourceOwnerId: string,
    requiredPermission: string = 'read'
  ): boolean {
    // Admin can access everything
    if (context.roles.includes('ADMIN')) {
      return true;
    }

    // Check if user has the required permission
    const permissionName = `${resourceType}:${requiredPermission}`;
    if (context.permissions.includes(permissionName)) {
      return true;
    }

    // Check if user owns the resource
    if (resourceOwnerId === context.userId) {
      return true;
    }

    // Check for team-level access (managers can see team resources)
    if (context.roles.includes('MANAGER')) {
      // In production, check if resourceOwner is in user's team
      return false; // Simplified for now
    }

    return false;
  }

  /**
   * Build ACL filter for SQL queries
   */
  buildACLFilter(context: ACLContext, resourceType: string): Record<string, unknown> {
    // Admin sees everything in tenant
    if (context.roles.includes('ADMIN')) {
      return { tenantId: context.tenantId };
    }

    // Check for global read permission
    if (context.permissions.includes(`${resourceType}:read`)) {
      return { tenantId: context.tenantId };
    }

    // Own-data permission and the default both mean "only own resources".
    return {
      tenantId: context.tenantId,
      [ownerFieldFor(resourceType)]: context.userId,
    };
  }
}

/**
 * The column that holds a resource's owner, per searched source. Conversation records (and
 * messages, filtered through their conversation) keep it in `userId` and tickets in
 * `assigneeId`; a filter on `ownerId` made Prisma reject every own-scope conversation search,
 * so the next best action agent ran without its RAG context (prod, 2026-11-12).
 */
const OWNER_FIELD_BY_SOURCE: Readonly<Record<string, string>> = {
  conversations: 'userId',
  messages: 'userId',
  tickets: 'assigneeId',
};

export function ownerFieldFor(resourceType: string): string {
  return OWNER_FIELD_BY_SOURCE[resourceType] ?? 'ownerId';
}

// ============================================
// Relevance Evaluator
// ============================================

export interface RelevanceConfig {
  // Weights for hybrid search
  fullTextWeight: number;
  semanticWeight: number;

  // Boosting factors
  titleBoost: number;
  recentBoost: number; // Boost for recent documents
  popularityBoost: number; // Boost for frequently accessed

  // Thresholds
  minScore: number;
  maxResults: number;

  // Decay settings
  dateDecayScale: number; // Days for half-life decay
  dateDecayOrigin: Date;
}

export const DEFAULT_RELEVANCE_CONFIG: RelevanceConfig = {
  fullTextWeight: CANONICAL_RELEVANCE_CONFIG.textWeight,
  semanticWeight: CANONICAL_RELEVANCE_CONFIG.semanticWeight,
  titleBoost: CANONICAL_RELEVANCE_CONFIG.titleBoost,
  recentBoost: 1.2,
  popularityBoost: 1.1,
  minScore: CANONICAL_RELEVANCE_CONFIG.minScore,
  maxResults: CANONICAL_RELEVANCE_CONFIG.maxPerSource,
  dateDecayScale: 30, // 30-day half-life
  dateDecayOrigin: new Date(),
};

/** Re-export canonical presets for consumer convenience */
export { RELEVANCE_PRESETS } from '../config/relevance-config';

export class RelevanceEvaluator {
  constructor(private readonly config: RelevanceConfig = DEFAULT_RELEVANCE_CONFIG) {}

  /**
   * Combine full-text and semantic scores
   */
  combineScores(fullTextScore: number, semanticScore: number): number {
    return fullTextScore * this.config.fullTextWeight + semanticScore * this.config.semanticWeight;
  }

  /**
   * Apply time decay to relevance score
   */
  applyTimeDecay(score: number, documentDate: Date): number {
    const daysSince = Math.max(
      0,
      (this.config.dateDecayOrigin.getTime() - documentDate.getTime()) / (1000 * 60 * 60 * 24)
    );

    // Exponential decay with configurable half-life
    const decayFactor = Math.exp((-Math.log(2) * daysSince) / this.config.dateDecayScale);

    return score * (1 + (this.config.recentBoost - 1) * decayFactor);
  }

  /**
   * Boost title matches
   */
  applyTitleBoost(score: number, queryTerms: string[], title: string): number {
    const titleLower = title.toLowerCase();
    const matchCount = queryTerms.filter((term) => titleLower.includes(term.toLowerCase())).length;

    if (matchCount > 0) {
      const matchRatio = matchCount / queryTerms.length;
      return score * (1 + (this.config.titleBoost - 1) * matchRatio);
    }

    return score;
  }

  /**
   * Calculate final relevance score with all factors
   */
  calculateFinalScore(
    fullTextScore: number,
    semanticScore: number,
    documentDate: Date,
    title: string,
    queryTerms: string[]
  ): number {
    let score = this.combineScores(fullTextScore, semanticScore);
    score = this.applyTimeDecay(score, documentDate);
    score = this.applyTitleBoost(score, queryTerms, title);

    return Math.min(1, Math.max(0, score));
  }

  /**
   * Filter and rank results
   */
  filterAndRank(results: SearchResult[], queryTerms: string[]): SearchResult[] {
    return results
      .map((result) => ({
        ...result,
        relevanceScore: this.calculateFinalScore(
          result.relevanceScore,
          result.relevanceScore, // In production, these would be separate
          result.updatedAt,
          result.title,
          queryTerms
        ),
      }))
      .filter((r) => r.relevanceScore >= this.config.minScore)
      .sort((a, b) => b.relevanceScore - a.relevanceScore)
      .slice(0, this.config.maxResults);
  }
}

// ============================================
// Retrieval Service
// ============================================

export class RetrievalService {
  private readonly aclService: ACLService;
  private readonly relevanceEvaluator: RelevanceEvaluator;
  private readonly embeddingChain: EmbeddingChain;
  private documentVectorColumn: Promise<boolean> | undefined;

  constructor(
    private readonly prisma: PrismaClient,
    relevanceConfig?: Partial<RelevanceConfig>,
    embeddingChain?: EmbeddingChain
  ) {
    this.aclService = new ACLService(prisma);
    this.relevanceEvaluator = new RelevanceEvaluator({
      ...DEFAULT_RELEVANCE_CONFIG,
      ...relevanceConfig,
    });
    // IFC-020: Inject EmbeddingChain for pgvector semantic search
    // GATE:no-null-fallback - Must use actual embeddings, not null fallback
    this.embeddingChain = embeddingChain || new EmbeddingChain();
  }

  /**
   * Execute a permissioned search across data sources
   */
  async search(config: SearchConfig): Promise<SearchResponse> {
    const startTime = Date.now();
    const validatedConfig = SearchConfigSchema.parse(config);

    // Build ACL context
    const aclContext = await this.aclService.buildContext(
      validatedConfig.userId,
      validatedConfig.tenantId
    );

    // Determine sources to search
    const sources = validatedConfig.sources || [
      'leads',
      'contacts',
      'accounts',
      'opportunities',
      'documents',
    ];

    // Execute searches in parallel
    const searchPromises = sources.map((source) =>
      this.searchSource(source, validatedConfig, aclContext)
    );

    const sourceResults = await Promise.all(searchPromises);
    const allResults = sourceResults.flat();

    // Parse query into terms for relevance calculation
    const queryTerms = validatedConfig.query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 2);

    // Apply relevance ranking
    const rankedResults = this.relevanceEvaluator.filterAndRank(allResults, queryTerms);

    // Apply pagination
    const paginatedResults = rankedResults.slice(
      validatedConfig.offset,
      validatedConfig.offset + validatedConfig.limit
    );

    // Build facets
    const facets = this.buildFacets(rankedResults);

    // Log search for audit
    await this.logSearch(validatedConfig, rankedResults.length, Date.now() - startTime);

    return {
      results: paginatedResults,
      total: rankedResults.length,
      query: validatedConfig.query,
      searchType: validatedConfig.searchType,
      executionTimeMs: Date.now() - startTime,
      facets,
    };
  }

  /**
   * PG-203 Q22: search results feed AI prompts (RAG), so an erased or restricted person's
   * record never comes back, whatever entity the prompt is about. Matched on the stored
   * address, normalised as the restriction key is.
   */
  private async withoutDataRequestSubjects(
    tenantId: string,
    results: SearchResult[],
    /** Result id → the address of the record it is linked to, checked as well (tickets). */
    linkedEmails: Map<string, string> = new Map()
  ): Promise<SearchResult[]> {
    if (results.length === 0) return results;
    const [restrictions, erasures] = await Promise.all([
      restrictedEmails(this.prisma as unknown as GuardPrisma, tenantId),
      erasedSubjectEmails(this.prisma as never, tenantId),
    ]);
    // Restrictions and completed erasures are keyed on the normalised address.
    const restricted = new Set([...restrictions, ...erasures].map((e) => normalizeSubjectEmail(e)));
    const blocked = (raw: string | undefined) => {
      const email = normalizeSubjectEmail(raw ?? '');
      return isErasedEmail(email) || restricted.has(email);
    };
    return results.filter(
      (result) =>
        !blocked(String(result.metadata?.['email'] ?? '')) && !blocked(linkedEmails.get(result.id))
    );
  }

  /**
   * Tickets keep the address they were raised with, and erasure leaves tickets for the admin's
   * checklist: the linked contact's current address (erased, or moved under a restriction) is
   * what says whether the person may be sent to a model. Used for the check only.
   */
  private async ticketContactEmails(
    tenantId: string,
    results: SearchResult[]
  ): Promise<Map<string, string>> {
    const contactIdByTicket = new Map<string, string>();
    for (const result of results) {
      const contactId = result.metadata?.['contactId'];
      if (typeof contactId === 'string' && contactId) contactIdByTicket.set(result.id, contactId);
    }
    const linked = new Map<string, string>();
    if (contactIdByTicket.size === 0) return linked;
    const contacts: Array<{ id: string; email: string }> = await this.prisma.contact.findMany({
      where: { tenantId, id: { in: [...new Set(contactIdByTicket.values())] } },
      select: { id: true, email: true },
    });
    const emailById = new Map(contacts.map((c) => [c.id, c.email]));
    for (const [ticketId, contactId] of contactIdByTicket) {
      const email = emailById.get(contactId);
      if (email !== undefined) linked.set(ticketId, email);
    }
    return linked;
  }

  /**
   * Search a specific data source
   */
  private async searchSource(
    source: string,
    config: SearchConfig,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    const aclFilter = this.aclService.buildACLFilter(aclContext, source);

    switch (source) {
      case 'leads':
        return this.withoutDataRequestSubjects(
          aclContext.tenantId,
          await this.searchLeads(config, aclFilter)
        );
      case 'contacts':
        return this.withoutDataRequestSubjects(
          aclContext.tenantId,
          await this.searchContacts(config, aclFilter)
        );
      case 'accounts':
        return this.searchAccounts(config, aclFilter);
      case 'opportunities':
        return this.withoutDataRequestSubjects(
          aclContext.tenantId,
          await this.searchOpportunities(config, aclFilter)
        );
      case 'documents':
        // IFC-155: Route to appropriate search method based on searchType
        return this.searchDocumentsDispatch(config, aclFilter, aclContext);
      case 'notes':
        // IFC-155: Search contact notes
        return this.searchNotes(config, aclFilter, aclContext);
      case 'conversations':
        return this.searchConversations(config, aclFilter);
      case 'messages':
        return this.searchMessages(config, aclFilter);
      case 'tickets': {
        const tickets = await this.searchTickets(config, aclFilter);
        return this.withoutDataRequestSubjects(
          aclContext.tenantId,
          tickets,
          await this.ticketContactEmails(aclContext.tenantId, tickets)
        );
      }
      default:
        return [];
    }
  }

  // ============================================
  // IFC-155: Enhanced Document Search Methods
  // ============================================

  /**
   * Dispatch document search based on searchType
   */
  private async searchDocumentsDispatch(
    config: SearchConfig,
    aclFilter: Record<string, unknown>,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    switch (config.searchType) {
      case 'fulltext':
        return this.searchDocumentsFTS(config, aclFilter, aclContext);
      case 'semantic':
        return this.searchDocumentsSemantic(config, aclFilter, aclContext);
      case 'hybrid':
      default:
        return this.searchDocumentsHybrid(config, aclFilter, aclContext);
    }
  }

  /**
   * Full-text search using PostgreSQL tsvector
   */
  private async searchDocumentsFTS(
    config: SearchConfig,
    _aclFilter: Record<string, unknown>,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    const { tenantId } = aclContext;
    const { query, caseId, limit = 20 } = config;

    // case_documents has no stored search_vector (no migration creates one, in production
    // either), so the vector is built here from the title and description. Reading a column
    // that is not there failed every document search, and with it all RAG context.
    // (If case_documents grows, add a GIN index on this to_tsvector expression.)
    // The optional case filter is part of the SQL text, not a nested query: a nested
    // $queryRaw runs as its own query and was bound as parameter $5 ("syntax error at or
    // near $5", 42601), which broke this fallback on 23-26/11/2026.
    const results = await this.prisma.$queryRaw<FTSSearchResult[]>`
      SELECT
        cd.id::text,
        cd.title,
        cd.description,
        ts_rank_cd(
          to_tsvector('english', COALESCE(cd.title, '') || ' ' || COALESCE(cd.description, '')),
          plainto_tsquery('english', ${query})
        )::float as rank,
        ts_headline('english',
          COALESCE(cd.title, '') || ' ' || COALESCE(cd.description, ''),
          plainto_tsquery('english', ${query}),
          'StartSel=<b>,StopSel=</b>,MaxWords=50,MinWords=20'
        ) as snippet
      FROM case_documents cd
      WHERE cd.tenant_id = ${tenantId}
        AND cd.deleted_at IS NULL
        AND cd.is_latest_version = true
        AND to_tsvector('english', COALESCE(cd.title, '') || ' ' || COALESCE(cd.description, ''))
          @@ plainto_tsquery('english', ${query})
        AND (${caseId ?? null}::text IS NULL OR cd.related_case_id = ${caseId ?? null}::text)
      ORDER BY rank DESC
      LIMIT ${limit}
    `;

    // Fetch full documents with ACL for filtering
    const docIds = results.map((r: FTSSearchResult) => r.id);
    if (docIds.length === 0) return [];

    const documents = await this.prisma.caseDocument.findMany({
      where: {
        id: { in: docIds },
        tenantId: tenantId,
      },
      include: { acl: true },
    });

    // Filter by ACL and map results
    return this.filterAndMapDocumentResults(documents as CaseDocumentRecord[], aclContext, results);
  }

  /**
   * True when case_documents has the `embedding` column the vector query reads. Asked once per
   * service, from the catalog, instead of letting the query fail: a failed query is an error
   * span in Grafana, and every search would have raised one. A client that cannot run the probe
   * (a test double) is assumed to have the column.
   */
  private documentVectorsAvailable(): Promise<boolean> {
    this.documentVectorColumn ??= this.probeDocumentVectorColumn();
    return this.documentVectorColumn;
  }

  private async probeDocumentVectorColumn(): Promise<boolean> {
    const client = this.prisma as unknown as {
      $queryRawUnsafe?: (sql: string) => Promise<Array<{ present: boolean }>>;
    };
    if (typeof client.$queryRawUnsafe !== 'function') return true;
    try {
      // A constant statement: nothing from a caller is in it.
      const rows = await client.$queryRawUnsafe(
        `SELECT EXISTS (SELECT 1 FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'case_documents'
             AND column_name = 'embedding') AS present`
      );
      return rows[0]?.present === true;
    } catch {
      // Could not ask (connection trouble): ask again on the next search, search by text now.
      this.documentVectorColumn = undefined;
      return false;
    }
  }

  /**
   * Semantic search using pgvector cosine similarity
   */
  private async searchDocumentsSemantic(
    config: SearchConfig,
    _aclFilter: Record<string, unknown>,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    const { tenantId } = aclContext;
    const { query, caseId, limit = 20, semanticThreshold = 0.7 } = config;

    // case_documents has no embedding column in the schema: a vector query would fail on it, so
    // documents are searched by full text until a migration adds one.
    if (!(await this.documentVectorsAvailable())) {
      return this.searchDocumentsFTS(config, _aclFilter, aclContext);
    }

    // Generate query embedding using embedding chain
    // For now, we use a placeholder - in production, call the embedding service
    const queryEmbedding = await this.generateQueryEmbedding(query);
    if (!queryEmbedding) {
      // Fallback to FTS if embedding generation fails
      return this.searchDocumentsFTS(config, _aclFilter, aclContext);
    }

    const embeddingStr = `[${queryEmbedding.join(',')}]`;

    // Execute vector similarity search
    const results = await this.prisma.$queryRaw<VectorSearchResult[]>`
      SELECT
        cd.id::text,
        cd.title,
        cd.description,
        (1 - (cd.embedding <=> ${embeddingStr}::vector))::float as similarity
      FROM case_documents cd
      WHERE cd.tenant_id = ${tenantId}
        AND cd.deleted_at IS NULL
        AND cd.is_latest_version = true
        AND cd.embedding IS NOT NULL
        AND (1 - (cd.embedding <=> ${embeddingStr}::vector)) >= ${semanticThreshold}
        AND (${caseId ?? null}::text IS NULL OR cd.related_case_id = ${caseId ?? null}::text)
      ORDER BY cd.embedding <=> ${embeddingStr}::vector
      LIMIT ${limit}
    `;

    // Fetch full documents with ACL for filtering
    const docIds = results.map((r: VectorSearchResult) => r.id);
    if (docIds.length === 0) return [];

    const documents = await this.prisma.caseDocument.findMany({
      where: {
        id: { in: docIds },
        tenantId: tenantId,
      },
      include: { acl: true },
    });

    // Filter by ACL and map results with semantic scores
    return this.filterAndMapDocumentResultsSemantic(
      documents as CaseDocumentRecord[],
      aclContext,
      results
    );
  }

  /**
   * Hybrid search combining FTS and semantic with RRF (Reciprocal Rank Fusion)
   */
  private async searchDocumentsHybrid(
    config: SearchConfig,
    aclFilter: Record<string, unknown>,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    // Without a vector column there is nothing to fuse: full text alone (see documentVectorsAvailable).
    if (!(await this.documentVectorsAvailable())) {
      return this.searchDocumentsFTS(config, aclFilter, aclContext);
    }

    // Execute both searches in parallel
    const [ftsResults, semanticResults] = await Promise.all([
      this.searchDocumentsFTS(config, aclFilter, aclContext),
      this.searchDocumentsSemantic(config, aclFilter, aclContext),
    ]);

    // Apply Reciprocal Rank Fusion (RRF) to combine results
    const k = 60; // RRF constant
    const scoreMap = new Map<string, { result: SearchResult; score: number }>();

    // Score FTS results
    ftsResults.forEach((result, rank) => {
      const rrf = 1 / (k + rank + 1);
      const existing = scoreMap.get(result.id);
      if (existing) {
        existing.score += rrf * this.relevanceEvaluator['config'].fullTextWeight;
      } else {
        scoreMap.set(result.id, {
          result,
          score: rrf * this.relevanceEvaluator['config'].fullTextWeight,
        });
      }
    });

    // Score semantic results
    semanticResults.forEach((result, rank) => {
      const rrf = 1 / (k + rank + 1);
      const existing = scoreMap.get(result.id);
      if (existing) {
        existing.score += rrf * this.relevanceEvaluator['config'].semanticWeight;
      } else {
        scoreMap.set(result.id, {
          result,
          score: rrf * this.relevanceEvaluator['config'].semanticWeight,
        });
      }
    });

    // Sort by combined score and return
    const combined = Array.from(scoreMap.values())
      .sort((a, b) => b.score - a.score)
      .map(({ result, score }) => ({
        ...result,
        relevanceScore: Math.min(1, score * 10), // Normalize to 0-1 range
      }));

    return combined.slice(0, config.limit);
  }

  /**
   * Search contact notes with FTS/semantic search
   */
  private async searchNotes(
    config: SearchConfig,
    _aclFilter: Record<string, unknown>,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    const { tenantId, userId, roles } = aclContext;
    const { query, limit = 20 } = config;

    // FTS search on notes
    const results = await this.prisma.$queryRaw<NoteSearchResult[]>`
      SELECT
        cn.id::text,
        cn.content,
        cn.author,
        cn."contactId" as "contactId",
        ts_rank_cd(cn.search_vector, plainto_tsquery('english', ${query}))::float as rank,
        ts_headline('english', cn.content, plainto_tsquery('english', ${query}),
          'StartSel=<b>,StopSel=</b>,MaxWords=50') as snippet,
        cn."createdAt" as "createdAt",
        cn."updatedAt" as "updatedAt"
      FROM contact_notes cn
      JOIN contacts c ON c.id = cn."contactId" AND c."tenantId" = cn."tenantId"
      WHERE cn."tenantId" = ${tenantId}
        AND cn.search_vector @@ plainto_tsquery('english', ${query})
        -- PG-203 Q22: notes on an erased or restricted person never reach an AI prompt.
        AND c.email NOT LIKE '%@erased.invalid'
        AND NOT EXISTS (
          SELECT 1 FROM processing_restrictions pr
          WHERE pr."tenantId" = cn."tenantId" AND pr."liftedAt" IS NULL
            AND pr."subjectEmail" = dsar_normalise_email(c.email)
        )
      ORDER BY rank DESC
      LIMIT ${limit}
    `;

    // Filter by ownership (user can see their own notes or if admin)
    const isAdmin = roles.includes('ADMIN');
    const filteredResults = isAdmin
      ? results
      : results.filter((r: NoteSearchResult) => r.author === userId);

    return filteredResults.map((note: NoteSearchResult) => ({
      id: note.id,
      source: 'notes',
      title: `Note on contact`,
      content: note.content,
      snippet: note.snippet || note.content.slice(0, 200),
      relevanceScore: Math.min(1, note.rank),
      metadata: {
        author: note.author,
        contactId: note.contactId,
      },
      acl: {
        viewableBy: [note.author],
        editableBy: [note.author],
      },
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
    }));
  }

  /**
   * Generate query embedding using EmbeddingChain (IFC-020)
   *
   * GATE:no-null-fallback - This method must return actual embeddings from
   * the EmbeddingChain, not null. Null is only returned on actual errors
   * (API failures, rate limits, etc.), not by default.
   */
  private async generateQueryEmbedding(query: string): Promise<number[] | null> {
    try {
      // IFC-020: Use actual EmbeddingChain for pgvector semantic search. A failure here is
      // handled below by falling back to FTS, so it is not an error span or an error log.
      const result = await runWithHandledFallback('embedding_to_fts', () =>
        this.embeddingChain.generateEmbedding({ text: query })
      );
      console.log(
        `[IFC-020] Embedding generated for query: ${query.slice(0, 50)}... (${result.dimensions} dimensions)`
      );
      return result.vector;
    } catch (error) {
      // GATE:no-null-fallback - Only fallback to FTS on actual errors
      // Log the error for debugging and monitoring. A handled fallback is a warning: the search
      // still returns full-text results (see lib/handled-fallback.ts).
      console.warn(
        '[IFC-020] Embedding generation failed, falling back to FTS:',
        error instanceof Error ? error.message : String(error)
      );
      return null;
    }
  }

  /**
   * Filter documents by ACL and map to search results (FTS)
   */
  private filterAndMapDocumentResults(
    documents: CaseDocumentRecord[],
    aclContext: ACLContext,
    ftsResults: FTSSearchResult[]
  ): SearchResult[] {
    const rankMap = new Map(ftsResults.map((r) => [r.id, r]));

    // Filter by ACL
    const accessibleDocs = documents.filter((doc: CaseDocumentRecord) => {
      const hasAccess = doc.acl.some(
        (acl: DocumentAclRecord) =>
          (acl.principalType === 'USER' && acl.principalId === aclContext.userId) ||
          (acl.principalType === 'ROLE' && aclContext.roles.includes(acl.principalId)) ||
          (acl.principalType === 'TENANT' && acl.principalId === aclContext.tenantId)
      );
      const isCreator = doc.createdBy === aclContext.userId;
      return hasAccess || isCreator || aclContext.roles.includes('ADMIN');
    });

    return accessibleDocs.map((doc: CaseDocumentRecord) => {
      const ftsResult = rankMap.get(doc.id);
      return {
        id: doc.id,
        source: 'documents',
        title: doc.title,
        content: doc.description || '',
        snippet:
          ftsResult?.snippet || this.generateSnippet(`${doc.title} ${doc.description || ''}`, ''),
        relevanceScore: ftsResult?.rank || 0,
        metadata: {
          documentType: doc.documentType,
          classification: doc.classification,
          status: doc.status,
          version: `${doc.versionMajor}.${doc.versionMinor}.${doc.versionPatch}`,
          caseId: doc.relatedCaseId,
        },
        acl: {
          viewableBy: doc.acl
            .filter((a: DocumentAclRecord) =>
              ['VIEW', 'COMMENT', 'EDIT', 'ADMIN'].includes(a.accessLevel)
            )
            .map((a: DocumentAclRecord) => a.principalId),
          editableBy: doc.acl
            .filter((a: DocumentAclRecord) => ['EDIT', 'ADMIN'].includes(a.accessLevel))
            .map((a: DocumentAclRecord) => a.principalId),
        },
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    });
  }

  /**
   * Filter documents by ACL and map to search results (Semantic)
   */
  private filterAndMapDocumentResultsSemantic(
    documents: CaseDocumentRecord[],
    aclContext: ACLContext,
    semanticResults: VectorSearchResult[]
  ): SearchResult[] {
    const similarityMap = new Map(semanticResults.map((r) => [r.id, r]));

    // Filter by ACL
    const accessibleDocs = documents.filter((doc: CaseDocumentRecord) => {
      const hasAccess = doc.acl.some(
        (acl: DocumentAclRecord) =>
          (acl.principalType === 'USER' && acl.principalId === aclContext.userId) ||
          (acl.principalType === 'ROLE' && aclContext.roles.includes(acl.principalId)) ||
          (acl.principalType === 'TENANT' && acl.principalId === aclContext.tenantId)
      );
      const isCreator = doc.createdBy === aclContext.userId;
      return hasAccess || isCreator || aclContext.roles.includes('ADMIN');
    });

    return accessibleDocs.map((doc: CaseDocumentRecord) => {
      const semanticResult = similarityMap.get(doc.id);
      return {
        id: doc.id,
        source: 'documents',
        title: doc.title,
        content: doc.description || '',
        snippet: this.generateSnippet(`${doc.title} ${doc.description || ''}`, ''),
        relevanceScore: semanticResult?.similarity || 0,
        metadata: {
          documentType: doc.documentType,
          classification: doc.classification,
          status: doc.status,
          version: `${doc.versionMajor}.${doc.versionMinor}.${doc.versionPatch}`,
          caseId: doc.relatedCaseId,
          searchType: 'semantic',
        },
        acl: {
          viewableBy: doc.acl
            .filter((a: DocumentAclRecord) =>
              ['VIEW', 'COMMENT', 'EDIT', 'ADMIN'].includes(a.accessLevel)
            )
            .map((a: DocumentAclRecord) => a.principalId),
          editableBy: doc.acl
            .filter((a: DocumentAclRecord) => ['EDIT', 'ADMIN'].includes(a.accessLevel))
            .map((a: DocumentAclRecord) => a.principalId),
        },
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
      };
    });
  }

  /**
   * Search leads with full-text
   */
  private async searchLeads(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const leads = await this.prisma.lead.findMany({
      where: {
        ...aclFilter,
        OR: [
          { email: { contains: config.query, mode: 'insensitive' } },
          { firstName: { contains: config.query, mode: 'insensitive' } },
          { lastName: { contains: config.query, mode: 'insensitive' } },
          { company: { contains: config.query, mode: 'insensitive' } },
          { title: { contains: config.query, mode: 'insensitive' } },
        ],
        ...(config.filters?.status
          ? { status: { in: config.filters.status as PrismaLeadStatus[] } }
          : {}),
      },
      take: 100, // Pre-filter limit
      orderBy: { updatedAt: 'desc' },
    });

    return (leads as LeadRecord[]).map((lead: LeadRecord) => ({
      id: lead.id,
      source: 'leads',
      title: `${lead.firstName || ''} ${lead.lastName || ''}`.trim() || lead.email,
      content: `${lead.email} - ${lead.company || 'No company'} - ${lead.title || 'No title'}`,
      snippet: this.generateSnippet(
        `${lead.email} ${lead.company || ''} ${lead.title || ''}`,
        config.query
      ),
      relevanceScore: this.calculateFullTextScore(
        config.query,
        `${lead.firstName} ${lead.lastName} ${lead.email} ${lead.company}`
      ),
      metadata: {
        email: lead.email,
        company: lead.company,
        status: lead.status,
        score: lead.score,
        source: lead.source,
      },
      acl: {
        viewableBy: [lead.ownerId],
        editableBy: [lead.ownerId],
      },
      createdAt: lead.createdAt,
      updatedAt: lead.updatedAt,
    }));
  }

  /**
   * Search contacts with full-text
   */
  private async searchContacts(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const contacts = await this.prisma.contact.findMany({
      where: {
        ...aclFilter,
        OR: [
          { email: { contains: config.query, mode: 'insensitive' } },
          { firstName: { contains: config.query, mode: 'insensitive' } },
          { lastName: { contains: config.query, mode: 'insensitive' } },
          { title: { contains: config.query, mode: 'insensitive' } },
          { department: { contains: config.query, mode: 'insensitive' } },
        ],
      },
      include: {
        account: true,
      },
      take: 100,
      orderBy: { updatedAt: 'desc' },
    });

    return (contacts as ContactRecord[]).map((contact: ContactRecord) => ({
      id: contact.id,
      source: 'contacts',
      title: `${contact.firstName} ${contact.lastName}`,
      content: `${contact.email} - ${contact.title || 'No title'} at ${contact.account?.name || 'No company'}`,
      snippet: this.generateSnippet(
        `${contact.firstName} ${contact.lastName} ${contact.email} ${contact.title || ''}`,
        config.query
      ),
      relevanceScore: this.calculateFullTextScore(
        config.query,
        `${contact.firstName} ${contact.lastName} ${contact.email} ${contact.title}`
      ),
      metadata: {
        email: contact.email,
        title: contact.title,
        department: contact.department,
        accountName: contact.account?.name,
      },
      acl: {
        viewableBy: [contact.ownerId],
        editableBy: [contact.ownerId],
      },
      createdAt: contact.createdAt,
      updatedAt: contact.updatedAt,
    }));
  }

  /**
   * Search accounts with full-text
   */
  private async searchAccounts(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const accounts = await this.prisma.account.findMany({
      where: {
        ...aclFilter,
        OR: [
          { name: { contains: config.query, mode: 'insensitive' } },
          { website: { contains: config.query, mode: 'insensitive' } },
          { industry: { contains: config.query, mode: 'insensitive' } },
          { description: { contains: config.query, mode: 'insensitive' } },
        ],
      },
      take: 100,
      orderBy: { updatedAt: 'desc' },
    });

    return (accounts as AccountRecord[]).map((account: AccountRecord) => ({
      id: account.id,
      source: 'accounts',
      title: account.name,
      content: `${account.website || ''} - ${account.industry || 'No industry'} - ${account.description || ''}`,
      snippet: this.generateSnippet(
        `${account.name} ${account.industry || ''} ${account.description || ''}`,
        config.query
      ),
      relevanceScore: this.calculateFullTextScore(config.query, account.name),
      metadata: {
        website: account.website,
        industry: account.industry,
        employees: account.employees,
      },
      acl: {
        viewableBy: [account.ownerId],
        editableBy: [account.ownerId],
      },
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    }));
  }

  /**
   * Search opportunities with full-text
   */
  private async searchOpportunities(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const opportunities = await this.prisma.opportunity.findMany({
      where: {
        ...aclFilter,
        // PG-074: archived and trashed deals are not retrieved as AI context
        archivedAt: null,
        deletedAt: null,
        OR: [
          { name: { contains: config.query, mode: 'insensitive' } },
          { description: { contains: config.query, mode: 'insensitive' } },
        ],
        ...(config.filters?.status
          ? { stage: { in: config.filters.status as PrismaOpportunityStage[] } }
          : {}),
      },
      include: {
        account: true,
        contact: { select: { email: true } },
      },
      take: 100,
      orderBy: { updatedAt: 'desc' },
    });

    return (opportunities as OpportunityRecord[]).map((opp: OpportunityRecord) => ({
      id: opp.id,
      source: 'opportunities',
      title: opp.name,
      content: `${opp.stage} - ${opp.account.name} - ${opp.description || ''}`,
      snippet: this.generateSnippet(`${opp.name} ${opp.description || ''}`, config.query),
      relevanceScore: this.calculateFullTextScore(config.query, opp.name),
      metadata: {
        stage: opp.stage,
        value: opp.value.toString(),
        probability: opp.probability,
        accountName: opp.account.name,
        // A deal with no contact has no address, which no restriction matches.
        email: opp.contact?.email ?? '',
      },
      acl: {
        viewableBy: [opp.ownerId],
        editableBy: [opp.ownerId],
      },
      createdAt: opp.createdAt,
      updatedAt: opp.updatedAt,
    }));
  }

  /**
   * Search documents with ACL check (reserved for IFC-155 - document search)
   * @internal Reserved for future implementation
   */
  // @ts-expect-error -- Reserved for IFC-155; method intentionally unused until document search is implemented
  private async _searchDocuments(
    config: SearchConfig,
    aclFilter: Record<string, unknown>,
    aclContext: ACLContext
  ): Promise<SearchResult[]> {
    // For documents, we need to check ACL more carefully
    const documents = await this.prisma.caseDocument.findMany({
      where: {
        tenantId: aclFilter.tenantId as string,
        deletedAt: null,
        isLatestVersion: true,
        OR: [
          { title: { contains: config.query, mode: 'insensitive' } },
          { description: { contains: config.query, mode: 'insensitive' } },
        ],
      },
      include: {
        acl: true,
      },
      take: 100,
      orderBy: { updatedAt: 'desc' },
    });

    // Filter by ACL
    const accessibleDocs = (documents as CaseDocumentRecord[]).filter((doc: CaseDocumentRecord) => {
      // Check if user has explicit access
      const hasAccess = doc.acl.some(
        (acl: DocumentAclRecord) =>
          (acl.principalType === 'USER' && acl.principalId === aclContext.userId) ||
          (acl.principalType === 'ROLE' && aclContext.roles.includes(acl.principalId)) ||
          (acl.principalType === 'TENANT' && acl.principalId === aclContext.tenantId)
      );

      // Check if user created the document
      const isCreator = doc.createdBy === aclContext.userId;

      return hasAccess || isCreator || aclContext.roles.includes('ADMIN');
    });

    return accessibleDocs.map((doc: CaseDocumentRecord) => ({
      id: doc.id,
      source: 'documents',
      title: doc.title,
      content: doc.description || '',
      snippet: this.generateSnippet(`${doc.title} ${doc.description || ''}`, config.query),
      relevanceScore: this.calculateFullTextScore(config.query, doc.title),
      metadata: {
        documentType: doc.documentType,
        classification: doc.classification,
        status: doc.status,
        version: `${doc.versionMajor}.${doc.versionMinor}.${doc.versionPatch}`,
      },
      acl: {
        viewableBy: doc.acl
          .filter((a: DocumentAclRecord) =>
            ['VIEW', 'COMMENT', 'EDIT', 'ADMIN'].includes(a.accessLevel)
          )
          .map((a: DocumentAclRecord) => a.principalId),
        editableBy: doc.acl
          .filter((a: DocumentAclRecord) => ['EDIT', 'ADMIN'].includes(a.accessLevel))
          .map((a: DocumentAclRecord) => a.principalId),
      },
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
    }));
  }

  /**
   * Search conversations
   */
  private async searchConversations(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const conversations = await this.prisma.conversationRecord.findMany({
      where: {
        ...aclFilter,
        status: { not: 'DELETED' },
        OR: [
          { title: { contains: config.query, mode: 'insensitive' } },
          { summary: { contains: config.query, mode: 'insensitive' } },
          { contextName: { contains: config.query, mode: 'insensitive' } },
        ],
      },
      take: 100,
      orderBy: { startedAt: 'desc' },
    });

    return (conversations as ConversationRecordData[]).map((conv: ConversationRecordData) => ({
      id: conv.id,
      source: 'conversations',
      title: conv.title || `Conversation ${conv.sessionId.slice(0, 8)}`,
      content: conv.summary || '',
      snippet: this.generateSnippet(`${conv.title || ''} ${conv.summary || ''}`, config.query),
      relevanceScore: this.calculateFullTextScore(
        config.query,
        `${conv.title || ''} ${conv.summary || ''}`
      ),
      metadata: {
        agentName: conv.agentName,
        channel: conv.channel,
        messageCount: conv.messageCount,
        status: conv.status,
      },
      acl: {
        viewableBy: [conv.userId],
        editableBy: [conv.userId],
      },
      createdAt: conv.createdAt,
      updatedAt: conv.updatedAt,
    }));
  }

  /**
   * Search messages within conversations
   */
  private async searchMessages(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const messages = await this.prisma.messageRecord.findMany({
      where: {
        conversation: {
          ...(aclFilter as { tenantId?: string }),
          status: { not: 'DELETED' },
        },
        content: { contains: config.query, mode: 'insensitive' },
      },
      include: {
        conversation: true,
      },
      take: 100,
      orderBy: { createdAt: 'desc' },
    });

    return (messages as MessageRecordWithConversation[]).map(
      (msg: MessageRecordWithConversation) => ({
        id: msg.id,
        source: 'messages',
        title: `Message in ${msg.conversation.title || 'conversation'}`,
        content: msg.content,
        snippet: this.generateSnippet(msg.content, config.query),
        relevanceScore: this.calculateFullTextScore(config.query, msg.content),
        metadata: {
          role: msg.role,
          conversationId: msg.conversationId,
          conversationTitle: msg.conversation.title,
        },
        acl: {
          viewableBy: [msg.conversation.userId],
          editableBy: [msg.conversation.userId],
        },
        createdAt: msg.createdAt,
        updatedAt: msg.createdAt,
      })
    );
  }

  /**
   * Search tickets
   */
  private async searchTickets(
    config: SearchConfig,
    aclFilter: Record<string, unknown>
  ): Promise<SearchResult[]> {
    const tickets = await this.prisma.ticket.findMany({
      where: {
        ...aclFilter,
        OR: [
          { ticketNumber: { contains: config.query, mode: 'insensitive' } },
          { subject: { contains: config.query, mode: 'insensitive' } },
          { description: { contains: config.query, mode: 'insensitive' } },
        ],
        ...(config.filters?.status
          ? { status: { in: config.filters.status as PrismaTicketStatus[] } }
          : {}),
      },
      take: 100,
      orderBy: { updatedAt: 'desc' },
    });

    return (tickets as TicketRecord[]).map((ticket: TicketRecord) => ({
      id: ticket.id,
      source: 'tickets',
      title: `${ticket.ticketNumber}: ${ticket.subject}`,
      content: ticket.description || '',
      snippet: this.generateSnippet(`${ticket.subject} ${ticket.description || ''}`, config.query),
      relevanceScore: this.calculateFullTextScore(config.query, ticket.subject),
      metadata: {
        ticketNumber: ticket.ticketNumber,
        status: ticket.status,
        priority: ticket.priority,
        slaStatus: ticket.slaStatus,
        contactName: ticket.contactName,
        email: ticket.contactEmail,
        contactId: ticket.contactId ?? null,
      },
      acl: {
        viewableBy: ticket.assigneeId ? [ticket.assigneeId] : [],
        editableBy: ticket.assigneeId ? [ticket.assigneeId] : [],
      },
      createdAt: ticket.createdAt,
      updatedAt: ticket.updatedAt,
    }));
  }

  /**
   * Calculate basic full-text relevance score
   */
  private calculateFullTextScore(query: string, content: string): number {
    const queryTerms = query.toLowerCase().split(/\s+/);
    const contentLower = content.toLowerCase();

    let matchCount = 0;
    let positionBonus = 0;

    for (const term of queryTerms) {
      if (contentLower.includes(term)) {
        matchCount++;
        // Bonus for early matches
        const position = contentLower.indexOf(term);
        positionBonus += 1 - position / contentLower.length;
      }
    }

    const termScore = matchCount / queryTerms.length;
    const normalizedPositionBonus = positionBonus / queryTerms.length;

    return Math.min(1, termScore * 0.7 + normalizedPositionBonus * 0.3);
  }

  /**
   * Generate a highlighted snippet
   */
  private generateSnippet(content: string, query: string, maxLength: number = 200): string {
    const queryTerms = query.toLowerCase().split(/\s+/);
    const contentLower = content.toLowerCase();

    // Find the first matching term position
    let bestPosition = contentLower.length;
    for (const term of queryTerms) {
      const pos = contentLower.indexOf(term);
      if (pos !== -1 && pos < bestPosition) {
        bestPosition = pos;
      }
    }

    // Extract snippet around the match
    const start = Math.max(0, bestPosition - 50);
    const end = Math.min(content.length, start + maxLength);

    let snippet = content.slice(start, end);

    // Add ellipsis if truncated
    if (start > 0) snippet = '...' + snippet;
    if (end < content.length) snippet = snippet + '...';

    return snippet;
  }

  /**
   * Build facets from results
   */
  private buildFacets(results: SearchResult[]): SearchResponse['facets'] {
    const sources: Record<string, number> = {};
    const dateRanges: Record<string, number> = {};

    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    for (const result of results) {
      // Source facets
      sources[result.source] = (sources[result.source] || 0) + 1;

      // Date range facets
      if (result.updatedAt >= dayAgo) {
        dateRanges['last24h'] = (dateRanges['last24h'] || 0) + 1;
      } else if (result.updatedAt >= weekAgo) {
        dateRanges['lastWeek'] = (dateRanges['lastWeek'] || 0) + 1;
      } else if (result.updatedAt >= monthAgo) {
        dateRanges['lastMonth'] = (dateRanges['lastMonth'] || 0) + 1;
      } else {
        dateRanges['older'] = (dateRanges['older'] || 0) + 1;
      }
    }

    return { sources, dateRanges };
  }

  /**
   * Log search for audit
   */
  private async logSearch(
    config: SearchConfig,
    resultCount: number,
    executionTimeMs: number
  ): Promise<void> {
    try {
      await this.prisma.auditLogEntry.create({
        data: {
          tenantId: config.tenantId,
          eventType: 'Search',
          eventId: `search_${Date.now()}`,
          actorType: 'USER',
          actorId: config.userId,
          resourceType: 'search',
          resourceId: 'global',
          action: 'READ',
          actionResult: 'SUCCESS',
          metadata: {
            query: config.query,
            sources: config.sources,
            searchType: config.searchType,
            resultCount,
            executionTimeMs,
          },
        },
      });
    } catch {
      // Don't fail search if audit logging fails
      console.error('Failed to log search audit');
    }
  }
}

// Export singleton factory
export function createRetrievalService(
  prisma: PrismaClient,
  relevanceConfig?: Partial<RelevanceConfig>,
  embeddingChain?: EmbeddingChain
): RetrievalService {
  return new RetrievalService(prisma, relevanceConfig, embeddingChain);
}

export default RetrievalService;
