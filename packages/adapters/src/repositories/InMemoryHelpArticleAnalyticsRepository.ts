/**
 * In-memory implementation of HelpArticleAnalyticsRepository (IFC-304 PR B).
 *
 * For tests and local development without a database. It keeps the same daily
 * buckets, idempotency guard and tenant isolation as the Prisma repository, so
 * code written against the port behaves the same on either. Feedback rows are
 * owned by the feedback feature, so tests seed them with `seedFeedback`.
 */

import {
  analyticsRetentionCutoff,
  dedupExpiry,
  normalizeSearchTerm,
  searchTermRetentionCutoff,
  toUtcDay,
} from '@intelliflow/domain';
import type {
  AnalyticsPurgeResult,
  ArticleFeedbackTotal,
  ArticleViewTotal,
  HelpArticleAnalyticsRepository,
  NoResultSearchTerm,
  NoResultTermsOptions,
  RecordAnalyticsResult,
  RecordArticleViewInput,
  RecordSearchNoResultInput,
} from '@intelliflow/application';

interface ViewBucket {
  tenantId: string;
  articleId: string;
  day: Date;
  count: number;
}

interface SearchBucket {
  tenantId: string;
  term: string;
  day: Date;
  count: number;
}

export interface SeededFeedback {
  tenantId: string;
  articleId: string;
  helpful: boolean;
  createdAt: Date;
}

