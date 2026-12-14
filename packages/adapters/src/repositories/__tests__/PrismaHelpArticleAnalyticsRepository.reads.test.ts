/**
 * PrismaHelpArticleAnalyticsRepository read-side unit tests (IFC-304 PR B).
 *
 * The three dashboard reads: views per article, feedback per article and the
 * most frequent searches that found nothing. A mocked Prisma client proves what
 * is asked of the database (tenant scope, window, grouping); real-DB behaviour
 * is covered by tests/integration/help-article-analytics.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PrismaClient } from '@intelliflow/db';
import { PrismaHelpArticleAnalyticsRepository } from '../PrismaHelpArticleAnalyticsRepository';

function makeMock() {
  const prisma = {
    $transaction: vi.fn(),
    helpArticleViewDaily: { groupBy: vi.fn() },
    articleFeedback: { groupBy: vi.fn() },
    helpArticleSearchNoResultDaily: { groupBy: vi.fn(), aggregate: vi.fn() },
    helpArticleAnalyticsDedup: { findMany: vi.fn().mockResolvedValue([]) },
  };
  prisma.$transaction.mockImplementation((fn: (tx: unknown) => Promise<unknown>) => fn(prisma));
  const repo = new PrismaHelpArticleAnalyticsRepository(prisma as unknown as PrismaClient);
  return { repo, prisma };
}

const SINCE = new Date('2026-12-07T00:00:00Z');

describe('PrismaHelpArticleAnalyticsRepository reads (IFC-304 PR B)', () => {
  let m: ReturnType<typeof makeMock>;

  beforeEach(() => {
    m = makeMock();
  });

  describe('getViewTotalsByArticle', () => {
    it('sums the daily rows per article for the tenant from the window start', async () => {
      m.prisma.helpArticleViewDaily.groupBy.mockResolvedValue([
        { articleId: 'a1', _sum: { viewCount: 4 } },
        { articleId: 'a2', _sum: { viewCount: 9 } },
      ]);

      const rows = await m.repo.getViewTotalsByArticle('t1', SINCE);

      expect(m.prisma.helpArticleViewDaily.groupBy).toHaveBeenCalledWith({
        by: ['articleId'],
        where: { tenantId: 't1', day: { gte: SINCE } },
        _sum: { viewCount: true },
      });
      expect(rows).toEqual([
        { articleId: 'a2', views: 9 },
        { articleId: 'a1', views: 4 },
      ]);
    });

    it('drops articles with no views and treats a null sum as zero', async () => {
      m.prisma.helpArticleViewDaily.groupBy.mockResolvedValue([
        { articleId: 'a1', _sum: { viewCount: null } },
        { articleId: 'a2', _sum: { viewCount: 0 } },
        { articleId: 'a3', _sum: { viewCount: 2 } },
      ]);
      expect(await m.repo.getViewTotalsByArticle('t1', SINCE)).toEqual([
        { articleId: 'a3', views: 2 },
      ]);
    });

    it('returns an empty list when nothing was recorded', async () => {
      m.prisma.helpArticleViewDaily.groupBy.mockResolvedValue([]);
      expect(await m.repo.getViewTotalsByArticle('t1', SINCE)).toEqual([]);
    });
  });

  describe('getFeedbackTotalsByArticle', () => {
    it('groups the tenant feedback since the window start by article and verdict', async () => {
      m.prisma.articleFeedback.groupBy.mockResolvedValue([
        { articleId: 'a1', helpful: true, _count: { _all: 3 } },
        { articleId: 'a1', helpful: false, _count: { _all: 1 } },
        { articleId: 'a2', helpful: false, _count: { _all: 2 } },
      ]);

      const rows = await m.repo.getFeedbackTotalsByArticle('t1', SINCE);

      expect(m.prisma.articleFeedback.groupBy).toHaveBeenCalledWith({
        by: ['articleId', 'helpful'],
        where: { tenantId: 't1', createdAt: { gte: SINCE } },
        _count: { _all: true },
      });
      expect(rows).toEqual([
        { articleId: 'a1', helpful: 3, total: 4 },
        { articleId: 'a2', helpful: 0, total: 2 },
      ]);
    });

    it('returns an empty list when there is no feedback', async () => {
      m.prisma.articleFeedback.groupBy.mockResolvedValue([]);
      expect(await m.repo.getFeedbackTotalsByArticle('t1', SINCE)).toEqual([]);
    });
  });

  describe('getNoResultSearchTerms', () => {
    it('asks for the most frequent terms of the tenant, capped by the limit', async () => {
      m.prisma.helpArticleSearchNoResultDaily.groupBy.mockResolvedValue([
        { normalizedTerm: 'refunds', _sum: { searchCount: 7 } },
        { normalizedTerm: 'sso', _sum: { searchCount: 3 } },
      ]);

      const rows = await m.repo.getNoResultSearchTerms('t1', SINCE, 10);

      expect(m.prisma.helpArticleSearchNoResultDaily.groupBy).toHaveBeenCalledWith({
        by: ['normalizedTerm'],
        where: { tenantId: 't1', day: { gte: SINCE } },
        _sum: { searchCount: true },
        orderBy: [{ _sum: { searchCount: 'desc' } }, { normalizedTerm: 'asc' }],
        take: 10,
      });
      expect(rows).toEqual([
        { term: 'refunds', searches: 7, readers: 0 },
        { term: 'sso', searches: 3, readers: 0 },
      ]);
    });

    it('drops terms whose sum is zero or null', async () => {
      m.prisma.helpArticleSearchNoResultDaily.groupBy.mockResolvedValue([
        { normalizedTerm: 'a', _sum: { searchCount: null } },
        { normalizedTerm: 'b', _sum: { searchCount: 1 } },
      ]);
      expect(await m.repo.getNoResultSearchTerms('t1', SINCE, 5)).toEqual([
        { term: 'b', searches: 1, readers: 0 },
      ]);
    });
  });

  describe('countNoResultSearches', () => {
    it('sums every no-result search of the tenant in the window', async () => {
      m.prisma.helpArticleSearchNoResultDaily.aggregate.mockResolvedValue({
        _sum: { searchCount: 12 },
      });

      expect(await m.repo.countNoResultSearches('t1', SINCE)).toBe(12);
      expect(m.prisma.helpArticleSearchNoResultDaily.aggregate).toHaveBeenCalledWith({
        where: { tenantId: 't1', day: { gte: SINCE } },
        _sum: { searchCount: true },
      });
    });

    it('is zero when nothing was recorded', async () => {
      m.prisma.helpArticleSearchNoResultDaily.aggregate.mockResolvedValue({
        _sum: { searchCount: null },
      });
      expect(await m.repo.countNoResultSearches('t1', SINCE)).toBe(0);
    });
  });
});
