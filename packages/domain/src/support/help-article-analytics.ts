/**
 * Help Article analytics — pure domain helpers (IFC-304 PR A).
 *
 * Privacy-preserving normalization for search-term aggregation. No user or
 * session identity is handled here (the reader key is made by the API); these functions only shape the raw
 * search string into a safe, groupable bucket key.
 */

/** Max stored length of a normalized search term (matches the DB VarChar). */
export const SEARCH_TERM_MAX_LENGTH = 120;

/** Max accepted length of a caller-supplied idempotency key. */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 100;

/** How long view/feedback aggregates (which hold no free text) are retained before purge. */
export const ANALYTICS_RETENTION_DAYS = 400;

/** How long an idempotency-guard row lives before it is eligible for purge. */
export const DEDUP_TTL_MS = 48 * 60 * 60 * 1000; // 48 hours

/**
 * How long a stored search term is kept. Search text is free text typed by a
 * reader, so it can hold a name or a number whatever we filter. The dashboard's
 * widest window is 90 days and nothing older is ever shown, so keeping terms
 * longer would be personal data kept with no purpose. Counts of views, which hold
 * no text, keep the longer ANALYTICS_RETENTION_DAYS.
 */
export const SEARCH_TERM_RETENTION_DAYS = 90;

/**
 * A term is shown on the dashboard only once this many different readers searched
 * it in the window. One reader typing a person's name, however often, is one
 * reader and never appears; a real help topic is searched by several people.
 */
export const MIN_TERM_READERS_SHOWN = 3;

/** Decimal digits of any script (Arabic-Indic, Devanagari, ...), not only 0-9. */
function countDecimalDigits(text: string): number {
  let digits = 0;
  for (const ch of text) {
    if (/\p{Nd}/u.test(ch)) digits += 1;
  }
  return digits;
}

/** Total digits in a term from which it is treated as a phone/card/ID number. */
const NUMERIC_PII_MIN_DIGITS = 6;

/**
 * One folding step: lower case, then NFKC (which folds full-width and other look-alike forms
 * such as '０２０' and '＠' to the plain ones), lower case again (a compatibility form can be
 * upper case, e.g. U+210C), then collapse whitespace (NFKC can introduce spaces).
 */
