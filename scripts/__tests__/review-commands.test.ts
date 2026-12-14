/**
 * The semantic-review reviewers read; they never start processes. On 2026-11-07 a codex review
 * started a full Chromium on the owner's PC, which is a failed Windows sign-in.
 * A fake spawn stands in for the reviewers here: nothing is started.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  CLAUDE_REVIEW_ARGS,
  claudeReviewArgs,
  claudeReviewModel,
  claudeReviewText,
  codexExecArgs,
  killOrphansOf,
  spawnReviewer,
  reviewerSpawnOptions,
  runClaudeReviewer,
  runCodexReviewer,
} from '../lib/review-commands.mjs';

describe('reviewer command lines', () => {
  it('runs codex in the read-only sandbox, overriding the global config', () => {
    const args = codexExecArgs('/tmp/last.txt');
    expect(args.slice(0, 2)).toEqual(['exec', '-']);
    expect(args[args.indexOf('-s') + 1]).toBe('read-only');
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args.slice(-2)).toEqual(['-o', '/tmp/last.txt']);
  });

  it('runs the Claude fallback headless with both shell tools removed', () => {
    expect(CLAUDE_REVIEW_ARGS.slice(0, 3)).toEqual(['-p', '--output-format', 'json']);
    const disallowed = CLAUDE_REVIEW_ARGS.slice(
      CLAUDE_REVIEW_ARGS.indexOf('--disallowedTools') + 1
    );
    expect(disallowed).toEqual(expect.arrayContaining(['Bash', 'PowerShell']));
  });

  it('runs the Claude fallback lean: read-only tools, no MCP servers, no slash commands', () => {
    // Task tiering 26/11/2026: about half the cost per call, same model.
    expect(CLAUDE_REVIEW_ARGS).toContain('--strict-mcp-config');
    expect(CLAUDE_REVIEW_ARGS).toContain('--disable-slash-commands');
    expect(CLAUDE_REVIEW_ARGS[CLAUDE_REVIEW_ARGS.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(CLAUDE_REVIEW_ARGS).not.toContain('--model');
  });

  it('runs the Claude fallback on Sonnet explicitly, never the account default', () => {
    expect(claudeReviewModel({})).toBe('sonnet');
    const args = claudeReviewArgs(claudeReviewModel({}));
    expect(args[args.indexOf('--model') + 1]).toBe('sonnet');
    expect(args[0]).toBe('-p');
    // every lean and no-shell flag is still there
    for (const a of CLAUDE_REVIEW_ARGS) expect(args).toContain(a);
  });

  it('lets CODEX_REVIEW_CLAUDE_MODEL override the Claude fallback model', () => {
    expect(claudeReviewModel({ CODEX_REVIEW_CLAUDE_MODEL: 'claude-sonnet-5-5' })).toBe(
      'claude-sonnet-5-5'
    );
    expect(claudeReviewModel({ CODEX_REVIEW_CLAUDE_MODEL: '  ' })).toBe('sonnet');
    const spawn = vi.fn(() => ({ stdout: '', stderr: '', status: 0 }));
    runClaudeReviewer('P', '/repo', spawn as never, { model: 'claude-sonnet-5-5' });
    const argv = (spawn.mock.calls[0] as unknown as [string, string[]])[1];
    expect(argv[argv.indexOf('--model') + 1]).toBe('claude-sonnet-5-5');
  });

  it('passes the tier model and effort to codex per run, never through the global config', () => {
    const args = codexExecArgs('/tmp/last.txt', { model: 'gpt-6-luna', effort: 'medium' });
    expect(args[args.indexOf('-m') + 1]).toBe('gpt-6-luna');
    expect(args[args.indexOf('-c') + 1]).toBe('model_reasoning_effort=medium');
    expect(args.slice(-2)).toEqual(['-o', '/tmp/last.txt']);
    expect(args).toEqual(expect.arrayContaining(['-s', 'read-only']));
    // no model or effort: codex uses its configured ones
    const bare = codexExecArgs('/tmp/last.txt', { model: null, effort: null });
    expect(bare).not.toContain('-m');
    expect(bare).not.toContain('-c');
  });
});

describe('starting the reviewers', () => {
  it('gives each reviewer the prompt on stdin, the repo as cwd and a 10-minute limit', () => {
    const options = reviewerSpawnOptions('PROMPT', '/repo', 'linux', { A: '1' });
    expect(options).toMatchObject({
      encoding: 'utf8',
      input: 'PROMPT',
      cwd: '/repo',
      shell: false,
      env: { A: '1' },
      timeout: 10 * 60 * 1000,
    });
    expect(reviewerSpawnOptions('P', '/repo', 'win32').shell).toBe(true);
    expect(reviewerSpawnOptions('P', '/repo').env).toEqual({ ...process.env });
  });

  it('starts codex read-only and claude without shell tools', () => {
    const spawn = vi.fn(() => ({ stdout: '', stderr: '', status: 0 }));
    runCodexReviewer('PROMPT', '/tmp/last.txt', '/repo', spawn as never);
    runClaudeReviewer('PROMPT', '/repo', spawn as never);
    expect(spawn).toHaveBeenNthCalledWith(
      1,
      'codex',
      codexExecArgs('/tmp/last.txt'),
      expect.objectContaining({ input: 'PROMPT', cwd: '/repo' })
    );
    expect(spawn).toHaveBeenNthCalledWith(
      2,
      'claude',
      claudeReviewArgs('sonnet'),
      expect.objectContaining({ input: 'PROMPT', cwd: '/repo' })
    );
  });

  it("reads the review text from Claude's JSON envelope, else the raw output", () => {
    expect(claudeReviewText({ stdout: JSON.stringify({ result: 'FINDINGS' }) })).toBe('FINDINGS');
    expect(claudeReviewText({ stdout: JSON.stringify({ other: 1 }) })).toBe('{"other":1}');
    expect(claudeReviewText({ stdout: 'not json {findings: []}' })).toBe('not json {findings: []}');
    expect(claudeReviewText({ stdout: '', stderr: 'boom' })).toBe('boom');
    expect(claudeReviewText({})).toBe('');
  });

  it('is what codex-review.mjs actually runs', () => {
    const script = readFileSync(path.join(__dirname, '..', 'codex-review.mjs'), 'utf8');
    // The chunked review loop (#1274) runs codex through the runner it is handed.
    const loop = readFileSync(path.join(__dirname, '..', 'lib', 'codex-chunk-review.mjs'), 'utf8');
    expect(script).toMatch(
      /import \{[^}]*\brunCodexReviewer\b[^}]*\} from '\.\/lib\/review-commands\.mjs'/
    );
    // The script hands the gate the codex starter and spawnSync; the gate hands them to the runner.
    const gate = readFileSync(path.join(__dirname, '..', 'lib', 'codex-review-run.mjs'), 'utf8');
    expect(script).toMatch(/createGate\(\{[\s\S]*spawn: spawnSync[\s\S]*\brunCodexReviewer,/);
    expect(gate).toMatch(
      /makeCodexRunner\(\{[^}]*runCodexReviewer: d\.runCodexReviewer,[^}]*spawn: d\.spawn/
    );
    expect(loop).toMatch(/runCodexReviewer\(prompt, lastMsgPath, repoRoot, spawn, tier\)/);
    expect(script).toMatch(/runClaudeReviewer\(fullPrompt, REPO_ROOT, spawnSync, \{ model \}\)/);
    // No review run starts past the helper (`codex login status` is only an auth check).
    for (const source of [script, loop, gate]) {
      expect(source).not.toMatch(/spawn(Sync)?\(\s*'codex',\s*\[\s*'exec'/);
      expect(source).not.toMatch(/spawn(Sync)?\(\s*'claude'/);
    }
    // The loop starts nothing but git itself.
    expect(loop.match(/\bspawn\(\s*'(\w+)'/g)).toEqual([
      "spawn('git'",
      "spawn('git'",
      "spawn('git'",
    ]);
  });
});

describe('a reviewer that hits the time limit', () => {
  const EPOCH_TICKS = 621355968000000000;
  const ticks = (ms: number) => EPOCH_TICKS + ms * 10000;

  it('stops what the dead shell left running, children first, one pid at a time', () => {
    const run = vi.fn();
    const procs = new Map([
      [20, { ppid: 10, t: ticks(2000) }],
      [30, { ppid: 20, t: ticks(3000) }],
      // older than the reviewer: a stale parent pid, not ours
      [40, { ppid: 10, t: ticks(1) }],
    ]);
    killOrphansOf(10, 1000, { run, processes: () => procs });
    expect(run.mock.calls.map(([, args]) => args)).toEqual([
      ['/F', '/PID', '30'],
      ['/F', '/PID', '20'],
    ]);
  });

  it('leaves the children of a process that reused the dead shell pid alone', () => {
    const run = vi.fn();
    const later = 1000 + 10 * 60 * 1000;
    const procs = new Map([
      [20, { ppid: 10, t: ticks(2000) }],
      [10, { ppid: 1, t: ticks(later) }],
      [50, { ppid: 10, t: ticks(later + 5) }],
    ]);
    killOrphansOf(10, 1000, { run, processes: () => procs });
    expect(run.mock.calls.map(([, args]) => args)).toEqual([['/F', '/PID', '20']]);
  });

  it('does it only after a timeout on Windows', () => {
    const cleanup = vi.fn();
    const timedOut = { pid: 10, error: { code: 'ETIMEDOUT' } };
    const spawn = vi.fn(() => timedOut);
    const deps = { platform: 'win32', cleanup, now: () => 1000 };
    expect(spawnReviewer(spawn, 'codex', [], {}, deps)).toBe(timedOut);
    expect(cleanup).toHaveBeenCalledWith(10, 1000);
    cleanup.mockClear();
    spawnReviewer(spawn, 'codex', [], {}, { ...deps, platform: 'linux' });
    spawnReviewer(
      vi.fn(() => ({ pid: 10, status: 0 })),
      'codex',
      [],
      {},
      deps
    );
    expect(cleanup).not.toHaveBeenCalled();
  });
});
