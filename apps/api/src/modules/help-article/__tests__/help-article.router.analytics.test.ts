/**
 * Help Article Router — analytics instrumentation tests (IFC-304 PR A).
 *
 * Covers the write-side `recordView` / `recordSearchNoResult` mutations:
 * tenant-scoped guarding, PII redaction, empty-term short-circuit, and the
 * cross-tenant negative path. Real-DB behaviour is covered by the adapter
 * integration test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { helpArticleRouter } from '../help-article.router';
import { helpAnalyticsReaderKey, helpAnalyticsReaderKeyId } from '../help-analytics-reader-key';
import { prismaMock, createTestContext, TEST_UUIDS, generateTestUUID } from '../../../test/setup';

// Return the same prismaMock instead of a real Prisma extension.
vi.mock('../../../security/tenant-context', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    createTenantScopedPrisma: vi.fn((prisma: unknown) => prisma),
  };
});

const ARTICLE_ID = generateTestUUID('analytics-article-1');

/** Make `$transaction(cb)` execute the callback against the same mock. */
function armTransaction() {
  (
    prismaMock.$transaction as unknown as { mockImplementation: (f: unknown) => void }
  ).mockImplementation((fn: (tx: typeof prismaMock) => unknown) => fn(prismaMock));
}

describe('helpArticleRouter.recordView (IFC-304)', () => {
  beforeEach(() => armTransaction());

  it('records a view for an article in the caller tenant', async () => {
    (prismaMock.helpArticle.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: ARTICLE_ID,
    });

    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordView({ articleId: ARTICLE_ID });

    expect(result).toEqual({ recorded: true, deduped: false });
    expect(prismaMock.helpArticleViewDaily.upsert).toHaveBeenCalledTimes(1);
    const arg = (prismaMock.helpArticleViewDaily.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(arg.where.tenantId_articleId_day.tenantId).toBe(TEST_UUIDS.tenant);
    expect(arg.where.tenantId_articleId_day.articleId).toBe(ARTICLE_ID);
  });

  it('rejects (NOT_FOUND) an article that is not in the caller tenant — cross-tenant guard', async () => {
    // findFirst matches `tenantId = caller OR isSystem = true`; a foreign
    // tenant's authored (non-system) article matches neither, so it resolves null.
    (prismaMock.helpArticle.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue(null);

    const caller = helpArticleRouter.createCaller(createTestContext());
    await expect(caller.recordView({ articleId: 'foreign-article' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(prismaMock.helpArticleViewDaily.upsert).not.toHaveBeenCalled();
  });

  it('records a view for a built-in (system) article owned by another tenantId (#533)', async () => {
    // The article row's own tenantId is whichever tenant seeded it — the
    // lookup matches it via `isSystem: true`, not via tenantId equality.
    (prismaMock.helpArticle.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: ARTICLE_ID,
    });

    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordView({ articleId: ARTICLE_ID });

    expect(result).toEqual({ recorded: true, deduped: false });
    expect(prismaMock.helpArticle.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ARTICLE_ID, OR: [{ tenantId: TEST_UUIDS.tenant }, { isSystem: true }] },
      })
    );
    // The view is still recorded under the VIEWING tenant, not the article's
    // owning tenant — per-tenant analytics on shared content stay segregated.
    const arg = (prismaMock.helpArticleViewDaily.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(arg.where.tenantId_articleId_day.tenantId).toBe(TEST_UUIDS.tenant);
  });

  it('passes an idempotency key through to the dedup guard', async () => {
    (prismaMock.helpArticle.findFirst as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: ARTICLE_ID,
    });

    const caller = helpArticleRouter.createCaller(createTestContext());
    await caller.recordView({ articleId: ARTICLE_ID, idempotencyKey: 'nonce-1' });

    expect(prismaMock.helpArticleAnalyticsDedup.create).toHaveBeenCalledTimes(1);
    const arg = (prismaMock.helpArticleAnalyticsDedup.create as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(arg.data.idempotencyKey).toBe('view:nonce-1');
    expect(arg.data.tenantId).toBe(TEST_UUIDS.tenant);
  });
});

describe('helpArticleRouter.recordSearchNoResult (IFC-304)', () => {
  beforeEach(() => armTransaction());

  it('records a normalized no-result search term', async () => {
    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordSearchNoResult({ term: '  Reset   Password  ' });

    expect(result).toEqual({ recorded: true, deduped: false });
    const arg = (prismaMock.helpArticleSearchNoResultDaily.upsert as ReturnType<typeof vi.fn>).mock
      .calls[0][0];
    expect(arg.where.tenantId_normalizedTerm_day.normalizedTerm).toBe('reset password');
    expect(arg.where.tenantId_normalizedTerm_day.tenantId).toBe(TEST_UUIDS.tenant);
  });

  it('stores nothing at all for a term holding an email address', async () => {
    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordSearchNoResult({ term: 'refund for jane.doe@example.com' });

    expect(result).toEqual({ recorded: false, deduped: false });
    expect(prismaMock.helpArticleSearchNoResultDaily.upsert).not.toHaveBeenCalled();
  });

  it('stores nothing for a name with a slash-separated phone number', async () => {
    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordSearchNoResult({ term: 'john smith 020/7946/0018' });

    expect(result).toEqual({ recorded: false, deduped: false });
    expect(prismaMock.helpArticleSearchNoResultDaily.upsert).not.toHaveBeenCalled();
    expect(prismaMock.helpArticleAnalyticsDedup.create).not.toHaveBeenCalled();
  });

  describe('reader key', () => {
    const SECRET = 'test-field-key-'.padEnd(44, 'x');
    afterEach(() => vi.unstubAllEnvs());

    it('records the reader as a keyed hash, never the user id, so distinct readers can be counted', async () => {
      vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', SECRET);
      const caller = helpArticleRouter.createCaller(createTestContext());
      await caller.recordSearchNoResult({ term: 'reset password' });

      const arg = (prismaMock.helpArticleAnalyticsDedup.createMany as ReturnType<typeof vi.fn>).mock
        .calls[0][0];
      expect(arg.skipDuplicates).toBe(true);
      expect(arg.data[0].idempotencyKey).toMatch(/^reader:[0-9a-f]{24}:[0-9a-f]{8}:[0-9a-f]{64}$/);
      expect(arg.data[0].idempotencyKey.split(':')[2]).toBe(helpAnalyticsReaderKeyId());
      expect(arg.data[0].idempotencyKey.split(':')[3]).toBe(
        helpAnalyticsReaderKey(TEST_UUIDS.tenant, 'reset password', TEST_UUIDS.user1)
      );
      expect(JSON.stringify(arg)).not.toContain(TEST_UUIDS.user1);
    });

    it('records no reader, so the term is never shown, when the server has no secret to key it with', async () => {
      vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', '');
      const caller = helpArticleRouter.createCaller(createTestContext());
      const result = await caller.recordSearchNoResult({ term: 'reset password' });

      expect(result).toEqual({ recorded: true, deduped: false });
      expect(prismaMock.helpArticleSearchNoResultDaily.upsert).toHaveBeenCalled();
      expect(prismaMock.helpArticleAnalyticsDedup.createMany).not.toHaveBeenCalled();
    });
  });

  it('accepts every normalized term the browser can send, even 120 emoji (240 UTF-16 units)', async () => {
    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordSearchNoResult({ term: '\u{1F600}'.repeat(101) });
    expect(result).toEqual({ recorded: true, deduped: false });
  });

  it('silently ignores a term that normalizes to empty', async () => {
    const caller = helpArticleRouter.createCaller(createTestContext());
    const result = await caller.recordSearchNoResult({ term: '   ' });

    expect(result).toEqual({ recorded: false, deduped: false });
    expect(prismaMock.helpArticleSearchNoResultDaily.upsert).not.toHaveBeenCalled();
  });
});