function foldOnce(text: string): string {
  return text.toLowerCase().normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Cut to the stored length by code point (never inside a surrogate pair) and trim the end. */
function cutToMaxLength(text: string): string {
  const points = Array.from(text);
  if (points.length <= SEARCH_TERM_MAX_LENGTH) return text;
  return points.slice(0, SEARCH_TERM_MAX_LENGTH).join('').trimEnd();
}

/** Fold until nothing changes, so folding a stored term never changes it again. */
function foldToFixedPoint(text: string, cut = false): string {
  let current = text;
  for (let i = 0; i < 4; i += 1) {
    let next = foldOnce(current);
    if (cut) next = cutToMaxLength(next);
    if (next === current) return next;
    current = next;
  }
  return current;
}

/**
 * Normalize a raw search string into a safe aggregation key:
 * lower case → NFKC → whitespace collapse → checks → truncate. The checks run on the folded
 * text, so `[REDACTED]`, a full-width `＠` or Arabic-Indic digits are caught whatever their case or
 * script, and `normalize(normalize(x)) === normalize(x)` (a stored term is its own fixed point).
 *
 * A term that holds an email address or enough digits to be a phone, card or ID
 * number is dropped whole (returns `''`), not masked: masking left the name next
 * to it in the store. Digits are counted across the whole term whatever separates
 * them, so `020/7946/0018` and `07700 900123` are both caught. Short numbers like
 * "top 10" are kept.
 *
 * Returns `''` when nothing safe remains (caller should skip recording).
 */
export function normalizeSearchTerm(raw: unknown): string {
  if (typeof raw !== 'string') return '';

  const folded = foldToFixedPoint(raw);
  if (folded.length === 0) return '';

  // Plain string ops and a single-character counter: no regex backtracking surface.
  // '[redacted]' is what the first version of this rule left behind next to a name: not stored again.
  if (folded.includes('@') || folded.includes('[redacted]')) return '';
  if (countDecimalDigits(folded) >= NUMERIC_PII_MIN_DIGITS) return '';

  return foldToFixedPoint(cutToMaxLength(folded), true);
}

/**
 * Bucket a timestamp to its UTC date-only boundary (midnight UTC), matching the
 * `@db.Date` `day` column. Defaults to "now" only when a date is supplied by the
 * caller — callers in this codebase always pass an explicit `occurredAt`.
 */
export function toUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Compute the purge-eligibility timestamp for an idempotency-guard row. */
export function dedupExpiry(now: Date): Date {
  return new Date(now.getTime() + DEDUP_TTL_MS);
}

/**
 * Oldest UTC day still inside the retention window; aggregates with a `day`
 * strictly before this are eligible for purge.
 */
export function analyticsRetentionCutoff(now: Date): Date {
  const today = toUtcDay(now);
  return new Date(today.getTime() - ANALYTICS_RETENTION_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Oldest UTC day a stored search term may have; terms with a `day` before it are purged. It is
 * the first day of the widest dashboard window (which includes today), so no day is kept that
 * the dashboard could not read.
 */
export function searchTermRetentionCutoff(now: Date): Date {
  return analyticsWindowStart(now, SEARCH_TERM_RETENTION_DAYS);
}

// ─── Read side (IFC-304 PR B) ────────────────────────────────────────────────

/** Windows, in days, the admin dashboard offers. All sit inside the retention period. */
export const ANALYTICS_WINDOWS = [7, 30, 90] as const;
export type AnalyticsWindowDays = (typeof ANALYTICS_WINDOWS)[number];

/** UTC midnight `days - 1` days before `now`, so a window of N days includes today. */
export function analyticsWindowStart(now: Date, days: number): Date {
  const today = toUtcDay(now);
  return new Date(today.getTime() - (days - 1) * 24 * 60 * 60 * 1000);
}

/** Share of feedback that was helpful, as a whole percent; null when there is none. */
export function helpfulnessPercent(helpful: number, total: number): number | null {
  if (total <= 0) return null;
  return Math.round((helpful / total) * 100);
}

export interface FeedbackTally {
  articleId: string;
  helpful: number;
  total: number;
}

export interface RankedFeedback extends FeedbackTally {
  notHelpful: number;
  helpfulPct: number;
}

/**
 * Two independent lists, each answering its own question (an article with mixed feedback can
 * appear in both):
 *
 *  - `top` ("Most helpful"): articles somebody found helpful, best share first. There is no
 *    majority gate, so the list is never empty just because every article has more complaints
 *    than praise; the percentage next to each article says how good it really is.
 *  - `bottom` ("Least helpful"): articles with at least as many "not helpful" as "helpful"
 *    votes, worst share first.
 *
 * Ties go to the article with more responses.
 */
export function rankByHelpfulness(
  rows: readonly FeedbackTally[],
  limit: number
): { top: RankedFeedback[]; bottom: RankedFeedback[] } {
  const ranked: RankedFeedback[] = rows
    .filter((r) => r.total > 0)
    .map((r) => ({
      ...r,
      notHelpful: r.total - r.helpful,
      helpfulPct: Math.round((r.helpful / r.total) * 100),
    }));

  const top = ranked
    .filter((r) => r.helpful > 0)
    .sort((a, b) => b.helpful / b.total - a.helpful / a.total || b.total - a.total);

  const bottom = ranked
    .filter((r) => r.notHelpful > 0 && r.notHelpful >= r.helpful)
    .sort((a, b) => a.helpful / a.total - b.helpful / b.total || b.total - a.total);

  return { top: top.slice(0, limit), bottom: bottom.slice(0, limit) };
}
