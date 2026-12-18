/**
 * Insight Generation Chain
 *
 * Generates AI-powered CRM insights from pipeline, lead, contact, and task data.
 * Uses LangChain structured outputs to produce actionable recommendations with
 * confidence scores and natural language analysis.
 *
 * Features:
 * - Multi-category insight generation (deal health, lead scoring, engagement, performance)
 * - Confidence scoring (0-1)
 * - Actionable recommendations with priority ranking
 * - Fallback heuristic generation when LLM is unavailable
 * - Production guard to prevent mock provider usage
 *
 * @module chains/insight-generation
 */

import { PromptTemplate } from '@langchain/core/prompts';
import type { RunnableConfig } from '@langchain/core/runnables';
import { BUILTIN_CHAIN_TEMPLATES } from '@intelliflow/application';
import { recordedChainRun } from '../monitoring/chain-run-recorder.js';
import { z } from 'zod';
import { aiConfig, type AIProvider } from '../config/ai.config';
import { sanitizeStringField } from '../utils/input-sanitizer';
import { createLLM, createLLMForTenant } from '../lib/llm-factory';
import { loadVersionedPrompt, CHAIN_TYPE_MAP } from '../versioning/chain-version-loader';
import { usableVersionedPrompt } from '../versioning/versioned-prompt';
import { formatPounds } from '../utils/format-pounds';
import pino from 'pino';
import { isAiActionsExhausted } from '../lib/ai-actions-allowance';

const logger = pino({
  name: 'insight-generation-chain',
  level: process.env.LOG_LEVEL || 'info',
});

// =============================================================================
// Production Guard
// =============================================================================

/**
 * Throws error if mock provider is used in production
 */
function validateProviderForProduction(): void {
  const isProduction = process.env.NODE_ENV === 'production';
  const isMockProvider = aiConfig.provider === 'mock';

  if (isProduction && isMockProvider) {
    throw new Error(
      'SECURITY: Mock AI provider cannot be used in production environment. ' +
        'Configure AI_PROVIDER to use "openai" or "ollama" for production workloads.'
    );
  }
}

// =============================================================================
// Types and Schemas
// =============================================================================

/** Entity types that can be analyzed for insights */
const INSIGHT_ENTITY_TYPES = ['opportunity', 'lead', 'contact', 'task', 'deal'] as const;

/** Insight types produced by the chain */
const INSIGHT_TYPES = ['warning', 'opportunity', 'reminder', 'achievement'] as const;

/** Priority levels for insights */
const INSIGHT_PRIORITIES = ['critical', 'high', 'medium', 'low'] as const;

/**
 * Summary of a deal for insight analysis
 */
const DealSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  daysSinceUpdate: z.number(),
  stage: z.string().optional(),
  value: z.number().optional(),
});

/**
 * Summary of a lead for insight analysis
 */
const LeadSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  score: z.number(),
  company: z.string().optional(),
  status: z.string().optional(),
});

/**
 * Summary of a contact for insight analysis
 */
const ContactSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  daysSinceContact: z.number().nullable(),
  hasOpenOpportunities: z.boolean().optional(),
});

/**
 * Input schema for insight generation
 */
export const InsightGenerationInputSchema = z.object({
  tenantId: z.string(),
  userId: z.string(),
  dealsAtRisk: z.array(DealSummarySchema).default([]),
  hotLeads: z.array(LeadSummarySchema).default([]),
  overdueTasksCount: z.number().default(0),
  staleContacts: z.array(ContactSummarySchema).default([]),
  /** The no-contact threshold, in days, the caller selected staleContacts by. */
  staleContactDays: z.number().int().positive().optional(),
  /** The no-update threshold, in days, the caller selected dealsAtRisk by. */
  dealAtRiskDays: z.number().int().positive().optional(),
  /** The lowest score the caller selected hotLeads by. */
  hotLeadScore: z.number().int().positive().optional(),
});

export type InsightGenerationInput = z.infer<typeof InsightGenerationInputSchema>;

/**
 * A stale contact's own open-deal status as the model reads it: yes only when the caller knows
 * the contact has an open deal, no when it knows it has none, unknown when it did not say.
 */
function openDealStatus(contact: z.infer<typeof ContactSummarySchema>): 'yes' | 'no' | 'unknown' {
  if (contact.hasOpenOpportunities === true) return 'yes';
  return contact.hasOpenOpportunities === false ? 'no' : 'unknown';
}