/** Code unit order, as the database sorts the ASCII-folded terms. */
function compareTerms(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Delete the entries of `map` for which `drop` says so, then return how many are left. Lets a
 * nested map be pruned level by level without a pyramid of loops.
 */
function pruneMap<K, V>(map: Map<K, V>, drop: (value: V, key: K) => boolean): number {
  for (const [key, value] of map) {
    if (drop(value, key)) map.delete(key);
  }
  return map.size;
}

export class InMemoryHelpArticleAnalyticsRepository implements HelpArticleAnalyticsRepository {
  private readonly views = new Map<string, ViewBucket>();
  private readonly searches = new Map<string, SearchBucket>();
  private readonly dedup = new Map<string, Date>();
  /** tenant -> term -> key id -> reader key -> the UTC day that reader last searched it. */
  private readonly readers = new Map<string, Map<string, Map<string, Map<string, Date>>>>();
  private readonly feedback: SeededFeedback[] = [];

  /** Test helper: add one articleFeedback row. */
  seedFeedback(row: SeededFeedback): void {
    this.feedback.push(row);
  }

  async recordArticleView(input: RecordArticleViewInput): Promise<RecordAnalyticsResult> {
    const day = toUtcDay(input.occurredAt ?? new Date());
    return this.recordOnce(input.tenantId, input.idempotencyKey, 'view', () => {
      const key = `${input.tenantId}|${input.articleId}|${day.toISOString()}`;
      const bucket = this.views.get(key) ?? {
        tenantId: input.tenantId,
        articleId: input.articleId,
        day,
        count: 0,
      };
      bucket.count += 1;
      this.views.set(key, bucket);
    });
  }

  async recordSearchNoResult(input: RecordSearchNoResultInput): Promise<RecordAnalyticsResult> {
    if (!input.normalizedTerm) {
      return { recorded: false, deduped: false };
    }
    const day = toUtcDay(input.occurredAt ?? new Date());
    return this.recordOnce(input.tenantId, input.idempotencyKey, 'search', () => {
      const key = `${input.tenantId}|${input.normalizedTerm}|${day.toISOString()}`;
      const bucket = this.searches.get(key) ?? {
        tenantId: input.tenantId,
        term: input.normalizedTerm,
        day,
        count: 0,
      };
      bucket.count += 1;
      this.searches.set(key, bucket);
      if (input.readerKey) this.noteReader(input, day);
    });
  }

  async getArticleViewTotal(tenantId: string, articleId: string): Promise<number> {
    let total = 0;
    for (const b of this.views.values()) {
      if (b.tenantId === tenantId && b.articleId === articleId) total += b.count;
    }
    return total;
  }

  async getSearchNoResultTotal(tenantId: string, normalizedTerm: string): Promise<number> {
    let total = 0;
    for (const b of this.searches.values()) {
      if (b.tenantId === tenantId && b.term === normalizedTerm) total += b.count;
    }
    return total;
  }

  async getViewTotalsByArticle(tenantId: string, since: Date): Promise<ArticleViewTotal[]> {
    const byArticle = new Map<string, number>();
    for (const b of this.views.values()) {
      if (b.tenantId === tenantId && b.day >= since) {
        byArticle.set(b.articleId, (byArticle.get(b.articleId) ?? 0) + b.count);
      }
    }
    return [...byArticle.entries()]
      .map(([articleId, views]) => ({ articleId, views }))
      .filter((r) => r.views > 0)
      .sort((a, b) => b.views - a.views);
  }

  async getFeedbackTotalsByArticle(tenantId: string, since: Date): Promise<ArticleFeedbackTotal[]> {
    const byArticle = new Map<string, ArticleFeedbackTotal>();
    for (const f of this.feedback) {
      if (f.tenantId !== tenantId || f.createdAt < since) continue;
      const entry = byArticle.get(f.articleId) ?? { articleId: f.articleId, helpful: 0, total: 0 };
      entry.total += 1;
      if (f.helpful) entry.helpful += 1;
      byArticle.set(f.articleId, entry);
    }
    return [...byArticle.values()];
  }

  async getNoResultSearchTerms(
    tenantId: string,
    since: Date,
    limit: number,
    options: NoResultTermsOptions = {}
  ): Promise<NoResultSearchTerm[]> {
    const { readerKeyId, minReaders = 0 } = options;
    const byTerm = new Map<string, number>();
    for (const b of this.searches.values()) {
      if (b.tenantId === tenantId && b.day >= since) {
        byTerm.set(b.term, (byTerm.get(b.term) ?? 0) + b.count);
      }
    }
    const readersOf = (term: string): number => {
      let total = 0;
      for (const [keyId, seen] of this.readers.get(tenantId)?.get(term) ?? []) {
        if (readerKeyId !== undefined && keyId !== readerKeyId) continue;
        total += [...seen.values()].filter((lastDay) => lastDay >= since).length;
      }
      return total;
    };
    return [...byTerm.entries()]
      .map(([term, searches]) => ({ term, searches, readers: 0 }))
      .filter((r) => r.searches > 0 && normalizeSearchTerm(r.term) === r.term)
      .map((r) => ({ ...r, readers: readersOf(r.term) }))
      .filter((r) => r.readers >= minReaders)
      .sort((a, b) => b.searches - a.searches || compareTerms(a.term, b.term))
      .slice(0, limit);
  }

  async countNoResultSearches(tenantId: string, since: Date): Promise<number> {
    let total = 0;
    for (const b of this.searches.values()) {
      if (b.tenantId === tenantId && b.day >= since) total += b.count;
    }
    return total;
  }

  async purgeExpired(now: Date = new Date()): Promise<AnalyticsPurgeResult> {
    const cutoff = analyticsRetentionCutoff(now);
    const termCutoff = searchTermRetentionCutoff(now);

    let dedupPurged = 0;
    for (const [key, expiresAt] of this.dedup) {
      if (expiresAt < now) {
        this.dedup.delete(key);
        dedupPurged += 1;
      }
    }

    let viewDailyPurged = 0;
    for (const [key, b] of this.views) {
      if (b.day < cutoff) {
        this.views.delete(key);
        viewDailyPurged += 1;
      }
    }

    let searchNoResultPurged = 0;
    for (const [key, b] of this.searches) {
      if (b.day < termCutoff) {
        this.searches.delete(key);
        searchNoResultPurged += 1;
      }
    }

    // Stored text the current rule would no longer store, whatever its age.
    for (const [key, b] of this.searches) {
      if (normalizeSearchTerm(b.term) !== b.term) {
        this.searches.delete(key);
        searchNoResultPurged += 1;
      }
    }
    this.purgeReaders(termCutoff);

    return {
      viewDailyPurged,
      searchNoResultPurged,
      dedupPurged,
      totalPurged: viewDailyPurged + searchNoResultPurged + dedupPurged,
    };
  }

  /** Remember that a reader searched a term on `day` (the latest day wins). */
  private noteReader(input: RecordSearchNoResultInput, day: Date): void {
    const terms = this.readers.get(input.tenantId) ?? new Map();
    const keyIds = terms.get(input.normalizedTerm) ?? new Map();
    const seen = keyIds.get(input.readerKeyId ?? '-') ?? new Map<string, Date>();
    const last = seen.get(input.readerKey as string);
    if (!last || last < day) seen.set(input.readerKey as string, day);
    keyIds.set(input.readerKeyId ?? '-', seen);
    terms.set(input.normalizedTerm, keyIds);
    this.readers.set(input.tenantId, terms);
  }

  /**
   * Expire readers by their LAST search day, as the database expires a guard 90 days after the
   * reader's latest search: a reader inside the window stays, whatever else is purged. Readers of
   * a term the current rule would no longer store go too.
   */
  private purgeReaders(termCutoff: Date): void {
    pruneMap(
      this.readers,
      (terms) =>
        pruneMap(terms, (keyIds, term) => {
          const unsafe = normalizeSearchTerm(term) !== term;
          pruneMap(
            keyIds,
            (seen) => pruneMap(seen, (lastDay) => unsafe || lastDay < termCutoff) === 0
          );
          return keyIds.size === 0;
        }) === 0
    );
  }

  /** Run `increment` unless this (tenant, namespaced key) was already seen. */
  private recordOnce(
    tenantId: string,
    idempotencyKey: string | undefined,
    namespace: 'view' | 'search',
    increment: () => void
  ): RecordAnalyticsResult {
    if (idempotencyKey) {
      const guard = `${tenantId}|${namespace}:${idempotencyKey}`;
      if (this.dedup.has(guard)) {
        return { recorded: false, deduped: true };
      }
      this.dedup.set(guard, dedupExpiry(new Date()));
    }
    increment();
    return { recorded: true, deduped: false };
  }
}
