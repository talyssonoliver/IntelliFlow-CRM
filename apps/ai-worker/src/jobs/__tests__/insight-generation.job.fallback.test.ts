/**
 * Insight Generation — job-level provider fallback (#324)
 *
 * Covers the SECONDARY-provider recovery path added in #324
 * (tryInsightFallbackProvider + the two call sites in
 * generateInsightsWithFallback). The existing insight-generation.job.test.ts
 * runs with the REAL resolveFallbackProvider (returns null when
 * AI_FALLBACK_PROVIDER is unset), so it only exercises the heuristic path; this
 * file forces a configured fallback provider to drive the recovery branches.
 *
 * Matrix:
 *  1. primary degrades to its own heuristic (source:'fallback') → fallback
 *     provider returns a real LLM result → recovered (no heuristic).
 *  2. primary throws → fallback provider returns a real LLM result → recovered.
 *  3. primary throws → fallback provider ALSO degrades (source:'fallback') →
 *     heuristic stands.
 *  4. primary throws → fallback provider throws → heuristic stands.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// Primary chain (no provider override) vs. secondary/fallback chain
// (constructed WITH a provider by tryInsightFallbackProvider, #324).
const mockPrimaryMeta = vi.hoisted(() => vi.fn());
const mockFallbackMeta = vi.hoisted(() => vi.fn());
const mockGenerateFallbackInsights = vi.hoisted(() => vi.fn());
const mockCreate = vi.hoisted(() => vi.fn());
const mockInsightFindFirst = vi.hoisted(() => vi.fn(async (_args?: unknown) => null as unknown));
const mockNotificationCreate = vi.hoisted(() => vi.fn());
const mockTaskCreate = vi.hoisted(() => vi.fn());
const mockLeadAIInsightUpsert = vi.hoisted(() => vi.fn());
const mockStoredNextStep = vi.hoisted(() => vi.fn(async () => null as unknown));
const mockContactAIInsightUpsert = vi.hoisted(() => vi.fn());

// resolveFallbackProvider → a configured secondary provider, so the recovery
// branches execute. The chain is fully mocked below, so the factory's other
// exports are never exercised; stub them to keep the module surface intact.
// PG-203 #1002: every person eligible here; the blocked paths have their own tests.
vi.mock('../../lib/data-request-guard', async (importOriginal) =>
  (await import('../../test/mocks/data-request-guard.mock')).passThroughGuard(
    await importOriginal()
  )
);

vi.mock('../../lib/llm-factory', () => ({
  resolveFallbackProvider: () => 'litellm',
  getLLMBreaker: vi.fn(),
  __resetBreakers: vi.fn(),
  createLLM: vi.fn(),
  createEmbeddings: vi.fn(),
}));

vi.mock('../../chains/insight-generation.chain', () => {
  class InsightGenerationChain {
    generateInsightsWithMeta: ReturnType<typeof vi.fn>;
    generateFallbackInsights = mockGenerateFallbackInsights;
    constructor(options?: { tenantId?: string; provider?: string }) {
      // The job constructs `new InsightGenerationChain({ tenantId, provider })`
      // ONLY for the secondary-provider fallback (#324). The primary chain comes
      // from getInsightGenerationChain() with no provider override.
      this.generateInsightsWithMeta = options?.provider ? mockFallbackMeta : mockPrimaryMeta;
    }
  }
  return {
    getInsightGenerationChain: () => new InsightGenerationChain(),
    InsightGenerationChain,
  };
});

vi.mock('bullmq', () => {
  function MockQueue(this: any) {
    this.add = vi.fn();
    this.close = vi.fn();
  }
  return { Queue: MockQueue };
});

vi.mock('@intelliflow/db', () => ({
  prisma: {
    // The per-record insight lock (codex 27/11).
    $executeRaw: vi.fn(async () => 1),
    aIInsight: {
      updateMany: () => Promise.resolve({ count: 0 }),
      create: (...args: any[]) => mockCreate(...args),
      findFirst: (args: unknown) => mockInsightFindFirst(args),
    },
    notification: {
      create: (...args: any[]) => mockNotificationCreate(...args),
      findFirst: () => Promise.resolve(null),
    },
    task: {
      create: (...args: any[]) => mockTaskCreate(...args),
      count: () => Promise.resolve(0),
    },
    leadAIInsight: {
      findUnique: () => mockStoredNextStep(),
      upsert: (...args: any[]) => mockLeadAIInsightUpsert(...args),
    },
    contactAIInsight: { upsert: (...args: any[]) => mockContactAIInsightUpsert(...args) },
    user: { findMany: () => Promise.resolve([]) },
    lead: { groupBy: () => Promise.resolve([]), findMany: () => Promise.resolve([]) },
    opportunity: { findMany: () => Promise.resolve([]) },
    contact: { findMany: () => Promise.resolve([]) },
  },
}));

import { processInsightJob, type InsightJobData } from '../insight-generation.job';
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
    dealsAtRisk: [{ id: 'deal-1', name: 'Enterprise Deal', daysSinceUpdate: 20 }],
    hotLeads: [],
    overdueTasksCount: 0,
    staleContacts: [],
    ...data,
  };
  return {
    id: 'job-fallback-1',
    data: fullData,
    updateProgress: vi.fn(),
    extendLock: vi.fn().mockResolvedValue(undefined),
    token: 'mock-lock-token',
    queueName: 'ai-insights',
  } as any;
}

/** A heuristic insight (confidence 0.4 → 40 in DB) for generateFallbackInsights. */
function heuristicInsight(input: InsightJobData): GeneratedInsight[] {
  return [
    createInsight({
      entityId: input.dealsAtRisk[0]?.id ?? null,
      title: 'Deal at Risk (heuristic)',
      confidence: 0.4,
      priority: 'high',
    }),
  ];
}

