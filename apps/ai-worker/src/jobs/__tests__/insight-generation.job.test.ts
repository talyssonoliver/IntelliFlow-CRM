/**
 * Insight Generation Job Tests
 *
 * Tests:
 * 1. Happy path: chain resolves → AIInsight rows created with correct fields
 * 2. Chain falls back to heuristic → rows still created with confidence: 40
 * 3. Prisma create throws → job fails cleanly for BullMQ retry
 * 4. Missing tenantId → validation error thrown immediately
 * 5. expiresAt is set to 24h from now on every created row
 * 6. dispatchScheduledInsights: batched user lookups (NP-005/006)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mockGenerateInsightsWithMeta = vi.hoisted(() => vi.fn());
const mockGenerateFallbackInsights = vi.hoisted(() => vi.fn());
const mockCreate = vi.hoisted(() => vi.fn());
const mockInsightUpdateMany = vi.hoisted(() => vi.fn());
const mockExecuteRaw = vi.hoisted(() => vi.fn(async () => 1));
const mockNotificationCreate = vi.hoisted(() => vi.fn());
const mockNotificationFindFirst = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
const mockTaskCreate = vi.hoisted(() => vi.fn());
const mockLeadAIInsightUpsert = vi.hoisted(() => vi.fn());
const mockContactAIInsightUpsert = vi.hoisted(() => vi.fn());
const mockUserFindMany = vi.hoisted(() => vi.fn());
const mockLeadGroupBy = vi.hoisted(() => vi.fn());
const mockOpportunityFindMany = vi.hoisted(() => vi.fn());
const mockLeadFindMany = vi.hoisted(() => vi.fn());
const mockTaskCount = vi.hoisted(() => vi.fn());
const mockContactFindMany = vi.hoisted(() => vi.fn());
const mockQueueAdd = vi.hoisted(() => vi.fn());
const mockQueueClose = vi.hoisted(() => vi.fn());
const mockLogAIAgentAction = vi.hoisted(() => vi.fn(() => Promise.resolve()));

// PG-203 #1002: every person eligible here; the blocked paths have their own tests.
vi.mock('../../lib/data-request-guard', async (importOriginal) =>
  (await import('../../test/mocks/data-request-guard.mock')).passThroughGuard(
    await importOriginal()
  )
);

vi.mock('../..//chains/insight-generation.chain', () => {
  class InsightGenerationChain {
    generateInsightsWithMeta = mockGenerateInsightsWithMeta;
    generateFallbackInsights = mockGenerateFallbackInsights;
  }
  return {
    getInsightGenerationChain: () => new InsightGenerationChain(),
    InsightGenerationChain,
  };
});

vi.mock('bullmq', () => {
  // Must use a real constructor function (not an arrow fn) so `new Queue()` works.
  function MockQueue(this: any) {
    this.add = (...args: any[]) => mockQueueAdd(...args);
    this.close = (...args: any[]) => mockQueueClose(...args);
  }
  return { Queue: MockQueue };
});

vi.mock('@intelliflow/db', () => ({
  prisma: {
    $executeRaw: (...args: any[]) => mockExecuteRaw(...args),
    aIInsight: {
      create: (...args: any[]) => mockCreate(...args),
      findFirst: () => Promise.resolve(null),
      updateMany: (...args: any[]) => mockInsightUpdateMany(...args),
    },
    notification: {
      create: (...args: any[]) => mockNotificationCreate(...args),
      findFirst: (...args: any[]) => (mockNotificationFindFirst as any)(...args),
    },
    task: {
      create: (...args: any[]) => mockTaskCreate(...args),
      count: (...args: any[]) => mockTaskCount(...args),
    },
    leadAIInsight: {
      findUnique: vi.fn(async () => null),
      upsert: (...args: any[]) => mockLeadAIInsightUpsert(...args),
    },
    contactAIInsight: {
      upsert: (...args: any[]) => mockContactAIInsightUpsert(...args),
    },
    user: {
      findMany: (...args: any[]) => mockUserFindMany(...args),
    },
    lead: {
      groupBy: (...args: any[]) => mockLeadGroupBy(...args),
      findMany: (...args: any[]) => mockLeadFindMany(...args),
    },
    opportunity: {
      findMany: (...args: any[]) => mockOpportunityFindMany(...args),
    },
    contact: {
      findMany: (...args: any[]) => mockContactFindMany(...args),
    },
  },
}));

vi.mock('../../utils/audit-log', () => ({
  logAIAgentAction: (...args: any[]) => mockLogAIAgentAction(...args),
}));

import {
  processInsightJob,
  SCHEDULED_INSIGHT_JOB_NAME,
  InsightJobDataSchema,
  type InsightJobData,
} from '../insight-generation.job';
import type { GeneratedInsight } from '../../chains/insight-generation.chain';

function createInsight(overrides: Partial<GeneratedInsight> = {}): GeneratedInsight {
  return {
    entityId: 'deal-1',
    entityType: 'opportunity',
    type: 'warning',
    title: 'Deal at Risk',
    description: 'Follow up with the buyer.',
    suggestedActions: ['Schedule a call'],
    confidence: 0.85,
    priority: 'medium',
    reasoning: 'Recent inactivity detected.',
    ...overrides,
  };
}

function createMockJob(data: Partial<InsightJobData> = {}) {
  const fullData: InsightJobData = {
    tenantId: '00000000-0000-4000-a000-000000000001',
    userId: 'user-001',
    dealsAtRisk: [],
    hotLeads: [],
    overdueTasksCount: 0,
    staleContacts: [],
    ...data,
  };

  return {
    id: 'job-123',
    data: fullData,
    updateProgress: vi.fn(),
    extendLock: vi.fn().mockResolvedValue(undefined),
    token: 'mock-lock-token',
    queueName: 'ai-insights',
  } as any;
}

describe('processInsightJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();

    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [createInsight()],
      source: 'llm',
      executionTimeMs: 25,
    });
    mockGenerateFallbackInsights.mockImplementation((input: InsightJobData) => {
      if (input.dealsAtRisk.length > 0) {
        return [
          createInsight({
            entityId: input.dealsAtRisk[0].id,
            entityType: 'opportunity',
            title: `Deal at Risk: ${input.dealsAtRisk[0].name}`,
            confidence: 0.4,
            priority: 'high',
          }),
        ];
      }

      if (input.overdueTasksCount > 0) {
        return [
          createInsight({
            entityId: null,
            entityType: 'task',
            type: 'reminder',
            title: `${input.overdueTasksCount} Overdue Tasks`,
            confidence: 0.4,
            priority: 'medium',
          }),
        ];
      }

      return [
        createInsight({
          entityId: null,
          entityType: null,
          type: 'achievement',
          priority: 'low',
          confidence: 0.4,
        }),
      ];
    });

    mockCreate.mockResolvedValue({ id: 'insight-1', createdAt: new Date('2026-11-26T12:00:00Z') });
    mockInsightUpdateMany.mockResolvedValue({ count: 0 });
    mockNotificationCreate.mockResolvedValue({ id: 'notification-1' });
    mockTaskCreate.mockResolvedValue({ id: 'task-1' });
    mockLeadAIInsightUpsert.mockResolvedValue({ id: 'lead-insight-1' });
    mockContactAIInsightUpsert.mockResolvedValue({ id: 'contact-insight-1' });
  });

  it('should create AIInsight rows with correct fields on happy path', async () => {
    const job = createMockJob({
      dealsAtRisk: [{ id: 'deal-1', name: 'Enterprise Deal', daysSinceUpdate: 20 }],
      hotLeads: [{ id: 'lead-1', name: 'Jane Smith', score: 90, company: 'Acme' }],
    });

    const result = await processInsightJob(job);

    expect(result.insightsCreated).toBeGreaterThan(0);
    expect(result.processedAt).toBeDefined();
    expect(result.processingTimeMs).toBeGreaterThanOrEqual(0);

    // Verify Prisma create was called with correct structure
    expect(mockCreate).toHaveBeenCalled();
    const firstCall = mockCreate.mock.calls[0][0];
    expect(firstCall.data.tenantId).toBe('00000000-0000-4000-a000-000000000001');
    expect(firstCall.data.status).toBe('NEW');
    expect(firstCall.data.expiresAt).toBeInstanceOf(Date);
    expect(firstCall.data.metadata).toHaveProperty('userId', 'user-001');
  });

  it('supersedes older open insights of the same user for the same entity, any type', async () => {
    // Owner 21/11: three "Opportunity" insights for one lead, each worded differently by the
    // model, so the old exact-title check never matched.
    const job = createMockJob({
      dealsAtRisk: [{ id: 'deal-1', name: 'Enterprise Deal', daysSinceUpdate: 20 }],
    });
    await processInsightJob(job);

    expect(mockInsightUpdateMany).toHaveBeenCalledTimes(1);
    const { where, data } = mockInsightUpdateMany.mock.calls[0][0];
    expect(where).toMatchObject({
      tenantId: '00000000-0000-4000-a000-000000000001',
      entityType: 'opportunity',
      entityId: 'deal-1',
      // Every other open insight about the record: the per-record lock makes writes serial,
      // so the last one written stays open (codex 27/11).
      id: { not: 'insight-1' },
      // An insight the user ACTED_ON keeps that record (codex review 26/11).
      status: { in: ['NEW', 'VIEWED'] },
      metadata: { path: ['userId'], equals: 'user-001' },
    });
    expect(where).not.toHaveProperty('type');
    expect(where).not.toHaveProperty('createdAt');
    expect(where).not.toHaveProperty('OR');
    expect(data).toEqual({ status: 'EXPIRED' });
  });

  it('writes an insight about a record under that user and record lock (codex 27/11)', async () => {
    mockExecuteRaw.mockClear();
    const job = createMockJob({
      dealsAtRisk: [{ id: 'deal-1', name: 'Enterprise Deal', daysSinceUpdate: 20 }],
    });
    await processInsightJob(job);

    const lockCall = mockExecuteRaw.mock.calls.find((c: unknown[]) =>
      String((c[0] as string[]).join('?')).includes('pg_advisory_xact_lock')
    );
    expect(lockCall).toBeDefined();
    expect(lockCall?.[1]).toBe(
      'insight:00000000-0000-4000-a000-000000000001:user-001:opportunity:deal-1'
    );
    // The lock comes before the duplicate check and the insert.
    expect(mockExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreate.mock.invocationCallOrder[mockCreate.mock.invocationCallOrder.length - 1]
    );
  });

  it('supersedes nothing for an insight that is not about one entity', async () => {
    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [createInsight({ entityId: null, entityType: null, type: 'achievement' })],
      source: 'llm',
      executionTimeMs: 5,
    });
    await processInsightJob(createMockJob({ overdueTasksCount: 0 }));
    expect(mockInsightUpdateMany).not.toHaveBeenCalled();
  });

  it('a heuristic fallback insight never supersedes a model-written one', async () => {
    mockGenerateInsightsWithMeta.mockRejectedValue(new Error('LLM down'));
    await processInsightJob(
      createMockJob({ dealsAtRisk: [{ id: 'deal-1', name: 'Test Deal', daysSinceUpdate: 15 }] })
    );
    expect(mockCreate).toHaveBeenCalled();
    expect(mockInsightUpdateMany).not.toHaveBeenCalled();
  });

  it('should create rows with confidence 40 when chain falls back to heuristics', async () => {
    mockGenerateInsightsWithMeta.mockRejectedValue(new Error('LLM down'));

    const job = createMockJob({
      dealsAtRisk: [{ id: 'deal-1', name: 'Test Deal', daysSinceUpdate: 15 }],
    });

    const result = await processInsightJob(job);

    expect(result.insightsCreated).toBeGreaterThan(0);

    // Fallback heuristics use confidence 0.4 -> rounded to 40 in DB
    const createCalls = mockCreate.mock.calls;
    createCalls.forEach((call: any[]) => {
      const data = call[0].data;
      expect(data.confidence).toBe(40);
    });
  });

  it('should fail cleanly when Prisma create throws', async () => {
    mockCreate.mockRejectedValue(new Error('Database connection failed'));

    const job = createMockJob({
      dealsAtRisk: [{ id: 'deal-1', name: 'Failing Deal', daysSinceUpdate: 18 }],
    });

    await expect(processInsightJob(job)).rejects.toThrow('Database connection failed');
  });

  it('should throw validation error when tenantId is missing', async () => {
    const job = {
      id: 'job-bad',
      data: {
        userId: 'user-001',
        dealsAtRisk: [],
        hotLeads: [],
        overdueTasksCount: 0,
        staleContacts: [],
      },
      updateProgress: vi.fn(),
      extendLock: vi.fn().mockResolvedValue(undefined),
      token: 'mock-lock-token',
    } as any;

    await expect(processInsightJob(job)).rejects.toThrow();
  });

  it('should set expiresAt to 24h from now on created rows', async () => {
    const beforeTime = Date.now();

    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [
        createInsight({
          entityId: null,
          entityType: 'task',
          type: 'reminder',
          priority: 'medium',
        }),
      ],
      source: 'llm',
      executionTimeMs: 25,
    });

    const job = createMockJob({
      overdueTasksCount: 5,
    });

    await processInsightJob(job);

    const afterTime = Date.now();

    // Verify expiresAt is approximately 24h from now
    const createCalls = mockCreate.mock.calls;
    expect(createCalls.length).toBeGreaterThan(0);

    createCalls.forEach((call: any[]) => {
      const expiresAt = call[0].data.expiresAt as Date;
      const expiresAtMs = expiresAt.getTime();
      const expectedMin = beforeTime + 24 * 60 * 60 * 1000 - 1000; // 1s tolerance
      const expectedMax = afterTime + 24 * 60 * 60 * 1000 + 1000;
      expect(expiresAtMs).toBeGreaterThanOrEqual(expectedMin);
      expect(expiresAtMs).toBeLessThanOrEqual(expectedMax);
    });
  });
});

describe('InsightJobDataSchema', () => {
  it('should validate valid job data', () => {
    const result = InsightJobDataSchema.safeParse({
      tenantId: '00000000-0000-4000-a000-000000000001',
      userId: 'user-1',
      dealsAtRisk: [],
      hotLeads: [],
      overdueTasksCount: 0,
      staleContacts: [],
    });
    expect(result.success).toBe(true);
  });

  it('should reject missing required fields', () => {
    const result = InsightJobDataSchema.safeParse({
      userId: 'user-1',
    });
    expect(result.success).toBe(false);
  });

  it('should reject an unsafe tenantId', () => {
    const result = InsightJobDataSchema.safeParse({
      tenantId: 'not a/valid id',
      userId: 'user-1',
      dealsAtRisk: [],
      hotLeads: [],
      overdueTasksCount: 0,
      staleContacts: [],
    });
    expect(result.success).toBe(false);
  });
});

/** Answers a notification query from a list, for the conditions the job uses. */
function matches(row: any, where: any): boolean {
  return Object.entries(where).every(([key, want]: [string, any]) => {
    if (key === 'OR') return want.some((w: any) => matches(row, w));
    const have = row[key];
    if (want === null || typeof want !== 'object') return have === want;
    if (want.in) return want.in.includes(have);
    if (want.gte) return have >= want.gte;
    if (want.path) return want.path.reduce((v: any, k: string) => v?.[k], have) === want.equals;
    throw new Error(`condition not known to this test: ${key}`);
  });
}

