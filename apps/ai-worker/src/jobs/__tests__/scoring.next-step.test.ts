/** Scoring's advice is a fixed text per tier: it never replaces a next step the AI wrote. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Job } from 'bullmq';

const { findStored, upsert } = vi.hoisted(() => ({
  findStored: vi.fn(),
  upsert: vi.fn(async (_args: { create: unknown; update: Record<string, unknown> }) => ({})),
}));

vi.mock('@intelliflow/db', () => ({
  prisma: { leadAIInsight: { findUnique: findStored, upsert } },
}));
// Every lead is eligible and the locked write runs straight against the prisma mock. The guard
// itself is tested in lib/__tests__/data-request-guard.test.ts.
vi.mock('../../lib/data-request-guard', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  scoringBlockedBy: async () => null,
  writeIfStillEligible: async (
    prisma: unknown,
    _job: unknown,
    write: (tx: unknown) => Promise<unknown>
  ) => ({ written: true, value: await write(prisma) }),
}));
vi.mock('../../utils/audit-log', () => ({ logAIAgentAction: async () => undefined }));
vi.mock('../../chains/scoring.chain', () => {
  const scoreLead = async () => ({
    score: 70,
    confidence: 0.8,
    factors: [{ name: 'f', impact: 10, reasoning: 'A reasonably detailed factor reasoning.' }],
    modelVersion: 'litellm:scoring-free:v1',
  });
  return {
    leadScoringChain: { scoreLead },
    LeadScoringChain: class {
      scoreLead = scoreLead;
    },
  };
});

import { processScoringJob, type ScoringJobData } from '../scoring.job';

async function updateAfterScoring(stored: unknown) {
  findStored.mockResolvedValue(stored);
  await processScoringJob({
    id: 'job-1',
    token: 'lock',
    data: {
      leadId: '12345678-0000-4000-8000-000012345678',
      tenantId: '99999999-0000-4000-8000-000099999999',
      lead: { email: 'lead@example.invalid', source: 'WEBSITE' },
      priority: 5,
      leadScoreWriter: 'service',
    },
    updateProgress: async () => undefined,
    extendLock: async () => undefined,
  } as unknown as Job<ScoringJobData>);
  expect(upsert).toHaveBeenCalledOnce();
  return upsert.mock.calls[0][0].update;
}

beforeEach(() => vi.clearAllMocks());

describe('the next step of a lead after scoring', () => {
  it.each([
    ["the agent's answer", { nextBestAction: 'CALL', recommendations: ['Call: Today'] }],
    [
      "a qualification's advice",
      { nextBestAction: 'Send the brochure', recommendations: ['Send the brochure'] },
    ],
  ])('stays %s', async (_name, stored) => {
    const update = await updateAfterScoring(stored);
    expect(update).toMatchObject({ engagementScore: 70 });
    expect(update).not.toHaveProperty('nextBestAction');
    expect(update).not.toHaveProperty('recommendations');
  });

  it.each([
    ['nothing is stored', null],
    [
      'an earlier scoring wrote it',
      { nextBestAction: 'Add to long-term nurture campaign', recommendations: [] },
    ],
    [
      'our rules wrote it under an action code',
      {
        nextBestAction: 'FOLLOW_UP',
        recommendations: ['Standard follow-up: Send a follow-up message to maintain momentum.'],
      },
    ],
  ])("is scoring's own when %s", async (_name, stored) => {
    expect((await updateAfterScoring(stored)).nextBestAction).toBe(
      'Send personalized email sequence'
    );
  });
});
