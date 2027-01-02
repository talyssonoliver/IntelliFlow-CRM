/**
 * Prediction jobs on the real, shared circuit breaker: an answer our own checks reject falls back
 * for that one prediction, and never stops the AI for the predictions after it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';
import type { CircuitBreaker as Breaker } from '../../utils/circuit-breaker';

const { nbaExecute, qualExecute, predictChurn, breakers } = vi.hoisted(() => ({
  nbaExecute: vi.fn(),
  qualExecute: vi.fn(),
  predictChurn: vi.fn(),
  breakers: new Map<string, unknown>(),
}));

vi.mock('@intelliflow/db', () => ({
  prisma: {
    leadAIInsight: { upsert: async () => ({}), findUnique: async () => null },
    contactAIInsight: { upsert: async () => ({}) },
    notification: { create: async () => ({}) },
  },
}));
vi.mock('../../lib/data-request-guard', async (importOriginal) =>
  (await import('../../test/mocks/data-request-guard.mock')).passThroughGuard(
    await importOriginal()
  )
);
vi.mock('../../utils/audit-log', () => ({ logAIAgentAction: async () => undefined }));
vi.mock('../../monitoring/hallucination-checker', () => ({
  hallucinationChecker: {
    checkOutput: async () => ({ hallucinated: false, score: 0, hallucinationTypes: [] }),
  },
}));
vi.mock('../../lib/llm-factory', async () => {
  const { CircuitBreaker } = await import('../../utils/circuit-breaker');
  return {
    getLLMBreaker: (purpose: string, tier: string) => {
      const key = `${purpose}-${tier}`;
      if (!breakers.has(key)) breakers.set(key, new CircuitBreaker(5, 60_000));
      return breakers.get(key);
    },
    createLLM: () => ({}),
    createLLMForTenant: async () => ({}),
    createEmbeddings: () => ({}),
  };
});
vi.mock('../../agents/next-best-action.agent', () => ({
  createNBAAgent: () => ({ execute: nbaExecute }),
}));
vi.mock('../../agents/qualification.agent', () => ({
  qualificationAgent: { execute: qualExecute },
  createQualificationTask: (input: unknown) => ({ id: 'task', input }),
}));
vi.mock('../../chains/churn-risk.chain', () => ({
  ChurnRiskChain: class {
    predictChurnRisk = predictChurn;
  },
}));

import { OutputRejectedError } from '../../agents/base.agent';
import { getLLMBreaker } from '../../lib/llm-factory';
import { processPredictionJob, type PredictionJobData } from '../prediction.job';

function job(predictionType: PredictionJobData['predictionType']): Job<PredictionJobData> {
  return {
    id: 'job-1',
    token: 'lock',
    data: {
      entityType: 'lead',
      entityId: '00000000-0000-4000-8000-000000000003',
      predictionType,
      tenantId: '00000000-0000-4000-8000-000000000002',
      context: { userId: '00000000-0000-4000-8000-000000000010' },
      priority: 5,
    },
    updateProgress: async () => undefined,
    extendLock: async () => undefined,
  } as unknown as Job<PredictionJobData>;
}

const rejected = () => new OutputRejectedError('Hallucination detected: types=unsupported_claim');
const breakerOf = (purpose: 'reasoning' | 'qualification' | 'scoring', tier: 'free' | 'standard') =>
  getLLMBreaker(purpose, tier) as Breaker;

const goodNba = {
  success: true,
  confidence: 0.8,
  output: {
    entitySummary: 'S',
    recommendations: [{ action: 'CALL', title: 'C', description: 'D', confidence: 0.9 }],
  },
};
const goodQualification = {
  success: true,
  confidence: 0.9,
  output: {
    qualificationLevel: 'HIGH',
    reasoning: 'fits',
    nextSteps: ['call'],
    recommendedActions: [],
  },
};

beforeEach(() => {
  breakers.clear();
});

describe('rejected answers do not stop the AI for later predictions', () => {
  it.each([
    ['NEXT_BEST_ACTION', nbaExecute, goodNba, 'CALL', 'reasoning', 'standard'],
    ['QUALIFICATION', qualExecute, goodQualification, 'HIGHLY_QUALIFIED', 'qualification', 'free'],
  ] as const)('%s', async (type, execute, good, expected, purpose, tier) => {
    execute.mockImplementation(async () => {
      throw rejected();
    });
    for (let i = 0; i < 5; i++) {
      // Still rejected: the prediction is the low-confidence fallback.
      expect((await processPredictionJob(job(type))).prediction.confidence).toBe(0.3);
    }
    expect(breakerOf(purpose, tier).getState()).toMatchObject({ state: 'CLOSED', failureCount: 0 });

    execute.mockImplementation(async () => good);
    expect((await processPredictionJob(job(type))).prediction.value).toBe(expected);
    expect(execute).toHaveBeenCalledTimes(6);
  });

  // The agents turn a provider error into a result, which is not counted: this covers the job only.
  it('five errors thrown by an agent in a row open the breaker', async () => {
    nbaExecute.mockImplementation(async () => {
      throw new Error('503');
    });
    for (let i = 0; i < 6; i++) await processPredictionJob(job('NEXT_BEST_ACTION'));
    expect(breakerOf('reasoning', 'standard').getState().state).toBe('OPEN');
    // The sixth prediction did not reach the agent.
    expect(nbaExecute).toHaveBeenCalledTimes(5);
  });
});

describe('churn risk shares its breaker with lead scoring', () => {
  const failScoring = () =>
    breakerOf('scoring', 'free')
      .execute(() => Promise.reject(new Error('503')))
      .catch(() => undefined);

  it('a heuristic churn result does not hide a provider outage from it', async () => {
    predictChurn.mockImplementation(async () => ({
      riskScore: 0.3,
      confidence: 0.4,
      explanation: 'heuristic',
      recommendations: [],
      modelVersion: 'fallback:heuristic:v2',
    }));
    for (let i = 0; i < 4; i++) await failScoring();
    await processPredictionJob(job('CHURN_RISK'));
    await failScoring();
    expect(breakerOf('scoring', 'free').getState().state).toBe('OPEN');
  });

  it('one workspace without AI actions left does not open it', async () => {
    predictChurn.mockImplementation(async () => {
      throw Object.assign(new Error('limit reached'), { code: 'AI_ACTIONS_EXHAUSTED' });
    });
    for (let i = 0; i < 5; i++) await processPredictionJob(job('CHURN_RISK'));
    expect(breakerOf('scoring', 'free').getState()).toMatchObject({
      state: 'CLOSED',
      failureCount: 0,
    });
  });
});
