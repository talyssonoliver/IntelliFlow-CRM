/**
 * Whose next step a lead keeps: its scoring, qualification and next-best-action jobs finish in
 * any order and share one insight row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';

const { nbaExecute, qualExecute, upsert, findStored } = vi.hoisted(() => ({
  nbaExecute: vi.fn(),
  qualExecute: vi.fn(),
  upsert: vi.fn(async (_args: { create: unknown; update: Record<string, unknown> }) => ({})),
  findStored: vi.fn(),
}));

vi.mock('@intelliflow/db', () => ({
  prisma: {
    leadAIInsight: { upsert, findUnique: findStored },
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
vi.mock('../../lib/llm-factory', () => ({
  getLLMBreaker: () => ({ execute: (fn: () => unknown) => fn() }),
  createLLM: () => ({}),
  createLLMForTenant: async () => ({}),
  createEmbeddings: () => ({}),
}));
vi.mock('../../agents/next-best-action.agent', () => ({
  createNBAAgent: () => ({ execute: nbaExecute }),
}));
vi.mock('../../agents/qualification.agent', () => ({
  qualificationAgent: { execute: qualExecute },
  createQualificationTask: (input: unknown) => ({ id: 'task', input }),
}));

import { processPredictionJob, type PredictionJobData } from '../prediction.job';

async function updateAfter(predictionType: PredictionJobData['predictionType']) {
  await processPredictionJob({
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
  } as unknown as Job<PredictionJobData>);
  expect(upsert).toHaveBeenCalledOnce();
  return upsert.mock.calls[0][0];
}

const nba = (modelVersion: string) => ({
  success: true,
  confidence: 0.8,
  output: {
    modelVersion,
    entitySummary: 'S',
    recommendations: [{ action: 'CALL', title: 'Call', description: 'Today', confidence: 0.9 }],
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  findStored.mockResolvedValue(null);
  qualExecute.mockResolvedValue({
    success: true,
    confidence: 0.7,
    output: {
      qualificationLevel: 'HIGH',
      reasoning: 'fits',
      nextSteps: ['Send the brochure'],
      recommendedActions: [],
    },
  });
});

describe('the next step of a lead', () => {
  it("is the next-best-action agent's answer", async () => {
    nbaExecute.mockResolvedValue(nba('nba-agent:v1'));
    expect((await updateAfter('NEXT_BEST_ACTION')).update).toEqual({
      nextBestAction: 'CALL',
      recommendations: ['Call: Today'],
    });
  });

  it('is not replaced by a qualification that finishes later', async () => {
    findStored.mockResolvedValue({ nextBestAction: 'CALL', recommendations: ['Call: Today'] });
    expect((await updateAfter('QUALIFICATION')).update).toEqual({});
  });

  it.each([
    ['nothing is stored', null],
    ['scoring wrote it', { nextBestAction: 'Review lead', recommendations: ['Review lead'] }],
    [
      'an older neutral text is stored',
      {
        nextBestAction: 'FOLLOW_UP',
        recommendations: ['Contact lead', 'Update contact information'],
      },
    ],
    [
      'an older answer of our rules is stored',
      {
        nextBestAction: 'RE_ENGAGE',
        recommendations: [
          'Re-engagement campaign: No contact in 40 days - send a value-add email to restart conversation.',
        ],
      },
    ],
  ])('comes from the qualification when %s', async (_name, stored) => {
    findStored.mockResolvedValue(stored);
    expect((await updateAfter('QUALIFICATION')).update).toEqual({
      nextBestAction: 'Send the brochure',
      recommendations: ['Send the brochure'],
    });
  });

  it('is not replaced by a qualification that has no advice', async () => {
    qualExecute.mockResolvedValue({
      success: true,
      confidence: 0.7,
      output: {
        qualificationLevel: 'HIGH',
        reasoning: 'fits',
        nextSteps: [],
        recommendedActions: [],
      },
    });
    const { create, update } = await updateAfter('QUALIFICATION');
    expect(update).toEqual({});
    expect(create).toMatchObject({ nextBestAction: 'Qualification: HIGHLY_QUALIFIED' });
  });

  it('is not replaced by rules written when the model gave no usable answer', async () => {
    nbaExecute.mockResolvedValue(nba('fallback:heuristic:v1'));
    const { create, update } = await updateAfter('NEXT_BEST_ACTION');
    expect(update).toEqual({});
    // Stored as a sentence, so a later qualification may replace it.
    expect(create).toMatchObject({ nextBestAction: 'Contact lead' });
  });

  it('is not replaced by our neutral text after a failed qualification', async () => {
    qualExecute.mockResolvedValue({ success: false, error: 'Parse error' });
    expect((await updateAfter('QUALIFICATION')).update).toEqual({});
  });
});
