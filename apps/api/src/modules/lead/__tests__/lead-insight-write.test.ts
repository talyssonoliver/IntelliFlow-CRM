/** "Run AI Analysis" stores an insight derived from the score; the AI's own next step stays. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { saveDerivedInsight } from '../lead-insight-write';
import { deriveLeadInsights } from '../../../shared/lead-insight-deriver';

const calls: string[] = [];
const findUnique = vi.fn();
const upsert = vi.fn();
const tx = {
  $queryRaw: async (sql: TemplateStringsArray, ...values: unknown[]) => {
    calls.push(`${sql.join('?')} [${values.join(',')}]`);
    return [];
  },
  leadAIInsight: {
    findUnique: async (args: unknown) => (calls.push('read'), findUnique(args)),
    upsert: async (args: unknown) => (calls.push('write'), upsert(args)),
  },
};
const db = { $transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx) };
const insights = deriveLeadInsights({
  score: 85,
  confidence: 0.9,
  source: 'WEBSITE',
  status: 'NEW',
});

const save = async (stored: unknown) => {
  findUnique.mockResolvedValue(stored);
  await saveDerivedInsight(db as never, 'lead-1', 'tenant-1', insights);
  return upsert.mock.calls[0][0];
};

beforeEach(() => {
  calls.length = 0;
  vi.clearAllMocks();
});

describe('saveDerivedInsight', () => {
  it.each([
    ['the next-best-action agent', { nextBestAction: 'CALL', recommendations: ['Call: Today'] }],
    ['a qualification', { nextBestAction: 'Send the brochure', recommendations: ['Send it'] }],
  ])('keeps the advice of %s and updates the rest', async (_name, stored) => {
    const { update } = await save(stored);
    expect(update).not.toHaveProperty('nextBestAction');
    expect(update).not.toHaveProperty('recommendations');
    expect(update).toMatchObject({
      conversionProbability: insights.conversionProbability,
      churnRisk: insights.churnRisk,
    });
  });

  it.each([
    ['nothing is stored', null],
    ['an earlier run wrote it', { nextBestAction: insights.nextBestAction, recommendations: [] }],
  ])('writes its own advice when %s', async (_name, stored) => {
    const { create, update } = await save(stored);
    expect(update).toEqual(insights);
    expect(create).toEqual({ leadId: 'lead-1', tenantId: 'tenant-1', ...insights });
  });

  it("reads and writes under the lead's row lock", async () => {
    await save(null);
    expect(calls).toEqual([
      'SELECT id FROM leads WHERE id = ? AND "tenantId" = ? FOR UPDATE [lead-1,tenant-1]',
      'read',
      'write',
    ]);
  });
});
