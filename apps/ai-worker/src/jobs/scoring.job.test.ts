/**
 * Scoring Job Tests
 *
 * @implements IFC-168: Lead Scoring Job Handler
 *
 * Tests for BullMQ job handler for processing lead scoring requests:
 * - Schema validation
 * - Tier computation
 * - Recommendations generation
 * - Job processing
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';
import {
  SCORING_QUEUE,
  ScoringJobDataSchema,
  ScoringJobResultSchema,
  processScoringJob,
  DEFAULT_SCORING_JOB_OPTIONS,
  NIL_UUID,
  ScoringFailedError,
  isExpectedJobFailure,
  toScoringJobFailure,
  type ScoringJobData,
  type ScoringJobResult,
  type LeadTier,
} from './scoring.job';
import { prisma } from '@intelliflow/db';

// Mock the scoring chain
const mockScoreLead = vi.fn();
// IFC-117: constructor options of every LeadScoringChain the job builds (the fallback one included).
const chainCtorOptions: unknown[] = [];

vi.mock('../chains/scoring.chain', () => {
  class LeadScoringChain {
    constructor(options?: unknown) {
      chainCtorOptions.push(options);
    }
    scoreLead = (input: any) => mockScoreLead(input);
  }
  return {
    leadScoringChain: { scoreLead: (input: any) => mockScoreLead(input) },
    LeadScoringChain,
  };
});

// Mock the version loader (no DB in unit tests)
vi.mock('../versioning/chain-version-loader', () => ({
  getVersionLoader: vi.fn(() => ({
    getChainConfig: vi.fn().mockRejectedValue(new Error('no DB in tests')),
  })),
  configureVersionLoader: vi.fn(),
  // The chains read prompts through loadVersionedPrompt; it delegates to the mocked loader.
  loadVersionedPrompt: vi.fn(async (type: string, tenantId: string) => {
    const { getVersionLoader } = await import('../versioning/chain-version-loader');
    const config = await getVersionLoader().getChainConfig(type as never, { tenantId });
    return { prompt: config?.prompt ?? null, versionId: null };
  }),
  CHAIN_TYPE_MAP: {
    LEAD_SCORING: 'SCORING',
    CHURN_RISK: 'SCORING',
    INSIGHT_GENERATION: 'QUALIFICATION',
    SENTIMENT_ANALYSIS: 'EMAIL_WRITER',
    TICKET_ROUTING: 'FOLLOWUP',
    AUTO_RESPONSE: 'EMAIL_WRITER',
  },
}));

// Mock @intelliflow/db — required because tenantId is now mandatory and
// persistScoringResult is always called on the normal scoring path.
// PG-203: by default the stored lead still has the job's email and nobody is restricted.
const stored = vi.hoisted(() => ({ leadEmail: null as string | null }));
vi.mock('@intelliflow/db', () => {
  const prisma: Record<string, any> = {
    leadAIInsight: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn().mockResolvedValue({ id: 'insight-1' }),
    },
    lead: {
      findFirst: vi.fn(async () => (stored.leadEmail ? { email: stored.leadEmail } : null)),
    },
    processingRestriction: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    // The locked re-check before the insight write (SELECT email ... FOR UPDATE).
    $queryRaw: vi.fn(async () => (stored.leadEmail ? [{ email: stored.leadEmail }] : [])),
    // #1218: the lead's score fields, written in the same locked transaction.
    $executeRaw: vi.fn().mockResolvedValue(1),
  };
  prisma.$transaction = vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
  return { prisma };
});

// Partially mock the factory: keep getLLMBreaker/__resetBreakers real, but force
// a configured fallback provider so the #324 job-level fallback path is exercised
// deterministically (independent of the test env's AI_PROVIDER/AI_FALLBACK_PROVIDER).
vi.mock('../lib/llm-factory', async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return { ...actual, resolveFallbackProvider: vi.fn(() => 'litellm') };
});
import { __resetBreakers } from '../lib/llm-factory';

// Test UUID constants
const TEST_UUIDS = {
  lead1: '12345678-0000-4000-8000-000012345678',
  lead2: '23456789-0000-4000-8000-000023456789',
  tenant1: '99999999-0000-4000-8000-000099999999',
};

// Mock scoring result
const mockScoringResult = {
  score: 75,
  confidence: 0.85,
  factors: [
    {
      name: 'Contact Completeness',
      impact: 20,
      reasoning: 'Complete contact information with corporate email domain.',
    },
    {
      name: 'Engagement Quality',
      impact: 15,
      reasoning: 'Website source suggests active interest.',
    },
    {
      name: 'Qualification Signals',
      impact: 25,
      reasoning: 'VP-level title indicates decision-making authority.',
    },
  ],
  modelVersion: 'openai:gpt-4:v1',
};

// Create mock job
function createMockJob(data: ScoringJobData): Job<ScoringJobData> {
  stored.leadEmail = data.lead.email;
  return {
    data,
    id: 'test-job-id',
    name: 'scoring',
    updateProgress: vi.fn().mockResolvedValue(undefined),
    log: vi.fn().mockResolvedValue(undefined),
    // scoring.job.ts:310 calls `job.extendLock(job.token!, 300_000)` during
    // the LLM call to prevent BullMQ stall detection.
    token: 'test-lock-token',
    extendLock: vi.fn().mockResolvedValue(undefined),
    progress: 0,
    attemptsMade: 0,
  } as any; // partial mock of BullMQ Job<ScoringJobData>
}

describe('ScoringJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockScoreLead.mockResolvedValue(mockScoringResult);
  });

  // ============================================
  // Queue Name Tests
  // ============================================

  describe('SCORING_QUEUE', () => {
    it('should have the correct queue name', () => {
      expect(SCORING_QUEUE).toBe('ai-scoring');
    });
  });

  // ============================================
  // Schema Validation Tests
  // ============================================

  describe('ScoringJobDataSchema', () => {
    const validJobData = {
      leadId: TEST_UUIDS.lead1,
      tenantId: TEST_UUIDS.tenant1,
      lead: {
        email: 'john.doe@acme.com',
        firstName: 'John',
        lastName: 'Doe',
        company: 'Acme Corp',
        title: 'VP of Sales',
        phone: '+1-555-0123',
        source: 'WEBSITE',
      },
      priority: 5,
    };

    it('should validate a complete job data object', () => {
      const result = ScoringJobDataSchema.safeParse(validJobData);
      expect(result.success).toBe(true);
    });

    it('should validate minimal job data with tenantId', () => {
      const minimalData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: {
          email: 'test@example.com',
          source: 'COLD_CALL',
        },
      };

      const result = ScoringJobDataSchema.safeParse(minimalData);
      expect(result.success).toBe(true);
    });

    it('should reject missing tenantId (H5 tenant isolation)', () => {
      const missingTenant = {
        leadId: TEST_UUIDS.lead1,
        lead: {
          email: 'test@example.com',
          source: 'WEBSITE',
        },
      };
      const result = ScoringJobDataSchema.safeParse(missingTenant);
      expect(result.success).toBe(false);
    });

    it('should reject empty string tenantId (H5 tenant isolation)', () => {
      const emptyTenant = {
        leadId: TEST_UUIDS.lead1,
        tenantId: '',
        lead: {
          email: 'test@example.com',
          source: 'WEBSITE',
        },
      };
      const result = ScoringJobDataSchema.safeParse(emptyTenant);
      expect(result.success).toBe(false);
    });

    it('should reject an unsafe leadId', () => {
      const invalidData = {
        ...validJobData,
        leadId: 'not a/valid id',
      };

      const result = ScoringJobDataSchema.safeParse(invalidData);
      expect(result.success).toBe(false);
    });

    it('should reject invalid email', () => {
      const invalidData = {
        leadId: TEST_UUIDS.lead1,
        lead: {
          email: 'not-an-email',
          source: 'WEBSITE',
        },
      };

      const result = ScoringJobDataSchema.safeParse(invalidData);
      expect(result.success).toBe(false);
    });

    it('should reject priority out of range', () => {
      const invalidData = {
        ...validJobData,
        priority: 15,
      };

      const result = ScoringJobDataSchema.safeParse(invalidData);
      expect(result.success).toBe(false);
    });

    it('should default priority to 5', () => {
      const dataWithoutPriority = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: {
          email: 'test@example.com',
          source: 'WEBSITE',
        },
      };

      const result = ScoringJobDataSchema.parse(dataWithoutPriority);
      expect(result.priority).toBe(5);
    });

    it('should accept metadata', () => {
      const dataWithMetadata = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: {
          email: 'test@example.com',
          source: 'WEBSITE',
          metadata: {
            industry: 'Technology',
            employees: '500-1000',
            customField: true,
          },
        },
      };

      const result = ScoringJobDataSchema.safeParse(dataWithMetadata);
      expect(result.success).toBe(true);
    });
  });

  describe('ScoringJobResultSchema', () => {
    const validResult: ScoringJobResult = {
      leadId: TEST_UUIDS.lead1,
      score: 75,
      confidence: 0.85,
      tier: 'WARM',
      factors: [
        {
          name: 'Contact Completeness',
          impact: 20,
          reasoning: 'Complete information provided.',
        },
      ],
      recommendations: ['Schedule follow-up call'],
      modelVersion: 'openai:gpt-4:v1',
      processedAt: new Date().toISOString(),
      processingTimeMs: 150,
    };

    it('should validate a complete result object', () => {
      const result = ScoringJobResultSchema.safeParse(validResult);
      expect(result.success).toBe(true);
    });

    it('should reject score out of range', () => {
      const invalidResult = {
        ...validResult,
        score: 150,
      };

      const result = ScoringJobResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });

    it('should reject confidence out of range', () => {
      const invalidResult = {
        ...validResult,
        confidence: 1.5,
      };

      const result = ScoringJobResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });

    it('should reject invalid tier', () => {
      const invalidResult = {
        ...validResult,
        tier: 'INVALID_TIER',
      };

      const result = ScoringJobResultSchema.safeParse(invalidResult);
      expect(result.success).toBe(false);
    });

    it('should accept all valid tiers', () => {
      const tiers: LeadTier[] = ['HOT', 'WARM', 'COLD', 'UNQUALIFIED'];

      tiers.forEach((tier) => {
        const testResult = { ...validResult, tier };
        const parseResult = ScoringJobResultSchema.safeParse(testResult);
        expect(parseResult.success).toBe(true);
      });
    });
  });

  // ============================================
  // Tier Computation Tests
  // ============================================

  describe('computeTier (via processScoringJob)', () => {
    it('should compute HOT tier for score >= 80', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 85 });

      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: {
          email: 'test@example.com',
          source: 'WEBSITE',
        },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      expect(result.tier).toBe('HOT');
    });

    it('should compute WARM tier for score >= 60 and < 80', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 65 });

      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      expect(result.tier).toBe('WARM');
    });

    it('should compute COLD tier for score >= 30 and < 60', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 45 });

      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      expect(result.tier).toBe('COLD');
    });

    it('should compute UNQUALIFIED tier for score < 30', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 15 });

      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      expect(result.tier).toBe('UNQUALIFIED');
    });

    it('should compute tier at boundary values', async () => {
      // Test boundary at 80
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 80 });
      let job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      let result = await processScoringJob(job);
      expect(result.tier).toBe('HOT');

      // Test boundary at 60
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 60 });
      job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      result = await processScoringJob(job);
      expect(result.tier).toBe('WARM');

      // Test boundary at 30
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 30 });
      job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      result = await processScoringJob(job);
      expect(result.tier).toBe('COLD');
    });
  });

  // ============================================
  // Recommendations Tests
  // ============================================

  describe('generateRecommendations (via processScoringJob)', () => {
    it('should generate HOT tier recommendations', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 90 });

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      const result = await processScoringJob(job);

      expect(result.recommendations).toContain('Schedule immediate follow-up call');
      expect(result.recommendations).toContain('Assign to senior sales rep');
      expect(result.recommendations).toContain('Prepare custom proposal');
    });

    it('should generate WARM tier recommendations', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 70 });

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      const result = await processScoringJob(job);

      expect(result.recommendations).toContain('Send personalized email sequence');
      expect(result.recommendations).toContain('Schedule discovery call within 48 hours');
      expect(result.recommendations).toContain('Add to nurture campaign');
    });

    it('should generate COLD tier recommendations', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 40 });

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      const result = await processScoringJob(job);

      expect(result.recommendations).toContain('Add to long-term nurture campaign');
      expect(result.recommendations).toContain('Monitor engagement metrics');
      expect(result.recommendations).toContain('Re-evaluate in 30 days');
    });

    it('should generate UNQUALIFIED tier recommendations with educational content', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 15 });

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      const result = await processScoringJob(job);

      expect(result.recommendations).toContain('Archive for potential future outreach');
      expect(result.recommendations).toContain('Request additional information if available');
      expect(result.recommendations).toContain('Add to educational content list');
    });

    it('should generate UNQUALIFIED tier recommendations without educational content for score 0', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 0 });

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      });
      const result = await processScoringJob(job);

      expect(result.recommendations).toContain('No action recommended');
    });
  });

  // ============================================
  // Job Processing Tests
  // ============================================

  describe('processScoringJob', () => {
    it('should process a complete lead scoring job', async () => {
      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: {
          email: 'john.doe@acme.com',
          firstName: 'John',
          lastName: 'Doe',
          company: 'Acme Corp',
          title: 'VP of Sales',
          phone: '+1-555-0123',
          source: 'WEBSITE',
          metadata: { industry: 'Technology' },
        },
        correlationId: 'corr-123',
        priority: 8,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      expect(result.leadId).toBe(TEST_UUIDS.lead1);
      expect(result.score).toBe(75);
      expect(result.confidence).toBe(0.85);
      expect(result.tier).toBe('WARM');
      expect(result.factors).toHaveLength(3);
      expect(result.recommendations).toHaveLength(3);
      expect(result.modelVersion).toBe('openai:gpt-4:v1');
      expect(result.processedAt).toBeDefined();
      expect(result.processingTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('should call leadScoringChain.scoreLead with correct input', async () => {
      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: {
          email: 'test@example.com',
          firstName: 'Test',
          company: 'Test Corp',
          source: 'REFERRAL',
        },
        priority: 5,
      };

      const job = createMockJob(jobData);
      await processScoringJob(job);

      expect(mockScoreLead).toHaveBeenCalledWith({
        email: 'test@example.com',
        firstName: 'Test',
        lastName: undefined,
        company: 'Test Corp',
        title: undefined,
        phone: undefined,
        source: 'REFERRAL',
        metadata: undefined,
      });
    });

    it('should update job progress throughout processing', async () => {
      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      await processScoringJob(job);

      // Should call updateProgress multiple times: 10, 90, 100
      expect(job.updateProgress).toHaveBeenCalledTimes(3);
      expect(job.updateProgress).toHaveBeenCalledWith(10);
      expect(job.updateProgress).toHaveBeenCalledWith(90);
      expect(job.updateProgress).toHaveBeenCalledWith(100);
    });

    it('should include processing time in result', async () => {
      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      expect(typeof result.processingTimeMs).toBe('number');
      expect(result.processingTimeMs).toBeGreaterThanOrEqual(0);
    });

    it('should include ISO timestamp in processedAt', async () => {
      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      // Verify it's a valid ISO date string
      const parsedDate = new Date(result.processedAt);
      expect(parsedDate.toISOString()).toBe(result.processedAt);
    });

    it('should return result matching ScoringJobResultSchema', async () => {
      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      const result = await processScoringJob(job);

      // Validate the result matches the schema
      const validation = ScoringJobResultSchema.safeParse(result);
      expect(validation.success).toBe(true);
    });

    it('fails the job, with no score, when every provider fails (#1218: no heuristic score)', async () => {
      // With a fallback provider configured (mocked in this file), reject every attempt.
      mockScoreLead.mockReset();
      mockScoreLead.mockRejectedValue(new Error('LLM API error'));

      const jobData: ScoringJobData = {
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
        priority: 5,
      };

      const job = createMockJob(jobData);
      await expect(processScoringJob(job)).rejects.toBeInstanceOf(ScoringFailedError);
    });
  });

  // ============================================
  // Job Options Tests
  // ============================================

  describe('DEFAULT_SCORING_JOB_OPTIONS', () => {
    it('should have correct retry attempts', () => {
      expect(DEFAULT_SCORING_JOB_OPTIONS.attempts).toBe(3);
    });

    it('should have exponential backoff', () => {
      expect(DEFAULT_SCORING_JOB_OPTIONS.backoff.type).toBe('exponential');
      expect(DEFAULT_SCORING_JOB_OPTIONS.backoff.delay).toBe(1000);
    });

    it('should remove completed jobs after 24 hours', () => {
      expect(DEFAULT_SCORING_JOB_OPTIONS.removeOnComplete.age).toBe(24 * 60 * 60);
    });

    it('should remove failed jobs after 7 days', () => {
      expect(DEFAULT_SCORING_JOB_OPTIONS.removeOnFail.age).toBe(7 * 24 * 60 * 60);
    });

    it('should keep max 1000 completed jobs', () => {
      expect(DEFAULT_SCORING_JOB_OPTIONS.removeOnComplete.count).toBe(1000);
    });
  });

  // ============================================
  // Feature Flag Disabled Tests
  // ============================================

  describe('feature flag — ai.scoring.enabled', () => {
    const flagJob = createMockJob({
      leadId: TEST_UUIDS.lead1,
      tenantId: TEST_UUIDS.tenant1,
      lead: {
        email: 'flag@test.com',
        source: 'WEBSITE',
      },
    });
    // Built once at collection time: point the stored lead back at this job before each test.
    beforeEach(() => {
      stored.leadEmail = 'flag@test.com';
    });

    it('should return early with skipped result when flag is disabled', async () => {
      vi.stubEnv('ENABLE_AI_SCORING_JOB', 'false');
      const result = (await processScoringJob(flagJob)) as any;
      expect(result.skipped).toBe(true);
      expect(result.reason).toBe('feature-flag-disabled');
    });

    it('should NOT call the scoring chain when flag is disabled', async () => {
      vi.stubEnv('ENABLE_AI_SCORING_JOB', 'false');
      await processScoringJob(flagJob);
      expect(mockScoreLead).not.toHaveBeenCalled();
    });

    it('should process normally when flag is enabled (default)', async () => {
      vi.stubEnv('ENABLE_AI_SCORING_JOB', 'true');
      const result = (await processScoringJob(flagJob)) as any;
      expect(result.skipped).toBeUndefined();
      expect(mockScoreLead).toHaveBeenCalled();
    });

    it('should process normally when env var is absent (default-on)', async () => {
      // unstubEnvs is set in vitest config, so env is clean per-test;
      // deleting explicitly ensures no residue
      delete process.env['ENABLE_AI_SCORING_JOB'];
      const result = (await processScoringJob(flagJob)) as any;
      expect(result.skipped).toBeUndefined();
    });
  });

  // ============================================
  // Placeholder / nil-UUID guard (FK violation prevention)
  // ============================================

  describe('data requests (PG-203, owner Q18, sign-off 8)', () => {
    const db = prisma as unknown as {
      lead: { findFirst: ReturnType<typeof vi.fn> };
      processingRestriction: { findFirst: ReturnType<typeof vi.fn> };
    };
    const job = () =>
      createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'Test@Example.com', source: 'WEBSITE' },
      });

    it.each([
      ['RESTRICTED', () => db.processingRestriction.findFirst.mockResolvedValueOnce({ id: 'r1' })],
      ['LEAD_MISSING', () => db.lead.findFirst.mockResolvedValueOnce(null)],
      [
        'ERASED',
        () => db.lead.findFirst.mockResolvedValueOnce({ email: 'erased-x@erased.invalid' }),
      ],
      [
        'EMAIL_CHANGED',
        () => db.lead.findFirst.mockResolvedValueOnce({ email: 'other@example.com' }),
      ],
    ])('skips a %s lead before any AI call', async (reason, arrange) => {
      const queued = job();
      arrange();
      const result = (await processScoringJob(queued)) as any;
      expect(result).toEqual({ skipped: true, reason });
      expect(mockScoreLead).not.toHaveBeenCalled();
      expect(
        (prisma as { leadAIInsight: { upsert: ReturnType<typeof vi.fn> } }).leadAIInsight.upsert
      ).not.toHaveBeenCalled();
    });

    it.each([
      ["keeps the agent's stored next step", 'CALL', false],
      ['replaces the advice of an earlier scoring', 'Add to long-term nurture campaign', true],
    ])('%s', async (_name, nextBestAction, writesAdvice) => {
      const queued = job();
      (
        prisma as unknown as { leadAIInsight: { findUnique: ReturnType<typeof vi.fn> } }
      ).leadAIInsight.findUnique.mockResolvedValueOnce({ nextBestAction, recommendations: [] });
      await processScoringJob(queued);
      const { update } = (prisma as { leadAIInsight: { upsert: ReturnType<typeof vi.fn> } })
        .leadAIInsight.upsert.mock.calls[0]![0];
      expect(update).toHaveProperty('engagementScore');
      expect('nextBestAction' in update).toBe(writesAdvice);
      expect('recommendations' in update).toBe(writesAdvice);
    });

    it('discards the result when the person is erased while the AI call runs (codex)', async () => {
      const queued = job();
      const raw = (prisma as unknown as { $queryRaw: ReturnType<typeof vi.fn> }).$queryRaw;
      // Eligible at the start; erased by the time the result is written.
      raw.mockResolvedValueOnce([{ email: 'erased-l1@erased.invalid' }]);
      const result = (await processScoringJob(queued)) as any;
      expect(mockScoreLead).toHaveBeenCalled();
      // BullMQ keeps the job result in Redis: it carries no score either (codex).
      expect(result).toEqual({ skipped: true, reason: 'ERASED' });
      expect(
        (prisma as { leadAIInsight: { upsert: ReturnType<typeof vi.fn> } }).leadAIInsight.upsert
      ).not.toHaveBeenCalled();
      expect(raw.mock.calls[0]![0].join('?')).toContain('FOR UPDATE');
      // Nor is the lead's own score written (#1218).
      expect(
        (prisma as unknown as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw
      ).not.toHaveBeenCalled();
    });

    const leadScoreWrites = () =>
      (prisma as unknown as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw.mock.calls;

    it('records a confident automatic score on the lead as SCORED, without touching its status (#1218)', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 75, confidence: 0.9 });
      await processScoringJob(job());
      const [strings, ...values] = leadScoreWrites().at(-1)!;
      const sql = (strings as string[]).join('?');
      expect(sql).toMatch(
        /UPDATE leads SET score = \?,\s+"scoringStatus" = \?::"LeadScoringStatus", "scoredAt" = \?,\s+"scoreConfidence" = \?, "updatedAt" = \?/
      );
      // Score fields only: never the status (auto-qualify stays in LeadService).
      expect(sql).not.toMatch(/"status"/);
      expect(values.slice(0, 2)).toEqual([75, 'SCORED']);
      // updatedAt moves with scoredAt, so a slower manual failure mark cannot hide this score.
      expect(values[4]).toBe(values[2]);
      // The confidence the score was made with is stored beside it (register #49).
      expect(values[3]).toBe(0.9);
      expect(values.slice(5)).toEqual([TEST_UUIDS.lead1, TEST_UUIDS.tenant1]);
    });

    it('records a low-confidence automatic score as NEEDS_REVIEW (#1218)', async () => {
      mockScoreLead.mockResolvedValueOnce({ ...mockScoringResult, score: 15, confidence: 0.4 });
      await processScoringJob(job());
      const [, score, status, , confidence] = leadScoreWrites().at(-1)!;
      expect([score, status, confidence]).toEqual([15, 'NEEDS_REVIEW', 0.4]);
    });

    it('stores no confidence when the model gave none that is a number', async () => {
      mockScoreLead.mockResolvedValueOnce({
        ...mockScoringResult,
        score: 15,
        confidence: Number.NaN,
      });
      await processScoringJob(job());
      const [, , , , confidence] = leadScoreWrites().at(-1)!;
      expect(confidence).toBeNull();
    });

    it("leaves the lead's score to LeadService when it asked for the score (codex)", async () => {
      const queued = job();
      (queued.data as Record<string, unknown>).leadScoreWriter = 'service';
      await processScoringJob(queued);
      // The insight is still written; the lead is written by LeadService's own transaction.
      expect(
        (prisma as { leadAIInsight: { upsert: ReturnType<typeof vi.fn> } }).leadAIInsight.upsert
      ).toHaveBeenCalled();
      expect(leadScoreWrites()).toHaveLength(0);
    });

    it('returns no score when the locked re-check cannot run (fails closed, codex)', async () => {
      const tx = (prisma as unknown as { $transaction: ReturnType<typeof vi.fn> }).$transaction;
      tx.mockRejectedValueOnce(new Error('lock timeout'));
      const result = (await processScoringJob(job())) as any;
      expect(mockScoreLead).toHaveBeenCalled();
      expect(result).toEqual({ skipped: true, reason: 'UNVERIFIED' });
    });

    it.each([
      ['automatic scoring', undefined],
      ['scoring started from the lead page (LeadService writes the score)', 'service'],
    ] as const)(
      "gives the model the lead's engagement history, read in the job tenant: %s",
      async (_path, writer) => {
        const db = prisma as unknown as Record<string, any>;
        db.leadActivity = {
          findMany: vi.fn().mockResolvedValue([
            {
              type: 'EMAIL',
              title: 'Reply received: what is the price?',
              timestamp: new Date('2026-11-05T15:00:00Z'),
              metadata: {},
            },
            {
              type: 'EMAIL',
              title: 'Outreach email sent',
              timestamp: new Date('2026-11-01T09:00:00Z'),
              metadata: {},
            },
          ]),
          findFirst: vi.fn().mockResolvedValue(null),
        };
        try {
          const queued = job();
          if (writer) (queued.data as Record<string, unknown>).leadScoreWriter = writer;
          await processScoringJob(queued);
          const input = mockScoreLead.mock.calls.at(-1)![0] as { activity?: string };
          expect(input.activity).toContain(
            'Engagement: 1 emails sent to the lead, 1 replies from the lead'
          );
          expect(input.activity).toContain('EMAIL inbound: Reply received: what is the price?');
          expect(db.leadActivity.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
              where: expect.objectContaining({
                leadId: TEST_UUIDS.lead1,
                tenantId: TEST_UUIDS.tenant1,
              }),
            })
          );
        } finally {
          delete db.leadActivity;
        }
      }
    );

    it('reads the lead and the restriction inside the job tenant, by normalised email', async () => {
      await processScoringJob(job());
      expect(db.lead.findFirst).toHaveBeenCalledWith({
        where: { id: TEST_UUIDS.lead1, tenantId: TEST_UUIDS.tenant1 },
        select: { email: true },
      });
      expect(db.processingRestriction.findFirst).toHaveBeenCalledWith({
        where: { tenantId: TEST_UUIDS.tenant1, subjectEmail: 'test@example.com', liftedAt: null },
        select: { id: true },
      });
      expect(mockScoreLead).toHaveBeenCalled();
    });
  });

  describe('nil-UUID scheduled sentinel', () => {
    it('exposes the documented nil-UUID placeholder constant', () => {
      expect(NIL_UUID).toBe('00000000-0000-0000-0000-000000000000');
    });

    it('routes the nil-UUID sentinel to the dispatcher (does NOT score a fake lead)', async () => {
      const job = createMockJob({
        leadId: NIL_UUID,
        // a REAL tenant (not '__scheduled__') — proves the nil leadId is what
        // triggers dispatch, matching the cron job registered in ai-worker.ts.
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'scheduled@system.internal', source: 'cron' },
      });

      const result = await processScoringJob(job);

      expect(result.modelVersion).toBe('scheduler-dispatcher');
      // No LLM scoring of the placeholder lead.
      expect(mockScoreLead).not.toHaveBeenCalled();
    });

    it('NEVER upserts LeadAIInsight with the nil-UUID (prevents lead_ai_insights_leadId_fkey)', async () => {
      const job = createMockJob({
        leadId: NIL_UUID,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'scheduled@system.internal', source: 'cron' },
      });

      await processScoringJob(job);

      // The FK-violating upsert that caused the prod incident must not happen.
      expect(
        (prisma as { leadAIInsight: { upsert: ReturnType<typeof vi.fn> } }).leadAIInsight.upsert
      ).not.toHaveBeenCalled();
    });
  });

  // ============================================
  // Provider fallback (#324)
  // ============================================

  describe('provider fallback (#324)', () => {
    beforeEach(() => {
      __resetBreakers();
    });

    it('recovers via the fallback provider when the primary fails (no heuristic)', async () => {
      mockScoreLead.mockReset();
      mockScoreLead
        .mockRejectedValueOnce(new Error('primary provider down (429)'))
        .mockResolvedValueOnce(mockScoringResult);

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
      });
      const result = await processScoringJob(job);

      // A real LLM result from the fallback provider — NOT the heuristic.
      expect(result.modelVersion).not.toBe('fallback');
      expect(result.score).toBe(75);
      expect(mockScoreLead).toHaveBeenCalledTimes(2); // primary + fallback
    });

    it('builds the fallback chain with recordDrift: false so a provider switch is not read as drift (IFC-117)', async () => {
      mockScoreLead.mockReset();
      mockScoreLead
        .mockRejectedValueOnce(new Error('primary provider down (429)'))
        .mockResolvedValueOnce(mockScoringResult);
      chainCtorOptions.length = 0;

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
      });
      await processScoringJob(job);

      const fallbackOptions = chainCtorOptions.filter(
        (o) => typeof o === 'object' && o !== null && 'provider' in o
      );
      expect(fallbackOptions).toHaveLength(1);
      expect(fallbackOptions[0]).toMatchObject({ recordDrift: false });
    });

    it('reports FAILED when BOTH providers fail, and persists nothing (#1218)', async () => {
      mockScoreLead.mockReset();
      mockScoreLead.mockRejectedValue(new Error('all providers down'));

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
      });
      await expect(processScoringJob(job)).rejects.toBeInstanceOf(ScoringFailedError);
    });

    it('reports FAILED when the model answers with no usable score (confidence 0)', async () => {
      mockScoreLead.mockReset();
      // What the real chain throws for a confidence-0 answer (the chain module is mocked here).
      mockScoreLead.mockRejectedValue(
        Object.assign(new Error('Model gave no usable score (ZERO_CONFIDENCE)'), {
          name: 'ScoringInconclusiveError',
        })
      );

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
      });
      const failure = await processScoringJob(job).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ScoringFailedError);
      // The API maps exactly this message to "no usable score" across the queue (codex).
      expect((failure as ScoringFailedError).errorClass).toBe('inconclusive');
      expect((failure as Error).message).toBe('Lead scoring failed (inconclusive)');
    });

    const inconclusive = () =>
      Object.assign(new Error('Model gave no usable score (ZERO_CONFIDENCE)'), {
        name: 'ScoringInconclusiveError',
      });

    it('reports inconclusive when the primary failed and the fallback gave no usable score (codex)', async () => {
      mockScoreLead.mockReset();
      mockScoreLead
        .mockRejectedValueOnce(new Error('primary provider down (429)'))
        .mockRejectedValueOnce(inconclusive());

      const job = createMockJob({
        leadId: TEST_UUIDS.lead1,
        tenantId: TEST_UUIDS.tenant1,
        lead: { email: 'test@example.com', source: 'WEBSITE' },
      });
      const failure = await processScoringJob(job).catch((e: unknown) => e);
      expect((failure as ScoringFailedError).errorClass).toBe('inconclusive');
    });

    describe('an inconclusive answer is an expected outcome', () => {
      const exec = () =>
        (prisma as unknown as { $executeRaw: ReturnType<typeof vi.fn> }).$executeRaw;
      const leadJob = () =>
        createMockJob({
          leadId: TEST_UUIDS.lead1,
          tenantId: TEST_UUIDS.tenant1,
          lead: { email: 'test@example.com', source: 'WEBSITE' },
        });

      it('marks a never-scored lead FAILED after an inconclusive automatic scoring', async () => {
        mockScoreLead.mockReset();
        mockScoreLead.mockImplementation(async () => {
          throw inconclusive();
        });
        exec().mockClear();

        await expect(processScoringJob(leadJob())).rejects.toBeInstanceOf(ScoringFailedError);

        const [strings, ...values] = exec().mock.calls.at(-1)!;
        const sql = (strings as string[]).join('?');
        expect(sql).toMatch(/SET "scoringStatus" = 'FAILED'::"LeadScoringStatus"/);
        // Only a lead still at NONE: a failed re-score never hides an earlier score.
        expect(sql).toMatch(/"scoringStatus" = 'NONE'::"LeadScoringStatus"/);
        expect(values).toEqual([TEST_UUIDS.lead1, TEST_UUIDS.tenant1]);
      });

      it("leaves a LeadService scoring's lead to LeadService", async () => {
        mockScoreLead.mockReset();
        mockScoreLead.mockImplementation(async () => {
          throw inconclusive();
        });
        exec().mockClear();
        const queued = leadJob();
        (queued.data as Record<string, unknown>).leadScoreWriter = 'service';

        await expect(processScoringJob(queued)).rejects.toBeInstanceOf(ScoringFailedError);
        expect(exec()).not.toHaveBeenCalled();
      });

      it('does not mark the lead on a provider fault, which keeps its retries', async () => {
        mockScoreLead.mockReset();
        mockScoreLead.mockRejectedValue(new Error('provider down (503)'));
        exec().mockClear();

        const failure = await processScoringJob(leadJob()).catch((e: unknown) => e);
        expect(exec()).not.toHaveBeenCalled();
        expect(toScoringJobFailure(failure)).toBe(failure);
      });

      it('fails once: the worker turns it into an UnrecoverableError with the same message', () => {
        const failure = toScoringJobFailure(new ScoringFailedError('inconclusive')) as Error;
        // BullMQ neither retries nor dead-letters an error with this name.
        expect(failure.name).toBe('UnrecoverableError');
        // And the shared worker logs it as a warning, not an error.
        expect((failure as Error & { expected?: boolean }).expected).toBe(true);
        // The API still maps this message to "no usable score".
        expect(failure.message).toBe('Lead scoring failed (inconclusive)');
      });

      it('keeps its retries when the other provider failed without answering (codex)', async () => {
        mockScoreLead.mockReset();
        mockScoreLead
          .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
          .mockRejectedValueOnce(inconclusive());
        exec().mockClear();

        const failure = (await processScoringJob(leadJob()).catch((e: unknown) => e)) as Error;
        // Still "no usable score" for the API, but a retry may reach the provider that failed.
        expect(failure.message).toMatch(/^Lead scoring failed \(inconclusive\)/);
        expect(toScoringJobFailure(failure)).toBe(failure);
        expect(isExpectedJobFailure(failure.message)).toBe(false);
        expect(exec()).not.toHaveBeenCalled();
      });

      it('is recognised from the queue failure reason, so the worker logs a warning', () => {
        expect(isExpectedJobFailure('Lead scoring failed (inconclusive)')).toBe(true);
        expect(isExpectedJobFailure('Lead scoring failed (rate_limited)')).toBe(false);
        expect(isExpectedJobFailure(undefined)).toBe(false);
      });
    });

    it('does not open the shared breaker on inconclusive answers: the provider is up (codex)', async () => {
      mockScoreLead.mockReset();
      mockScoreLead.mockImplementation(async () => {
        throw inconclusive();
      });

      // Past the breaker's failure threshold (5). Each job tries the primary (through the
      // breaker) and then the fallback, so an open breaker would skip a primary call.
      const jobs = 7;
      for (let i = 0; i < jobs; i++) {
        const job = createMockJob({
          leadId: TEST_UUIDS.lead1,
          tenantId: TEST_UUIDS.tenant1,
          lead: { email: 'test@example.com', source: 'WEBSITE' },
        });
        await expect(processScoringJob(job)).rejects.toBeInstanceOf(ScoringFailedError);
      }
      expect(mockScoreLead).toHaveBeenCalledTimes(jobs * 2);
    });

    it("does not open the shared breaker on one tenant's budget refusal: no provider was called (codex)", async () => {
      mockScoreLead.mockReset();
      mockScoreLead.mockImplementation(async () => {
        throw Object.assign(new Error('monthly AI ceiling reached for scoring'), {
          code: 'PURPOSE_CEILING_REACHED',
        });
      });

      const jobs = 7;
      for (let i = 0; i < jobs; i++) {
        const job = createMockJob({
          leadId: TEST_UUIDS.lead1,
          tenantId: TEST_UUIDS.tenant1,
          lead: { email: 'test@example.com', source: 'WEBSITE' },
        });
        await expect(processScoringJob(job)).rejects.toBeInstanceOf(ScoringFailedError);
      }
      expect(mockScoreLead).toHaveBeenCalledTimes(jobs * 2);
    });

    it('does not open the shared breaker on Claude refusals: they are about the lead, not the provider', async () => {
      mockScoreLead.mockReset();
      mockScoreLead.mockImplementation(async () => {
        throw Object.assign(new Error('Claude returned no usable answer (stop_reason=refusal)'), {
          name: 'AnthropicIncompleteResponseError',
          stopReason: 'refusal',
        });
      });

      const jobs = 7;
      for (let i = 0; i < jobs; i++) {
        const job = createMockJob({
          leadId: TEST_UUIDS.lead1,
          tenantId: TEST_UUIDS.tenant1,
          lead: { email: 'test@example.com', source: 'WEBSITE' },
        });
        await expect(processScoringJob(job)).rejects.toBeInstanceOf(ScoringFailedError);
      }
      expect(mockScoreLead).toHaveBeenCalledTimes(jobs * 2);
    });

    it('does not open the shared breaker when the monthly AI budget is used up: no provider was called', async () => {
      mockScoreLead.mockReset();
      mockScoreLead.mockImplementation(async () => {
        throw Object.assign(new Error('Monthly AI budget reached'), {
          code: 'AI_MONTHLY_BUDGET_EXCEEDED',
        });
      });

      const jobs = 7;
      for (let i = 0; i < jobs; i++) {
        const job = createMockJob({
          leadId: TEST_UUIDS.lead1,
          tenantId: TEST_UUIDS.tenant1,
          lead: { email: 'test@example.com', source: 'WEBSITE' },
        });
        // A failure, never a score: the lead stays "Not scored" (#1231).
        await expect(processScoringJob(job)).rejects.toBeInstanceOf(ScoringFailedError);
      }
      expect(mockScoreLead).toHaveBeenCalledTimes(jobs * 2);
    });
  });
});