/**
 * Removes fixed claims from the headings, which the built-in prompt carried until 2026-12 and a
 * tenant's saved prompt (a ChainVersion row) may still hold:
 * - STALE CONTACTS, "with open opportunities": each contact line now states its own open-deal
 *   status;
 * - STALE CONTACTS, "30+ days without contact": callers select at different thresholds (the home
 *   page at 30, the scheduled tenant job at 14), so the heading says "without recent contact" and
 *   the contacts block states the threshold this caller used;
 * - DEALS AT RISK, "no interaction in 14+ days": the same (the home page at 14, the tenant job at
 *   7), and what they select by is the deal's last update, not an interaction;
 * - HOT LEADS, "score >= 80, not yet converted": the home page selects at 80, the tenant job at
 *   60, so the heading says "by score" and the leads block states the threshold.
 */
export function withoutFixedHeadingClaims(prompt: string): string {
  return prompt.split('\n').map(neutralHeading).join('\n');
}

const OPEN_DEALS_CLAIM = 'with open opportunities';
const NOT_CONVERTED_CLAIM = 'not yet converted';
const FIXED_SCORE = 'score >= ';
const FIXED_THRESHOLD = '+ days without contact';
const FIXED_DEAL_THRESHOLD = { before: 'no interaction in ', after: '+ days' };

function neutralHeading(line: string): string {
  const heading = line.trimStart().toLowerCase();
  if (heading.startsWith('stale contacts (')) {
    return withoutFixedThreshold(withoutClaim(line, OPEN_DEALS_CLAIM));
  }
  if (heading.startsWith('hot leads (')) {
    return withoutFixedScore(withoutClaim(line, NOT_CONVERTED_CLAIM));
  }
  return heading.startsWith('deals at risk (') ? withoutFixedDealThreshold(line) : line;
}

/** "no interaction in 14+ days" (any number) becomes "no recent update". */
function withoutFixedDealThreshold(line: string): string {
  const { before, after } = FIXED_DEAL_THRESHOLD;
  const lower = line.toLowerCase();
  const at = lower.indexOf(before);
  if (at < 0) return line;
  const digits = at + before.length;
  const end = endOfDigits(line, digits);
  if (end === digits || !lower.startsWith(after, end)) return line;
  return `${line.slice(0, at)}no recent update${line.slice(end + after.length)}`;
}

/** "score >= 80" (any number) becomes "by score". */
function withoutFixedScore(line: string): string {
  const at = line.toLowerCase().indexOf(FIXED_SCORE);
  if (at < 0) return line;
  const end = endOfDigits(line, at + FIXED_SCORE.length);
  if (end === at + FIXED_SCORE.length) return line;
  return `${line.slice(0, at)}by score${line.slice(end)}`;
}

function endOfDigits(line: string, from: number): number {
  let end = from;
  while (line[end] >= '0' && line[end] <= '9') end++;
  return end;
}

/** Drops the claim and the comma or semicolon before it. */
function withoutClaim(line: string, claim: string): string {
  const at = line.toLowerCase().indexOf(claim);
  if (at < 0) return line;
  let start = at;
  while (start > 0 && line[start - 1] === ' ') start--;
  if (start > 0 && (line[start - 1] === ',' || line[start - 1] === ';')) start--;
  return line.slice(0, start) + line.slice(at + claim.length);
}

/** "30+ days without contact" (any number) becomes "without recent contact". */
function withoutFixedThreshold(line: string): string {
  const at = line.toLowerCase().indexOf(FIXED_THRESHOLD);
  if (at < 0) return line;
  let start = at;
  while (start > 0 && line[start - 1] >= '0' && line[start - 1] <= '9') start--;
  if (start === at) return line;
  return `${line.slice(0, start)}without recent contact${line.slice(at + FIXED_THRESHOLD.length)}`;
}

/** The deals-at-risk block: the threshold the caller selected by, when it said, then one line each. */
function dealsAtRiskBlock(input: InsightGenerationInput): string {
  if (input.dealsAtRisk.length === 0) return 'No deals at risk';
  const lines = input.dealsAtRisk.map(
    (d) =>
      `- ${sanitizeStringField(d.name, 200)} (ID: ${d.id}): ${d.daysSinceUpdate} days since last update` +
      (d.stage ? `, stage: ${sanitizeStringField(d.stage, 100)}` : '') +
      (d.value ? `, value: ${formatPounds(d.value)}` : '')
  );
  const threshold =
    input.dealAtRiskDays === undefined
      ? []
      : [`Selected: not updated in ${input.dealAtRiskDays}+ days.`];
  return [...threshold, ...lines].join('\n');
}

