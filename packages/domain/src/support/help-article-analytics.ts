/**
 * Help Article analytics — pure domain helpers (IFC-304 PR A).
 *
 * Privacy-preserving normalization for search-term aggregation. No user or
 * session identity is ever handled here; these functions only shape the raw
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
 * A term is shown on the dashboard only once it was searched this many times in
 * the window. One reader typing a person's name is a single search and never
 * appears; a real help topic recurs.
 */
export const MIN_TERM_SEARCHES_SHOWN = 3;

/** Total digits in a term from which it is treated as a phone/card/ID number. */
const NUMERIC_PII_MIN_DIGITS = 6;

/**
 * Normalize a raw search string into a safe aggregation key:
 * trim → collapse internal whitespace → lowercase → truncate.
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

  let term = raw.trim().replace(/\s+/g, ' ');
  if (term.length === 0) return '';

  // Plain string ops and a single-character counter: no regex backtracking surface.
  if (term.includes('@')) return '';
  let digits = 0;
  for (const ch of term) {
    if (ch >= '0' && ch <= '9') digits += 1;
  }
  if (digits >= NUMERIC_PII_MIN_DIGITS) return '';

  term = term.toLowerCase();

  if (term.length > SEARCH_TERM_MAX_LENGTH) {
    term = term.slice(0, SEARCH_TERM_MAX_LENGTH).trimEnd();
  }

  return term;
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

/** Oldest UTC day a stored search term may have; terms with a `day` before it are purged. */
export function searchTermRetentionCutoff(now: Date): Date {
  const today = toUtcDay(now);
  return new Date(today.getTime() - SEARCH_TERM_RETENTION_DAYS * 24 * 60 * 60 * 1000);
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
 * Split articles that have feedback into the better half (`top`, best first) and
 * the worse half (`bottom`, worst first), so one article never appears in both.
 * An article is only "top" if somebody found it helpful and only "bottom" if
 * somebody did not. Ties go to the article with more responses.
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

  const bestFirst = [...ranked].sort(
    (a, b) => b.helpful / b.total - a.helpful / a.total || b.total - a.total
  );
  const topPool = bestFirst.slice(0, Math.ceil(bestFirst.length / 2)).filter((r) => r.helpful > 0);
  const inTop = new Set(topPool.map((r) => r.articleId));

  const bottom = bestFirst
    .filter((r) => !inTop.has(r.articleId) && r.notHelpful > 0)
    .sort((a, b) => a.helpful / a.total - b.helpful / b.total || b.total - a.total);

  return { top: topPool.slice(0, limit), bottom: bottom.slice(0, limit) };
}
