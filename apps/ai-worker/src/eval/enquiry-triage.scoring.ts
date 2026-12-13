/**
 * IFC-333: the scoring maths of the triage eval (scripts/eval-enquiry-triage.ts). Pure: it takes the
 * corpus's expected answers and what the chain returned, and reports accuracy per class, the
 * confusion between classes, extraction accuracy per field, values the email does not state that
 * came back anyway, mails left for a person, and cost per email.
 */
import { TRIAGE_CLASSES, type TriageClass, type VerifiedExtraction } from '@intelliflow/domain';

export type ScoredField = 'work' | 'postcode' | 'phone';
export const SCORED_FIELDS: readonly ScoredField[] = ['work', 'postcode', 'phone'];

export interface Expected {
  triageClass: TriageClass;
  /** For a new enquiry: what the email states; a field the email does not state is null. */
  details?: Partial<Record<ScoredField, string | null>>;
}

/** What one run of the chain gave for one mail. */
export type Outcome =
  | { kind: 'classified'; triageClass: TriageClass; extraction: VerifiedExtraction }
  /** Unsure (below the floor) or failed: listed for a person, no class. */
  | { kind: 'needs_look' };

export interface Case {
  id: string;
  expected: Expected;
  outcome: Outcome;
}

export interface ClassScore {
  total: number;
  correct: number;
  /** correct / total, or null when the corpus has none of this class. */
  accuracy: number | null;
  needsLook: number;
}

export interface FieldScore {
  /** Mails whose email states the field. */
  stated: number;
  correct: number;
  accuracy: number | null;
}

export interface EvalReport {
  total: number;
  /** Correct among ALL mails: a mail left for a person counts as not correct. */
  classAccuracy: number | null;
  /** Correct among the mails the chain committed to (not left for a person). */
  accuracyWhenClassified: number | null;
  needsLook: number;
  perClass: Record<TriageClass, ClassScore>;
  /** confusion[expected][got]; mails left for a person are under 'needs_look'. */
  confusion: Record<TriageClass, Record<TriageClass | 'needs_look', number>>;
  fields: Record<ScoredField, FieldScore>;
  /** Values returned for a field the email does not state (should be 0). */
  invented: number;
  /** Spam or automated mail the chain called a new enquiry (a lead would be made): should be 0. */
  spamBecameLead: number;
  costPerEmailUsd: number | null;
}

const ratio = (n: number, d: number): number | null => (d === 0 ? null : n / d);
const squash = (v: string) => v.toLowerCase().replaceAll(/[^a-z0-9]/g, '');

/** Words that carry no part of the job, so an answer may add or drop them. */
const SMALL_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'our', 'my']);

const contentWords = (v: string): string[] =>
  v
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && !SMALL_WORDS.has(w));

/**
 * The same word, or the same word cut short ("rewire" for "rewired"), as the extraction verifier
 * allows for work: only a word of 4+ letters with no digit may be shortened.
 */
const sameWord = (a: string, b: string): boolean => {
  if (a === b) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return short.length >= 4 && !/\d/.test(short) && long.startsWith(short);
};

/**
 * A work answer matches when it has every content word of the stated work, in the same order
 * (other words may sit between them). Small words may be added or dropped and a word may be cut
 * short, as the verifier allows; but words in another order swap the jobs ("rooms papered, wall
 * painted") and a missing word leaves a job or a quantity out, so both are wrong.
 */
function workWordsMatch(got: string, stated: string): boolean {
  const g = contentWords(got);
  const s = contentWords(stated);
  if (g.length === 0 || s.length === 0) return false;
  let at = 0;
  for (const w of s) {
    while (at < g.length && !sameWord(g[at]!, w)) at++;
    if (at === g.length) return false;
    at++;
  }
  return true;
}

/**
 * A returned value matches the stated one. Phone and postcode must be equal once whitespace and
 * punctuation are removed and case is folded (a number that merely contains the stated one is
 * wrong); the work must hold every stated word in order, small words aside.
 */
export function valueMatches(
  got: string | null | undefined,
  stated: string,
  field: ScoredField = 'work'
): boolean {
  if (!got) return false;
  const g = squash(got);
  const s = squash(stated);
  if (g.length === 0 || s.length === 0) return false;
  if (field === 'phone' || field === 'postcode') return g === s;
  return workWordsMatch(got, stated);
}