/** The hot-leads block: the score the caller selected by, when it said, then one line each. */
function hotLeadsBlock(input: InsightGenerationInput): string {
  if (input.hotLeads.length === 0) return 'No hot leads';
  const lines = input.hotLeads.map(
    (l) =>
      `- ${sanitizeStringField(l.name, 200)} (ID: ${l.id}): score ${l.score}` +
      (l.company ? `, company: ${sanitizeStringField(l.company, 200)}` : '') +
      (l.status ? `, status: ${sanitizeStringField(l.status, 100)}` : '')
  );
  const threshold =
    input.hotLeadScore === undefined ? [] : [`Selected: score ${input.hotLeadScore} or higher.`];
  return [...threshold, ...lines].join('\n');
}

/** The stale-contact block: the threshold the caller selected by, when it said, then one line each. */
function staleContactsBlock(input: InsightGenerationInput): string {
  if (input.staleContacts.length === 0) return 'No stale contacts';
  const lines = input.staleContacts.map(
    (c) =>
      `- ${sanitizeStringField(c.name, 200)} (ID: ${c.id}): ` +
      (c.daysSinceContact === null
        ? 'never contacted'
        : `${c.daysSinceContact} days since last contact`) +
      `, open deals: ${openDealStatus(c)}`
  );
  const threshold =
    input.staleContactDays === undefined
      ? []
      : [`Selected: no contact in ${input.staleContactDays}+ days.`];
  return [...threshold, ...lines].join('\n');
}

/**
 * Single generated insight from the LLM
 */
export const GeneratedInsightSchema = z.object({
  entityId: z.string().nullable(),
  entityType: z.enum(INSIGHT_ENTITY_TYPES).nullable(),
  type: z.enum(INSIGHT_TYPES),
  title: z.string(),
  description: z.string(),
  suggestedActions: z.array(z.string()).max(3),
  confidence: z.number().min(0).max(1),
  priority: z.enum(INSIGHT_PRIORITIES),
  reasoning: z.string(),
});

export type GeneratedInsight = z.infer<typeof GeneratedInsightSchema>;

export interface InsightGenerationResult {
  insights: GeneratedInsight[];
  source: 'llm' | 'fallback';
  executionTimeMs: number;
  error?: string;
}

const DEFAULT_REASONING = 'AI-generated insight based on current CRM activity.';

/**
 * Output schema for LLM parsing
 */
const LLMInsightOutputSchema = z.object({
  insights: z.array(
    z.object({
      entityId: z.string().nullable().optional().default(null),
      entityType: z.enum(INSIGHT_ENTITY_TYPES).nullable().optional().default(null),
      type: z.enum(INSIGHT_TYPES),
      title: z.string(),
      description: z.string(),
      suggestedActions: z.array(z.string()).optional().default([]),
      confidence: z.number(),
      priority: z.enum(INSIGHT_PRIORITIES),
      reasoning: z.string().optional().default(DEFAULT_REASONING),
    })
  ),
});

// =============================================================================
// Insight Generation Chain
// =============================================================================

/**
 * LLM-based Insight Generation Chain
 *
 * Analyzes CRM pipeline data and produces actionable insights with
 * natural language explanations and confidence scores.
 */
export class InsightGenerationChain {
  private structuredModel: { invoke(input: unknown, config?: RunnableConfig): Promise<unknown> };
  private readonly prompt: PromptTemplate;
  private readonly tenantId?: string;
  /** Optional provider override (job-level fallback, #324). */
  private readonly provider?: AIProvider;

  constructor(options?: { tenantId?: string; provider?: AIProvider }) {
    this.tenantId = options?.tenantId;
    this.provider = options?.provider;
    validateProviderForProduction();

    // Initialize LLM via factory — provider/tier routing handled centrally
    const llm = createLLM('reasoning', 'free', {
      temperature: 0.4,
      maxTokens: 2000,
      timeout: aiConfig.openai.timeout,
      provider: this.provider,
    });
    this.structuredModel = (llm as any).withStructuredOutput(LLMInsightOutputSchema);

    this.prompt = new PromptTemplate({
      template: BUILTIN_CHAIN_TEMPLATES.INSIGHT_GENERATION,
      inputVariables: ['dealsData', 'leadsData', 'overdueTasksCount', 'contactsData'],
    });

    logger.info('Insight Generation Chain initialized');
  }