describe('processInsightJob — which earlier notice holds a new one back', () => {
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const earlier = (over: Record<string, unknown> = {}) => ({
    tenantId: '00000000-0000-4000-a000-000000000001',
    recipientId: 'user-001',
    status: 'READ',
    subject: 'Another wording',
    sourceType: 'ai_insight',
    sourceId: 'lead-1',
    metadata: { insightType: 'opportunity' },
    createdAt: daysAgo(1),
    ...over,
  });
  const runWith = async (rows: unknown[], insight: Partial<GeneratedInsight> = {}) => {
    mockNotificationFindFirst.mockImplementation(
      (async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null) as any
    );
    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [
        createInsight({
          entityId: 'lead-1',
          entityType: 'lead',
          type: 'opportunity',
          title: 'Lead is ready for a quote',
          priority: 'high',
          ...insight,
        }),
      ],
      source: 'llm',
      executionTimeMs: 25,
    });
    await processInsightJob(
      createMockJob({ hotLeads: [{ id: 'lead-1', name: 'Test Lead', score: 90, company: 'Acme' }] })
    );
    return mockNotificationCreate.mock.calls.length;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['ENABLE_AI_INSIGHTS_JOB'];
    mockCreate.mockResolvedValue({ id: 'insight-1', createdAt: new Date() });
    mockInsightUpdateMany.mockResolvedValue({ count: 0 });
    mockNotificationCreate.mockResolvedValue({ id: 'notification-1' });
    mockLeadAIInsightUpsert.mockResolvedValue({ id: 'lead-insight-1' });
  });
  afterEach(() => {
    mockNotificationFindFirst.mockImplementation(async () => null);
  });

  it('a notice of another kind about the lead does not', async () => {
    expect(await runWith([earlier({ sourceType: 'lead_score', metadata: {} })])).toBe(1);
  });

  it('the same kind of insight about the lead in the last week does, whatever its wording', async () => {
    expect(await runWith([earlier()])).toBe(0);
  });

  it('the same insight at the next run does: the notice the job wrote itself is found', async () => {
    expect(await runWith([])).toBe(1);
    const written = { ...mockNotificationCreate.mock.calls[0][0].data, createdAt: new Date() };
    expect(await runWith([written], { title: 'The same insight in other words' })).toBe(1);
  });

  it('the same kind of insight from more than a week ago does not', async () => {
    expect(await runWith([earlier({ createdAt: daysAgo(8) })])).toBe(1);
  });

  it('another kind of insight about the lead does not', async () => {
    expect(await runWith([earlier({ metadata: { insightType: 'warning' } })])).toBe(1);
  });

  it('an insight about another lead with the same title does not', async () => {
    const other = earlier({ sourceId: 'lead-2', subject: 'Lead is ready for a quote' });
    expect(await runWith([other])).toBe(1);
  });

  it('a notice of another person or workspace does not', async () => {
    const rows = [earlier({ recipientId: 'user-002' }), earlier({ tenantId: 'another' })];
    expect(await runWith(rows)).toBe(1);
  });

  const warning = {
    entityId: 'deal-1',
    entityType: 'opportunity' as const,
    type: 'warning' as const,
  };
  const alert = (over: Record<string, unknown> = {}) =>
    earlier({ sourceType: 'deal_at_risk', sourceId: 'deal-1', metadata: {}, ...over });

  it('a recent alert about the same deal holds a warning back', async () => {
    expect(await runWith([alert()], warning)).toBe(0);
  });

  it('an old alert, or one about another deal, does not hold a warning back', async () => {
    const rows = [alert({ createdAt: daysAgo(8) }), alert({ sourceId: 'deal-2' })];
    expect(await runWith(rows, warning)).toBe(1);
  });

  it('without a record, a recent alert or the same title holds a warning back', async () => {
    const general = { entityId: null, entityType: null, type: 'warning' as const };
    expect(await runWith([alert({ sourceType: 'task_overdue', sourceId: null })], general)).toBe(0);
    const same = earlier({ sourceId: null, subject: 'Lead is ready for a quote' });
    expect(await runWith([same], general)).toBe(0);
  });
});

