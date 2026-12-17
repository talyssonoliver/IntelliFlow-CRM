/**
 * Help Article Analytics — real-Database integration test (IFC-304 PR A).
 *
 * Lives in `tests/integration/` so it actually runs in the CI "Integration
 * Tests" lane + pre-ship (`pnpm run test:integration`, the `integration` vitest
 * project). An equivalent file under `apps/api/**` would be excluded from every
 * gate and verify nothing.
 *
 * Exercises PrismaHelpArticleAnalyticsRepository against the real test DB:
 * atomic increment, genuine transaction-rollback idempotency, two-tenant
 * isolation, term storage, and batched retention purge. The test
 * DB connects as `postgres` (BYPASSRLS) so isolation here is proven by the
 * repository's explicit `tenantId` filtering — the primary app-level guarantee;
 * DB-level RLS is exercised separately by `rls-tenant-isolation.test.ts`.
 *
 * Skips cleanly when DATABASE_URL is not set.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
// Relative source imports: the top-level `resolve.alias` is not inherited by the
// `integration` vitest project, so `@intelliflow/*` package names don't resolve
// here (see the other tests/integration files, which do the same).
import { readerGuardPrefix } from '../../packages/adapters/src/repositories/help-analytics-reader-key';
import { PrismaHelpArticleAnalyticsRepository } from '../../packages/adapters/src/repositories/PrismaHelpArticleAnalyticsRepository';
import {
  dedupExpiry,
  ANALYTICS_RETENTION_DAYS,
} from '../../packages/domain/src/support/help-article-analytics';
import { PrismaClient } from '../../packages/db/generated/prisma/client';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

if (!DB_URL) {
  console.log('⏭️  Skipping help-article-analytics integration test: DATABASE_URL not set');
}

// Unique per-run ids so leftovers never collide and cleanup is precise.
const RUN = `ifc304_${Date.now()}`;
const TENANT_A = `${RUN}_a`;
const TENANT_B = `${RUN}_b`;
const ARTICLE_A = `${RUN}_art_a`;
const ARTICLE_B = `${RUN}_art_b`;
const OCCURRED = new Date('2026-07-20T12:00:00Z');

describeDb('HelpArticleAnalytics integration (real DB)', () => {
  let prisma: any;
  let repo: PrismaHelpArticleAnalyticsRepository;
  // Set once the fixtures are in place. Gates both the tests and the cleanup:
  // without it, a failed beforeAll makes afterAll throw a second, noisier error
  // against a connection that was never usable.
  let dbReady = false;

  beforeEach((ctx) => {
    if (!dbReady) ctx.skip();
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });

    // A set DATABASE_URL does NOT mean a reachable database. `release.yml` runs
    // this lane with a deliberate stub URL (a stub user on localhost)
    // and provisions no Postgres, so gating on `DB_URL` alone made every hook
    // throw PrismaClientKnownRequestError and reddened the Release workflow.
    // Probe the connection and skip cleanly instead — same shape as
    // rls-tenant-isolation.test.ts.
    try {
      await prisma.$queryRawUnsafe('SELECT 1');
    } catch {
      console.log('⏭️  Skipping help-article-analytics integration test: database unreachable');
      await prisma.$disconnect().catch(() => {});
      prisma = null;
      return; // beforeEach skips every test
    }

    repo = new PrismaHelpArticleAnalyticsRepository(prisma);

    for (const [id, slug] of [
      [TENANT_A, `${RUN}-a`],
      [TENANT_B, `${RUN}-b`],
    ]) {
      await prisma.tenant.upsert({
        where: { id },
        create: { id, name: id, slug },
        update: {},
      });
    }

    const mkArticle = (id: string, tenantId: string, slug: string) =>
      prisma.helpArticle.upsert({
        where: { id },
        create: {
          id,
          tenantId,
          slug,
          title: 'IFC-304 fixture',
          categoryId: 'ifc304',
          excerpt: 'fixture',
          readTimeMinutes: 1,
        },
        update: {},
      });
    await mkArticle(ARTICLE_A, TENANT_A, `${RUN}-art-a`);
    await mkArticle(ARTICLE_B, TENANT_B, `${RUN}-art-b`);
    dbReady = true;
  });

  afterAll(async () => {
    if (!prisma) return;
    if (!dbReady) {
      await prisma.$disconnect().catch(() => {});
      return;
    }
    // Cascades remove analytics rows tied to these articles/tenants.
    await prisma.helpArticle.deleteMany({ where: { id: { in: [ARTICLE_A, ARTICLE_B] } } });
    await prisma.helpArticleSearchNoResultDaily.deleteMany({
      where: { tenantId: { in: [TENANT_A, TENANT_B] } },
    });
    await prisma.helpArticleAnalyticsDedup.deleteMany({
      where: { tenantId: { in: [TENANT_A, TENANT_B] } },
    });
    await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } });
    await prisma.$disconnect();
  });

  it('atomically increments the view aggregate', async () => {
    await repo.recordArticleView({
      tenantId: TENANT_A,
      articleId: ARTICLE_A,
      occurredAt: OCCURRED,
    });
    await repo.recordArticleView({
      tenantId: TENANT_A,
      articleId: ARTICLE_A,
      occurredAt: OCCURRED,
    });
    expect(await repo.getArticleViewTotal(TENANT_A, ARTICLE_A)).toBe(2);
  });

  it('is idempotent per key (the retry transaction rolls back)', async () => {
    const before = await repo.getArticleViewTotal(TENANT_A, ARTICLE_A);
    const first = await repo.recordArticleView({
      tenantId: TENANT_A,
      articleId: ARTICLE_A,
      occurredAt: OCCURRED,
      idempotencyKey: 'dup-key-1',
    });
    const second = await repo.recordArticleView({
      tenantId: TENANT_A,
      articleId: ARTICLE_A,
      occurredAt: OCCURRED,
      idempotencyKey: 'dup-key-1',
    });
    expect(first).toEqual({ recorded: true, deduped: false });
    expect(second).toEqual({ recorded: false, deduped: true });
    expect(await repo.getArticleViewTotal(TENANT_A, ARTICLE_A)).toBe(before + 1);
  });

  it('isolates aggregates across tenants', async () => {
    await repo.recordArticleView({
      tenantId: TENANT_B,
      articleId: ARTICLE_B,
      occurredAt: OCCURRED,
    });
    expect(await repo.getArticleViewTotal(TENANT_A, ARTICLE_B)).toBe(0);
    expect(await repo.getArticleViewTotal(TENANT_B, ARTICLE_A)).toBe(0);
    expect(await repo.getArticleViewTotal(TENANT_B, ARTICLE_B)).toBe(1);
  });

  it('records a no-result search term and isolates it per tenant', async () => {
    await repo.recordSearchNoResult({
      tenantId: TENANT_A,
      normalizedTerm: 'ifc304 refund policy',
      occurredAt: OCCURRED,
    });
    expect(await repo.getSearchNoResultTotal(TENANT_A, 'ifc304 refund policy')).toBe(1);
    expect(await repo.getSearchNoResultTotal(TENANT_B, 'ifc304 refund policy')).toBe(0);
  });

  it('counts distinct readers of a term: a repeat adds a search, not a reader', async () => {
    const term = 'ifc304 readers topic';
    for (const readerKey of ['r1', 'r1', 'r1', 'r2']) {
      await repo.recordSearchNoResult({
        tenantId: TENANT_A,
        normalizedTerm: term,
        occurredAt: OCCURRED,
        readerKey,
      });
    }
    await repo.recordSearchNoResult({
      tenantId: TENANT_B,
      normalizedTerm: term,
      occurredAt: OCCURRED,
      readerKey: 'r9',
    });
    const since = new Date('2026-07-01T00:00:00Z');
    const a = (await repo.getNoResultSearchTerms(TENANT_A, since, 50)).find((t) => t.term === term);
    const b = (await repo.getNoResultSearchTerms(TENANT_B, since, 50)).find((t) => t.term === term);
    expect(a).toEqual({ term, searches: 4, readers: 2 });
    expect(b).toEqual({ term, searches: 1, readers: 1 });
  });

  it('counts a reader in a window by their latest search, not their first', async () => {
    const term = 'ifc304 rolling topic';
    const early = new Date('2026-07-02T10:00:00Z');
    for (const [readerKey, occurredAt] of [
      ['w1', early],
      ['w1', OCCURRED],
      ['w2', early],
    ] as const) {
      await repo.recordSearchNoResult({
        tenantId: TENANT_A,
        normalizedTerm: term,
        occurredAt,
        readerKey,
      });
    }
    const narrow = new Date('2026-07-20T00:00:00Z');
    const wide = new Date('2026-07-01T00:00:00Z');
    const inNarrow = (await repo.getNoResultSearchTerms(TENANT_A, narrow, 100)).find(
      (t) => t.term === term
    );
    const inWide = (await repo.getNoResultSearchTerms(TENANT_A, wide, 100)).find(
      (t) => t.term === term
    );
    expect(inNarrow).toEqual({ term, searches: 1, readers: 1 });
    expect(inWide).toEqual({ term, searches: 3, readers: 2 });
  });

  it('counts only readers under the current key id: a rotation restarts the counts, never doubles them', async () => {
    const term = 'ifc304 rotation topic';
    for (const readerKey of ['k1', 'k2', 'k3']) {
      await repo.recordSearchNoResult({
        tenantId: TENANT_A,
        normalizedTerm: term,
        occurredAt: OCCURRED,
        readerKey,
        readerKeyId: 'oldkey01',
      });
    }
    // After the rotation the same three people search again, under the new key id.
    for (const readerKey of ['n1', 'n2']) {
      await repo.recordSearchNoResult({
        tenantId: TENANT_A,
        normalizedTerm: term,
        occurredAt: OCCURRED,
        readerKey,
        readerKeyId: 'newkey01',
      });
    }
    const since = new Date('2026-07-01T00:00:00Z');
    const readers = async (readerKeyId: string) =>
      (await repo.getNoResultSearchTerms(TENANT_A, since, 200, { readerKeyId })).find(
        (t) => t.term === term
      )?.readers;
    expect(await readers('newkey01')).toBe(2);
    expect(await readers('oldkey01')).toBe(3);
    expect(await readers('neverkey')).toBe(0);
  });

  it('eligibility is decided in the database before the limit: qualifying terms below many non-qualifying ones are returned', async () => {
    // No digit run in a term: the privacy rule would drop it as a phone number.
    const prefix = `ifc304 elig ${RUN.replace(/[0-9]/g, 'x')}`;
    const since = new Date('2026-07-01T00:00:00Z');
    // 2,100 busy terms searched 4 times each by NO distinct reader (no guards at all).
    await prisma.helpArticleSearchNoResultDaily.createMany({
      data: Array.from({ length: 2100 }, (_, i) => ({
        tenantId: TENANT_B,
        normalizedTerm: `${prefix} busy ${String(i).padStart(4, '0')}`,
        day: new Date('2026-07-20T00:00:00Z'),
        searchCount: 4,
      })),
    });
    // 12 real topics: 3 searches from 3 readers each, ranked BELOW every busy term.
    for (let t = 0; t < 12; t += 1) {
      for (const readerKey of ['r1', 'r2', 'r3']) {
        await repo.recordSearchNoResult({
          tenantId: TENANT_B,
          normalizedTerm: `${prefix} topic ${String.fromCharCode(97 + t)}`,
          occurredAt: OCCURRED,
          readerKey,
          readerKeyId: 'elig0001',
        });
      }
    }
    const out = await repo.getNoResultSearchTerms(TENANT_B, since, 10, {
      readerKeyId: 'elig0001',
      minReaders: 3,
    });
    const mine = out.filter((r) => r.term.startsWith(prefix));
    expect(mine.map((r) => r.term)).toEqual(
      Array.from({ length: 10 }, (_, t) => `${prefix} topic ${String.fromCharCode(97 + t)}`)
    );
    expect(mine.every((r) => r.readers === 3 && r.searches === 3)).toBe(true);
    // The key id applies: under another key none of them has a reader.
    const other = await repo.getNoResultSearchTerms(TENANT_B, since, 10, {
      readerKeyId: 'elig0002',
      minReaders: 3,
    });
    expect(other.filter((r) => r.term.startsWith(prefix))).toEqual([]);
  });

  it('100,000 reader guards for one term do not throw, and cost one row to the caller', async () => {
    const term = `ifc304 many readers ${RUN.replace(/[0-9]/g, 'x')}`;
    const since = new Date('2026-07-01T00:00:00Z');
    await repo.recordSearchNoResult({
      tenantId: TENANT_A,
      normalizedTerm: term,
      occurredAt: OCCURRED,
      readerKey: 'first',
      readerKeyId: 'bulk0001',
    });
    const prefix = readerGuardPrefix(TENANT_A, term, 'bulk0001');
    await prisma.$executeRaw`
      INSERT INTO help_article_analytics_dedup (id, "idempotencyKey", "expiresAt", "tenantId", "createdAt")
      SELECT ${`${RUN}_bulk_`} || n, ${prefix} || 'k' || n,
             now() + interval '80 days', ${TENANT_A}, now()
      FROM generate_series(1, 100000) AS n`;
    const out = await repo.getNoResultSearchTerms(TENANT_A, since, 10, {
      readerKeyId: 'bulk0001',
      minReaders: 3,
    });
    const row = out.find((r) => r.term === term);
    expect(row?.readers).toBe(100001);
    expect(out.length).toBeLessThanOrEqual(10);
    await prisma.helpArticleAnalyticsDedup.deleteMany({
      where: { id: { startsWith: `${RUN}_bulk_` } },
    });
  }, 120_000);

  it('purges expired dedup guards and out-of-retention aggregates', async () => {
    const now = new Date('2026-07-26T00:00:00Z');

    await prisma.helpArticleAnalyticsDedup.create({
      data: {
        tenantId: TENANT_A,
        idempotencyKey: `${RUN}-expired`,
        expiresAt: new Date(now.getTime() - 60_000),
      },
    });
    const stale = new Date(
      Date.UTC(2026, 6, 26) - (ANALYTICS_RETENTION_DAYS + 5) * 24 * 60 * 60 * 1000
    );
    await prisma.helpArticleSearchNoResultDaily.create({
      data: { tenantId: TENANT_A, normalizedTerm: `${RUN}-stale`, day: stale, searchCount: 1 },
    });
    await prisma.helpArticleAnalyticsDedup.create({
      data: { tenantId: TENANT_A, idempotencyKey: `${RUN}-fresh`, expiresAt: dedupExpiry(now) },
    });

    const result = await repo.purgeExpired(now, 100);

    expect(result.dedupPurged).toBeGreaterThanOrEqual(1);
    expect(result.searchNoResultPurged).toBeGreaterThanOrEqual(1);
    expect(
      await prisma.helpArticleAnalyticsDedup.findFirst({
        where: { tenantId: TENANT_A, idempotencyKey: `${RUN}-expired` },
      })
    ).toBeNull();
    expect(
      await prisma.helpArticleAnalyticsDedup.findFirst({
        where: { tenantId: TENANT_A, idempotencyKey: `${RUN}-fresh` },
      })
    ).not.toBeNull();
  });
});