  /**
   * Resolve tenant-versioned prompt override (falls back to default on any error).
   */
  private async resolveVersionedPrompt(): Promise<{
    text: string;
    versionId: string | null;
  } | null> {
    if (!this.tenantId) return null;
    try {
      const chosen = await loadVersionedPrompt(CHAIN_TYPE_MAP.INSIGHT_GENERATION, this.tenantId);
      const text = usableVersionedPrompt(
        'INSIGHT_GENERATION',
        chosen.prompt,
        this.prompt.inputVariables
      );
      // The version is kept with its prompt, so the recorded run names the version it sent.
      return text ? { text: withoutFixedHeadingClaims(text), versionId: chosen.versionId } : null;
    } catch {
      logger.warn(
        {
          chainType: 'INSIGHT_GENERATION',
          tenantId: this.tenantId,
          reason: 'no active version, using default',
        },
        'VersionLoader: failed to load versioned config'
      );
      return null;
    }
  }

  /**
   * Generate insights from CRM data
   */
  async generateInsights(input: InsightGenerationInput): Promise<GeneratedInsight[]> {
    const result = await this.generateInsightsWithMeta(input);
    return result.insights;
  }

  async generateInsightsWithMeta(input: InsightGenerationInput): Promise<InsightGenerationResult> {
    const startTime = Date.now();

    try {
      logger.info(
        {
          tenantId: input.tenantId,
          dealsCount: input.dealsAtRisk.length,
          leadsCount: input.hotLeads.length,
          overdueTasksCount: input.overdueTasksCount,
          contactsCount: input.staleContacts.length,
        },
        'Starting insight generation'
      );

      // Lazy tenant-tier resolution: if tenantId is set, re-resolve model at invoke time.
      if (this.tenantId) {
        const tenantModel = await createLLMForTenant('reasoning', 'free', {
          tenantId: this.tenantId,
          temperature: 0.4,
          maxTokens: 2000,
          timeout: aiConfig.openai.timeout,
          provider: this.provider,
        });
        this.structuredModel = (tenantModel as any).withStructuredOutput(LLMInsightOutputSchema);
      }

      const validatedInput = InsightGenerationInputSchema.parse(input);

      // Fix #12: sanitize all user-provided text fields interpolated into the prompt.
      const dealsData = dealsAtRiskBlock(validatedInput);

      const leadsData = hotLeadsBlock(validatedInput);

      const contactsData = staleContactsBlock(validatedInput);

      // Resolve tenant-versioned prompt if tenantId is available; fall back to default
      const chosen = await this.resolveVersionedPrompt();
      const versionedText = chosen?.text ?? null;
      const activePrompt = versionedText
        ? new PromptTemplate({
            template: versionedText,
            inputVariables: this.prompt.inputVariables,
          })
        : this.prompt;

      const formattedPrompt = await activePrompt.format({
        dealsData,
        leadsData,
        overdueTasksCount: String(validatedInput.overdueTasksCount),
        contactsData,
      });

      // Use structured output model — returns typed object directly
      const parsed = (await recordedChainRun(
        'INSIGHT_GENERATION',
        this.tenantId,
        chosen?.versionId ?? null,
        (callbacks) => this.structuredModel.invoke(formattedPrompt, { callbacks })
      )) as z.infer<typeof LLMInsightOutputSchema>;

      const executionTimeMs = Date.now() - startTime;

      // Cost is metered by the tracing wrapper on the model call itself (PG-199,
      // lib/usage-metering.ts); this used to record 0/0 tokens under the wrong purpose.

      logger.info(
        {
          insightCount: parsed.insights.length,
          executionTimeMs,
        },
        'Insight generation completed'
      );

      return {
        insights: parsed.insights.map((insight) => ({
          ...insight,
          entityId: insight.entityId ?? null,
          entityType: insight.entityType ?? null,
          confidence: Math.min(1, Math.max(0, insight.confidence)),
          suggestedActions: insight.suggestedActions.slice(0, 3),
          reasoning: insight.reasoning || DEFAULT_REASONING,
        })),
        source: 'llm',
        executionTimeMs,
      };
    } catch (error) {
      // The plan's AI actions are used up: fail with that reason, never answer with a heuristic.
      if (isAiActionsExhausted(error)) throw error;
      const executionTimeMs = Date.now() - startTime;
      const errorMessage = error instanceof Error ? error.message : String(error);

      logger.error(
        {
          error: errorMessage,
          executionTimeMs,
        },
        'Insight generation failed, using fallback heuristics'
      );

      return {
        insights: this.generateFallbackInsights(input),
        source: 'fallback',
        executionTimeMs,
        error: errorMessage,
      };
    }
  }

