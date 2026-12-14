/**
 * Prisma implementation of HelpArticleAnalyticsRepository (IFC-304 PR A).
 *
 * Privacy-preserving daily aggregates. No user id or session is stored; the only reader
 * trace is a keyed hash (not derivable from a member id without the server secret) inside a
 * reader guard row (see help-analytics-reader-key.ts),
 * which expires with the stored terms after 90 days.
 *
 * Atomic + idempotent write model: the counter increment and the idempotency
 * guard insert run in a single interactive transaction, with the guard insert
 * LAST. On a retry the guard insert raises a unique violation (P2002) which
 * rolls the whole transaction back, so the increment is never applied twice.
 * When no idempotency key is supplied, counting is at-least-once by design
 * (the privacy tradeoff of retaining no session identity for views).
 */

import { Prisma, type PrismaClient } from '@intelliflow/db';
import { readerGuardKey, readerGuardPrefix } from './help-analytics-reader-key';
import {
  analyticsRetentionCutoff,
  dedupExpiry,
  normalizeSearchTerm,
  SEARCH_TERM_RETENTION_DAYS,
  searchTermRetentionCutoff,
  toUtcDay,
} from '@intelliflow/domain';
import type {
  AnalyticsPurgeResult,
  ArticleFeedbackTotal,
  ArticleViewTotal,
  NoResultSearchTerm,
  NoResultTermsOptions,
  HelpArticleAnalyticsRepository,
  RecordAnalyticsResult,
  RecordArticleViewInput,
  RecordSearchNoResultInput,
} from '@intelliflow/application';

/** A reader guard lives as long as the stored terms: 90 days after the reader's last search. */
const GUARD_TTL_MS = SEARCH_TERM_RETENTION_DAYS * 24 * 3600 * 1000;

/** Minimal transaction-client shape used by the increment callbacks. */
type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

/**
 * Is this P2002 the idempotency guard firing, or a different unique violation?
 *
 * Only the dedup table's unique index carries `idempotencyKey`
 * (`help_article_analytics_dedup_tenantId_idempotencyKey_key`); the daily
 * aggregates are keyed on tenant/article/day and tenant/term/day. Treating ANY
 * P2002 as "already counted" is unsafe: the increment is a Prisma `upsert`,
 * which is not atomic against a concurrent insert, so two racing upserts on the
 * same aggregate key can raise P2002 from the create branch. That would report
 * a successful dedup while the increment was actually lost — silently
 * undercounting, with no error and no log, which is precisely the failure this
 * class exists to prevent.
 *
 * The shape of `err.meta` differs by driver, so gather every place the offending
 * constraint can surface. Under Prisma 7's pg driver adapter there is NO
 * `meta.target` at all — it reports:
 *
 *   meta.modelName = 'HelpArticleAnalyticsDedup'
 *   meta.driverAdapterError.cause.constraint.fields = ['"tenantId"', '"idempotencyKey"']
 *   ...cause.originalMessage = 'duplicate key value violates unique constraint
 *                               "help_article_analytics_dedup_tenantId_idempotencyKey_key"'
 *
 * while other drivers populate `meta.target` as a field array or a raw index
 * name. Matching only `meta.target` silently rethrew every genuine replay on the
 * real database.
 */
function isDedupGuardConflict(err: Prisma.PrismaClientKnownRequestError): boolean {
  const meta = (err.meta ?? {}) as Record<string, any>;

  // Most reliable signal when present: the failing write's own model.
  if (meta.modelName === 'HelpArticleAnalyticsDedup') return true;

  const cause = meta.driverAdapterError?.cause;
  const candidates: unknown[] = [
    ...(Array.isArray(meta.target) ? meta.target : [meta.target]),
    ...(Array.isArray(cause?.constraint?.fields) ? cause.constraint.fields : []),
    cause?.constraint?.name,
    cause?.constraint,
    cause?.originalMessage,
  ];

  return candidates.some((c) => typeof c === 'string' && /idempotency_?key/i.test(c));
}

