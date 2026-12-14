/**
 * PrismaHelpArticleAnalyticsRepository unit tests (IFC-304 PR A).
 *
 * Uses a mocked Prisma client to verify the atomic + idempotent write logic,
 * read aggregation, and batched purge — without a real database. Real-DB
 * behaviour (transaction rollback, cross-tenant isolation) is covered by the
 * sibling *.integration.test.ts.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma, type PrismaClient } from '@intelliflow/db';
import { PrismaHelpArticleAnalyticsRepository } from '../PrismaHelpArticleAnalyticsRepository';
import { readerGuardPrefix } from '../help-analytics-reader-key';

/** The dedup guard's own unique index — what the pg driver reports on retry. */
const DEDUP_INDEX = 'help_article_analytics_dedup_tenantId_idempotencyKey_key';
/** The view aggregate's unique key — a DIFFERENT constraint, not a dedup hit. */
const VIEW_DAILY_INDEX = 'help_article_view_daily_tenantId_articleId_day_key';

function p2002(meta: Record<string, unknown>): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta,
  });
}

/**
 * The EXACT meta Prisma 7's pg driver adapter produces — captured from a real
 * duplicate insert against the test database, not invented. Note there is no
 * `meta.target`: an earlier fix matched only that field, passed these unit
 * tests because the mock asserted the same wrong assumption, and then rethrew
 * every genuine replay on the real DB. Keep this fixture faithful to the driver.
 */
function driverP2002(indexName: string, fields: string[], modelName?: string) {
  return p2002({
    ...(modelName ? { modelName } : {}),
    driverAdapterError: {
      name: 'DriverAdapterError',
      cause: {
        originalCode: '23505',
        originalMessage: `duplicate key value violates unique constraint "${indexName}"`,
        kind: 'UniqueConstraintViolation',
        constraint: { fields: fields.map((f) => `"${f}"`) },
      },
    },
  });
}

function makeMock() {
  const viewUpsert = vi.fn().mockResolvedValue({});
  const searchUpsert = vi.fn().mockResolvedValue({});
  const dedupCreate = vi.fn().mockResolvedValue({});
  const dedupCreateMany = vi.fn().mockResolvedValue({ count: 1 });
  const dedupUpdateMany = vi.fn().mockResolvedValue({ count: 0 });

  const tx = {
    helpArticleViewDaily: { upsert: viewUpsert },
    helpArticleSearchNoResultDaily: { upsert: searchUpsert },
    helpArticleAnalyticsDedup: {
      create: dedupCreate,
      createMany: dedupCreateMany,
      updateMany: dedupUpdateMany,
    },
  };

  // The write transactions see only the write methods; the read transaction (the no-result terms)
  // sees the model reads too, so each model is the writes merged over the client's own reads.
  const $transaction = vi.fn((fn: (t: unknown) => Promise<unknown>) =>
    fn({
      helpArticleViewDaily: { ...prisma.helpArticleViewDaily, ...tx.helpArticleViewDaily },
      helpArticleSearchNoResultDaily: {
        ...prisma.helpArticleSearchNoResultDaily,
        ...tx.helpArticleSearchNoResultDaily,
      },
      helpArticleAnalyticsDedup: {
        ...prisma.helpArticleAnalyticsDedup,
        ...tx.helpArticleAnalyticsDedup,
      },
    })
  );

  const prisma = {
    $transaction,
    helpArticleViewDaily: { aggregate: vi.fn(), findMany: vi.fn(), deleteMany: vi.fn() },
    helpArticleSearchNoResultDaily: {
      aggregate: vi.fn(),
      findMany: vi.fn(),
      deleteMany: vi.fn(),
      groupBy: vi.fn(),
    },
    helpArticleAnalyticsDedup: { findMany: vi.fn(), deleteMany: vi.fn(), count: vi.fn() },
  };

  const repo = new PrismaHelpArticleAnalyticsRepository(prisma as unknown as PrismaClient);
  return { repo, prisma, viewUpsert, searchUpsert, dedupCreate, dedupCreateMany, dedupUpdateMany };
}