  /**
   * Generate fallback insights using heuristic rules when LLM is unavailable
   */
  generateFallbackInsights(input: InsightGenerationInput): GeneratedInsight[] {
    const insights: GeneratedInsight[] = [];

    input.dealsAtRisk.forEach((deal) => {
      insights.push({
        entityId: deal.id,
        entityType: 'opportunity',
        type: 'warning',
        title: `Deal at Risk: ${deal.name}`,
        description: `Last updated ${deal.daysSinceUpdate} days ago. Consider scheduling a follow-up.`,
        suggestedActions: [
          'Schedule a check-in call',
          'Send a progress update email',
          'Review deal timeline',
        ],
        confidence: 0.4,
        priority: deal.daysSinceUpdate > 21 ? 'critical' : 'high',
        reasoning: 'Heuristic: deal not updated recently',
      });
    });

    input.hotLeads.forEach((lead) => {
      insights.push({
        entityId: lead.id,
        entityType: 'lead',
        type: 'opportunity',
        title: `Hot Lead: ${lead.name}`,
        description: `Lead score is ${lead.score}. Consider a timely follow-up.`,
        suggestedActions: [
          'Send personalized follow-up',
          'Schedule a discovery call',
          'Prepare a proposal',
        ],
        confidence: 0.4,
        priority: lead.score >= 90 ? 'critical' : 'high',
        reasoning: 'Heuristic: lead score at or above threshold',
      });
    });

    if (input.overdueTasksCount > 0) {
      insights.push({
        entityId: null,
        entityType: 'task',
        type: 'reminder',
        title: `${input.overdueTasksCount} Overdue Task${input.overdueTasksCount > 1 ? 's' : ''}`,
        // The count can cover the whole workspace, so it is not called the reader's own.
        description:
          input.overdueTasksCount > 1
            ? 'These tasks are past their due date. Review and update the task list.'
            : 'This task is past its due date. Review and update the task list.',
        suggestedActions: [
          'Review overdue tasks',
          'Reprioritize or reschedule',
          'Delegate if possible',
        ],
        confidence: 0.4,
        priority: input.overdueTasksCount > 5 ? 'high' : 'medium',
        reasoning: 'Heuristic: overdue task count',
      });
    }

    input.staleContacts.forEach((contact) => {
      // Open deals are mentioned only when the input says the contact has them: the tenant job
      // also flags contacts with no deals, and unknown is not "yes" (never show false data).
      const hasOpenDeals = contact.hasOpenOpportunities === true;
      const lastContact =
        contact.daysSinceContact === null
          ? 'Never contacted.'
          : `No interaction in ${contact.daysSinceContact} days.`;
      insights.push({
        entityId: contact.id,
        entityType: 'contact',
        type: 'warning',
        title: `Stale Contact: ${contact.name}`,
        description: hasOpenDeals
          ? `${lastContact} This contact has open opportunities.`
          : lastContact,
        suggestedActions: [
          'Schedule a follow-up',
          'Send a re-engagement email',
          ...(hasOpenDeals ? ['Review opportunity status'] : []),
        ],
        confidence: 0.4,
        priority: 'medium',
        reasoning: 'Heuristic: no recent contact',
      });
    });

    // Nothing flagged gives no insight, never a reassurance: the caller says what was checked.
    return insights;
  }
}

// =============================================================================
// Singleton Export
// =============================================================================

let _insightGenerationChain: InsightGenerationChain | null = null;

export function getInsightGenerationChain(): InsightGenerationChain {
  _insightGenerationChain ??= new InsightGenerationChain();
  return _insightGenerationChain;
}

/**
 * Lazy proxy for global access
 */
function createLazyInsightProxy(): InsightGenerationChain {
  return new Proxy({} as InsightGenerationChain, {
    get(_target, prop) {
      const chain = getInsightGenerationChain();
      const key = prop as keyof InsightGenerationChain;
      const value = chain[key];
      return typeof value === 'function' ? value.bind(chain) : value;
    },
  });
}

export const insightGenerationChain = createLazyInsightProxy();