describe('processInsightJob — nothing flagged (#1219)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['ENABLE_AI_INSIGHTS_JOB'];
  });

  it('writes no insight and never calls the model when nothing is flagged', async () => {
    const result = (await processInsightJob(createMockJob({}))) as any;

    expect(result).toMatchObject({ skipped: true, reason: 'nothing-flagged' });
    expect(mockGenerateInsightsWithMeta).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('processInsightJob — feature flag ai.insights.enabled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should return early with skipped result when flag is disabled', async () => {
    vi.stubEnv('ENABLE_AI_INSIGHTS_JOB', 'false');
    const job = createMockJob({});
    const result = (await processInsightJob(job)) as any;
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe('feature-flag-disabled');
  });

  it('should NOT call the insight chain when flag is disabled', async () => {
    vi.stubEnv('ENABLE_AI_INSIGHTS_JOB', 'false');
    const job = createMockJob({
      dealsAtRisk: [{ id: 'deal-1', name: 'Enterprise Deal', daysSinceUpdate: 10 }],
    });
    await processInsightJob(job);
    expect(mockGenerateInsightsWithMeta).not.toHaveBeenCalled();
  });

  it('should process normally when flag is enabled', async () => {
    vi.stubEnv('ENABLE_AI_INSIGHTS_JOB', 'true');
    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [],
      source: 'llm',
      executionTimeMs: 10,
    });
    // Something must be flagged: a job with nothing to explain is skipped on purpose (#1219).
    const job = createMockJob({ overdueTasksCount: 1 });
    const result = (await processInsightJob(job)) as any;
    expect(result.skipped).toBeUndefined();
  });

  it('should process normally when env var is absent (default-on)', async () => {
    delete process.env['ENABLE_AI_INSIGHTS_JOB'];
    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [],
      source: 'llm',
      executionTimeMs: 10,
    });
    // Something must be flagged: a job with nothing to explain is skipped on purpose (#1219).
    const job = createMockJob({ overdueTasksCount: 1 });
    const result = (await processInsightJob(job)) as any;
    expect(result.skipped).toBeUndefined();
  });
});

