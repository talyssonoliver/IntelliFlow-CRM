/**
 * The reflect gate judges an answer only by the check of that same answer. The checker is the real,
 * process-wide one: every other job on the worker records its checks there too.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@intelliflow/db', () => ({
  prisma: {
    aIOutputReview: { create: async () => ({}) },
    aIMonitoringEvent: { create: async () => ({}) },
  },
}));
vi.mock('../../lib/llm-factory', () => ({
  createLLM: () => ({}),
  createLLMForTenant: async () => ({}),
}));

import { BaseAgent, OutputRejectedError, type AgentTask } from '../base.agent';
import {
  hallucinationChecker,
  type HallucinationResult,
} from '../../monitoring/hallucination-checker';

const CONTEXT = 'The lead Harbour Lane Dental asked for a quote for twelve seats in March.';
const GOOD = 'The lead asked for a quote for twelve seats and wants to start in March this year.';
const BAD = 'The lead signed a contract for ninety seats and has already paid for the whole year.';

interface Input {
  answer: string;
  /** What other jobs do between this answer's check and the gate. */
  afterCheck?: () => Promise<unknown>;
}

const config = { name: 'Test Agent', role: 'r', goal: 'g', backstory: 'b', usesReflection: true };

/** The real checker with a fixed verdict, so the test does not depend on its scoring rules. */
async function check(id: string, answer: string): Promise<HallucinationResult> {
  const result = await hallucinationChecker.checkOutput({
    id,
    model: 'test',
    inputContext: CONTEXT,
    output: answer,
  });
  result.hallucinated = answer === BAD;
  return result;
}

/** Runs no check of its own, like every agent in production today. */
class UncheckedAgent extends BaseAgent<Input, string> {
  protected async executeTask(task: AgentTask<Input, string>): Promise<string> {
    return task.input.answer;
  }
}

/** Checks each answer as it is made, before the gate sees it, and hands that check to the gate. */
class CheckingAgent extends UncheckedAgent {
  private readonly checks = new Map<string, HallucinationResult>();

  protected async executeTask(task: AgentTask<Input, string>): Promise<string> {
    this.checks.set(task.id, await check(task.id, task.input.answer));
    await task.input.afterCheck?.();
    return task.input.answer;
  }

  protected async checkAnswer(task: AgentTask<Input, string>): Promise<HallucinationResult | null> {
    return this.checks.get(task.id) ?? null;
  }
}

class BrokenCheckAgent extends UncheckedAgent {
  protected async checkAnswer(): Promise<HallucinationResult | null> {
    throw new Error('check unavailable');
  }
}

function task(
  id: string,
  answer: string,
  options: { tenantId?: string; afterCheck?: Input['afterCheck'] } = {}
): AgentTask<Input, string> {
  return {
    id,
    description: 'answer',
    input: { answer, afterCheck: options.afterCheck },
    context: { metadata: { tenantId: options.tenantId ?? 'tenant-a' } },
  };
}

/** Resolves for each caller once `count` callers have arrived. */
function meetingPoint(count: number): () => Promise<void> {
  let arrived = 0;
  let open: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    arrived += 1;
    if (arrived === count) open();
    return opened;
  };
}

describe('an answer is judged only by its own check', () => {
  beforeEach(async () => {
    // Each test starts with a clean check as the latest one on the worker.
    await check('earlier-job', GOOD);
  });

  it('a failed check of answer A does not reject answer B', async () => {
    const agent = new CheckingAgent(config);
    await expect(agent.execute(task('a', BAD))).rejects.toBeInstanceOf(OutputRejectedError);

    // Another job's failed check also lands between B's own check and the gate.
    const b = await agent.execute(task('b', GOOD, { afterCheck: () => check('other-job', BAD) }));

    expect(b).toMatchObject({ success: true, output: GOOD, metadata: { answerCheck: 'passed' } });
  });

  it('a clean check of answer A does not let a failed answer B through', async () => {
    const agent = new CheckingAgent(config);
    await agent.execute(task('a', GOOD));

    await expect(
      agent.execute(task('b', BAD, { afterCheck: () => check('other-job', GOOD) }))
    ).rejects.toMatchObject({ name: 'OutputRejectedError', output: BAD });
  });

  it.each([
    ['the failed answer is checked first', 'bad-first'],
    ['the good answer is checked first', 'good-first'],
  ])('two jobs at once in different workspaces stay apart: %s', async (_name, order) => {
    const agent = new CheckingAgent(config);
    const afterCheck = meetingPoint(2);
    // Both answers are checked before either is judged.
    const bad = () => agent.execute(task('job-bad', BAD, { tenantId: 'tenant-a', afterCheck }));
    const good = () => agent.execute(task('job-good', GOOD, { tenantId: 'tenant-b', afterCheck }));

    const runs = order === 'bad-first' ? [bad(), good()] : [good(), bad()];
    const settled = await Promise.allSettled(runs);
    const [badRun, goodRun] = order === 'bad-first' ? settled : [settled[1], settled[0]];

    expect(badRun).toMatchObject({
      status: 'rejected',
      reason: { name: 'OutputRejectedError', output: BAD },
    });
    expect(goodRun).toMatchObject({
      status: 'fulfilled',
      value: { success: true, output: GOOD, metadata: { answerCheck: 'passed' } },
    });
  });
});

describe('an answer without a check of its own', () => {
  it.each([true, false])('passes, marked not checked (reflection: %s)', async (usesReflection) => {
    const agent = new UncheckedAgent({ ...config, usesReflection });
    await check('other-job', BAD);

    const result = await agent.execute(task('a', GOOD));

    expect(result).toMatchObject({
      success: true,
      output: GOOD,
      metadata: { answerCheck: 'not_checked' },
    });
  });
});

describe('a check that did not finish', () => {
  it('never counts as passed: the task fails', async () => {
    const result = await new BrokenCheckAgent(config).execute(task('a', GOOD));

    expect(result).toMatchObject({ success: false, error: 'check unavailable' });
    expect(result.output).toBeUndefined();
  });
});

describe('without reflection', () => {
  it('a failed own check does not block, but is marked and lowers the confidence', async () => {
    const agent = new CheckingAgent({ ...config, usesReflection: false });
    const good = await agent.execute(task('a', GOOD));
    const bad = await agent.execute(task('b', BAD));

    expect(bad).toMatchObject({ success: true, metadata: { answerCheck: 'failed' } });
    expect(good.confidence - bad.confidence).toBeCloseTo(0.3, 5);
  });
});