describe('PrismaHelpArticleAnalyticsRepository', () => {
  const occurredAt = new Date('2026-07-26T14:00:00Z');
  let m: ReturnType<typeof makeMock>;

  beforeEach(() => {
    m = makeMock();
  });

  describe('recordArticleView', () => {
    it('increments the day bucket atomically (no dedup key)', async () => {
      const res = await m.repo.recordArticleView({ tenantId: 't1', articleId: 'a1', occurredAt });
      expect(res).toEqual({ recorded: true, deduped: false });
      expect(m.viewUpsert).toHaveBeenCalledTimes(1);
      const arg = m.viewUpsert.mock.calls[0][0];
      expect(arg.where.tenantId_articleId_day).toEqual({
        tenantId: 't1',
        articleId: 'a1',
        day: new Date('2026-07-26T00:00:00Z'),
      });
      expect(arg.create).toMatchObject({ viewCount: 1 });
      expect(arg.update).toEqual({ viewCount: { increment: 1 } });
      expect(m.dedupCreate).not.toHaveBeenCalled();
    });

    it('writes a namespaced dedup guard when an idempotencyKey is supplied', async () => {
      await m.repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        idempotencyKey: 'abc',
        occurredAt,
      });
      expect(m.dedupCreate).toHaveBeenCalledTimes(1);
      expect(m.dedupCreate.mock.calls[0][0].data.idempotencyKey).toBe('view:abc');
    });

    it('returns deduped on the pg driver adapter shape (no meta.target)', async () => {
      m.dedupCreate.mockRejectedValueOnce(
        driverP2002(DEDUP_INDEX, ['tenantId', 'idempotencyKey'], 'HelpArticleAnalyticsDedup')
      );
      const res = await m.repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        idempotencyKey: 'abc',
        occurredAt,
      });
      expect(res).toEqual({ recorded: false, deduped: true });
    });

    it('returns deduped from the constraint fields alone, without modelName', async () => {
      m.dedupCreate.mockRejectedValueOnce(driverP2002(DEDUP_INDEX, ['tenantId', 'idempotencyKey']));
      const res = await m.repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        idempotencyKey: 'abc',
        occurredAt,
      });
      expect(res).toEqual({ recorded: false, deduped: true });
    });

    it('accepts the legacy field-array form of meta.target', async () => {
      m.dedupCreate.mockRejectedValueOnce(p2002({ target: ['tenantId', 'idempotencyKey'] }));
      const res = await m.repo.recordArticleView({
        tenantId: 't1',
        articleId: 'a1',
        idempotencyKey: 'abc',
        occurredAt,
      });
      expect(res).toEqual({ recorded: false, deduped: true });
    });

    // A P2002 from the AGGREGATE key is a lost increment, not a replay: Prisma's
    // `upsert` is not atomic against a concurrent insert, so two racing writers
    // on the same tenant/article/day can hit this. Swallowing it as "deduped"
    // would silently undercount with no error and no log.
    it('rethrows a P2002 raised by the aggregate key, not the dedup guard', async () => {
      m.viewUpsert.mockRejectedValueOnce(
        driverP2002(VIEW_DAILY_INDEX, ['tenantId', 'articleId', 'day'], 'HelpArticleViewDaily')
      );
      await expect(
        m.repo.recordArticleView({
          tenantId: 't1',
          articleId: 'a1',
          idempotencyKey: 'abc',
          occurredAt,
        })
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('rethrows a P2002 carrying no identifiable constraint', async () => {
      m.dedupCreate.mockRejectedValueOnce(p2002({}));
      await expect(
        m.repo.recordArticleView({
          tenantId: 't1',
          articleId: 'a1',
          idempotencyKey: 'abc',
          occurredAt,
        })
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('rethrows non-P2002 errors', async () => {
      m.dedupCreate.mockRejectedValueOnce(new Error('boom'));
      await expect(
        m.repo.recordArticleView({
          tenantId: 't1',
          articleId: 'a1',
          idempotencyKey: 'x',
          occurredAt,
        })
      ).rejects.toThrow('boom');
    });
  });

  describe('recordSearchNoResult', () => {
    it('short-circuits on an empty normalized term without touching the DB', async () => {
      const res = await m.repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: '',
        occurredAt,
      });
      expect(res).toEqual({ recorded: false, deduped: false });
      expect(m.searchUpsert).not.toHaveBeenCalled();
    });

    it('increments the term/day bucket atomically', async () => {
      const res = await m.repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'reset password',
        occurredAt,
      });
      expect(res).toEqual({ recorded: true, deduped: false });
      const arg = m.searchUpsert.mock.calls[0][0];
      expect(arg.where.tenantId_normalizedTerm_day.normalizedTerm).toBe('reset password');
      expect(arg.update).toEqual({ searchCount: { increment: 1 } });
    });

    it('namespaces the dedup key with the search prefix', async () => {
      await m.repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'reset password',
        idempotencyKey: 'k9',
        occurredAt,
      });
      expect(m.dedupCreate.mock.calls[0][0].data.idempotencyKey).toBe('search:k9');
    });
  });

  describe('read helpers', () => {
    it('sums view counts, defaulting to 0', async () => {
      (m.prisma.helpArticleViewDaily.aggregate as ReturnType<typeof vi.fn>).mockResolvedValue({
        _sum: { viewCount: 7 },
      });
      expect(await m.repo.getArticleViewTotal('t1', 'a1')).toBe(7);

      (m.prisma.helpArticleViewDaily.aggregate as ReturnType<typeof vi.fn>).mockResolvedValue({
        _sum: { viewCount: null },
      });
      expect(await m.repo.getArticleViewTotal('t1', 'a2')).toBe(0);
    });

    it('sums no-result search counts, defaulting to 0 when null', async () => {
      (
        m.prisma.helpArticleSearchNoResultDaily.aggregate as ReturnType<typeof vi.fn>
      ).mockResolvedValue({ _sum: { searchCount: 3 } });
      expect(await m.repo.getSearchNoResultTotal('t1', 'reset')).toBe(3);

      (
        m.prisma.helpArticleSearchNoResultDaily.aggregate as ReturnType<typeof vi.fn>
      ).mockResolvedValue({ _sum: { searchCount: null } });
      expect(await m.repo.getSearchNoResultTotal('t1', 'other')).toBe(0);
    });
  });

  describe('distinct readers of a no-result term', () => {
    it('writes a one-way reader guard in the same transaction, kept as long as the term is', async () => {
      await m.repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'refunds',
        occurredAt,
        readerKey: 'abc123',
        readerKeyId: 'kid00001',
      });
      const arg = m.dedupCreateMany.mock.calls[0][0];
      expect(arg.skipDuplicates).toBe(true);
      expect(arg.data).toHaveLength(1);
      expect(arg.data[0].tenantId).toBe('t1');
      expect(arg.data[0].idempotencyKey).toMatch(/^reader:[0-9a-f]{24}:kid00001:abc123$/);
      expect(arg.data[0].idempotencyKey).not.toContain('refunds');
      // Expires with the stored term: 90 days after the search, not the 48 h of an idempotency guard.
      expect(arg.data[0].expiresAt).toEqual(new Date(occurredAt.getTime() + 90 * 24 * 3600 * 1000));
    });

    it('moves the guard forward when the reader searches the term again later (never back)', async () => {
      await m.repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'refunds',
        occurredAt,
        readerKey: 'abc123',
      });
      const created = m.dedupCreateMany.mock.calls[0][0].data[0];
      expect(m.dedupUpdateMany).toHaveBeenCalledWith({
        where: {
          tenantId: 't1',
          idempotencyKey: created.idempotencyKey,
          expiresAt: { lt: created.expiresAt },
        },
        data: { expiresAt: created.expiresAt },
      });
    });

    it('writes no reader guard when no reader key is given', async () => {
      await m.repo.recordSearchNoResult({ tenantId: 't1', normalizedTerm: 'refunds', occurredAt });
      expect(m.dedupCreateMany).not.toHaveBeenCalled();
    });

    it('counts, per candidate term, the readers whose LAST search is inside the window, in one query', async () => {
      m.prisma.helpArticleSearchNoResultDaily.groupBy.mockResolvedValue([
        { normalizedTerm: 'refunds', _sum: { searchCount: 9 } },
        { normalizedTerm: 'old', _sum: { searchCount: 4 } },
      ]);
      const refunds = readerGuardPrefix('t1', 'refunds', 'kid00001');
      m.prisma.helpArticleAnalyticsDedup.findMany.mockResolvedValue([
        { idempotencyKey: `${refunds}k1` },
        { idempotencyKey: `${refunds}k2` },
        { idempotencyKey: `${refunds}k3` },
      ]);
      const since = new Date('2026-12-01T00:00:00Z');

      const out = await m.repo.getNoResultSearchTerms('t1', since, 50, { readerKeyId: 'kid00001' });

      expect(out).toEqual([
        { term: 'refunds', searches: 9, readers: 3 },
        { term: 'old', searches: 4, readers: 0 },
      ]);
      expect(m.prisma.helpArticleAnalyticsDedup.findMany).toHaveBeenCalledTimes(1);
      const where = m.prisma.helpArticleAnalyticsDedup.findMany.mock.calls[0][0].where;
      expect(where.tenantId).toBe('t1');
      expect(where.OR).toEqual([
        { idempotencyKey: { startsWith: refunds } },
        { idempotencyKey: { startsWith: readerGuardPrefix('t1', 'old', 'kid00001') } },
      ]);
      // A guard expires 90 days after the reader's last search: searched on or after `since`
      // means expires on or after since + 90 days. The reader's FIRST search does not matter.
      expect(where.expiresAt).toEqual({ gte: new Date(since.getTime() + 90 * 24 * 3600 * 1000) });
      expect(where.createdAt).toBeUndefined();
    });

    it('counts only guards under the current key id: after a rotation the counts restart', async () => {
      m.prisma.helpArticleSearchNoResultDaily.groupBy.mockResolvedValue([
        { normalizedTerm: 'refunds', _sum: { searchCount: 9 } },
      ]);
      m.prisma.helpArticleAnalyticsDedup.findMany.mockResolvedValue([]);
      await m.repo.getNoResultSearchTerms('t1', new Date('2026-12-01T00:00:00Z'), 50, {
        readerKeyId: 'newkey01',
      });
      const prefix = m.prisma.helpArticleAnalyticsDedup.findMany.mock.calls[0][0].where.OR[0]
        .idempotencyKey.startsWith as string;
      expect(prefix).toMatch(/^reader:[0-9a-f]{24}:newkey01:$/);
      // A guard written under the old key has a different prefix, so it is not matched.
      const old = readerGuardPrefix('t1', 'refunds', 'oldkey01');
      expect(old.startsWith(prefix)).toBe(false);
    });

    it('reads the candidate terms ONCE in one repeatable-read snapshot, cut at the limit, with no cursor', async () => {
      m.prisma.helpArticleSearchNoResultDaily.groupBy.mockResolvedValue([]);
      await m.repo.getNoResultSearchTerms('t1', new Date('2026-12-01T00:00:00Z'), 2000);
      expect(m.prisma.helpArticleSearchNoResultDaily.groupBy).toHaveBeenCalledTimes(1);
      const arg = m.prisma.helpArticleSearchNoResultDaily.groupBy.mock.calls[0][0];
      expect(arg.take).toBe(2000);
      expect(arg.skip).toBeUndefined();
      expect(arg.having).toBeUndefined();
      expect(m.prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
    });

    it('reads the readers of many candidate terms in chunks of prefixes, inside the same snapshot', async () => {
      const groups = Array.from({ length: 600 }, (_, i) => ({
        normalizedTerm: `term ${i}`,
        _sum: { searchCount: 10 },
      }));
      m.prisma.helpArticleSearchNoResultDaily.groupBy.mockResolvedValue(groups);
      m.prisma.helpArticleAnalyticsDedup.findMany.mockResolvedValue([]);
      const out = await m.repo.getNoResultSearchTerms('t1', new Date('2026-12-01T00:00:00Z'), 2000);
      expect(out).toHaveLength(600);
      const calls = m.prisma.helpArticleAnalyticsDedup.findMany.mock.calls;
      expect(calls).toHaveLength(3);
      expect(calls.map((c: any[]) => c[0].where.OR.length)).toEqual([250, 250, 100]);
    });

    it('writes no key id segment other than "-" when the caller gives none', async () => {
      await m.repo.recordSearchNoResult({
        tenantId: 't1',
        normalizedTerm: 'refunds',
        occurredAt,
        readerKey: 'abc123',
      });
      expect(m.dedupCreateMany.mock.calls[0][0].data[0].idempotencyKey).toMatch(/:-:abc123$/);
    });
  });

  describe('purge of stored text that is no longer safe', () => {
    it('deletes buckets whose term the current rule would not store, and only those', async () => {
      const search = m.prisma.helpArticleSearchNoResultDaily;
      search.findMany
        .mockResolvedValueOnce([]) // out-of-retention batch
        .mockResolvedValueOnce([
          { id: 'x', normalizedTerm: 'john smith 020/7946/0018' },
          { id: 'y', normalizedTerm: 'refunds' },
        ])
        .mockResolvedValue([]);
      search.deleteMany.mockResolvedValue({ count: 1 });
      m.prisma.helpArticleAnalyticsDedup.findMany.mockResolvedValue([]);
      m.prisma.helpArticleViewDaily.findMany.mockResolvedValue([]);

      const res = await m.repo.purgeExpired(new Date('2026-12-14T10:00:00Z'), 100);

      expect(search.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['x'] } } });
      expect(res.searchNoResultPurged).toBe(1);
    });
  });

  describe('purgeExpired', () => {
    it('deletes a dedup row only while it is still expired (a refreshed reader guard is kept)', async () => {
      const now = new Date('2026-12-14T10:00:00Z');
      (m.prisma.helpArticleAnalyticsDedup.findMany as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce([{ id: 'g1' }])
        .mockResolvedValue([]);
      (m.prisma.helpArticleAnalyticsDedup.deleteMany as ReturnType<typeof vi.fn>).mockResolvedValue(
        {
          count: 0,
        }
      );
      (m.prisma.helpArticleViewDaily.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (
        m.prisma.helpArticleSearchNoResultDaily.findMany as ReturnType<typeof vi.fn>
      ).mockResolvedValue([]);
      await m.repo.purgeExpired(now, 100);
      expect(m.prisma.helpArticleAnalyticsDedup.deleteMany).toHaveBeenCalledWith({
        where: { id: { in: ['g1'] }, expiresAt: { lt: now } },
      });
    });

    it('keeps scanning after a full batch in which every guard was refreshed (zero deleted)', async () => {
      const now = new Date('2026-12-14T10:00:00Z');
      // Batch size 1: the first selected guard is refreshed before the delete (count 0), the second
      // is still expired. The scan must go on past the empty delete and remove the second.
      const selections = [[{ id: 'g1' }], [{ id: 'g2' }], []];
      (m.prisma.helpArticleAnalyticsDedup.findMany as ReturnType<typeof vi.fn>).mockImplementation(
        () => Promise.resolve(selections.shift() ?? [])
      );
      (
        m.prisma.helpArticleAnalyticsDedup.deleteMany as ReturnType<typeof vi.fn>
      ).mockImplementation(({ where }: { where: { id: { in: string[] } } }) =>
        Promise.resolve({ count: where.id.in[0] === 'g1' ? 0 : 1 })
      );
      (m.prisma.helpArticleViewDaily.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (
        m.prisma.helpArticleSearchNoResultDaily.findMany as ReturnType<typeof vi.fn>
      ).mockResolvedValue([]);

      const res = await m.repo.purgeExpired(now, 1);

      expect(res.dedupPurged).toBe(1);
      expect(m.prisma.helpArticleAnalyticsDedup.deleteMany).toHaveBeenCalledTimes(2);
    });

    it('batch-deletes expired dedup + out-of-retention aggregates and totals them', async () => {
      // dedup: 2 rows in one batch
      let dedupRows = [{ id: 'd1' }, { id: 'd2' }];
      (m.prisma.helpArticleAnalyticsDedup.findMany as ReturnType<typeof vi.fn>).mockImplementation(
        ({ take }: { take: number }) => Promise.resolve(dedupRows.slice(0, take))
      );
      (
        m.prisma.helpArticleAnalyticsDedup.deleteMany as ReturnType<typeof vi.fn>
      ).mockImplementation(({ where }: { where: { id: { in: string[] } } }) => {
        const ids = new Set(where.id.in);
        const count = dedupRows.filter((r) => ids.has(r.id)).length;
        dedupRows = dedupRows.filter((r) => !ids.has(r.id));
        return Promise.resolve({ count });
      });
      // views: 1 row
      let viewRows = [{ id: 'v1' }];
      (m.prisma.helpArticleViewDaily.findMany as ReturnType<typeof vi.fn>).mockImplementation(
        ({ take }: { take: number }) => Promise.resolve(viewRows.slice(0, take))
      );
      (m.prisma.helpArticleViewDaily.deleteMany as ReturnType<typeof vi.fn>).mockImplementation(
        ({ where }: { where: { id: { in: string[] } } }) => {
          const ids = new Set(where.id.in);
          const count = viewRows.filter((r) => ids.has(r.id)).length;
          viewRows = viewRows.filter((r) => !ids.has(r.id));
          return Promise.resolve({ count });
        }
      );
      // searches: none
      (
        m.prisma.helpArticleSearchNoResultDaily.findMany as ReturnType<typeof vi.fn>
      ).mockResolvedValue([]);

      const res = await m.repo.purgeExpired(new Date('2026-07-26T00:00:00Z'), 100);
      expect(res).toEqual({
        dedupPurged: 2,
        viewDailyPurged: 1,
        searchNoResultPurged: 0,
        totalPurged: 3,
      });
    });

    it('purges search terms on the 90-day cutoff, views on the 400-day cutoff', async () => {
      const searchFind = m.prisma.helpArticleSearchNoResultDaily.findMany as ReturnType<
        typeof vi.fn
      >;
      const viewFind = m.prisma.helpArticleViewDaily.findMany as ReturnType<typeof vi.fn>;
      (m.prisma.helpArticleAnalyticsDedup.findMany as ReturnType<typeof vi.fn>).mockResolvedValue(
        []
      );
      searchFind.mockResolvedValue([]);
      viewFind.mockResolvedValue([]);

      await m.repo.purgeExpired(new Date('2026-12-14T10:00:00Z'), 100);

      expect(searchFind.mock.calls[0][0].where.day.lt.toISOString()).toBe(
        '2026-09-16T00:00:00.000Z'
      );
      expect(viewFind.mock.calls[0][0].where.day.lt.toISOString()).toBe('2025-11-09T00:00:00.000Z');
    });

    it('deletes in multiple batches when rows exceed the batch size', async () => {
      // 3 dedup rows, batchSize 2 → first full batch (2) continues, then 1 stops.
      let rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
      (m.prisma.helpArticleAnalyticsDedup.findMany as ReturnType<typeof vi.fn>).mockImplementation(
        ({ take }: { take: number }) => Promise.resolve(rows.slice(0, take))
      );
      (
        m.prisma.helpArticleAnalyticsDedup.deleteMany as ReturnType<typeof vi.fn>
      ).mockImplementation(({ where }: { where: { id: { in: string[] } } }) => {
        const ids = new Set(where.id.in);
        const count = rows.filter((r) => ids.has(r.id)).length;
        rows = rows.filter((r) => !ids.has(r.id));
        return Promise.resolve({ count });
      });
      (m.prisma.helpArticleViewDaily.findMany as ReturnType<typeof vi.fn>).mockResolvedValue([]);
      (
        m.prisma.helpArticleSearchNoResultDaily.findMany as ReturnType<typeof vi.fn>
      ).mockResolvedValue([]);

      const res = await m.repo.purgeExpired(new Date('2026-07-26T00:00:00Z'), 2);
      expect(res.dedupPurged).toBe(3);
      expect(m.prisma.helpArticleAnalyticsDedup.deleteMany).toHaveBeenCalledTimes(2);
    });
  });
});