// ============================================================================
// NP-005/006 regression: dispatchScheduledInsights must batch user lookups
// ============================================================================
describe('dispatchScheduledInsights — batched user fetch (NP-005/006)', () => {
  const TENANT_A = '00000000-0000-4000-a000-000000000011';
  const TENANT_B = '00000000-0000-4000-a000-000000000022';
  const TENANT_C = '00000000-0000-4000-a000-000000000033';

  function createScheduledJob() {
    return {
      id: 'scheduled-job-1',
      data: {
        tenantId: '__scheduled__',
        userId: 'system',
        dealsAtRisk: [],
        hotLeads: [],
        overdueTasksCount: 0,
        staleContacts: [],
      },
      updateProgress: vi.fn(),
      extendLock: vi.fn().mockResolvedValue(undefined),
      token: 'mock-lock-token',
      queueName: 'ai-insights',
    } as any;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockQueueAdd.mockResolvedValue(undefined);
    mockQueueClose.mockResolvedValue(undefined);

    // gatherTenantHeuristicData stubs
    mockOpportunityFindMany.mockResolvedValue([]);
    mockLeadFindMany.mockResolvedValue([]);
    mockTaskCount.mockResolvedValue(0);
    mockContactFindMany.mockResolvedValue([]);
  });

  it('fetches admins in ONE findMany call regardless of tenant count', async () => {
    mockLeadGroupBy.mockResolvedValue([
      { tenantId: TENANT_A, _count: 5 },
      { tenantId: TENANT_B, _count: 3 },
      { tenantId: TENANT_C, _count: 1 },
    ]);

    // All three tenants have an ADMIN — no fallback needed
    mockUserFindMany
      .mockResolvedValueOnce([
        { id: 'user-admin-a', tenantId: TENANT_A },
        { id: 'user-admin-b', tenantId: TENANT_B },
        { id: 'user-admin-c', tenantId: TENANT_C },
      ])
      .mockResolvedValue([]); // fallback query (should not be reached)

    const job = createScheduledJob();
    const result = await processInsightJob(job);

    // The dispatcher returns insightsCreated = enqueued count
    expect((result as any).insightsCreated).toBe(3);

    // CRITICAL: user.findMany called exactly ONCE for admins (no per-tenant findFirst)
    expect(mockUserFindMany).toHaveBeenCalledTimes(1);
    const adminCall = mockUserFindMany.mock.calls[0][0];
    expect(adminCall.where.role).toBe('ADMIN');
    expect(adminCall.where.tenantId.in).toEqual(
      expect.arrayContaining([TENANT_A, TENANT_B, TENANT_C])
    );
    expect(adminCall.where.tenantId.in).toHaveLength(3);
    expect(adminCall.distinct).toContain('tenantId');
  });

  it('issues a second findMany (fallback) only for tenants without an ADMIN', async () => {
    mockLeadGroupBy.mockResolvedValue([
      { tenantId: TENANT_A, _count: 5 },
      { tenantId: TENANT_B, _count: 3 },
    ]);

    // Only TENANT_A has an admin; TENANT_B has none
    mockUserFindMany
      .mockResolvedValueOnce([{ id: 'user-admin-a', tenantId: TENANT_A }]) // admin query
      .mockResolvedValueOnce([{ id: 'user-any-b', tenantId: TENANT_B }]); // fallback query

    const job = createScheduledJob();
    await processInsightJob(job);

    // Exactly TWO findMany calls total — NOT four (2 per tenant)
    expect(mockUserFindMany).toHaveBeenCalledTimes(2);

    const fallbackCall = mockUserFindMany.mock.calls[1][0];
    // Fallback must only request the tenants that lacked an admin
    expect(fallbackCall.where.tenantId.in).toEqual([TENANT_B]);
    // Fallback must NOT filter by role
    expect(fallbackCall.where.role).toBeUndefined();
    expect(fallbackCall.distinct).toContain('tenantId');
  });

  it('uses the resolved admin userId in enqueued payloads', async () => {
    mockLeadGroupBy.mockResolvedValue([{ tenantId: TENANT_A, _count: 2 }]);
    mockUserFindMany.mockResolvedValueOnce([{ id: 'the-admin-id', tenantId: TENANT_A }]);

    const job = createScheduledJob();
    await processInsightJob(job);

    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const enqueuedPayload = mockQueueAdd.mock.calls[0][1];
    expect(enqueuedPayload.userId).toBe('the-admin-id');
    expect(enqueuedPayload.tenantId).toBe(TENANT_A);
  });

  it('falls back to "system" userId when no users exist for tenant', async () => {
    mockLeadGroupBy.mockResolvedValue([{ tenantId: TENANT_A, _count: 1 }]);
    // No admin and no any-user
    mockUserFindMany
      .mockResolvedValueOnce([]) // admin query — empty
      .mockResolvedValueOnce([]); // fallback query — also empty

    const job = createScheduledJob();
    await processInsightJob(job);

    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    expect(mockQueueAdd.mock.calls[0][1].userId).toBe('system');
  });

  it('skips all DB work when no active tenants are found', async () => {
    mockLeadGroupBy.mockResolvedValue([]);

    const job = createScheduledJob();
    const result = await processInsightJob(job);

    expect(mockUserFindMany).not.toHaveBeenCalled();
    expect(mockQueueAdd).not.toHaveBeenCalled();
    expect((result as any).insightsCreated).toBe(0);
  });

  it('number of user.findMany calls is constant (at most 2) regardless of tenant count', async () => {
    // Simulate 5 tenants — should still only trigger at most 2 findMany calls
    const tenants = Array.from({ length: 5 }, (_, i) => ({
      tenantId: `00000000-0000-4000-a000-0000000000${String(i + 1).padStart(2, '0')}`,
      _count: 1,
    }));
    mockLeadGroupBy.mockResolvedValue(tenants);

    // All have admins — only 1 findMany needed
    mockUserFindMany.mockResolvedValueOnce(
      tenants.map((t, i) => ({ id: `admin-${i}`, tenantId: t.tenantId }))
    );

    const job = createScheduledJob();
    await processInsightJob(job);

    // CONSTANT: 1 admin findMany, 0 fallback findMany (all tenants had admins)
    expect(mockUserFindMany).toHaveBeenCalledTimes(1);
    // All 5 tenants enqueued
    expect(mockQueueAdd).toHaveBeenCalledTimes(5);
  });
});

