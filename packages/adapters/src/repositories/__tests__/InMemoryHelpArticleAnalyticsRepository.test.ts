/**
 * InMemoryHelpArticleAnalyticsRepository tests (IFC-304 PR B).
 *
 * The in-memory repository must behave like the Prisma one for everything the
 * dashboard reads: tenant isolation, the window, the daily buckets, dedup.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { InMemoryHelpArticleAnalyticsRepository } from '../InMemoryHelpArticleAnalyticsRepository';

const SINCE = new Date('2026-12-07T00:00:00Z');
const IN_WINDOW = new Date('2026-12-10T09:00:00Z');
const BEFORE_WINDOW = new Date('2026-12-06T23:59:59Z');

describe('InMemoryHelpArticleAnalyticsRepository', () => {
  let repo: InMemoryHelpArticleAnalyticsRepository;

  beforeEach(() => {
    repo = new InMemoryHelpArticleAnalyticsRepository();
  });

  describe('writes', () => {
    it('counts views per tenant and article', async () => {
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: IN_WINDOW });
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: IN_WINDOW });
      await repo.recordArticleView({ tenantId: 't2', articleId: 'a1', occurredAt: IN_WINDOW });

      expect(await repo.getArticleViewTotal('t1', 'a1')).toBe(2);
      expect(await repo.getArticleViewTotal('t2', 'a1')).toBe(1);
      expect(await repo.getArticleViewTotal('t1', 'other')).toBe(0);
    });

    it('skips a replayed idempotency key without counting twice', async () => {
      const first = await repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        idempotencyKey: 'k',
        occurredAt: IN_WINDOW,
      });
      const replay = await repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        idempotencyKey: 'k',
        occurredAt: IN_WINDOW,
      });

      expect(first).toEqual({ recorded: true, deduped: false });
      expect(replay).toEqual({ recorded: false, deduped: true });
      expect(await repo.getArticleViewTotal('t1', 'a1')).toBe(1);
    });

    it('keeps view and search keys apart, and tenants apart', async () => {
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', idempotencyKey: 'k' });
      const search = await repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'refunds',
        idempotencyKey: 'k',
      });
      const otherTenant = await repo.recordArticleView({
        tenantId: 't2',
        articleId: 'a1',
        idempotencyKey: 'k',
      });

      expect(search.recorded).toBe(true);
      expect(otherTenant.recorded).toBe(true);
    });

    it('ignores an empty search term', async () => {
      expect(await repo.recordSearchNoResult({ tenantId: 't1', normalizedTerm: '' })).toEqual({
        recorded: false,
        deduped: false,
      });
    });

    it('counts no-result searches per term', async () => {
      await repo.recordSearchNoResult({ tenantId: 't1', normalizedTerm: 'sso' });
      await repo.recordSearchNoResult({ tenantId: 't1', normalizedTerm: 'sso' });
      expect(await repo.getSearchNoResultTotal('t1', 'sso')).toBe(2);
      expect(await repo.getSearchNoResultTotal('t2', 'sso')).toBe(0);
    });
  });

  describe('getViewTotalsByArticle', () => {
    it('sums the window per article, most viewed first, for one tenant', async () => {
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: IN_WINDOW });
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a2', occurredAt: IN_WINDOW });
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a2', occurredAt: SINCE });
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: BEFORE_WINDOW });
      await repo.recordArticleView({ tenantId: 't2', articleId: 'a9', occurredAt: IN_WINDOW });

      expect(await repo.getViewTotalsByArticle('t1', SINCE)).toEqual([
        { articleId: 'a2', views: 2 },
        { articleId: 'a1', views: 1 },
      ]);
    });

    it('is empty when nothing falls in the window', async () => {
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: BEFORE_WINDOW });
      expect(await repo.getViewTotalsByArticle('t1', SINCE)).toEqual([]);
    });
  });

  describe('getFeedbackTotalsByArticle', () => {
    it('tallies feedback of the tenant inside the window', async () => {
      repo.seedFeedback({ tenantId: 't1', articleId: 'a1', helpful: true, createdAt: IN_WINDOW });
      repo.seedFeedback({ tenantId: 't1', articleId: 'a1', helpful: true, createdAt: IN_WINDOW });
      repo.seedFeedback({ tenantId: 't1', articleId: 'a1', helpful: false, createdAt: IN_WINDOW });
      repo.seedFeedback({
        tenantId: 't1',
        articleId: 'a1',
        helpful: false,
        createdAt: BEFORE_WINDOW,
      });
      repo.seedFeedback({ tenantId: 't2', articleId: 'a1', helpful: false, createdAt: IN_WINDOW });

      expect(await repo.getFeedbackTotalsByArticle('t1', SINCE)).toEqual([
        { articleId: 'a1', helpful: 2, total: 3 },
      ]);
    });
  });

  describe('no-result search reads', () => {
    beforeEach(async () => {
      for (const [term, n] of [
        ['refunds', 3],
        ['sso', 3],
        ['api', 1],
      ] as const) {
        for (let i = 0; i < n; i++) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: term,
            occurredAt: IN_WINDOW,
          });
        }
      }
      await repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'old',
        occurredAt: BEFORE_WINDOW,
      });
      await repo.recordSearchNoResult({
        tenantId: 't2',
        normalizedTerm: 'other',
        occurredAt: IN_WINDOW,
      });
    });

    it('lists the most frequent terms, ties alphabetical, capped by the limit', async () => {
      expect(await repo.getNoResultSearchTerms('t1', SINCE, 2)).toEqual([
        { term: 'refunds', searches: 3 },
        { term: 'sso', searches: 3 },
      ]);
    });

    it('counts every no-result search in the window for the tenant', async () => {
      expect(await repo.countNoResultSearches('t1', SINCE)).toBe(7);
      expect(await repo.countNoResultSearches('t3', SINCE)).toBe(0);
    });
  });

  describe('purgeExpired', () => {
    it('removes aggregates outside retention and expired dedup keys', async () => {
      const now = new Date('2026-12-13T00:00:00Z');
      await repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        occurredAt: new Date('2024-01-01T00:00:00Z'),
      });
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: IN_WINDOW });

      const res = await repo.purgeExpired(now);

      expect(res.viewDailyPurged).toBe(1);
      expect(res.totalPurged).toBe(1);
      expect(await repo.getArticleViewTotal('t1', 'a1')).toBe(1);
    });

    it('purges search terms after the short term retention, but keeps view counts longer', async () => {
      const now = new Date('2026-12-13T00:00:00Z');
      const old = new Date('2026-08-01T00:00:00Z'); // 134 days ago: past 90, inside 400
      await repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'refund policy',
        occurredAt: old,
      });
      await repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'refund policy',
        occurredAt: IN_WINDOW,
      });
      await repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt: old });

      const res = await repo.purgeExpired(now);

      expect(res.searchNoResultPurged).toBe(1);
      expect(res.viewDailyPurged).toBe(0);
      expect(await repo.getSearchNoResultTotal('t1', 'refund policy')).toBe(1);
      expect(await repo.getArticleViewTotal('t1', 'a1')).toBe(1);
    });
  });
});
