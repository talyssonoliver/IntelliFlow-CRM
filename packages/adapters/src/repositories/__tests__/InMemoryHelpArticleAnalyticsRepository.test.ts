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
        { term: 'refunds', searches: 3, readers: 0 },
        { term: 'sso', searches: 3, readers: 0 },
      ]);
    });

    it('applies the limit as a hard ceiling on the terms read', async () => {
      expect((await repo.getNoResultSearchTerms('t1', SINCE, 1)).map((t) => t.term)).toEqual([
        'refunds',
      ]);
      expect(await repo.getNoResultSearchTerms('t1', SINCE, 0)).toEqual([]);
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

    describe('distinct readers of a no-result term', () => {
      const SINCE = new Date('2026-12-01T00:00:00Z');
      const at = IN_WINDOW;

      it('counts a reader once however often they repeat the term', async () => {
        for (let i = 0; i < 5; i += 1) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'john smith',
            occurredAt: at,
            readerKey: 'reader-a',
          });
        }
        expect(await repo.getNoResultSearchTerms('t1', SINCE, 10)).toEqual([
          { term: 'john smith', searches: 5, readers: 1 },
        ]);
      });

      it('counts different readers separately, and keeps tenants apart', async () => {
        for (const readerKey of ['a', 'b', 'c']) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'refunds',
            occurredAt: at,
            readerKey,
          });
        }
        await repo.recordSearchNoResult({
          tenantId: 't2',
          normalizedTerm: 'refunds',
          occurredAt: at,
          readerKey: 'z',
        });
        expect((await repo.getNoResultSearchTerms('t1', SINCE, 10))[0]).toMatchObject({
          readers: 3,
        });
        expect((await repo.getNoResultSearchTerms('t2', SINCE, 10))[0]).toMatchObject({
          readers: 1,
        });
      });

      it('counts a reader for the window they searched in, not by their first search ever', async () => {
        // r1 first searched long before the window and again inside it; r2 only before it.
        for (const [readerKey, occurredAt] of [
          ['r1', new Date('2026-09-01T10:00:00Z')],
          ['r1', IN_WINDOW],
          ['r2', new Date('2026-09-01T10:00:00Z')],
        ] as const) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'rolling topic',
            occurredAt,
            readerKey,
          });
        }
        expect(await repo.getNoResultSearchTerms('t1', SINCE, 10)).toEqual([
          { term: 'rolling topic', searches: 1, readers: 1 },
        ]);
      });

      it('counts only readers recorded under the current key id, so a rotation restarts the counts', async () => {
        for (const readerKey of ['a', 'b', 'c']) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'rotating',
            occurredAt: at,
            readerKey,
            readerKeyId: 'oldkey01',
          });
        }
        // The key is rotated: the same people search again and are counted under the new id only.
        await repo.recordSearchNoResult({
          tenantId: 't1',
          normalizedTerm: 'rotating',
          occurredAt: at,
          readerKey: 'a-new',
          readerKeyId: 'newkey01',
        });
        const readersUnder = async (readerKeyId: string) =>
          (await repo.getNoResultSearchTerms('t1', SINCE, 10, { readerKeyId })).find(
            (t) => t.term === 'rotating'
          )!.readers;
        expect(await readersUnder('newkey01')).toBe(1);
        expect(await readersUnder('oldkey01')).toBe(3);
        expect(await readersUnder('unknown1')).toBe(0);
      });

      it('counts the readers of a term that contains the old delimiter characters', async () => {
        for (const readerKey of ['a', 'b', 'c']) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'sso|saml',
            occurredAt: at,
            readerKey,
            readerKeyId: 'key00001',
          });
        }
        expect(
          (await repo.getNoResultSearchTerms('t1', SINCE, 10, { readerKeyId: 'key00001' })).find(
            (t) => t.term === 'sso|saml'
          )
        ).toMatchObject({ searches: 3, readers: 3 });
      });

      it('keeps the readers of an in-window term when the retention job runs, and expires them by their last search', async () => {
        const now = new Date('2026-12-13T00:00:00Z');
        for (const readerKey of ['a', 'b', 'c']) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'refunds',
            occurredAt: at,
            readerKey,
            readerKeyId: 'key00001',
          });
        }
        // One reader searched long ago only: expires; the others stay.
        await repo.recordSearchNoResult({
          tenantId: 't1',
          normalizedTerm: 'refunds',
          occurredAt: new Date('2026-01-01T00:00:00Z'),
          readerKey: 'ancient',
          readerKeyId: 'key00001',
        });
        const before = await repo.getNoResultSearchTerms(
          't1',
          new Date('2025-12-01T00:00:00Z'),
          10,
          {
            readerKeyId: 'key00001',
          }
        );
        expect(before[0].readers).toBe(4);

        const res = await repo.purgeExpired(now, 100);
        expect(res.searchNoResultPurged).toBeGreaterThan(0); // the ancient bucket only

        const after = await repo.getNoResultSearchTerms('t1', SINCE, 10, {
          readerKeyId: 'key00001',
        });
        expect(after.find((t) => t.term === 'refunds')).toMatchObject({ readers: 3 });
      });

      it('applies minReaders before the limit, so busy one-reader terms cannot hide a qualifying one', async () => {
        for (let i = 0; i < 30; i += 1) {
          for (let n = 0; n < 4; n += 1) {
            await repo.recordSearchNoResult({
              tenantId: 't1',
              normalizedTerm: `busy ${i}`,
              occurredAt: at,
              readerKey: 'one',
              readerKeyId: 'key00001',
            });
          }
        }
        for (const readerKey of ['a', 'b', 'c']) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: 'real topic',
            occurredAt: at,
            readerKey,
            readerKeyId: 'key00001',
          });
        }
        const out = await repo.getNoResultSearchTerms('t1', SINCE, 10, {
          readerKeyId: 'key00001',
          minReaders: 3,
        });
        expect(out.map((t) => t.term)).toEqual(['real topic']);
      });

      it('gives a bucket recorded without a reader key (stored before the fix) zero readers', async () => {
        await repo.recordSearchNoResult({ tenantId: 't1', normalizedTerm: 'old', occurredAt: at });
        expect((await repo.getNoResultSearchTerms('t1', SINCE, 10))[0]).toMatchObject({
          readers: 0,
        });
      });
    });

    describe('purge of stored text that is no longer safe', () => {
      it('deletes buckets whose term the current rule would not store, whatever their age', async () => {
        const now = new Date('2026-12-13T00:00:00Z');
        for (const term of [
          'john smith 020/7946/0018',
          'maria lopes [redacted] x@y.example.invalid',
          'refund policy',
        ]) {
          await repo.recordSearchNoResult({
            tenantId: 't1',
            normalizedTerm: term,
            occurredAt: IN_WINDOW,
          });
        }
        const res = await repo.purgeExpired(now);
        expect(res.searchNoResultPurged).toBe(2);
        expect(await repo.getSearchNoResultTotal('t1', 'refund policy')).toBe(1);
      });
    });
  });
});