// ============================================================================
// #805: the 6-hourly cron carries the seed system tenant, not '__scheduled__'
// ============================================================================
describe('scheduled insight refresh with the system tenant (#805)', () => {
  const SYSTEM_TENANT = '00000000-0000-4000-8000-000000000001';
  const TENANT_A = '00000000-0000-4000-a000-000000000011';

  // The job exactly as registerScheduledJobs() enqueues it.
  function createCronJob(name: string) {
    return {
      id: 'repeat:scheduled-insight-refresh:1',
      name,
      data: {
        tenantId: SYSTEM_TENANT,
        userId: '00000000-0000-4000-8000-000000000101',
        dealsAtRisk: [],
        hotLeads: [],
        overdueTasksCount: 0,
        staleContacts: [],
        correlationId: 'scheduled-insights-1',
      },
      updateProgress: vi.fn(),
      extendLock: vi.fn().mockResolvedValue(undefined),
      token: 'mock-lock-token',
      queueName: 'ai-insights',
    } as any;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockQueueAdd.mockResolvedValue(undefined);
    mockQueueClose.mockResolvedValue(undefined);
    mockOpportunityFindMany.mockResolvedValue([]);
    mockLeadFindMany.mockResolvedValue([]);
    mockTaskCount.mockResolvedValue(0);
    mockContactFindMany.mockResolvedValue([]);
    mockLeadGroupBy.mockResolvedValue([{ tenantId: TENANT_A, _count: 2 }]);
    mockUserFindMany.mockResolvedValueOnce([{ id: 'admin-a', tenantId: TENANT_A }]);

    // If the job ran as a tenant, this insight would be persisted.
    mockGenerateInsightsWithMeta.mockResolvedValue({
      insights: [createInsight({ entityId: undefined, entityType: undefined, priority: 'high' })],
      source: 'llm',
      executionTimeMs: 5,
    });
  });

  it('fans out per tenant and makes no tenant-scoped write for the system tenant', async () => {
    const result = await processInsightJob(createCronJob(SCHEDULED_INSIGHT_JOB_NAME));

    expect(mockGenerateInsightsWithMeta).not.toHaveBeenCalled();
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockNotificationCreate).not.toHaveBeenCalled();
    expect(mockTaskCreate).not.toHaveBeenCalled();
    expect(mockLeadAIInsightUpsert).not.toHaveBeenCalled();
    expect(mockContactAIInsightUpsert).not.toHaveBeenCalled();
    expect(mockLogAIAgentAction).not.toHaveBeenCalled();

    expect(mockQueueAdd).toHaveBeenCalledTimes(1);
    const [jobName, payload] = mockQueueAdd.mock.calls[0];
    expect(jobName).toBe('generate-insights');
    expect(payload.tenantId).toBe(TENANT_A);
    expect(JSON.stringify(mockQueueAdd.mock.calls)).not.toContain(SYSTEM_TENANT);
    expect((result as any).insightsCreated).toBe(1);
  });

  it('still processes a system-tenant job under any other name as a tenant job', async () => {
    const job = createCronJob('generate-insights');
    job.data.overdueTasksCount = 1; // something to explain, or the job skips (#1219)
    await processInsightJob(job);

    expect(mockLeadGroupBy).not.toHaveBeenCalled();
    expect(mockGenerateInsightsWithMeta).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});
