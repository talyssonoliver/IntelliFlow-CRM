/**
 * Help Article Analytics — dashboard reads against the real test database
 * (IFC-304 PR B).
 *
 * Proves what the mocked unit tests cannot: that the groupBy/aggregate queries
 * behind helpArticle.getAnalytics return the right figures from real rows — the
 * window edge, tenant isolation, feedback tallies and the ordering and limit of
 * the no-result terms. Skips cleanly when no reachable database is configured.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
// Relative source imports: the `integration` project does not inherit the
// `@intelliflow/*` alias (see help-article-analytics.test.ts).
import { PrismaHelpArticleAnalyticsRepository } from '../../packages/adapters/src/repositories/PrismaHelpArticleAnalyticsRepository';
import { analyticsWindowStart } from '../../packages/domain/src/support/help-article-analytics';
import { PrismaClient } from '../../packages/db/generated/prisma/client';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = `ifc304r_${Date.now()}`;
const TENANT_A = `${RUN}_a`;
const TENANT_B = `${RUN}_b`;
const ART_1 = `${RUN}_art_1`;
const ART_2 = `${RUN}_art_2`;
const ART_B = `${RUN}_art_b`;

const NOW = new Date('2026-12-13T10:00:00Z');
const SINCE = analyticsWindowStart(NOW, 7); // 2026-12-07T00:00:00Z
const DAY_IN = new Date('2026-12-10T00:00:00Z');
const DAY_EDGE = new Date('2026-12-07T00:00:00Z');
const DAY_OUT = new Date('2026-12-06T00:00:00Z');

describeDb('HelpArticleAnalytics dashboard reads (real DB)', () => {
  let prisma: any;
  let repo: PrismaHelpArticleAnalyticsRepository;
  let dbReady = false;

  beforeEach((ctx) => {
    if (!dbReady) ctx.skip();
  });

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    try {
      await prisma.$queryRawUnsafe('SELECT 1');
    } catch {
      console.log('⏭️  Skipping help-article-analytics reads test: database unreachable');
      await prisma.$disconnect().catch(() => {});
      prisma = null;
      return;
    }

    repo = new PrismaHelpArticleAnalyticsRepository(prisma);

    for (const id of [TENANT_A, TENANT_B]) {
      await prisma.tenant.upsert({
        where: { id },
        create: { id, name: id, slug: `${id}-slug` },
        update: {},
      });
    }
    const mkArticle = (id: string, tenantId: string) =>
      prisma.helpArticle.upsert({
        where: { id },
        create: {
          id,
          tenantId,
          slug: `${id}-slug`,
          title: 'IFC-304 reads fixture',
          categoryId: 'ifc304',
          excerpt: 'fixture',
          readTimeMinutes: 1,
        },
        update: {},
      });
    await mkArticle(ART_1, TENANT_A);
    await mkArticle(ART_2, TENANT_A);
    await mkArticle(ART_B, TENANT_B);

    const view = (tenantId: string, articleId: string, day: Date, viewCount: number) =>
      prisma.helpArticleViewDaily.create({ data: { tenantId, articleId, day, viewCount } });
    await view(TENANT_A, ART_1, DAY_IN, 3);
    await view(TENANT_A, ART_1, DAY_EDGE, 2); // first day of the window: counted
    await view(TENANT_A, ART_1, DAY_OUT, 50); // the day before: not counted
    await view(TENANT_A, ART_2, DAY_IN, 7);
    await view(TENANT_B, ART_B, DAY_IN, 99); // another tenant: never counted for A

    const feedback = (tenantId: string, articleId: string, helpful: boolean, createdAt: Date) =>
      prisma.articleFeedback.create({ data: { tenantId, articleId, helpful, createdAt } });
    await feedback(TENANT_A, ART_1, true, new Date('2026-12-10T08:00:00Z'));
    await feedback(TENANT_A, ART_1, true, new Date('2026-12-11T08:00:00Z'));
    await feedback(TENANT_A, ART_1, false, new Date('2026-12-12T08:00:00Z'));
    await feedback(TENANT_A, ART_2, false, new Date('2026-12-12T09:00:00Z'));
    await feedback(TENANT_A, ART_1, false, new Date('2026-12-01T08:00:00Z')); // before the window
    await feedback(TENANT_B, ART_B, true, new Date('2026-12-10T08:00:00Z'));

    const search = (tenantId: string, normalizedTerm: string, day: Date, searchCount: number) =>
      prisma.helpArticleSearchNoResultDaily.create({
        data: { tenantId, normalizedTerm, day, searchCount },
      });
    await search(TENANT_A, 'refunds', DAY_IN, 4);
    await search(TENANT_A, 'refunds', DAY_EDGE, 1);
    await search(TENANT_A, 'sso', DAY_IN, 5);
    await search(TENANT_A, 'api', DAY_IN, 2);
    await search(TENANT_A, 'old', DAY_OUT, 40); // outside the window
    await search(TENANT_B, 'other', DAY_IN, 77);

    dbReady = true;
  });

  afterAll(async () => {
    if (!prisma) return;
    if (dbReady) {
      const tenants = { tenantId: { in: [TENANT_A, TENANT_B] } };
      await prisma.articleFeedback.deleteMany({ where: tenants });
      await prisma.helpArticleViewDaily.deleteMany({ where: tenants });
      await prisma.helpArticleSearchNoResultDaily.deleteMany({ where: tenants });
      await prisma.helpArticle.deleteMany({ where: { id: { in: [ART_1, ART_2, ART_B] } } });
      await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } });
    }
    await prisma.$disconnect();
  });

  it('sums views per article from the first day of the window, most viewed first', async () => {
    expect(await repo.getViewTotalsByArticle(TENANT_A, SINCE)).toEqual([
      { articleId: ART_2, views: 7 },
      { articleId: ART_1, views: 5 },
    ]);
  });

  it('never returns another tenant its views', async () => {
    expect(await repo.getViewTotalsByArticle(TENANT_B, SINCE)).toEqual([
      { articleId: ART_B, views: 99 },
    ]);
  });

  it('tallies feedback per article inside the window', async () => {
    const rows = await repo.getFeedbackTotalsByArticle(TENANT_A, SINCE);
    expect(rows.find((r) => r.articleId === ART_1)).toEqual({
      articleId: ART_1,
      helpful: 2,
      total: 3,
    });
    expect(rows.find((r) => r.articleId === ART_2)).toEqual({
      articleId: ART_2,
      helpful: 0,
      total: 1,
    });
    expect(rows.some((r) => r.articleId === ART_B)).toBe(false);
  });

  it('lists the most frequent no-result terms, capped, inside the window', async () => {
    expect(await repo.getNoResultSearchTerms(TENANT_A, SINCE, 10)).toEqual([
      { term: 'refunds', searches: 5, readers: 0 },
      { term: 'sso', searches: 5, readers: 0 },
      { term: 'api', searches: 2, readers: 0 },
    ]);
    expect(await repo.getNoResultSearchTerms(TENANT_A, SINCE, 2)).toHaveLength(2);
  });

  it('counts every no-result search of the tenant in the window', async () => {
    expect(await repo.countNoResultSearches(TENANT_A, SINCE)).toBe(12);
    expect(await repo.countNoResultSearches(TENANT_B, SINCE)).toBe(77);
  });
});
