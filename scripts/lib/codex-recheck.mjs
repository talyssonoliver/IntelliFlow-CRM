/**
 * The re-check of carried findings (12/12/2026).
 *
 * A round after the first reviews only unseen hunks, and a finding stays while the hunk it is
 * anchored on is unchanged. A defect is often fixed somewhere else (a caller, not the line that was
 * flagged), so such a finding was carried forever. Now each carried blocking finding is put to Codex
 * again, with the branch code that causes it. It clears only on Codex's own "resolved" with a
 * file:line citation: no answer, a garbled one, an error or a cap keeps it open, and Claude is never
 * asked.
 *
 * Pure: the run (codex-review-run.mjs) does the model call and the files.
 */
import path from 'node:path';
import { isLow } from './codex-review-cache.mjs';
import { DIFF_CHUNK_CHARS } from './codex-diff.mjs';

/** A file:line citation: a file extension, a colon and a line number. */
const STATUSES = new Set(['resolved', 'still_present']);
const CITATION_RE = /\w\.[a-z]{1,8}:\d+/i;

/** Does this carried finding block the gate, so that only a re-check can clear it? */
export function needsRecheck(finding, waivers) {
  return !isLow(finding) && !waivers.has(finding.fingerprint);
}

/**
 * The branch's diff sections behind the findings: the anchor files and the files their text names.
 * A finding that names none of them gets the whole diff.
 */
export function causeSections(findings, sections) {
  const picked = new Set();
  for (const f of findings) {
    const told = `${f.issue} ${f.evidence} ${f.fix}`;
    const named = sections.filter((s) => s.file === f.file || told.includes(path.basename(s.file)));
    for (const s of named.length > 0 ? named : sections) picked.add(s);
  }
  return sections.filter((s) => picked.has(s));
}

/** One prompt for all open findings. They are named F1, F2, ... in order. */
export function recheckPrompt({ findings, sections, baseRef, limit = DIFF_CHUNK_CHARS }) {
  const list = findings
    .map((f, i) =>
      [
        `F${i + 1} [${f.severity}] ${f.rule} at ${f.file}:${f.line}`,
        `  Issue   : ${f.issue}`,
        `  Evidence: ${f.evidence}`,
        `  Fix     : ${f.fix}`,
      ].join('\n')
    )
    .join('\n');
  let diff = '';
  const left = [];
  for (const s of causeSections(findings, sections)) {
    if (diff.length + s.text.length > limit) left.push(s.file);
    else diff += s.text;
  }
  return `RE-CHECK of earlier review findings. This is not a new review: report no other defects.

Each finding below was raised against an earlier state of this branch. The line it was anchored on
has not changed, but the defect may have been fixed elsewhere. For each one, answer this: is it
still present in the code as it is now?

- Read the current files in this repository, including every caller and code path the finding
  names. Do not judge from the diff alone, and do not trust commit messages or comments.
- "resolved" only when you have verified in the code that no path still has the defect. Cite the
  code that proves it as path/to/file.ext:LINE in "evidence".
- Otherwise, or when unsure, answer "still_present".

Respond ONLY with a JSON object, no prose and no markdown fences:
{ "verdicts": [ { "id": "F1", "status": "resolved|still_present", "evidence": "..." } ] }

Findings:
${list}

The branch's changes (diff vs ${baseRef}) for the code involved:
\`\`\`diff
${diff}\`\`\`
${left.length > 0 ? `Too large to include, read them in the repository: ${left.join(', ')}\n` : ''}`;
}

/** { verdicts } from the reviewer's answer, or null. */
export function extractVerdicts(raw) {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(raw.slice(start, end + 1));
    return Array.isArray(parsed?.verdicts) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Splits the findings by the verdicts, in the order the prompt named them.
 * @returns {{resolved: {id: string, finding: object, evidence: string}[], open: object[]}}
 */
export function applyVerdicts(findings, verdicts = []) {
  const resolved = [];
  const open = [];
  let answered = 0;
  findings.forEach((finding, i) => {
    const id = `F${i + 1}`;
    const said = verdicts.filter((v) => v?.id === id);
    if (said.some((v) => STATUSES.has(v.status))) answered += 1;
    const cleared =
      said.length > 0 &&
      said.every((v) => v.status === 'resolved' && CITATION_RE.test(String(v.evidence ?? '')));
    if (cleared) resolved.push({ id, finding, evidence: String(said[0].evidence) });
    else open.push(finding);
  });
  return { resolved, open, answered };
}
