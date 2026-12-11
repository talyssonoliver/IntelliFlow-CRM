/**
 * Release binding (LAOS WP-W4-01): name the reviewer BEFORE the model reviews.
 *
 * The release guard refuses a merge whose review was made by the session that built the change, or by
 * a reviewer who was not assigned before the review. So the gate records the assignment first, with
 * `ops/release/release-record.mjs assign`. That command exits 1 when builder and reviewer are the same
 * session: the review then does not start.
 *
 * Builder: RELEASE_BUILDER ("agent/model/session"), else the branch under a "builder" session.
 * Reviewer: "codex-review/gate/review-<head12>": the gate is the reviewer, whichever model it runs (Codex, or Claude
 * when Codex cannot review), so the identity stays true when the model changes. The same head gives the same
 * identity, so a gate run twice on one head does not move the assignment behind a review already recorded.
 * The review is made by a fresh headless session, never the one that built the change; only RELEASE_BUILDER
 * set to the reviewer's own string can make the two equal, and then the review is refused.
 *
 * A PC without the release guard installed (no release-record.mjs) is a recorded skip, not a failure.
 * Any other error from the script is shown and does not stop the review: only a refusal does.
 */
import path from 'node:path';

export const REPO_NAME = 'IntelliFlow-CRM';

/** @returns {{ok: boolean, refused: boolean, line: string, builder?: string, reviewer?: string}} */
export function assignReviewer({ spawn, fs, homedir, env, head, branch }) {
  const script = env.RELEASE_RECORD_SCRIPT || path.join(homedir(), 'ops', 'release', 'release-record.mjs');
  if (!/^[0-9a-f]{40}$/.test(head ?? '')) {
    return { ok: true, refused: false, line: '[codex-review] release assignment: skipped (no full head commit)\n' };
  }
  if (!fs.existsSync(script)) {
    return { ok: true, refused: false, line: '[codex-review] release assignment: skipped (release guard not installed here)\n' };
  }
  const clean = (s) => String(s ?? 'unknown').replace(/[^A-Za-z0-9._-]+/g, '-');
  const builder = env.RELEASE_BUILDER || `claude/unknown/builder-${clean(branch)}`;
  // The guard's parseIdentity: first part agent, second model, the rest (joined) the session; all three non-empty.
  const [bAgent, bModel, ...bSession] = String(env.RELEASE_BUILDER ?? '').split('/');
  if (env.RELEASE_BUILDER && !(bAgent?.trim() && bModel?.trim() && bSession.join('/').trim())) {
    return { ok: false, refused: true, line: `[codex-review] REVIEW_REFUSED: RELEASE_BUILDER must be agent/model/session (got "${String(env.RELEASE_BUILDER).slice(0, 40)}"), or the review can never be bound to its builder.\n` };
  }
  const who = `codex-review/gate/review-${head.slice(0, 12)}`;
  // The guard's `assign` stamps a new time on every call, and a stamp later than a recorded review makes the
  // head unmergeable. So an assignment already on the head's record, for this builder and reviewer, is kept as it is.
  const dir = env.RELEASE_AGENTS_DIR || path.join(homedir(), 'ops', 'agents');
  try {
    const stored = JSON.parse(fs.readFileSync(path.join(dir, 'release-records', `${REPO_NAME}-${head}.json`), 'utf8').replace(/^\uFEFF/, ''));
    const last = (id) => String(id?.session ?? '').trim().toLowerCase();
    if (stored.assignment?.head === head && last(stored.assignment.reviewer) === last({ session: who.split('/').slice(2).join('/') }) && last(stored.assignment.builder) === last({ session: builder.split('/').slice(2).join('/') })) {
      return { ok: true, refused: false, builder, reviewer: who, line: `[codex-review] release assignment: already recorded for ${head.slice(0, 12)}, kept\n` };
    }
  } catch {
    // no record yet, or one that cannot be read: assign below
  }
  const r = spawn(process.execPath, [script, 'assign', REPO_NAME, head, '--builder', builder, '--reviewer', who], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: 20_000,
  });
  const said = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split('\n')[0] ?? '';
  if (r.status === 0) return { ok: true, refused: false, builder, reviewer: who, line: `[codex-review] release assignment: ${who} reviews ${head.slice(0, 12)}\n` };
  if (/review not started: the builder and the reviewer are the same/.test(said)) {
    return { ok: false, refused: true, line: `[codex-review] REVIEW_REFUSED: the reviewer is the same session as the builder (${said}). Set RELEASE_BUILDER to the builder's own session id, or review from another session.\n` };
  }
  return { ok: true, refused: false, line: `[codex-review] release assignment: not recorded (${said || `exit ${r.status}`}); the review goes on\n` };
}
