/**
 * Help Article Router — getAnalytics tests (IFC-304 PR B).
 *
 * The read side of the analytics dashboard: restricted to ADMIN and MANAGER,
 * scoped to the caller's tenant, and built only from what the repository
 * measured (views, articleFeedback, no-result searches).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { helpArticleRouter } from '../help-article.router';
import { SEARCH_TERM_CANDIDATES } from '../help-article.analytics';
import { prismaMock, createTestContext, createAdminContext, TEST_UUIDS } from '../../../test/setup';

// Return the same prismaMock instead of a real Prisma extension.
vi.mock('../../../security/tenant-context', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createTenantScopedPrisma: vi.fn((prisma: unknown) => prisma),
  };
});

const NOW = new Date('2026-12-13T10:00:00Z');

function managerContext() {
  return createTestContext({
    user: {
      userId: TEST_UUIDS.user1,
      email: 'mgr@test.com',
      role: 'MANAGER',
      tenantId: TEST_UUIDS.tenant,
      emailVerified: true,
    },
    tenant: {
      tenantId: TEST_UUIDS.tenant,
      tenantType: 'user' as const,
      userId: TEST_UUIDS.user1,
      role: 'MANAGER',
      canAccessAllTenantData: true,
    },
  });
}

const m = prismaMock as any;

function arm({
  views = [] as Array<{ articleId: string; sum: number | null }>,
  feedback = [] as Array<{ articleId: string; helpful: boolean; n: number }>,
  terms = [] as Array<{ term: string; sum: number | null; readers?: number }>,
  searchTotal = 0 as number | null,
  articles = [] as Array<{ id: string; title: string; slug: string }>,
} = {}) {
  m.helpArticleViewDaily.groupBy.mockResolvedValue(
    views.map((v) => ({ articleId: v.articleId, _sum: { viewCount: v.sum } }))
  );
  m.articleFeedback.groupBy.mockResolvedValue(
    feedback.map((f) => ({ articleId: f.articleId, helpful: f.helpful, _count: { _all: f.n } }))
  );
  // The repository reads the candidate terms ONCE (most searched first, cut at `take`) in one
  // transaction, then their readers in chunks of prefixes.
  let page: typeof terms = [];
  let consumed = 0;
  m.$transaction.mockReset();
  m.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(m));
  m.helpArticleSearchNoResultDaily.groupBy.mockReset();
  m.helpArticleSearchNoResultDaily.groupBy.mockImplementation(async (args: { take: number }) => {
    const ordered = [...terms].sort(
      (a, b) => (b.sum ?? 0) - (a.sum ?? 0) || Number(a.term > b.term) - Number(a.term < b.term)
    );
    const batch = ordered.slice(0, args.take);
    page = batch.filter((t) => (t.sum ?? 0) > 0);
    consumed = 0;
    return batch.map((t) => ({ normalizedTerm: t.term, _sum: { searchCount: t.sum } }));
  });
  m.helpArticleAnalyticsDedup.findMany.mockReset();
  m.helpArticleAnalyticsDedup.findMany.mockImplementation(
    async (args: { where: { OR: Array<{ idempotencyKey: { startsWith: string } }> } }) =>
      args.where.OR.flatMap((o) => {
        const readers = page[consumed++].readers ?? 3;
        return Array.from({ length: readers }, (_, n) => ({
          idempotencyKey: `${o.idempotencyKey.startsWith}r${n}`,
        }));
      })
  );
  m.helpArticleSearchNoResultDaily.aggregate.mockResolvedValue({
    _sum: { searchCount: searchTotal },
  });
  m.helpArticle.findMany.mockResolvedValue(articles);
}

describe('helpArticleRouter.getAnalytics (IFC-304 PR B)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('access', () => {
    it('rejects a plain USER with FORBIDDEN and reads nothing', async () => {
      const caller = helpArticleRouter.createCaller(createTestContext());
      await expect(caller.getAnalytics({ days: 30 })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(m.helpArticleViewDaily.groupBy).not.toHaveBeenCalled();
      expect(m.articleFeedback.groupBy).not.toHaveBeenCalled();
    });

    it('allows ADMIN', async () => {
      arm();
      const caller = helpArticleRouter.createCaller(createAdminContext());
      await expect(caller.getAnalytics({ days: 30 })).resolves.toBeDefined();
    });

    it('allows MANAGER', async () => {
      arm();
      const caller = helpArticleRouter.createCaller(managerContext());
      await expect(caller.getAnalytics({ days: 30 })).resolves.toBeDefined();
    });

    it('only accepts the offered windows', async () => {
      const caller = helpArticleRouter.createCaller(createAdminContext());
      await expect(caller.getAnalytics({ days: 5 as unknown as 7 })).rejects.toBeDefined();
      await expect(caller.getAnalytics({ days: 365 as unknown as 7 })).rejects.toBeDefined();
    });

    it('defaults to 30 days when no input is given', async () => {
      arm();
      const caller = helpArticleRouter.createCaller(createAdminContext());
      const res = await caller.getAnalytics();
      expect(res.periodDays).toBe(30);
    });
  });

  describe('tenant scope and window', () => {
    it('asks every read for the caller tenant only, from the window start', async () => {
      arm();
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 7 });

      expect(res.since).toBe('2026-12-07');
      const since = new Date('2026-12-07T00:00:00Z');
      expect(m.helpArticleViewDaily.groupBy.mock.calls[0][0].where).toEqual({
        tenantId: TEST_UUIDS.tenant,
        day: { gte: since },
      });
      expect(m.articleFeedback.groupBy.mock.calls[0][0].where).toEqual({
        tenantId: TEST_UUIDS.tenant,
        createdAt: { gte: since },
      });
      expect(m.helpArticleSearchNoResultDaily.groupBy.mock.calls[0][0].where).toEqual({
        tenantId: TEST_UUIDS.tenant,
        day: { gte: since },
      });
    });

    it('resolves titles from the tenant own articles and built-ins, never another tenant', async () => {
      arm({
        views: [{ articleId: 'a1', sum: 3 }],
        articles: [{ id: 'a1', title: 'Getting started', slug: 'getting-started' }],
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      await caller.getAnalytics({ days: 30 });

      const where = m.helpArticle.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual([{ tenantId: TEST_UUIDS.tenant }, { isSystem: true }]);
      expect(where.id).toEqual({ in: ['a1'] });
    });

    it('does not look up titles when there is nothing to show', async () => {
      arm();
      const caller = helpArticleRouter.createCaller(createAdminContext());
      await caller.getAnalytics({ days: 30 });
      expect(m.helpArticle.findMany).not.toHaveBeenCalled();
    });
  });

  describe('result', () => {
    it('reports the totals, rankings and search terms from the measured data', async () => {
      arm({
        views: [
          { articleId: 'a1', sum: 40 },
          { articleId: 'a2', sum: 10 },
        ],
        feedback: [
          { articleId: 'a1', helpful: true, n: 9 },
          { articleId: 'a1', helpful: false, n: 1 },
          { articleId: 'a2', helpful: true, n: 1 },
          { articleId: 'a2', helpful: false, n: 3 },
        ],
        terms: [
          { term: 'refunds', sum: 5 },
          { term: 'sso', sum: 3 },
        ],
        searchTotal: 9,
        articles: [
          { id: 'a1', title: 'Getting started', slug: 'getting-started' },
          { id: 'a2', title: 'Billing', slug: 'billing' },
        ],
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.totals).toEqual({
        views: 50,
        feedback: 14,
        helpful: 10,
        helpfulPct: 71,
        searchesWithNoResult: 9,
      });
      expect(res.topViewed).toEqual([
        { id: 'a1', title: 'Getting started', slug: 'getting-started', views: 40 },
        { id: 'a2', title: 'Billing', slug: 'billing', views: 10 },
      ]);
      expect(res.mostHelpful).toEqual([
        {
          id: 'a1',
          title: 'Getting started',
          slug: 'getting-started',
          helpful: 9,
          notHelpful: 1,
          total: 10,
          helpfulPct: 90,
        },
        // Most helpful has no majority gate: a2 was found helpful by someone, so it is ranked
        // (last) here as well as under least helpful.
        {
          id: 'a2',
          title: 'Billing',
          slug: 'billing',
          helpful: 1,
          notHelpful: 3,
          total: 4,
          helpfulPct: 25,
        },
      ]);
      expect(res.leastHelpful).toEqual([
        {
          id: 'a2',
          title: 'Billing',
          slug: 'billing',
          helpful: 1,
          notHelpful: 3,
          total: 4,
          helpfulPct: 25,
        },
      ]);
      expect(res.noResultSearches).toEqual([
        { term: 'refunds', searches: 5 },
        { term: 'sso', searches: 3 },
      ]);
    });

    it('does not show a term fewer than 3 different readers searched, however often it was searched', async () => {
      arm({
        terms: [
          { term: 'refunds', sum: 5, readers: 4 },
          { term: 'john smith', sum: 40, readers: 1 },
          { term: 'maria lopes', sum: 2, readers: 2 },
        ],
        searchTotal: 47,
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.noResultSearches).toEqual([{ term: 'refunds', searches: 5 }]);
      expect(JSON.stringify(res)).not.toContain('john smith');
      expect(JSON.stringify(res)).not.toContain('maria');
      // The count of searches stays whole: it carries no text.
      expect(res.totals.searchesWithNoResult).toBe(47);
    });

    it('never shows a bucket stored before the fix that still holds a phone number or a look-alike', async () => {
      arm({
        terms: [
          { term: 'john smith 020/7946/0018', sum: 9, readers: 5 },
          {
            term: 'call \u0660\u0662\u0660 \u0667\u0669\u0664\u0666 \u0660\u0669\u0665\u0668',
            sum: 9,
            readers: 5,
          },
          { term: 'maria lopes [redacted]', sum: 9, readers: 5 },
          { term: 'refunds', sum: 4, readers: 3 },
        ],
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.noResultSearches).toEqual([{ term: 'refunds', searches: 4 }]);
    });

    it('never shows a term of a bucket that has no reader record, such as one stored before the fix', async () => {
      arm({ terms: [{ term: 'old bucket', sum: 30, readers: 0 }] });
      const caller = helpArticleRouter.createCaller(createAdminContext());
      expect((await caller.getAnalytics({ days: 30 })).noResultSearches).toEqual([]);
    });

    it('returns nulls and empty lists, never invented zeros, when nothing was recorded', async () => {
      arm({ searchTotal: null });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 90 });

      expect(res.totals).toEqual({
        views: 0,
        feedback: 0,
        helpful: 0,
        helpfulPct: null,
        searchesWithNoResult: 0,
      });
      expect(res.topViewed).toEqual([]);
      expect(res.mostHelpful).toEqual([]);
      expect(res.leastHelpful).toEqual([]);
      expect(res.noResultSearches).toEqual([]);
    });

    it('lists at most 5 most-viewed articles', async () => {
      const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7'];
      arm({
        views: ids.map((id, i) => ({ articleId: id, sum: 100 - i })),
        articles: ids.map((id) => ({ id, title: id, slug: id })),
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.topViewed.map((r) => r.id)).toEqual(['a1', 'a2', 'a3', 'a4', 'a5']);
      expect(res.totals.views).toBe(ids.reduce((s, _id, i) => s + 100 - i, 0));
    });

    it('leaves out rows whose article is no longer visible, but still counts the views', async () => {
      arm({
        views: [
          { articleId: 'gone', sum: 8 },
          { articleId: 'a1', sum: 2 },
        ],
        articles: [{ id: 'a1', title: 'Getting started', slug: 'getting-started' }],
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.topViewed.map((r) => r.id)).toEqual(['a1']);
      expect(res.totals.views).toBe(10);
    });

    it('still shows 10 terms when the 50 most searched are all ones that may not be shown', async () => {
      // 60 busy terms typed by one reader each (a name, say), then 12 real topics further down.
      const unshown = Array.from({ length: 60 }, (_, i) => ({
        term: `person ${i}`,
        sum: 500 - i,
        readers: 1,
      }));
      const topics = Array.from({ length: 12 }, (_, i) => ({
        term: `topic ${String.fromCharCode(97 + i)}`,
        sum: 100 - i,
        readers: 4,
      }));
      arm({ terms: [...unshown, ...topics] });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.noResultSearches.map((t) => t.term)).toEqual(
        topics.slice(0, 10).map((t) => t.term)
      );
      // ONE bounded read, no cursor and no skip.
      const calls = m.helpArticleSearchNoResultDaily.groupBy.mock.calls.map((c: any[]) => c[0]);
      expect(calls).toHaveLength(1);
      expect(calls[0].take).toBe(SEARCH_TERM_CANDIDATES);
      expect(calls[0].skip).toBeUndefined();
      expect(calls[0].having).toBeUndefined();
    });

    it('a search that lands during the read cannot drop a term that qualifies', async () => {
      const unshown = Array.from({ length: 80 }, (_, i) => ({
        term: `person ${String(i).padStart(2, '0')}`,
        sum: 500 - i,
        readers: 1,
      }));
      const topics = [
        { term: 'topic a', sum: 100, readers: 4 },
        { term: 'topic b', sum: 90, readers: 4 },
      ];
      arm({ terms: [...unshown, ...topics] });
      const original = m.helpArticleSearchNoResultDaily.groupBy.getMockImplementation();
      m.helpArticleSearchNoResultDaily.groupBy.mockImplementation(async (args: any) => {
        const out = await original(args);
        // A concurrent search right after the snapshot: 'topic b' now outranks everything.
        topics[1].sum = 9999;
        return out;
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(res.noResultSearches.map((t) => t.term)).toEqual(['topic a', 'topic b']);
      expect(m.helpArticleSearchNoResultDaily.groupBy).toHaveBeenCalledTimes(1);
    });

    it('applies the hard ceiling: terms beyond SEARCH_TERM_CANDIDATES are not considered', async () => {
      const busy = Array.from({ length: SEARCH_TERM_CANDIDATES }, (_, i) => ({
        term: `person ${String(i).padStart(4, '0')}`,
        sum: 100000 - i,
        readers: 1,
      }));
      arm({ terms: [...busy, { term: 'topic late', sum: 1, readers: 5 }] });
      const caller = helpArticleRouter.createCaller(createAdminContext());

      const res = await caller.getAnalytics({ days: 30 });

      expect(m.helpArticleSearchNoResultDaily.groupBy.mock.calls[0][0].take).toBe(2000);
      // 'topic late' ranks 2001st: past the ceiling, so it is not read and not shown.
      expect(res.noResultSearches).toEqual([]);
      // The readers of 2000 terms are read in several small statements, not one.
      expect(m.helpArticleAnalyticsDedup.findMany.mock.calls.length).toBeGreaterThan(1);
    });

    it('shows what it found when there are fewer candidates than the ceiling', async () => {
      arm({
        terms: [
          { term: 'topic a', sum: 9, readers: 3 },
          { term: 'person', sum: 8, readers: 1 },
        ],
      });
      const caller = helpArticleRouter.createCaller(createAdminContext());
      const res = await caller.getAnalytics({ days: 30 });
      expect(res.noResultSearches).toEqual([{ term: 'topic a', searches: 9 }]);
      expect(m.helpArticleSearchNoResultDaily.groupBy).toHaveBeenCalledTimes(1);
    });

    it('shows at most 10 search terms, reading extra candidates so unshown ones do not crowd them out', async () => {
      const terms = Array.from({ length: 14 }, (_, i) => ({
        term: `topic ${String.fromCharCode(97 + i)}`,
        sum: 100 - i,
      }));
      arm({ terms });
      const caller = helpArticleRouter.createCaller(createAdminContext());
      const res = await caller.getAnalytics({ days: 30 });
      expect(res.noResultSearches).toHaveLength(10);
    });
  });
});
