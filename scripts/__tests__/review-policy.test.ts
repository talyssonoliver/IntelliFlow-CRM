/**
 * Tests for scripts/lib/review-policy.mjs: Claude only when necessary, wait or defer otherwise,
 * never a silent pass. Every reviewer, the clock and the sleep are fakes; no model runs.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  claudeAllowed,
  deferredMessage,
  isCapped,
  makeReviewer,
  maxWaitMs,
  parseCodexHeader,
  parseResetAt,
} from '../lib/review-policy.mjs';

const GOOD = JSON.stringify({ findings: [] });
const extract = (raw: string) => {
  try {
    const p = JSON.parse(raw);
    return Array.isArray(p.findings) ? p : null;
  } catch {
    return null;
  }
};
const log = { out: vi.fn(), err: vi.fn() };
const CAP = "You've hit your usage limit. Try again at 10:57 PM.";
const strong = { model: 'strong-m', effort: 'high' };
const PINNED = { model: 'gpt-6.1-sol', effort: 'high' };

/** The header `codex exec` prints on stderr before it echoes the prompt. */
const header = (model: string, effort: string) =>
  [
    'OpenAI Codex v0.177.4',
    '--------',
    'workdir: /repo',
    `model: ${model}`,
    'provider: openai',
    'sandbox: read-only',
    `reasoning effort: ${effort}`,
    '--------',
    'user',
    '+ model: not-the-header',
    '+ reasoning effort: ultra',
  ].join('\n');

/** A Codex that runs exactly what it was asked for and says so in its header. */
const ran = (opts: { model: string; effort: string }) => ({
  raw: GOOD,
  status: 0,
  stderr: header(opts.model, opts.effort),
  stdout: '',
});

function setup(over: Record<string, unknown> = {}) {
  const runCodex = vi.fn((_p: string, o: unknown) => ran(o as never));
  const runClaude = vi.fn((_p: string, _o?: unknown) => ({
    text: GOOD,
    tokens: { total: 9 },
    costUsd: 0.3,
  }));
  const sleep = vi.fn();
  const deps = {
    plan: { tier: 'light', risky: false, model: 'light-m', effort: 'medium', why: 'small' },
    codexUsable: true,
    claudeUsable: true,
    runCodex,
    runClaude,
    extract,
    log,
    sleep,
    now: () => new Date('2026-11-27T22:00:00'),
    models: { strong },
    env: {},
    ...over,
  };
  return { review: makeReviewer(deps as never), runCodex, runClaude, sleep };
}

describe('cap detection', () => {
  it('reads the usage cap messages', () => {
    expect(isCapped(CAP)).toBe(true);
    expect(isCapped('429 Too Many Requests')).toBe(true);
    expect(isCapped('syntax error near x')).toBe(false);
  });

  it('parses "try again at 10:57 PM" as the next such time', () => {
    const now = new Date('2026-11-27T22:00:00');
    const at = parseResetAt(CAP, now)!;
    expect(at.getHours()).toBe(22);
    expect(at.getMinutes()).toBe(57);
    expect(at.getDate()).toBe(27);
    const next = parseResetAt('try again at 9:15 AM', now)!;
    expect(next.getDate()).toBe(28);
  });

  it('parses a relative reset and returns null when none is stated', () => {
    const now = new Date('2026-11-27T22:00:00');
    expect(parseResetAt('Try again in 2 hours 5 minutes', now)!.getTime() - now.getTime()).toBe(
      125 * 60_000
    );
    expect(parseResetAt('Try again in 35 minutes', now)!.getTime() - now.getTime()).toBe(
      35 * 60_000
    );
    expect(parseResetAt('unknown error', now)).toBeNull();
  });
});

describe('who may review', () => {
  it('allows Claude for a risky diff only, or when an owner sets the override', () => {
    expect(claudeAllowed({ risky: true, env: {} })).toBe(true);
    expect(claudeAllowed({ risky: false, env: {} })).toBe(false);
    expect(claudeAllowed({ risky: false, env: { CODEX_REVIEW_ALLOW_CLAUDE: '1' } })).toBe(true);
  });

  it('reads the wait limit from the env, 20 minutes by default', () => {
    expect(maxWaitMs({})).toBe(20 * 60_000);
    expect(maxWaitMs({ CODEX_REVIEW_MAX_WAIT_MIN: '0' })).toBe(0);
    expect(maxWaitMs({ CODEX_REVIEW_MAX_WAIT_MIN: 'x' })).toBe(20 * 60_000);
  });
});