export class PrismaHelpArticleAnalyticsRepository implements HelpArticleAnalyticsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async recordArticleView(input: RecordArticleViewInput): Promise<RecordAnalyticsResult> {
    const day = toUtcDay(input.occurredAt ?? new Date());
    return this.recordWithDedup(
      input.tenantId,
      input.idempotencyKey ? `view:${input.idempotencyKey}` : undefined,
      (tx) =>
        tx.helpArticleViewDaily.upsert({
          where: {
            tenantId_articleId_day: {
              tenantId: input.tenantId,
              articleId: input.articleId,
              day,
            },
          },
          create: {
            tenantId: input.tenantId,
            articleId: input.articleId,
            day,
            viewCount: 1,
          },
          update: { viewCount: { increment: 1 } },
        })
    );
  }

  async recordSearchNoResult(input: RecordSearchNoResultInput): Promise<RecordAnalyticsResult> {
    if (!input.normalizedTerm) {
      return { recorded: false, deduped: false };
    }
    const day = toUtcDay(input.occurredAt ?? new Date());
    return this.recordWithDedup(
      input.tenantId,
      input.idempotencyKey ? `search:${input.idempotencyKey}` : undefined,
      async (tx) => {
        await tx.helpArticleSearchNoResultDaily.upsert({
          where: {
            tenantId_normalizedTerm_day: {
              tenantId: input.tenantId,
              normalizedTerm: input.normalizedTerm,
              day,
            },
          },
          create: {
            tenantId: input.tenantId,
            normalizedTerm: input.normalizedTerm,
            day,
            searchCount: 1,
          },
          update: { searchCount: { increment: 1 } },
        });
        if (input.readerKey) {
          // One guard row per reader and term. It expires 90 days after the reader's LAST search,
          // so "searched inside this window" is `expiresAt >= since + 90 days` whatever date their
          // first search was; a later search moves the expiry forward, never back.
          const idempotencyKey = readerGuardKey(
            input.tenantId,
            input.normalizedTerm,
            input.readerKey,
            input.readerKeyId
          );
          const expiresAt = new Date((input.occurredAt ?? new Date()).getTime() + GUARD_TTL_MS);
          await tx.helpArticleAnalyticsDedup.createMany({
            data: [{ tenantId: input.tenantId, idempotencyKey, expiresAt }],
            skipDuplicates: true,
          });
          await tx.helpArticleAnalyticsDedup.updateMany({
            where: { tenantId: input.tenantId, idempotencyKey, expiresAt: { lt: expiresAt } },
            data: { expiresAt },
          });
        }
      }
    );
  }

  async getArticleViewTotal(tenantId: string, articleId: string): Promise<number> {
    const agg = await this.prisma.helpArticleViewDaily.aggregate({
      where: { tenantId, articleId },
      _sum: { viewCount: true },
    });
    return agg._sum.viewCount ?? 0;
  }

  async getSearchNoResultTotal(tenantId: string, normalizedTerm: string): Promise<number> {
    const agg = await this.prisma.helpArticleSearchNoResultDaily.aggregate({
      where: { tenantId, normalizedTerm },
      _sum: { searchCount: true },
    });
    return agg._sum.searchCount ?? 0;
  }

  async getViewTotalsByArticle(tenantId: string, since: Date): Promise<ArticleViewTotal[]> {
    const groups = await this.prisma.helpArticleViewDaily.groupBy({
      by: ['articleId'],
      where: { tenantId, day: { gte: since } },
      _sum: { viewCount: true },
    });
    return groups
      .map((g) => ({ articleId: g.articleId, views: g._sum.viewCount ?? 0 }))
      .filter((g) => g.views > 0)
      .sort((a, b) => b.views - a.views);
  }

  async getFeedbackTotalsByArticle(tenantId: string, since: Date): Promise<ArticleFeedbackTotal[]> {
    const groups = await this.prisma.articleFeedback.groupBy({
      by: ['articleId', 'helpful'],
      where: { tenantId, createdAt: { gte: since } },
      _count: { _all: true },
    });
    const byArticle = new Map<string, ArticleFeedbackTotal>();
    for (const g of groups) {
      const entry = byArticle.get(g.articleId) ?? { articleId: g.articleId, helpful: 0, total: 0 };
      entry.total += g._count._all;
      if (g.helpful) entry.helpful += g._count._all;
      byArticle.set(g.articleId, entry);
    }
    return [...byArticle.values()];
  }

  async getNoResultSearchTerms(
    tenantId: string,
    since: Date,
    limit: number,
    options: NoResultTermsOptions = {}
  ): Promise<NoResultSearchTerm[]> {
    const minReaders = options.minReaders ?? 0;
    // A guard expires 90 days after the reader's latest search, so "searched on or after `since`"
    // is "expires on or after since + 90 days". The guard key is
    // `reader:<24 hex of sha256(tenant \0 term)>:<key id>:<reader key>`; only guards under the
    // CURRENT key id count, so a key rotation restarts the counts instead of adding to them.
    // ONE statement: the terms, their distinct readers, the eligibility and the limit.
    const keyId = options.readerKeyId ? options.readerKeyId.slice(0, 16) : null;
    const guardSince = new Date(since.getTime() + GUARD_TTL_MS);
    const rows = await this.prisma.$queryRaw<
      Array<{ term: string; searches: bigint | number; readers: bigint | number }>
    >(Prisma.sql`
      WITH terms AS (
        SELECT "normalizedTerm" AS term, SUM("searchCount")::bigint AS searches
        FROM help_article_search_noresult_daily
        WHERE "tenantId" = ${tenantId} AND day >= ${since}
        GROUP BY "normalizedTerm"
        HAVING SUM("searchCount") > 0
      ),
      guards AS (
        SELECT split_part(g."idempotencyKey", ':', 2) AS term_hash,
               split_part(g."idempotencyKey", ':', 4) AS reader
        FROM help_article_analytics_dedup g
        WHERE g."tenantId" = ${tenantId}
          AND g."expiresAt" >= ${guardSince}
          AND g."idempotencyKey" LIKE 'reader:%'
          AND (${keyId}::text IS NULL OR split_part(g."idempotencyKey", ':', 3) = ${keyId}::text)
      ),
      counted AS (
        SELECT t.term, t.searches, COUNT(DISTINCT gd.reader) AS readers
        FROM terms t
        LEFT JOIN guards gd
          ON gd.term_hash = substr(encode(sha256(
               convert_to(${tenantId}, 'UTF8') || decode('00', 'hex') || convert_to(t.term, 'UTF8')
             ), 'hex'), 1, 24)
        GROUP BY t.term, t.searches
      )
      SELECT term, searches, readers
      FROM counted
      WHERE readers >= ${minReaders}
        AND position('@' in term) = 0
        AND position('[redacted]' in term) = 0
        AND term = btrim(regexp_replace(term, '[[:space:]]+', ' ', 'g'))
      ORDER BY searches DESC, term ASC
      LIMIT ${limit}`);
    return rows
      .map((r) => ({ term: r.term, searches: Number(r.searches), readers: Number(r.readers) }))
      .filter((r) => normalizeSearchTerm(r.term) === r.term);
  }

  async countNoResultSearches(tenantId: string, since: Date): Promise<number> {
    const agg = await this.prisma.helpArticleSearchNoResultDaily.aggregate({
      where: { tenantId, day: { gte: since } },
      _sum: { searchCount: true },
    });
    return agg._sum.searchCount ?? 0;
  }

  async purgeExpired(now: Date = new Date(), batchSize = 100): Promise<AnalyticsPurgeResult> {
    const cutoff = analyticsRetentionCutoff(now);
    const termCutoff = searchTermRetentionCutoff(now);

    const dedupPurged = await this.batchDelete(batchSize, async (take) => {
      const rows = await this.prisma.helpArticleAnalyticsDedup.findMany({
        where: { expiresAt: { lt: now } },
        select: { id: true },
        take,
      });
      if (rows.length === 0) return { deleted: 0, done: true };
      const { count } = await this.prisma.helpArticleAnalyticsDedup.deleteMany({
        // Only rows that are STILL expired: a reader guard refreshed since the read (a later search
        // moved its expiry forward) is kept.
        where: { id: { in: rows.map((r) => r.id) }, expiresAt: { lt: now } },
      });
      // A full selection means there may be more to scan, even when every row of it was kept (a
      // refreshed guard) or already gone: only a short selection ends the scan.
      return { deleted: count, done: rows.length < take };
    });

    const viewDailyPurged = await this.batchDelete(batchSize, async (take) => {
      const rows = await this.prisma.helpArticleViewDaily.findMany({
        where: { day: { lt: cutoff } },
        select: { id: true },
        take,
      });
      if (rows.length === 0) return { deleted: 0, done: true };
      const { count } = await this.prisma.helpArticleViewDaily.deleteMany({
        where: { id: { in: rows.map((r) => r.id) } },
      });
      // A full selection means there may be more to scan, even when every row of it was kept (a
      // refreshed guard) or already gone: only a short selection ends the scan.
      return { deleted: count, done: rows.length < take };
    });

    const searchNoResultPurged = await this.batchDelete(batchSize, async (take) => {
      const rows = await this.prisma.helpArticleSearchNoResultDaily.findMany({
        where: { day: { lt: termCutoff } },
        select: { id: true },
        take,
      });
      if (rows.length === 0) return { deleted: 0, done: true };
      const { count } = await this.prisma.helpArticleSearchNoResultDaily.deleteMany({
        where: { id: { in: rows.map((r) => r.id) } },
      });
      // A full selection means there may be more to scan, even when every row of it was kept (a
      // refreshed guard) or already gone: only a short selection ends the scan.
      return { deleted: count, done: rows.length < take };
    });

    const unsafeTermsPurged = await this.purgeUnsafeTerms(batchSize);

    return {
      viewDailyPurged,
      searchNoResultPurged: searchNoResultPurged + unsafeTermsPurged,
      dedupPurged,
      totalPurged: viewDailyPurged + searchNoResultPurged + unsafeTermsPurged + dedupPurged,
    };
  }

  /**
   * Delete stored terms the current rule would no longer store (a phone number kept by an older,
   * weaker rule, an address, a look-alike), whatever their age. Scans by id in batches.
   */
  private async purgeUnsafeTerms(batchSize: number): Promise<number> {
    let purged = 0;
    let after: string | undefined;
    for (;;) {
      const rows: Array<{ id: string; normalizedTerm: string }> =
        await this.prisma.helpArticleSearchNoResultDaily.findMany({
          where: after ? { id: { gt: after } } : {},
          select: { id: true, normalizedTerm: true },
          orderBy: { id: 'asc' },
          take: batchSize,
        });
      if (rows.length === 0) break;
      const unsafe = rows
        .filter((r) => typeof r.normalizedTerm === 'string')
        .filter((r) => normalizeSearchTerm(r.normalizedTerm) !== r.normalizedTerm)
        .map((r) => r.id);
      if (unsafe.length > 0) {
        const { count } = await this.prisma.helpArticleSearchNoResultDaily.deleteMany({
          where: { id: { in: unsafe } },
        });
        purged += count;
      }
      if (rows.length < batchSize) break;
      after = rows[rows.length - 1].id;
    }
    return purged;
  }

  /**
   * Run one increment in a transaction, appending the idempotency guard last so
   * a duplicate key rolls the whole transaction back (no double count).
   */
  private async recordWithDedup(
    tenantId: string,
    namespacedKey: string | undefined,
    increment: (tx: Tx) => Promise<unknown>
  ): Promise<RecordAnalyticsResult> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await increment(tx);
        if (namespacedKey) {
          await tx.helpArticleAnalyticsDedup.create({
            data: {
              tenantId,
              idempotencyKey: namespacedKey,
              expiresAt: dedupExpiry(new Date()),
            },
          });
        }
      });
      return { recorded: true, deduped: false };
    } catch (err) {
      if (
        namespacedKey &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002' &&
        isDedupGuardConflict(err)
      ) {
        return { recorded: false, deduped: true };
      }
      throw err;
    }
  }

  /**
   * Batch-delete driver. `step(take)` returns how many rows it deleted and whether the scan is
   * complete (a short selection). A full selection that deleted nothing does NOT end the scan:
   * its rows were kept or already gone, and the next selection moves on.
   */
  private async batchDelete(
    batchSize: number,
    step: (take: number) => Promise<{ deleted: number; done: boolean }>
  ): Promise<number> {
    let total = 0;
    for (;;) {
      const { deleted, done } = await step(batchSize);
      total += deleted;
      if (done) break;
    }
    return total;
  }
}