function emptyConfusionRow(): Record<TriageClass | 'needs_look', number> {
  return Object.fromEntries([...TRIAGE_CLASSES, 'needs_look'].map((c) => [c, 0])) as Record<
    TriageClass | 'needs_look',
    number
  >;
}

/** Score the fields of one real enquiry; returns how many values the email does not state. */
function scoreFields(
  expected: Case['expected'],
  outcome: Extract<Case['outcome'], { kind: 'classified' }>,
  fields: Record<ScoredField, FieldScore>
): number {
  let invented = 0;
  for (const field of SCORED_FIELDS) {
    const stated = expected.details?.[field] ?? null;
    const got = outcome.triageClass === 'new_enquiry' ? outcome.extraction[field] : null;
    if (stated) {
      fields[field].stated += 1;
      if (valueMatches(got, stated, field)) fields[field].correct += 1;
    } else if (got) {
      invented += 1;
    }
  }
  return invented;
}

export function scoreEval(cases: readonly Case[], costUsd: number | null): EvalReport {
  const perClass = Object.fromEntries(
    TRIAGE_CLASSES.map((c) => [c, { total: 0, correct: 0, accuracy: null, needsLook: 0 }])
  ) as Record<TriageClass, ClassScore>;
  const confusion = Object.fromEntries(
    TRIAGE_CLASSES.map((c) => [c, emptyConfusionRow()])
  ) as EvalReport['confusion'];
  const fields = Object.fromEntries(
    SCORED_FIELDS.map((f) => [f, { stated: 0, correct: 0, accuracy: null }])
  ) as Record<ScoredField, FieldScore>;
  let correct = 0;
  let classified = 0;
  let needsLook = 0;
  let invented = 0;
  let spamBecameLead = 0;

  for (const { expected, outcome } of cases) {
    const row = perClass[expected.triageClass];
    row.total += 1;
    if (outcome.kind === 'needs_look') {
      needsLook += 1;
      row.needsLook += 1;
      confusion[expected.triageClass].needs_look += 1;
      continue;
    }
    classified += 1;
    confusion[expected.triageClass][outcome.triageClass] += 1;
    if (outcome.triageClass === expected.triageClass) {
      correct += 1;
      row.correct += 1;
    }
    if (expected.triageClass === 'spam_automated' && outcome.triageClass === 'new_enquiry') {
      spamBecameLead += 1;
    }
    if (expected.triageClass === 'new_enquiry') invented += scoreFields(expected, outcome, fields);
  }

  for (const c of TRIAGE_CLASSES)
    perClass[c].accuracy = ratio(perClass[c].correct, perClass[c].total);
  for (const f of SCORED_FIELDS) fields[f].accuracy = ratio(fields[f].correct, fields[f].stated);
  return {
    total: cases.length,
    classAccuracy: ratio(correct, cases.length),
    accuracyWhenClassified: ratio(correct, classified),
    needsLook,
    perClass,
    confusion,
    fields,
    invented,
    spamBecameLead,
    costPerEmailUsd: costUsd === null ? null : ratio(costUsd, cases.length),
  };
}

const pct = (v: number | null) => (v === null ? 'n/a' : `${(v * 100).toFixed(1)}%`);

/** The report as plain text, for the run's log. */
export function formatReport(r: EvalReport): string {
  const cost = r.costPerEmailUsd === null ? 'not measured' : '$' + r.costPerEmailUsd.toFixed(5);
  const lines = [
    `emails: ${r.total}`,
    `class accuracy (all mails): ${pct(r.classAccuracy)}`,
    `class accuracy (when classified): ${pct(r.accuracyWhenClassified)}`,
    `left for a person: ${r.needsLook}`,
    `spam or automated that became a lead: ${r.spamBecameLead}`,
    `values returned that the email does not state: ${r.invented}`,
    '',
    'per class:',
    ...TRIAGE_CLASSES.map((c) => {
      const s = r.perClass[c];
      return `  ${c}: ${s.correct}/${s.total} (${pct(s.accuracy)}), left for a person ${s.needsLook}`;
    }),
    '',
    'extraction (where the email states the field):',
    ...SCORED_FIELDS.map(
      (f) => `  ${f}: ${r.fields[f].correct}/${r.fields[f].stated} (${pct(r.fields[f].accuracy)})`
    ),
    '',
    `cost per email: ${cost}`,
  ];
  return lines.join('\n');
}
