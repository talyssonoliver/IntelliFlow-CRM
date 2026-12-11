/**
 * Tests for scripts/lib/review-assign.mjs: the reviewer is named before the review starts, and a
 * refusal stops it. The release-record script is replaced by a throw-away file; no model is started.
 */
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { assignReviewer } from '../lib/review-assign.mjs';

const HEAD = 'a'.repeat(40);

function setup(body: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'assign-'));
  const script = path.join(home, 'ops', 'release', 'release-record.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.writeFileSync(script, body);
  const call = (over: Record<string, unknown> = {}) =>
    assignReviewer({
      spawn: spawnSync,
      fs,
      homedir: () => home,
      env: {} as Record<string, string>,
      head: HEAD,
      branch: 'feat/x',
      ...over,
    } as never);
  return { home, script, call };
}

const echoArgs = (home: string) =>
  `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(path.join(home, 'args.json'))}, JSON.stringify(process.argv.slice(2))); console.log('ok')`;

describe('assignReviewer', () => {
  it('assigns the reviewer before the review, with the head, builder and a reviewer session of its own', () => {
    const t = setup('');
    fs.writeFileSync(t.script, echoArgs(t.home));
    const r = t.call();
    expect(r.ok).toBe(true);
    expect(r.refused).toBe(false);
    const args = JSON.parse(fs.readFileSync(path.join(t.home, 'args.json'), 'utf8'));
    expect(args.slice(0, 3)).toEqual(['assign', 'IntelliFlow-CRM', HEAD]);
    expect(args[args.indexOf('--builder') + 1]).toBe('claude/unknown/builder-feat-x');
    expect(args[args.indexOf('--reviewer') + 1]).toBe(
      `codex-review/gate/review-${HEAD.slice(0, 12)}`
    );
    expect(r.reviewer).toBe(`codex-review/gate/review-${HEAD.slice(0, 12)}`);
  });

  it('takes the builder from RELEASE_BUILDER', () => {
    const t = setup('');
    fs.writeFileSync(t.script, echoArgs(t.home));
    t.call({ env: { RELEASE_BUILDER: 'claude/opus/abc123' } });
    const args = JSON.parse(fs.readFileSync(path.join(t.home, 'args.json'), 'utf8'));
    expect(args[args.indexOf('--builder') + 1]).toBe('claude/opus/abc123');
  });

  it('refuses when the script says builder and reviewer are the same (exit 1)', () => {
    const t = setup(
      `console.log('release-record: review not started: the builder and the reviewer are the same.'); process.exitCode = 1`
    );
    const r = t.call();
    expect(r.ok).toBe(false);
    expect(r.refused).toBe(true);
    expect(r.line).toMatch(/REVIEW_REFUSED/);
  });

  it.each([
    [
      'another error',
      `console.log('release-record: builder and reviewer each need agent, model and session.'); process.exitCode = 1`,
    ],
    ['a crash', `throw new Error('boom')`],
  ])('shows %s and lets the review go on', (_n, body) => {
    const t = setup(body);
    const r = t.call();
    expect(r.ok).toBe(true);
    expect(r.refused).toBe(false);
    expect(r.line).toMatch(/not recorded/);
  });

  it('is a recorded skip where the release guard is not installed', () => {
    const t = setup('');
    fs.rmSync(t.script);
    const r = t.call();
    expect(r.ok).toBe(true);
    expect(r.line).toMatch(/not installed/);
  });

  it.each([[undefined], [''], ['abc'], ['A'.repeat(40)]])(
    'skips without a full head commit %j',
    (head) => {
      const t = setup('throw new Error("must not run")');
      const r = t.call({ head });
      expect(r.ok).toBe(true);
      expect(r.line).toMatch(/no full head/);
    }
  );

  it('strips odd characters out of the branch part of the builder identity', () => {
    const t = setup('');
    fs.writeFileSync(t.script, echoArgs(t.home));
    t.call({ branch: 'feat/x y;rm' });
    const args = JSON.parse(fs.readFileSync(path.join(t.home, 'args.json'), 'utf8'));
    expect(args[args.indexOf('--builder') + 1]).toBe('claude/unknown/builder-feat-x-y-rm');
  });

  it('the same head gives the same reviewer identity, so a second run moves nothing', () => {
    const t = setup('');
    fs.writeFileSync(t.script, echoArgs(t.home));
    expect(t.call().reviewer).toBe(t.call().reviewer);
  });

  it("refuses when RELEASE_BUILDER is the reviewer's own identity (the real refusal path, end to end)", () => {
    const t = setup(
      `const a = process.argv; const b = a[a.indexOf('--builder') + 1]; const r = a[a.indexOf('--reviewer') + 1]; ` +
        `if (b.split('/').pop() === r.split('/').pop()) { console.log('release-record: review not started: the builder and the reviewer are the same.'); process.exitCode = 1 }`
    );
    const r = t.call({ env: { RELEASE_BUILDER: `codex-review/gate/review-${HEAD.slice(0, 12)}` } });
    expect(r.refused).toBe(true);
  });

  it.each([
    ['claude/opus'],
    ['x'],
    ['//'],
    ['claude//session/child'],
    ['/opus/s'],
    ['claude/opus/ '],
  ])('refuses a malformed RELEASE_BUILDER %j before the review', (b) => {
    const t = setup('throw new Error("must not run")');
    const r = t.call({ env: { RELEASE_BUILDER: b } });
    expect(r.refused).toBe(true);
  });

  it('refuses when RELEASE_BUILDER is the reviewer identity in another case or with spaces', () => {
    const t = setup(
      `const a = process.argv; const b = a[a.indexOf('--builder') + 1]; const r = a[a.indexOf('--reviewer') + 1]; ` +
        `if (b.split('/').pop().trim().toLowerCase() === r.split('/').pop().trim().toLowerCase()) { console.log('release-record: review not started: the builder and the reviewer are the same.'); process.exitCode = 1 }`
    );
    const r = t.call({ env: { RELEASE_BUILDER: ` claude/opus/Review-${HEAD.slice(0, 12)} ` } });
    expect(r.refused).toBe(true);
  });

  it('keeps an assignment already on the record: the guard would stamp a later time and unbind the review', () => {
    const t = setup('throw new Error("must not run")');
    const dir = path.join(t.home, 'ops', 'agents', 'release-records');
    fs.mkdirSync(dir, { recursive: true });
    const who = { agent: 'codex-review', model: 'gate', session: `review-${HEAD.slice(0, 12)}` };
    const builder = { agent: 'claude', model: 'unknown', session: 'builder-feat-x' };
    fs.writeFileSync(
      path.join(dir, `IntelliFlow-CRM-${HEAD}.json`),
      JSON.stringify({ assignment: { head: HEAD, at: 'x', builder, reviewer: who } })
    );
    const r = t.call();
    expect(r.ok).toBe(true);
    expect(r.line).toMatch(/already recorded/);
  });

  it('assigns again when the recorded assignment is for another builder or head', () => {
    const t = setup('');
    fs.writeFileSync(t.script, echoArgs(t.home));
    const dir = path.join(t.home, 'ops', 'agents', 'release-records');
    fs.mkdirSync(dir, { recursive: true });
    const stored = {
      head: HEAD,
      builder: { session: 'someone-else' },
      reviewer: { session: `review-${HEAD.slice(0, 12)}` },
    };
    fs.writeFileSync(
      path.join(dir, `IntelliFlow-CRM-${HEAD}.json`),
      JSON.stringify({ assignment: stored })
    );
    t.call();
    expect(fs.existsSync(path.join(t.home, 'args.json'))).toBe(true);
  });

  it('a failure whose text merely contains "same" is not a refusal', () => {
    const t = setup(
      `console.log('release-record: C:/Users/samedi/ops/agents/x.json is locked (EEXIST)'); process.exitCode = 1`
    );
    const r = t.call();
    expect(r.refused).toBe(false);
    expect(r.ok).toBe(true);
  });
});
