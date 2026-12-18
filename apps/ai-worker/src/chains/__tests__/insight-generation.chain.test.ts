/**
 * Insight Generation Chain Tests
 *
 * Tests:
 * 1. Mock provider returns valid structured JSON
 * 2. LLM throws timeout → fallback returns insights with confidence: 0.4
 * 3. LLM returns malformed JSON → fallback kicks in
 * 4. Empty input (no flagged items) → no insight (#1219)
 * 5. Validate Zod constraints (confidence bounds, priority enum, entityType enum)
 * 6. Production guard throws when AI_PROVIDER=mock in NODE_ENV=production
 * 7. The chain records no usage itself (PG-199: metered once by the tracing wrapper)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../config/ai.config', () => ({
  aiConfig: {
    provider: 'mock',
    openai: {
      model: 'gpt-4',
      temperature: 0.4,
      maxTokens: 2000,
      timeout: 30000,
      apiKey: 'test-key',
    },
    ollama: { baseUrl: 'http://localhost:11434', model: 'mistral' },
    features: { enableChainLogging: false },
    costTracking: { enabled: true },
  },
}));

// Pattern A: mock the factory — the mock provider routes through createLLM
vi.mock('../../lib/llm-factory.js', () => ({
  createLLM: vi.fn(() => ({
    invoke: vi.fn().mockResolvedValue({ content: '{}' }),
    withStructuredOutput: vi.fn(() => ({
      invoke: vi.fn().mockResolvedValue({}),
    })),
  })),
  // The chain also resolves a tenant-scoped model via createLLMForTenant (async). Without this
  // export the mock threw "No createLLMForTenant export", which the chain caught into its fallback
  // path — but that vitest module error pollutes the run and exits the shard process non-zero.
  // Return a schema-VALID empty insights payload so the tenant path resolves cleanly (no
  // "Cannot read 'length'" noise) rather than silently falling back; tests that need the fallback
  // override the version loader / LLM per-case.
  createLLMForTenant: vi.fn(async () => ({
    invoke: vi.fn().mockResolvedValue({ content: '{"insights":[]}' }),
    withStructuredOutput: vi.fn(() => ({
      invoke: vi.fn().mockResolvedValue({ insights: [] }),
    })),
  })),
  createEmbeddings: vi.fn(() => ({
    embedQuery: vi.fn().mockResolvedValue([]),
    embedDocuments: vi.fn().mockResolvedValue([]),
  })),
}));

vi.mock('../../utils/cost-tracker', () => ({
  costTracker: { recordUsage: vi.fn() },
}));

// Mock the VersionLoader singleton so tests never hit the DB.
// Default: getChainConfig throws (simulates no active version → fallback to default prompt).
vi.mock('../../versioning/chain-version-loader', () => ({
  getVersionLoader: vi.fn(() => ({
    getChainConfig: vi.fn().mockRejectedValue(new Error('No active version')),
  })),
  CHAIN_TYPE_MAP: {
    LEAD_SCORING: 'SCORING',
    CHURN_RISK: 'SCORING',
    INSIGHT_GENERATION: 'QUALIFICATION',
    SENTIMENT_ANALYSIS: 'EMAIL_WRITER',
    TICKET_ROUTING: 'FOLLOWUP',
    AUTO_RESPONSE: 'EMAIL_WRITER',
  },
  configureVersionLoader: vi.fn(),
  // The chains read prompts through loadVersionedPrompt; it delegates to the mocked loader.
  loadVersionedPrompt: vi.fn(async (type: string, tenantId: string) => {
    const { getVersionLoader } = await import('../../versioning/chain-version-loader');
    const config = await getVersionLoader().getChainConfig(type as never, { tenantId });
    return { prompt: config?.prompt ?? null, versionId: null };
  }),
}));

import {
  InsightGenerationChain,
  InsightGenerationInputSchema,
  GeneratedInsightSchema,
  type InsightGenerationInput,
} from '../insight-generation.chain';
import { costTracker } from '../../utils/cost-tracker';

const mockRecordUsage = vi.mocked(costTracker.recordUsage);

function createInput(overrides: Partial<InsightGenerationInput> = {}): InsightGenerationInput {
  return {
    tenantId: 'tenant-001',
    userId: 'user-001',
    dealsAtRisk: [],
    hotLeads: [],
    overdueTasksCount: 0,
    staleContacts: [],
    ...overrides,
  };
}

describe('InsightGenerationChain', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('constructor with mock provider', () => {
    it('should create chain with mock provider', () => {
      const chain = new InsightGenerationChain();
      expect(chain).toBeDefined();
    });
  });

  describe('generateInsights', () => {
    it('should return valid structured insights from mock provider', async () => {
      const chain = new InsightGenerationChain();
      const input = createInput({
        dealsAtRisk: [{ id: 'deal-1', name: 'Enterprise Renewal', daysSinceUpdate: 18 }],
        hotLeads: [{ id: 'lead-1', name: 'Acme Corp', score: 92, company: 'Acme' }],
      });

      const result = await chain.generateInsights(input);

      expect(result.length).toBeGreaterThan(0);
      result.forEach((insight) => {
        const parsed = GeneratedInsightSchema.safeParse(insight);
        expect(parsed.success).toBe(true);
        expect(insight.confidence).toBeGreaterThanOrEqual(0);
        expect(insight.confidence).toBeLessThanOrEqual(1);
      });
    });

    it('shows the model a deal value in pounds, never dollars', async () => {
      const chain = new InsightGenerationChain();
      const invoke = vi.fn().mockResolvedValue({ insights: [] });
      (chain as any).structuredModel = { invoke };

      await chain.generateInsights(
        createInput({
          dealsAtRisk: [
            { id: 'deal-1', name: 'Enterprise Renewal', daysSinceUpdate: 18, value: 12500 },
          ],
        })
      );

      const prompt = String(invoke.mock.calls[0][0]);
      expect(prompt).toContain('value: £12,500');
      expect(prompt).not.toContain('$12,500');
    });

    describe("the model is told each stale contact's own deal status", () => {
      const contacts = [
        { id: 'c-yes', name: 'Has Deals', daysSinceContact: 40, hasOpenOpportunities: true },
        { id: 'c-no', name: 'No Deals', daysSinceContact: 40, hasOpenOpportunities: false },
        { id: 'c-unk', name: 'Unknown Deals', daysSinceContact: null },
      ];

      it('marks open deals yes only when the contact has them, no or unknown otherwise', async () => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(createInput({ staleContacts: contacts }));

        const prompt = String(invoke.mock.calls[0][0]);
        expect(prompt).toMatch(/Has Deals \(ID: c-yes\):[^\n]*open deals: yes/);
        expect(prompt).toMatch(/No Deals \(ID: c-no\):[^\n]*open deals: no/);
        expect(prompt).toMatch(/Unknown Deals \(ID: c-unk\):[^\n]*open deals: unknown/);
        expect(prompt).not.toContain('with open opportunities');
      });

      it("drops the blanket claim from a tenant's saved prompt too", async () => {
        const { getVersionLoader } = await import('../../versioning/chain-version-loader');
        const { createLLMForTenant } = await import('../../lib/llm-factory.js');
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        vi.mocked(createLLMForTenant).mockResolvedValueOnce({
          withStructuredOutput: vi.fn(() => ({ invoke })),
        } as never);
        vi.mocked(getVersionLoader).mockReturnValueOnce({
          getChainConfig: vi.fn().mockResolvedValue({
            prompt:
              'Deals: {dealsData}\nLeads: {leadsData}\nTasks: {overdueTasksCount}\n' +
              'STALE CONTACTS (30+ days without contact, with open opportunities):\n{contactsData}',
          }),
        } as never);

        const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-saved' });
        await tenantChain.generateInsightsWithMeta(createInput({ staleContacts: contacts }));

        const prompt = String(invoke.mock.calls[0][0]);
        expect(prompt).toContain('STALE CONTACTS (without recent contact):');
        expect(prompt).not.toContain('with open opportunities');
        expect(prompt).toMatch(/No Deals \(ID: c-no\):[^\n]*open deals: no/);
      });
    });

    describe('the model is told the threshold the caller selected stale contacts by', () => {
      const contacts = [{ id: 'c1', name: 'Ada', daysSinceContact: 20 }];

      it.each([14, 30])('states %i+ days, never a fixed 30', async (days) => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(
          createInput({ staleContacts: contacts, staleContactDays: days })
        );

        const prompt = String(invoke.mock.calls[0][0]);
        expect(prompt).toContain(`no contact in ${days}+ days`);
        if (days !== 30) expect(prompt).not.toContain('30+ days');
      });

      it('claims no threshold when the caller gave none', async () => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(createInput({ staleContacts: contacts }));

        const prompt = String(invoke.mock.calls[0][0]);
        const staleBlock = prompt.slice(prompt.indexOf('STALE CONTACTS'));
        expect(staleBlock).not.toContain('+ days');
      });

      it("replaces a fixed threshold in a tenant's saved heading with the real one", async () => {
        const { getVersionLoader } = await import('../../versioning/chain-version-loader');
        const { createLLMForTenant } = await import('../../lib/llm-factory.js');
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        vi.mocked(createLLMForTenant).mockResolvedValueOnce({
          withStructuredOutput: vi.fn(() => ({ invoke })),
        } as never);
        vi.mocked(getVersionLoader).mockReturnValueOnce({
          getChainConfig: vi.fn().mockResolvedValue({
            prompt:
              'Deals: {dealsData}\nLeads: {leadsData}\nTasks: {overdueTasksCount}\n' +
              'STALE CONTACTS (30+ days without contact, with open opportunities):\n{contactsData}',
          }),
        } as never);

        const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-saved' });
        await tenantChain.generateInsightsWithMeta(
          createInput({ staleContacts: contacts, staleContactDays: 14 })
        );

        const prompt = String(invoke.mock.calls[0][0]);
        expect(prompt).toContain('STALE CONTACTS (without recent contact):');
        expect(prompt).not.toContain('30+ days');
        expect(prompt).toContain('no contact in 14+ days');
      });
    });

    describe('the model is told the threshold the caller selected deals at risk by', () => {
      const deals = [{ id: 'd1', name: 'Renewal', daysSinceUpdate: 9 }];
      const dealsBlock = (prompt: string) =>
        prompt.slice(prompt.indexOf('DEALS AT RISK'), prompt.indexOf('LEADS'));

      it.each([7, 14])('states %i+ days without an update, never a fixed 14', async (days) => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(createInput({ dealsAtRisk: deals, dealAtRiskDays: days }));

        const block = dealsBlock(String(invoke.mock.calls[0][0]));
        expect(block).toContain(`not updated in ${days}+ days`);
        expect(block).not.toContain('no interaction');
        if (days !== 14) expect(block).not.toContain('14+ days');
      });

      it('claims no threshold when the caller gave none', async () => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(createInput({ dealsAtRisk: deals }));

        const block = dealsBlock(String(invoke.mock.calls[0][0]));
        expect(block).toContain('9 days since last update');
        expect(block).not.toContain('+ days');
      });

      it("replaces the fixed threshold in a tenant's saved heading with the real one", async () => {
        const { getVersionLoader } = await import('../../versioning/chain-version-loader');
        const { createLLMForTenant } = await import('../../lib/llm-factory.js');
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        vi.mocked(createLLMForTenant).mockResolvedValueOnce({
          withStructuredOutput: vi.fn(() => ({ invoke })),
        } as never);
        vi.mocked(getVersionLoader).mockReturnValueOnce({
          getChainConfig: vi.fn().mockResolvedValue({
            prompt:
              'DEALS AT RISK (no interaction in 14+ days):\n{dealsData}\nHOT LEADS:\n{leadsData}\n' +
              'Tasks: {overdueTasksCount}\nContacts: {contactsData}',
          }),
        } as never);

        const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-saved' });
        await tenantChain.generateInsightsWithMeta(
          createInput({ dealsAtRisk: deals, dealAtRiskDays: 7 })
        );

        const block = dealsBlock(String(invoke.mock.calls[0][0]));
        expect(block).toContain('DEALS AT RISK (no recent update):');
        expect(block).not.toContain('14+ days');
        expect(block).toContain('not updated in 7+ days');
      });
    });

    describe('the model is told the score the caller selected hot leads by', () => {
      const leads = [{ id: 'l1', name: 'Ada', score: 65 }];
      const leadsBlock = (prompt: string) =>
        prompt.slice(prompt.indexOf('HOT LEADS'), prompt.indexOf('OVERDUE TASKS'));

      it.each([60, 80])('states a score of %i or higher, never a fixed 80', async (score) => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(createInput({ hotLeads: leads, hotLeadScore: score }));

        const block = leadsBlock(String(invoke.mock.calls[0][0]));
        expect(block).toContain(`Selected: score ${score} or higher.`);
        expect(block).not.toContain('>=');
        expect(block).not.toContain('not yet converted');
      });

      it('claims no threshold when the caller gave none', async () => {
        const chain = new InsightGenerationChain();
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        (chain as any).structuredModel = { invoke };

        await chain.generateInsights(createInput({ hotLeads: leads }));

        const block = leadsBlock(String(invoke.mock.calls[0][0]));
        expect(block).toContain('Ada (ID: l1): score 65');
        expect(block).not.toContain('or higher');
        expect(block).not.toContain('80');
      });

      it("drops both claims from a tenant's saved heading", async () => {
        const { getVersionLoader } = await import('../../versioning/chain-version-loader');
        const { createLLMForTenant } = await import('../../lib/llm-factory.js');
        const invoke = vi.fn().mockResolvedValue({ insights: [] });
        vi.mocked(createLLMForTenant).mockResolvedValueOnce({
          withStructuredOutput: vi.fn(() => ({ invoke })),
        } as never);
        vi.mocked(getVersionLoader).mockReturnValueOnce({
          getChainConfig: vi.fn().mockResolvedValue({
            prompt:
              'Deals: {dealsData}\nHOT LEADS (score >= 80, not yet converted):\n{leadsData}\n' +
              'OVERDUE TASKS: {overdueTasksCount}\nContacts: {contactsData}',
          }),
        } as never);

        const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-saved' });
        await tenantChain.generateInsightsWithMeta(
          createInput({ hotLeads: leads, hotLeadScore: 60 })
        );

        const block = leadsBlock(String(invoke.mock.calls[0][0]));
        expect(block).toContain('HOT LEADS (by score):');
        expect(block).toContain('Selected: score 60 or higher.');
      });
    });

    it('claims nothing the data does not show in the fallback text', () => {
      const [deal, lead, tasks] = new InsightGenerationChain().generateFallbackInsights(
        createInput({
          dealsAtRisk: [{ id: 'd1', name: 'Renewal', daysSinceUpdate: 9 }],
          hotLeads: [{ id: 'l1', name: 'Ada', score: 65 }],
          overdueTasksCount: 2,
        })
      );

      // days since the last update, not since an interaction
      expect(deal.description).toBe('Last updated 9 days ago. Consider scheduling a follow-up.');
      expect(deal.reasoning).toBe('Heuristic: deal not updated recently');
      // a score of 65 is a score, not a buying signal
      expect(lead.description).toBe('Lead score is 65. Consider a timely follow-up.');
      expect(lead.reasoning).toBe('Heuristic: lead score at or above threshold');
      // the count can cover the whole workspace, not only the reader's tasks
      expect(tasks.description).toBe(
        'These tasks are past their due date. Review and update the task list.'
      );
    });

    it('should fall back to heuristics when LLM throws timeout', async () => {
      const chain = new InsightGenerationChain();
      // Override the model to throw
      (chain as any).structuredModel = {
        invoke: vi.fn().mockRejectedValue(new Error('Request timeout')),
      };

      const input = createInput({
        dealsAtRisk: [{ id: 'deal-1', name: 'Big Deal', daysSinceUpdate: 20 }],
      });

      const result = await chain.generateInsights(input);

      expect(result.length).toBeGreaterThan(0);
      result.forEach((insight) => {
        expect(insight.confidence).toBe(0.4);
      });
    });

    it('should fall back to heuristics when LLM returns malformed JSON', async () => {
      const chain = new InsightGenerationChain();
      // structuredModel throws if the LLM returns invalid data (Zod validation error path)
      (chain as any).structuredModel = {
        invoke: vi.fn().mockRejectedValue(new Error('ZodError: invalid JSON structure')),
      };

      const input = createInput({
        hotLeads: [{ id: 'lead-1', name: 'Jane Doe', score: 85 }],
      });

      const result = await chain.generateInsights(input);

      expect(result.length).toBeGreaterThan(0);
      result.forEach((insight) => {
        expect(insight.confidence).toBe(0.4);
      });
    });

    it('should normalize missing optional LLM fields instead of falling back', async () => {
      const chain = new InsightGenerationChain();
      // structuredModel.invoke returns the parsed object directly (no content wrapper).
      // Optional fields with Zod defaults (suggestedActions, entityId, reasoning) must be
      // explicitly included or undefined in the mock — Zod doesn't run on the mock return.
      (chain as any).structuredModel = {
        invoke: vi.fn().mockResolvedValue({
          insights: [
            {
              entityType: 'task',
              type: 'reminder',
              title: 'Overdue tasks need attention',
              description: 'There are 3 overdue tasks in your pipeline.',
              confidence: 0.8,
              priority: 'high',
              // entityId and reasoning intentionally omitted to test normalization
              suggestedActions: [], // required by chain logic even though Zod marks optional
            },
          ],
        }),
      };

      const result = await chain.generateInsightsWithMeta(
        createInput({
          overdueTasksCount: 3,
        })
      );

      expect(result.source).toBe('llm');
      expect(result.insights).toHaveLength(1);
      expect(result.insights[0].entityId).toBeNull();
      expect(result.insights[0].suggestedActions).toEqual([]);
      expect(result.insights[0].reasoning).toContain('AI-generated insight');
    });

    it('produces no insight, never a reassurance, when no items are flagged (#1219)', async () => {
      const chain = new InsightGenerationChain();
      // Override to throw so we exercise fallback for empty input
      (chain as any).structuredModel = {
        invoke: vi.fn().mockRejectedValue(new Error('timeout')),
      };

      const input = createInput();
      const result = await chain.generateInsights(input);

      expect(result).toEqual([]);
    });
  });

  describe('Zod schema validation', () => {
    it('should validate input schema', () => {
      const valid = InsightGenerationInputSchema.safeParse({
        tenantId: 'tenant-1',
        userId: 'user-1',
        dealsAtRisk: [],
        hotLeads: [],
        overdueTasksCount: 0,
        staleContacts: [],
      });
      expect(valid.success).toBe(true);

      const invalid = InsightGenerationInputSchema.safeParse({
        // missing tenantId
        userId: 'user-1',
      });
      expect(invalid.success).toBe(false);
    });

    it('should validate GeneratedInsight schema constraints', () => {
      // Valid insight
      const valid = GeneratedInsightSchema.safeParse({
        entityId: 'deal-1',
        entityType: 'opportunity',
        type: 'warning',
        title: 'Test',
        description: 'Test description',
        suggestedActions: ['Action 1'],
        confidence: 0.85,
        priority: 'high',
        reasoning: 'Test reasoning',
      });
      expect(valid.success).toBe(true);

      // Invalid confidence (>1)
      const invalidConfidence = GeneratedInsightSchema.safeParse({
        entityId: null,
        entityType: null,
        type: 'warning',
        title: 'Test',
        description: 'Test',
        suggestedActions: [],
        confidence: 1.5,
        priority: 'high',
        reasoning: 'Test',
      });
      expect(invalidConfidence.success).toBe(false);

      // Invalid type
      const invalidType = GeneratedInsightSchema.safeParse({
        entityId: null,
        entityType: null,
        type: 'invalid_type',
        title: 'Test',
        description: 'Test',
        suggestedActions: [],
        confidence: 0.5,
        priority: 'medium',
        reasoning: 'Test',
      });
      expect(invalidType.success).toBe(false);
    });
  });

  describe('production guard', () => {
    it('should throw when mock provider is used in production', () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';

      expect(() => new InsightGenerationChain()).toThrow(
        'SECURITY: Mock AI provider cannot be used in production environment'
      );

      process.env.NODE_ENV = originalEnv;
    });
  });

  describe('cost tracking', () => {
    // PG-199: cost is metered once by the tracing wrapper on the model call; the chain used
    // to add a second 0/0-token record under the wrong purpose (structured-free).
    it('does not record usage itself (the tracing wrapper meters the model call)', async () => {
      const chain = new InsightGenerationChain();
      const input = createInput({
        dealsAtRisk: [{ id: 'deal-1', name: 'Test Deal', daysSinceUpdate: 15 }],
      });

      await chain.generateInsights(input);

      expect(mockRecordUsage).not.toHaveBeenCalled();
    });
  });

  describe('generateFallbackInsights', () => {
    it('should generate correct fallback for deals at risk', () => {
      const chain = new InsightGenerationChain();
      const insights = chain.generateFallbackInsights(
        createInput({
          dealsAtRisk: [{ id: 'deal-1', name: 'Risk Deal', daysSinceUpdate: 25 }],
        })
      );

      expect(insights.length).toBe(1);
      expect(insights[0].type).toBe('warning');
      expect(insights[0].entityType).toBe('opportunity');
      expect(insights[0].priority).toBe('critical'); // 25 > 21
      expect(insights[0].confidence).toBe(0.4);
    });

    it('should generate correct fallback for mixed data', () => {
      const chain = new InsightGenerationChain();
      const insights = chain.generateFallbackInsights(
        createInput({
          dealsAtRisk: [{ id: 'd1', name: 'Deal A', daysSinceUpdate: 15 }],
          hotLeads: [{ id: 'l1', name: 'Lead B', score: 92 }],
          overdueTasksCount: 3,
          staleContacts: [{ id: 'c1', name: 'Contact C', daysSinceContact: null }],
        })
      );

      expect(insights.length).toBe(4);
      const types = insights.map((i) => i.type);
      expect(types).toContain('warning');
      expect(types).toContain('opportunity');
      expect(types).toContain('reminder');
    });

    // The repo rule is never to show false data: the fallback says a stale contact has open deals
    // only when the input says so. The tenant job flags contacts with no deals too.
    describe('a stale contact', () => {
      const staleInsight = (contact: {
        daysSinceContact: number | null;
        hasOpenOpportunities?: boolean;
      }) =>
        new InsightGenerationChain().generateFallbackInsights(
          createInput({ staleContacts: [{ id: 'c1', name: 'Contact C', ...contact }] })
        )[0]!;

      it.each([
        [false, 40],
        [false, null],
        [undefined, 40],
      ] as const)(
        'never claims open deals when hasOpenOpportunities is %s (days %s)',
        (hasOpenOpportunities, daysSinceContact) => {
          const insight = staleInsight({ daysSinceContact, hasOpenOpportunities });

          expect(insight.description).not.toMatch(/open opportunit/i);
          expect(insight.suggestedActions).not.toContain('Review opportunity status');
          expect(insight.description).toBe(
            daysSinceContact === null
              ? 'Never contacted.'
              : `No interaction in ${daysSinceContact} days.`
          );
        }
      );

      it('says it has open deals when it has them', () => {
        const insight = staleInsight({ daysSinceContact: 40, hasOpenOpportunities: true });

        expect(insight.description).toBe(
          'No interaction in 40 days. This contact has open opportunities.'
        );
        expect(insight.suggestedActions).toContain('Review opportunity status');
      });
    });
  });

  // ============================================================
  // H3: VersionLoader integration tests
  // ============================================================

  describe('VersionLoader integration (H3)', () => {
    it('should accept optional tenantId constructor option without throwing', () => {
      expect(() => new InsightGenerationChain({ tenantId: 'tenant-abc' })).not.toThrow();
    });

    it('uses default prompt when VersionLoader returns null (no active version)', async () => {
      const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-xyz' });
      const result = await tenantChain.generateInsightsWithMeta(createInput());

      expect(result).toBeDefined();
      expect(Array.isArray(result.insights)).toBe(true);
    });

    it('uses versioned prompt when VersionLoader returns a config', async () => {
      const { getVersionLoader } = await import('../../versioning/chain-version-loader');
      vi.mocked(getVersionLoader).mockReturnValueOnce({
        getChainConfig: vi.fn().mockResolvedValue({
          prompt: 'Custom versioned insight prompt: {context}',
          model: 'gpt-4',
          temperature: 0.4,
          maxTokens: 2000,
        }),
      } as any);

      const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-versioned' });
      const result = await tenantChain.generateInsightsWithMeta(createInput());

      expect(result).toBeDefined();
      expect(Array.isArray(result.insights)).toBe(true);
    });

    it('falls back to default prompt when VersionLoader throws', async () => {
      const tenantChain = new InsightGenerationChain({ tenantId: 'tenant-throw' });
      await expect(tenantChain.generateInsightsWithMeta(createInput())).resolves.toBeDefined();
    });
  });
});