describe('insight generation — provider fallback (#324)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env['ENABLE_AI_INSIGHTS_JOB'];
    mockGenerateFallbackInsights.mockImplementation((input: InsightJobData) =>
      heuristicInsight(input)
    );
    mockCreate.mockResolvedValue({ id: 'insight-1' });
    mockNotificationCreate.mockResolvedValue({ id: 'notification-1' });
    mockTaskCreate.mockResolvedValue({ id: 'task-1' });
    mockLeadAIInsightUpsert.mockResolvedValue({ id: 'lead-insight-1' });
    mockContactAIInsightUpsert.mockResolvedValue({ id: 'contact-insight-1' });
  });

  it('recovers via the fallback provider when the primary degrades to its heuristic', async () => {
    // Primary chain returned a heuristic (source:'fallback') ...
    mockPrimaryMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.4 })],
      source: 'fallback',
      executionTimeMs: 5,
    });
    // ... but the SECONDARY provider yields a real LLM result.
    mockFallbackMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.85 })],
      source: 'llm',
      executionTimeMs: 8,
    });

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    // Did NOT drop to the per-chain heuristic — the fallback provider recovered.
    expect(mockGenerateFallbackInsights).not.toHaveBeenCalled();
    // Persisted insight is the recovered real LLM one (confidence 0.85 → 85).
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    expect(confidences).toContain(85);
  });

  it('recovers via the fallback provider when the primary throws', async () => {
    mockPrimaryMeta.mockRejectedValue(new Error('primary provider unavailable'));
    mockFallbackMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.85 })],
      source: 'llm',
      executionTimeMs: 9,
    });

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    expect(mockGenerateFallbackInsights).not.toHaveBeenCalled();
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    expect(confidences).toContain(85);
  });

  it('keeps the heuristic when the fallback provider also degrades to a heuristic', async () => {
    mockPrimaryMeta.mockRejectedValue(new Error('primary provider unavailable'));
    // Fallback provider ALSO degraded → not a real recovery (source:'fallback').
    mockFallbackMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.4 })],
      source: 'fallback',
      executionTimeMs: 7,
    });

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    // tryInsightFallbackProvider returned null → per-chain heuristic stands.
    expect(mockGenerateFallbackInsights).toHaveBeenCalled();
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    confidences.forEach((c: number) => expect(c).toBe(40));
  });

  it.each([
    ['leaves the stored advice alone when our rules wrote the insights', 'fallback', true, false],
    ['leaves the stored advice alone when the AI answer has none', 'llm', false, false],
    ['stores the advice of an AI answer', 'llm', true, true],
  ])('%s', async (_name, source, hasAdvice, writesAdvice) => {
    const advice = hasAdvice ? {} : { suggestedActions: [] };
    const insights = [
      createInsight({ entityId: 'lead-1', entityType: 'lead', ...advice }),
      createInsight({ entityId: 'contact-1', entityType: 'contact', ...advice }),
    ];
    mockGenerateFallbackInsights.mockReturnValue(insights);
    for (const provider of [mockPrimaryMeta, mockFallbackMeta]) {
      provider.mockResolvedValue({ insights, source, executionTimeMs: 5 });
    }

    await processInsightJob(
      createMockJob({
        dealsAtRisk: [],
        hotLeads: [{ id: 'lead-1', name: 'Ana', score: 80 }],
        staleContacts: [{ id: 'contact-1', name: 'Rui', daysSinceContact: 40 }],
      } as Partial<InsightJobData>)
    );

    for (const upsert of [mockLeadAIInsightUpsert, mockContactAIInsightUpsert]) {
      expect(upsert).toHaveBeenCalledOnce();
      const { create, update } = upsert.mock.calls[0]![0];
      expect(create.nextBestAction).toEqual(expect.any(String));
      expect('nextBestAction' in update).toBe(writesAdvice);
      expect('recommendations' in update).toBe(writesAdvice);
    }
  });

  it.each([
    ['keeps the next-best-action answer', 'CALL', ['Call: Today'], false],
    ['replaces our neutral text under an action code', 'CALL', ['Contact lead'], true],
    ['replaces advice in words', 'Send the proposal', ['Send the proposal'], true],
  ])('%s stored for a lead', async (_name, nextBestAction, recommendations, writesAdvice) => {
    mockStoredNextStep.mockResolvedValueOnce({ nextBestAction, recommendations });
    const insights = [createInsight({ entityId: 'lead-1', entityType: 'lead' })];
    mockPrimaryMeta.mockResolvedValue({ insights, source: 'llm', executionTimeMs: 5 });

    await processInsightJob(
      createMockJob({
        dealsAtRisk: [],
        hotLeads: [{ id: 'lead-1', name: 'Ana', score: 80 }],
      } as Partial<InsightJobData>)
    );

    expect(mockLeadAIInsightUpsert).toHaveBeenCalledOnce();
    expect(mockLeadAIInsightUpsert.mock.calls[0]![0].update).toEqual(
      writesAdvice
        ? { nextBestAction: 'Schedule a call', recommendations: ['Schedule a call'] }
        : {}
    );
  });

  it('writes no heuristic insight over an open one about the same record (codex 27/11)', async () => {
    mockPrimaryMeta.mockRejectedValue(new Error('primary provider unavailable'));
    mockFallbackMeta.mockRejectedValue(new Error('fallback provider unavailable'));
    // The open-insight check (it selects only the id) finds the model-written insight.
    mockInsightFindFirst.mockImplementation(async (args: unknown) =>
      (args as { select?: { id?: boolean } })?.select?.id ? { id: 'model-insight' } : null
    );
    try {
      await processInsightJob(createMockJob());
      expect(mockGenerateFallbackInsights).toHaveBeenCalled();
      const aboutRecords = mockCreate.mock.calls.filter((c: any[]) => c[0].data.entityId);
      expect(aboutRecords).toHaveLength(0);
      expect(mockInsightFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          select: { id: true },
          where: expect.objectContaining({ expiresAt: { gt: expect.any(Date) } }),
        })
      );
    } finally {
      mockInsightFindFirst.mockImplementation(async () => null);
    }
  });

  it('keeps the heuristic when the fallback provider also throws', async () => {
    mockPrimaryMeta.mockRejectedValue(new Error('primary provider unavailable'));
    mockFallbackMeta.mockRejectedValue(new Error('fallback provider unavailable'));

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    expect(mockGenerateFallbackInsights).toHaveBeenCalled();
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    confidences.forEach((c: number) => expect(c).toBe(40));
  });

  it('keeps the primary heuristic when it degrades and the fallback also degrades', async () => {
    // Primary degraded (source:'fallback'); the secondary provider is tried but
    // ALSO degrades → tryInsightFallbackProvider returns null → the primary's
    // own heuristic result stands (it is NOT re-derived via generateFallbackInsights).
    mockPrimaryMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.4 })],
      source: 'fallback',
      executionTimeMs: 5,
    });
    mockFallbackMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.4 })],
      source: 'fallback',
      executionTimeMs: 6,
    });

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    // The primary's degraded result is used directly — no second heuristic pass.
    expect(mockGenerateFallbackInsights).not.toHaveBeenCalled();
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    confidences.forEach((c: number) => expect(c).toBe(40));
  });

  it('recovers when the primary rejects with a non-Error value', async () => {
    // Non-Error rejection exercises the String(error) branch of the recovery log.
    mockPrimaryMeta.mockRejectedValue('primary provider string failure');
    mockFallbackMeta.mockResolvedValue({
      insights: [createInsight({ confidence: 0.85 })],
      source: 'llm',
      executionTimeMs: 8,
    });

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    expect(confidences).toContain(85);
  });

  it('falls back to the heuristic when the primary rejects with a non-Error and no recovery', async () => {
    // Non-Error rejection + failed fallback exercises the String(error) branch of
    // the final heuristic log.
    mockPrimaryMeta.mockRejectedValue('primary provider string failure');
    mockFallbackMeta.mockRejectedValue('fallback provider string failure');

    await processInsightJob(createMockJob());

    expect(mockFallbackMeta).toHaveBeenCalledOnce();
    expect(mockGenerateFallbackInsights).toHaveBeenCalled();
    const confidences = mockCreate.mock.calls.map((c: any[]) => c[0].data.confidence);
    confidences.forEach((c: number) => expect(c).toBe(40));
  });
});
