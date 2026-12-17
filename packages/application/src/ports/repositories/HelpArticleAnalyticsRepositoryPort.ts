/**
 * Help Article Analytics Repository Port (IFC-304 PR A)
 *
 * Contract for privacy-preserving help-article analytics: the write side (PR A)
 * and the dashboard reads (PR B).
 * Implementation lives in the adapters layer
 * (`PrismaHelpArticleAnalyticsRepository`).
 *
 * No user id or session is accepted or stored. The one exception is the optional
 * `readerKey` of a no-result search: a keyed hash (HMAC over tenant, term and user with a
 * server-only subkey) the API makes, kept only as part of a guard row (with a hash of the term)
 * so distinct readers can be
 * counted. It expires with the stored terms, after 90 days. Writes are atomic (DB-side
 * increment) and idempotent when the caller supplies an `idempotencyKey`.
 */

export interface RecordArticleViewInput {
  tenantId: string;
  articleId: string;
  /** Event time; bucketed to the UTC day by the adapter. Defaults to now. */
  occurredAt?: Date;
  /** Opaque caller-supplied nonce for idempotent retries. */
  idempotencyKey?: string;
}

export interface RecordSearchNoResultInput {
  tenantId: string;
  /** Already-normalized term (see `normalizeSearchTerm`). Must be non-empty. */
  normalizedTerm: string;
  /** Event time; bucketed to the UTC day by the adapter. Defaults to now. */
  occurredAt?: Date;
  /** Opaque caller-supplied nonce for idempotent retries. */
  idempotencyKey?: string;
  /**
   * Keyed hash of the reader AND the term (made by the caller with a server secret; never the
   * user id, and unrelated across terms). Lets the
   * repository count DISTINCT readers of a term. Absent = the search counts, the reader does not.
   */
  readerKey?: string;
  /**
   * Fingerprint of the server key `readerKey` was made with (never the key). It goes into the
   * guard key so readers made under a rotated-out key are not counted with the current ones.
   */
  readerKeyId?: string;
}

export interface RecordAnalyticsResult {
  /** True when the aggregate counter was incremented. */
  recorded: boolean;
  /** True when the write was skipped because the idempotency key was seen. */
  deduped: boolean;
}

export interface AnalyticsPurgeResult {
  viewDailyPurged: number;
  searchNoResultPurged: number;
  dedupPurged: number;
  totalPurged: number;
}

/** Views of one article summed over a window. */
export interface ArticleViewTotal {
  articleId: string;
  views: number;
}

/** Feedback on one article, counted over a window. `total` includes the helpful ones. */
export interface ArticleFeedbackTotal {
  articleId: string;
  helpful: number;
  total: number;
}

/** A normalized search term that found nothing, summed over a window. */
export interface NoResultSearchTerm {
  term: string;
  searches: number;
  /**
   * Different readers who searched it inside the window (by their latest search, not their
   * first ever); 0 for a bucket stored without reader keys.
   */
  readers: number;
}

export interface NoResultTermsOptions {
  /** Only terms searched by at least this many distinct readers (default 0: every term). */
  minReaders?: number;
  readerKeyId?: string;
}

export interface HelpArticleAnalyticsRepository {
  /** Atomically (and, with a key, idempotently) record one article view. */
  recordArticleView(input: RecordArticleViewInput): Promise<RecordAnalyticsResult>;

  /** Atomically (and, with a key, idempotently) record one no-result search. */
  recordSearchNoResult(input: RecordSearchNoResultInput): Promise<RecordAnalyticsResult>;

  /** Total recorded views for an article in a tenant (verification/read helper). */
  getArticleViewTotal(tenantId: string, articleId: string): Promise<number>;

  /** Total no-result searches for a normalized term in a tenant. */
  getSearchNoResultTotal(tenantId: string, normalizedTerm: string): Promise<number>;

  /**
   * Views per article for a tenant from `since` (UTC day, inclusive) on, most
   * viewed first. Articles with no views in the window are left out.
   */
  getViewTotalsByArticle(tenantId: string, since: Date): Promise<ArticleViewTotal[]>;

  /**
   * Feedback per article for a tenant given from `since` on (articleFeedback
   * rows). Articles with no feedback in the window are left out.
   */
  getFeedbackTotalsByArticle(tenantId: string, since: Date): Promise<ArticleFeedbackTotal[]>;

  /**
   * The no-result search terms of a tenant from `since` on that may be shown, most searched first
   * (ties alphabetical), at most `limit`. The eligibility is decided by the database, BEFORE the
   * limit and in one statement (one snapshot): a term qualifies when at least `minReaders`
   * distinct readers searched it in the window and its stored text is unchanged by today's
   * normalization. Many busy terms that do not qualify can therefore never hide one that does,
   * and only the final rows (one count per term) cross to the caller.
   *
   * `readerKeyId` is the fingerprint of the key the current reader keys are made with: only
   * guards written under it count, so after a key rotation the counts restart from zero and
   * never add up readers of the old and the new key. Omit it to count guards of any key.
   */
  getNoResultSearchTerms(
    tenantId: string,
    since: Date,
    limit: number,
    options?: NoResultTermsOptions
  ): Promise<NoResultSearchTerm[]>;

  /** Every no-result search of a tenant from `since` on, whatever the term. */
  countNoResultSearches(tenantId: string, since: Date): Promise<number>;

  /**
   * Purge expired dedup rows and out-of-retention aggregates, in batches.
   * @param now       reference time (defaults to now)
   * @param batchSize  rows deleted per batch (defaults to 100)
   */
  purgeExpired(now?: Date, batchSize?: number): Promise<AnalyticsPurgeResult>;
}