describe('makeReviewer', () => {
  it('reviews with Codex on the tier model and never touches Claude when Codex works', () => {
    const { review, runCodex, runClaude } = setup();
    const r = review('P');
    expect(r).toMatchObject({ reviewer: 'codex', model: 'light-m', effort: 'medium' });
    expect(runCodex).toHaveBeenCalledWith('P', { model: 'light-m', effort: 'medium' });
    expect(runClaude).not.toHaveBeenCalled();
  });

  it('escalates once to the strong Codex when a light model fails without a cap', () => {
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({ raw: 'boom', status: 1, stderr: 'boom', stdout: '' })
      .mockImplementationOnce((_p: string, o: never) => ran(o));
    const { review, runClaude } = setup({ runCodex });
    const r = review('P');
    expect(r).toMatchObject({ reviewer: 'codex', model: 'strong-m' });
    expect(runCodex).toHaveBeenCalledTimes(2);
    expect(runClaude).not.toHaveBeenCalled();
  });

  it('a model not on the plan retries once on gpt-6.1-sol at HIGH, never low, and says why', () => {
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({ raw: '', status: 1, stderr: 'model_not_found', stdout: '' })
      .mockImplementationOnce((_p: string, o: never) => ran(o));
    const { review, runClaude } = setup({
      runCodex,
      plan: { tier: 'strong', risky: false, model: 'strong-m', effort: 'high', why: 'x' },
    });
    const r = review('P');
    expect(runCodex).toHaveBeenNthCalledWith(2, 'P', PINNED);
    expect(runCodex.mock.calls[1][1].effort).not.toBe('low');
    expect(r).toMatchObject({ reviewer: 'codex', ...PINNED });
    expect(r.modelFallback.reason).toMatch(/strong-m\/high is not available on the plan/);
    expect(runClaude).not.toHaveBeenCalled();
    // the next chunk starts on the fallback
    runCodex.mockImplementationOnce((_p: string, o: never) => ran(o));
    review('Q');
    expect(runCodex).toHaveBeenNthCalledWith(3, 'Q', PINNED);
  });

  it('reads the error Codex printed, not the echoed prompt, so a diff about rate limits is no cap', () => {
    const stderr = [
      'user',
      '+      const wait = error instanceof CalendarRateLimitError ? 1000 : 0;',
      'ERROR: {"status":400,"error":{"code":"model_not_found"}}',
    ].join('\n');
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({ raw: '', status: 1, stderr, stdout: '' })
      .mockImplementationOnce((_p: string, o: never) => ran(o));
    const { review } = setup({ runCodex });
    const r = review('P');
    expect(runCodex).toHaveBeenNthCalledWith(2, 'P', PINNED);
    expect(r).toMatchObject({ reviewer: 'codex', ...PINNED });
  });

  it('does not escalate a strong tier failure to another strong run', () => {
    const runCodex = vi.fn(() => ({ raw: 'boom', status: 1, stderr: 'boom', stdout: '' }));
    const { review } = setup({
      runCodex,
      plan: { tier: 'strong', risky: false, model: 'strong-m', effort: 'high', why: 'x' },
    });
    review('P');
    expect(runCodex).toHaveBeenCalledTimes(1);
  });

  it('DEFERS a non-risky diff when Codex is capped: no Claude, no pass', () => {
    const runCodex = vi.fn(() => ({ raw: CAP, status: 1, stderr: CAP, stdout: '' }));
    const { review, runClaude, sleep } = setup({
      runCodex,
      env: { CODEX_REVIEW_MAX_WAIT_MIN: '0' },
    });
    const r = review('P');
    expect(r.parsed).toBeNull();
    expect(r.deferred).toMatchObject({ reason: 'usage cap' });
    expect(runClaude).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('uses Claude (lean) for a RISKY diff when Codex is capped', () => {
    const runCodex = vi.fn(() => ({ raw: CAP, status: 1, stderr: CAP, stdout: '' }));
    const { review, runClaude } = setup({
      runCodex,
      plan: { tier: 'strong', risky: true, model: 'strong-m', effort: 'high', why: 'auth' },
      env: { CODEX_REVIEW_MAX_WAIT_MIN: '0' },
    });
    const r = review('P');
    expect(r).toMatchObject({ reviewer: 'claude', costUsd: 0.3, tokens: { total: 9 } });
    expect(runClaude).toHaveBeenCalledTimes(1);
    // owner ruling 27/11/2026: Sonnet, recorded as the metrics `model`
    expect(r.model).toBe('sonnet');
    expect(runClaude).toHaveBeenCalledWith('P', { model: 'sonnet' });
  });

  it('runs Claude on CODEX_REVIEW_CLAUDE_MODEL when set, and records it', () => {
    const runCodex = vi.fn(() => ({ raw: CAP, status: 1, stderr: CAP, stdout: '' }));
    const { review, runClaude } = setup({
      runCodex,
      plan: { tier: 'strong', risky: true, model: 'strong-m', effort: 'high', why: 'auth' },
      env: { CODEX_REVIEW_MAX_WAIT_MIN: '0', CODEX_REVIEW_CLAUDE_MODEL: 'claude-sonnet-5-5' },
    });
    const r = review('P');
    expect(r.model).toBe('claude-sonnet-5-5');
    expect(runClaude).toHaveBeenCalledWith('P', { model: 'claude-sonnet-5-5' });
  });

  it('defers a risky diff when Codex is down and Claude is missing or gives nothing', () => {
    const down = {
      codexUsable: false,
      plan: { tier: 'strong', risky: true, model: 'm', effort: 'high', why: 'x' },
    };
    expect(setup({ ...down, claudeUsable: false }).review('P').deferred).toBeTruthy();
    const empty = vi.fn(() => ({ text: 'no json' }));
    const r = setup({ ...down, runClaude: empty }).review('P');
    expect(r.parsed).toBeNull();
    expect(r.deferred?.reason).toMatch(/claude gave no parseable review/);
  });

  it('lets an owner override send a non-risky diff to Claude', () => {
    const { review, runClaude } = setup({
      codexUsable: false,
      env: { CODEX_REVIEW_ALLOW_CLAUDE: '1' },
    });
    expect(review('P').reviewer).toBe('claude');
    expect(runClaude).toHaveBeenCalled();
  });

  it('waits for a near reset and retries Codex once', () => {
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({ raw: CAP, status: 1, stderr: CAP, stdout: '' })
      .mockReturnValueOnce({ raw: GOOD, status: 0, stderr: '', stdout: '' });
    const { review, sleep, runClaude } = setup({
      runCodex,
      plan: { tier: 'strong', risky: false, model: 'strong-m', effort: 'high', why: 'x' },
      env: { CODEX_REVIEW_MAX_WAIT_MIN: '90' },
    });
    const r = review('P');
    expect(r.reviewer).toBe('codex');
    expect(sleep).toHaveBeenCalledTimes(1);
    // 22:00 -> 22:57 plus the 1-minute margin
    expect(sleep).toHaveBeenCalledWith(58 * 60_000);
    expect(runClaude).not.toHaveBeenCalled();
  });

  it('retries after the reset when it is inside the wait limit', () => {
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({
        raw: 'Try again in 5 minutes',
        status: 1,
        stderr: 'usage limit. Try again in 5 minutes',
        stdout: '',
      })
      .mockReturnValueOnce({ raw: GOOD, status: 0, stderr: '', stdout: '' });
    const { review, sleep } = setup({
      runCodex,
      plan: { tier: 'strong', risky: false, model: 'strong-m', effort: 'high', why: 'x' },
    });
    expect(review('P').reviewer).toBe('codex');
    expect(sleep).toHaveBeenCalledWith(6 * 60_000);
  });

  it('does not wait for a reset beyond the limit, and waits only once per run', () => {
    const runCodex = vi.fn(() => ({ raw: CAP, status: 1, stderr: CAP, stdout: '' }));
    const { review, sleep } = setup({
      runCodex,
      plan: { tier: 'strong', risky: false, model: 'm', effort: 'high', why: 'x' },
    });
    // 22:00 -> 22:57 is 57 minutes, over the 20-minute default: defer, no sleep.
    expect(review('P').deferred).toBeTruthy();
    expect(sleep).not.toHaveBeenCalled();
    // a second chunk does not call Codex again once it is known to be down
    review('P2');
    expect(runCodex).toHaveBeenCalledTimes(1);
  });

  it('treats an unavailable Codex as down from the start', () => {
    const { review, runCodex } = setup({ codexUsable: false });
    const r = review('P');
    expect(r.deferred?.reason).toMatch(/not installed or not logged in/);
    expect(runCodex).not.toHaveBeenCalled();
  });
});

describe('deferredMessage', () => {
  it('says the diff was not reviewed, that it is not a pass, and when to retry', () => {
    const m = deferredMessage({
      reason: 'usage cap',
      resetAt: new Date('2026-11-27T22:57:00Z'),
      risky: false,
      claudeUsable: true,
    });
    expect(m).toMatch(/^REVIEW_DEFERRED: codex unavailable/);
    expect(m).toMatch(/NOT reviewed/);
    expect(m).toMatch(/not a pass/);
    expect(m).toMatch(/2026-11-27T22:57/);
    expect(m).toMatch(/not risky, so Claude is not used/);
  });

  it('names the Claude outcome for a risky diff', () => {
    expect(
      deferredMessage({ reason: 'x', resetAt: null, risky: true, claudeUsable: false })
    ).toMatch(/risky, but the Claude CLI is not available/);
    expect(
      deferredMessage({ reason: 'x', resetAt: null, risky: true, claudeUsable: true })
    ).toMatch(/Claude fallback was tried/);
  });
});

describe('the recorded model and effort are the ones Codex ran, not the ones asked for', () => {
  it('reads them from the header only, never from the echoed prompt', () => {
    expect(parseCodexHeader(header('gpt-6.2-sol', 'high'))).toEqual({
      model: 'gpt-6.2-sol',
      effort: 'high',
    });
    expect(parseCodexHeader('model: x\nreasoning effort: low')).toEqual({
      model: null,
      effort: null,
    });
    expect(parseCodexHeader('')).toEqual({ model: null, effort: null });
  });

  it('reports the effort Codex says it ran, when that is not the one asked for', () => {
    const runCodex = vi.fn(() => ran({ model: 'other-m', effort: 'low' }));
    const { review } = setup({ runCodex });
    expect(review('P')).toMatchObject({ model: 'other-m', effort: 'low' });
  });

  it('records nothing when Codex printed no header, instead of repeating the request', () => {
    const runCodex = vi.fn(() => ({ raw: GOOD, status: 0, stderr: '', stdout: '' }));
    const { review } = setup({ runCodex });
    expect(review('P')).toMatchObject({ model: null, effort: null });
  });

  it('a light-model escalation that is not on the plan lands on the pinned fallback', () => {
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({ raw: 'boom', status: 1, stderr: 'boom', stdout: '' })
      .mockReturnValueOnce({ raw: '', status: 1, stderr: 'model_not_found', stdout: '' })
      .mockImplementationOnce((_p: string, o: never) => ran(o));
    const { review } = setup({ runCodex });
    expect(review('P')).toMatchObject(PINNED);
    expect(runCodex).toHaveBeenNthCalledWith(3, 'P', PINNED);
  });

  it('keeps the fallback for the reset retry and later chunks when its first try was capped', () => {
    const capped = {
      raw: '',
      status: 1,
      stderr: "You've hit your usage limit. Try again at 10:10 PM.",
      stdout: '',
    };
    const runCodex = vi
      .fn()
      .mockReturnValueOnce({ raw: '', status: 1, stderr: 'model_not_found', stdout: '' })
      .mockReturnValueOnce(capped)
      .mockImplementation((_p: string, o: never) => ran(o));
    const { review, sleep } = setup({
      runCodex,
      plan: { tier: 'strong', risky: false, model: 'strong-m', effort: 'high', why: 'x' },
    });
    expect(review('P')).toMatchObject(PINNED);
    expect(sleep).toHaveBeenCalledTimes(1);
    review('Q');
    expect(runCodex).toHaveBeenNthCalledWith(4, 'Q', PINNED);
  });

  it('defers, with no third try, when the fallback is not on the plan either', () => {
    const runCodex = vi.fn(() => ({
      raw: '',
      status: 1,
      stderr: 'model_not_found',
      stdout: '',
    }));
    const { review, runClaude } = setup({ runCodex, claudeUsable: false });
    const r = review('P');
    expect(runCodex).toHaveBeenCalledTimes(2);
    expect(r.parsed).toBeNull();
    expect(r.deferred).toBeTruthy();
    expect(runClaude).not.toHaveBeenCalled();
  });
});

describe('review findings of 13/12 on the gate itself', () => {
  const failed = (stderr: string) => ({ raw: '', status: 1, stderr, stdout: '' });

  it('records no model or effort once a reroute line appears: tool output can forge one', () => {
    const moved = header('gpt-6.2-sol', 'high') + '\nmodel rerouted: gpt-6.2-sol -> gpt-6-luna\n';
    expect(parseCodexHeader(moved)).toEqual({ model: null, effort: null });
    // the echoed diff cannot fake one: its lines carry a diff prefix
    const echoed = header('gpt-6.2-sol', 'high') + '\n+model rerouted: gpt-6.2-sol -> x\n';
    expect(parseCodexHeader(echoed)).toEqual({ model: 'gpt-6.2-sol', effort: 'high' });
  });

  it('retries on the pinned effort when only the effort of the fallback model was wrong', () => {
    const runCodex = vi
      .fn()
      .mockReturnValueOnce(
        failed("ERROR: Unsupported value: 'none' is not supported with the model.")
      )
      .mockImplementation((_p: string, o: never) => ran(o));
    const plan = { tier: 'light', risky: false, model: PINNED.model, effort: 'none', why: 'small' };
    const { review } = setup({ runCodex, plan });
    expect(review('P')).toMatchObject({ reviewer: 'codex', ...PINNED });
    expect(runCodex).toHaveBeenLastCalledWith('P', PINNED);
  });

  it('does not escalate back to a rejected model on a later chunk', () => {
    const gone =
      "ERROR: The 'strong-m' model is not supported when using Codex with a ChatGPT account.";
    const runCodex = vi
      .fn()
      .mockReturnValueOnce(failed('boom'))
      .mockReturnValueOnce(failed(gone))
      .mockImplementationOnce((_p: string, o: never) => ran(o))
      .mockReturnValueOnce(failed('boom'))
      .mockImplementation((_p: string, o: never) => ran(o));
    const { review } = setup({ runCodex });
    review('chunk 1');
    review('chunk 2');
    const asked = runCodex.mock.calls.map(([, o]) => (o as { model: string }).model);
    expect(asked.filter((m) => m === 'strong-m')).toHaveLength(1);
  });
});

describe('review findings of 13/12, second round', () => {
  it('still tries the strong model on a later chunk when only the light model was rejected', () => {
    const failed = (stderr: string) => ({ raw: '', status: 1, stderr, stdout: '' });
    const gone =
      "ERROR: The 'light-m' model is not supported when using Codex with a ChatGPT account.";
    const runCodex = vi
      .fn()
      .mockReturnValueOnce(failed(gone))
      .mockImplementationOnce((_p: string, o: never) => ran(o))
      .mockReturnValueOnce(failed('boom'))
      .mockImplementation((_p: string, o: never) => ran(o));
    const { review } = setup({ runCodex });
    review('chunk 1');
    expect(review('chunk 2')).toMatchObject({ reviewer: 'codex', ...strong });
  });
});

describe('review findings of 13/12, third round', () => {
  it('still tries the strong effort when only a light effort of that model was rejected', () => {
    const failed = (stderr: string) => ({ raw: '', status: 1, stderr, stdout: '' });
    const runCodex = vi
      .fn()
      .mockReturnValueOnce(
        failed("ERROR: Unsupported value: 'none' is not supported with the model.")
      )
      .mockImplementationOnce((_p: string, o: never) => ran(o))
      .mockReturnValueOnce(failed('boom'))
      .mockImplementation((_p: string, o: never) => ran(o));
    const plan = { tier: 'light', risky: false, model: strong.model, effort: 'none', why: 'small' };
    const { review } = setup({ runCodex, plan });
    review('chunk 1');
    expect(review('chunk 2')).toMatchObject({ reviewer: 'codex', ...strong });
  });
});
