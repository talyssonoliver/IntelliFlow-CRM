/**
 * Help Article Router (IFC-299)
 *
 * Tenant-scoped tRPC router for managing help center articles.
 * 9 procedures: list, getBySlug, getByCategory, getRelated,
 * create, update, delete, publish, unpublish.
 *
 * Uses direct Prisma queries via prismaWithTenant (no service layer).
 * Write operations require ADMIN or MANAGER role.
 */

import { TRPCError } from '@trpc/server';
import { Prisma, type ArticleSection, type HelpArticle, type PrismaClient } from '@intelliflow/db';
import { PrismaHelpArticleAnalyticsRepository } from '@intelliflow/adapters';
import { helpAnalyticsReaderKey, helpAnalyticsReaderKeyId } from './help-analytics-reader-key';
import { normalizeSearchTerm } from '@intelliflow/domain';
import { createTRPCRouter, tenantProcedure } from '../../trpc';
import {
  helpArticleQuerySchema,
  helpArticleSlugSchema,
  helpArticleCategorySchema,
  helpArticleIdSchema,
  createHelpArticleSchema,
  updateHelpArticleSchema,
} from '@intelliflow/validators/help-article';
import {
  assertAdmin,
  assertAdminOrManager,
  getAnalyticsSchema,
  getFeedbackStatsSchema,
  recordSearchNoResultSchema,
  recordViewSchema,
  submitFeedbackSchema,
} from './help-article.inputs';
import {
  getArticleAnalytics,
  NO_READER_KEY_ID,
  type ArticleAnalyticsDto,
} from './help-article.analytics';

// ─── Router ──────────────────────────────────────────────────────────────────

/**
 * A help article with its sections, as create/update return it. Explicit
 * rather than the inferred include payload: its Json columns (keywords,
 * relatedArticleIds, section blocks) are Prisma's recursive JsonValue, and
 * inferring them through tRPC overflowed TypeScript (TS2589), which made the
 * article editor cast mutateAsync to a narrowed signature.
 */
export type HelpArticleWithSectionsDto = Omit<HelpArticle, 'keywords' | 'relatedArticleIds'> & {
  keywords: unknown;
  relatedArticleIds: unknown;
  sections: Array<Omit<ArticleSection, 'blocks'> & { blocks: unknown }>;
};

export const helpArticleRouter = createTRPCRouter({
  /**
   * Published articles per category, counted the way getByCategory lists them for
   * a reader: the tenant's own plus built-ins it has not shadowed with the same slug.
   */
  getCategoryCounts: tenantProcedure.query(async ({ ctx }): Promise<Record<string, number>> => {
    const tenantId = ctx.tenant.tenantId;
    const ownArticles = await ctx.prismaWithTenant.helpArticle.findMany({
      where: { tenantId },
      select: { slug: true },
    });
    const groups = await ctx.prismaWithTenant.helpArticle.groupBy({
      by: ['categoryId'],
      where: {
        OR: [{ tenantId }, { isSystem: true, slug: { notIn: ownArticles.map((a) => a.slug) } }],
        status: 'PUBLISHED',
      },
      _count: { _all: true },
    });
    return Object.fromEntries(groups.map((g) => [g.categoryId, g._count._all]));
  }),

  /**
   * List help articles with pagination, filtering, and search.
   * DRAFT articles are only visible to ADMIN/MANAGER users.
   */
  list: tenantProcedure.input(helpArticleQuerySchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;
    const offset = (input.page - 1) * input.limit;
    const isPrivileged = ctx.tenant.role === 'ADMIN' || ctx.tenant.role === 'MANAGER';

    const where: Record<string, unknown> = { tenantId };

    // Status filter — non-privileged users can only see PUBLISHED
    if (input.status) {
      if (input.status === 'DRAFT' && !isPrivileged) {
        where.status = 'PUBLISHED'; // override — non-privileged can't see DRAFTs
      } else {
        where.status = input.status;
      }
    } else if (!isPrivileged) {
      where.status = 'PUBLISHED';
    }

    if (input.categoryId) {
      where.categoryId = input.categoryId;
    }

    if (input.search) {
      where.OR = [
        { title: { contains: input.search, mode: 'insensitive' } },
        { excerpt: { contains: input.search, mode: 'insensitive' } },
      ];
    }

    const [articles, total] = await Promise.all([
      ctx.prismaWithTenant.helpArticle.findMany({
        where,
        select: {
          id: true,
          slug: true,
          title: true,
          categoryId: true,
          excerpt: true,
          readTimeMinutes: true,
          order: true,
          status: true,
          publishedAt: true,
          keywords: true,
          relatedArticleIds: true,
          createdAt: true,
          updatedAt: true,
          _count: { select: { feedback: true } },
        },
        orderBy: { [input.orderBy]: input.orderDir },
        skip: offset,
        take: input.limit,
      }),
      ctx.prismaWithTenant.helpArticle.count({ where }),
    ]);

    return {
      items: articles.map((a) => ({
        ...a,
        keywords: a.keywords as string[],
        relatedArticleIds: a.relatedArticleIds as string[],
        feedbackCount: a._count.feedback,
      })),
      total,
      page: input.page,
      limit: input.limit,
      hasMore: offset + input.limit < total,
    };
  }),

  /**
   * Get a single article by slug, including ordered sections.
   * DRAFT articles are only visible to ADMIN/MANAGER.
   *
   * Looks up the caller's own (tenant-authored) article first; a tenant's
   * own article always wins over a built-in one with the same slug. Falls
   * back to the shared built-in (system) article (#533) so every tenant —
   * not just the one it is parented to — can read it. Tenant-authored
   * articles are never matched by the fallback, so they stay isolated.
   */
  getBySlug: tenantProcedure.input(helpArticleSlugSchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;
    const include = {
      sections: { orderBy: { order: 'asc' as const } },
      // Count only the caller's own feedback: a built-in article is shared, and
      // feedback rows are written under each caller's tenantId, so an unscoped
      // count would leak other tenants' activity.
      _count: { select: { feedback: { where: { tenantId } } } },
    };

    let article = await ctx.prismaWithTenant.helpArticle.findUnique({
      where: { tenantId_slug: { tenantId, slug: input.slug } },
      include,
    });

    if (!article) {
      article = await ctx.prismaWithTenant.helpArticle.findFirst({
        where: { slug: input.slug, isSystem: true },
        include,
      });
    }

    if (!article) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    // DRAFT articles only visible to privileged users
    const isPrivileged = ctx.tenant.role === 'ADMIN' || ctx.tenant.role === 'MANAGER';
    if (article.status === 'DRAFT' && !isPrivileged) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    return {
      ...article,
      keywords: article.keywords as string[],
      relatedArticleIds: article.relatedArticleIds as string[],
      feedbackCount: article._count.feedback,
    };
  }),

  /**
   * Get a single article by id, including ordered sections.
   * Tenant-scoped; DRAFT articles are only visible to ADMIN/MANAGER.
   * Used by the admin editor (PG-181) where the route param is the article id.
   */
  getById: tenantProcedure.input(helpArticleIdSchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;

    const article = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.id, tenantId },
      include: {
        sections: { orderBy: { order: 'asc' } },
        _count: { select: { feedback: true } },
      },
    });

    if (!article) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    // DRAFT articles only visible to privileged users
    const isPrivileged = ctx.tenant.role === 'ADMIN' || ctx.tenant.role === 'MANAGER';
    if (article.status === 'DRAFT' && !isPrivileged) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    return {
      ...article,
      keywords: article.keywords as string[],
      relatedArticleIds: article.relatedArticleIds as string[],
      feedbackCount: article._count.feedback,
    };
  }),

  /**
   * Get articles by category. Defaults to PUBLISHED only.
   * Includes the caller's own tenant-authored articles AND every built-in
   * (system) article (#533) — never another tenant's authored content. A
   * built-in article shadowed by one of the caller's own (same slug) is omitted.
   */
  getByCategory: tenantProcedure.input(helpArticleCategorySchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;

    const isPrivileged = ctx.tenant.role === 'ADMIN' || ctx.tenant.role === 'MANAGER';
    // A tenant's own article wins over a built-in one with the same slug (see
    // getBySlug), so a built-in card whose slug the caller has already claimed
    // would open the tenant article instead. Hide those shadowed built-ins —
    // whatever the shadowing article's category or status (a draft still
    // shadows, since getBySlug resolves the caller's row first).
    const ownArticles = await ctx.prismaWithTenant.helpArticle.findMany({
      where: { tenantId },
      select: { slug: true },
    });
    const ownSlugs = ownArticles.map((a) => a.slug);

    const where: Record<string, unknown> = {
      OR: [{ tenantId }, { isSystem: true, slug: { notIn: ownSlugs } }],
      categoryId: input.categoryId,
    };
    // Only privileged users can see unpublished articles
    if (!input.includeUnpublished || !isPrivileged) {
      where.status = 'PUBLISHED';
    }

    const articles = await ctx.prismaWithTenant.helpArticle.findMany({
      where,
      select: {
        id: true,
        slug: true,
        title: true,
        excerpt: true,
        readTimeMinutes: true,
        order: true,
        status: true,
        publishedAt: true,
        keywords: true,
        relatedArticleIds: true,
        // Feedback count is per-tenant: built-in articles are shared across tenants.
        _count: { select: { feedback: { where: { tenantId } }, sections: true } },
      },
      orderBy: { order: 'asc' },
    });

    return articles.map((a) => ({
      ...a,
      keywords: a.keywords as string[],
      relatedArticleIds: a.relatedArticleIds as string[],
      feedbackCount: a._count.feedback,
      // IFC-302: the public category-listing card shows a "{n} sections" chip.
      // getByCategory omits the sections relation, so expose the count additively.
      sectionCount: a._count.sections,
    }));
  }),

  /**
   * Get related articles by resolving relatedArticleIds JSON array.
   * The source article, and every related article resolved from it, may be
   * either the caller's own tenant content or a built-in (system) one
   * (#533) — never another tenant's authored content.
   */
  getRelated: tenantProcedure.input(helpArticleIdSchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;
    const visibleToCaller = { OR: [{ tenantId }, { isSystem: true }] };

    const source = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.id, ...visibleToCaller },
      select: { relatedArticleIds: true },
    });

    if (!source) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    const relatedIds = source.relatedArticleIds as string[];
    if (relatedIds.length === 0) {
      return [];
    }

    // A built-in article shadowed by one of the caller's own (same slug) is
    // omitted, as in getByCategory: its /help-center/<slug> link would open the
    // tenant article (or 404 if that one is a draft) instead.
    const ownArticles = await ctx.prismaWithTenant.helpArticle.findMany({
      where: { tenantId },
      select: { slug: true },
    });
    const ownSlugs = ownArticles.map((a) => a.slug);

    return ctx.prismaWithTenant.helpArticle.findMany({
      where: {
        id: { in: relatedIds },
        OR: [{ tenantId }, { isSystem: true, slug: { notIn: ownSlugs } }],
        status: 'PUBLISHED',
      },
      select: {
        id: true,
        slug: true,
        title: true,
        excerpt: true,
        readTimeMinutes: true,
        categoryId: true,
      },
      take: 10, // match validator max (z.array(z.string()).max(10))
    });
  }),

  /**
   * Create a new help article with sections.
   * Requires ADMIN or MANAGER role.
   */
  create: tenantProcedure
    .input(createHelpArticleSchema)
    .mutation(async ({ ctx, input }): Promise<HelpArticleWithSectionsDto> => {
      assertAdminOrManager(ctx.tenant.role);
      const tenantId = ctx.tenant.tenantId;

      // Pre-check slug uniqueness for a clean error message
      const existing = await ctx.prismaWithTenant.helpArticle.findUnique({
        where: { tenantId_slug: { tenantId, slug: input.slug } },
        select: { id: true },
      });
      if (existing) {
        throw new TRPCError({
          code: 'CONFLICT',
          message: `Slug "${input.slug}" is already in use`,
        });
      }

      try {
        return await ctx.prismaWithTenant.helpArticle.create({
          data: {
            slug: input.slug,
            title: input.title,
            categoryId: input.categoryId,
            excerpt: input.excerpt,
            readTimeMinutes: input.readTimeMinutes,
            keywords: input.keywords,
            relatedArticleIds: input.relatedArticleIds,
            order: input.order,
            status: 'DRAFT',
            tenantId,
            sections: {
              createMany: {
                data: input.sections.map((s, i) => ({
                  heading: s.heading,
                  content: s.content,
                  blocks: s.blocks ?? undefined,
                  order: s.order ?? i,
                  tenantId,
                })),
              },
            },
          },
          include: { sections: { orderBy: { order: 'asc' } } },
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `Slug "${input.slug}" is already in use`,
          });
        }
        throw e;
      }
    }),

  /**
   * Update a help article. If sections are provided, replaces all sections.
   * Requires ADMIN or MANAGER role.
   */
  update: tenantProcedure
    .input(updateHelpArticleSchema)
    .mutation(async ({ ctx, input }): Promise<HelpArticleWithSectionsDto> => {
      assertAdminOrManager(ctx.tenant.role);
      const tenantId = ctx.tenant.tenantId;
      const { id, sections, ...articleFields } = input;

      const existing = await ctx.prismaWithTenant.helpArticle.findFirst({
        where: { id, tenantId },
        select: { id: true, slug: true },
      });
      if (!existing) {
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
      }

      // Slug conflict check (only if slug is changing)
      if (articleFields.slug && articleFields.slug !== existing.slug) {
        const slugConflict = await ctx.prismaWithTenant.helpArticle.findUnique({
          where: { tenantId_slug: { tenantId, slug: articleFields.slug } },
          select: { id: true },
        });
        if (slugConflict) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `Slug "${articleFields.slug}" is already in use`,
          });
        }
      }

      try {
        return await ctx.prismaWithTenant.$transaction(async (tx) => {
          // Replace sections if provided
          if (sections !== undefined) {
            await tx.articleSection.deleteMany({
              where: { articleId: id, tenantId },
            });
            if (sections.length > 0) {
              await tx.articleSection.createMany({
                data: sections.map((s, i) => ({
                  heading: s.heading,
                  content: s.content,
                  blocks: s.blocks ?? undefined,
                  order: s.order ?? i,
                  articleId: id,
                  tenantId,
                })),
              });
            }
          }

          // Build update data — only include provided fields
          const data: Record<string, unknown> = {};
          if (articleFields.slug !== undefined) data.slug = articleFields.slug;
          if (articleFields.title !== undefined) data.title = articleFields.title;
          if (articleFields.categoryId !== undefined) data.categoryId = articleFields.categoryId;
          if (articleFields.excerpt !== undefined) data.excerpt = articleFields.excerpt;
          if (articleFields.readTimeMinutes !== undefined)
            data.readTimeMinutes = articleFields.readTimeMinutes;
          if (articleFields.keywords !== undefined) data.keywords = articleFields.keywords;
          if (articleFields.relatedArticleIds !== undefined)
            data.relatedArticleIds = articleFields.relatedArticleIds;
          if (articleFields.order !== undefined) data.order = articleFields.order;

          await tx.helpArticle.updateMany({
            where: { id, tenantId },
            data,
          });
          // findUniqueOrThrow (not findUnique): the tenant-scoped updateMany above
          // is the authoritative write; if the row vanished (concurrent delete
          // after the pre-check) throw NOT_FOUND-equivalent rather than returning
          // null. Also keeps the return type non-nullable for callers.
          return tx.helpArticle.findUniqueOrThrow({
            where: { id },
            include: { sections: { orderBy: { order: 'asc' } } },
          });
        });
      } catch (e) {
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          throw new TRPCError({
            code: 'CONFLICT',
            message: `Slug "${articleFields.slug}" is already in use`,
          });
        }
        throw e;
      }
    }),

  /**
   * Delete a help article. Sections and feedback cascade-delete.
   * Requires ADMIN role.
   */
  delete: tenantProcedure.input(helpArticleIdSchema).mutation(async ({ ctx, input }) => {
    assertAdmin(ctx.tenant.role);
    const tenantId = ctx.tenant.tenantId;

    const existing = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.id, tenantId },
      select: { id: true },
    });
    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    await ctx.prismaWithTenant.helpArticle.deleteMany({
      where: { id: input.id, tenantId },
    });

    return { success: true };
  }),

  /**
   * Publish a DRAFT article. Sets status to PUBLISHED and publishedAt.
   * Requires ADMIN or MANAGER role.
   */
  publish: tenantProcedure.input(helpArticleIdSchema).mutation(async ({ ctx, input }) => {
    assertAdminOrManager(ctx.tenant.role);
    const tenantId = ctx.tenant.tenantId;

    const existing = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.id, tenantId },
      select: { id: true, status: true },
    });
    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }
    if (existing.status === 'PUBLISHED') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Article is already published',
      });
    }

    const publishedAt = new Date();
    await ctx.prismaWithTenant.helpArticle.updateMany({
      where: { id: input.id, tenantId },
      data: { status: 'PUBLISHED', publishedAt },
    });
    return { id: input.id, status: 'PUBLISHED' as const, publishedAt };
  }),

  /**
   * Unpublish a PUBLISHED article. Sets status to DRAFT and clears publishedAt.
   * Requires ADMIN or MANAGER role.
   */
  unpublish: tenantProcedure.input(helpArticleIdSchema).mutation(async ({ ctx, input }) => {
    assertAdminOrManager(ctx.tenant.role);
    const tenantId = ctx.tenant.tenantId;

    const existing = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.id, tenantId },
      select: { id: true, status: true },
    });
    if (!existing) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }
    if (existing.status === 'DRAFT') {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Article is already unpublished',
      });
    }

    await ctx.prismaWithTenant.helpArticle.updateMany({
      where: { id: input.id, tenantId },
      data: { status: 'DRAFT', publishedAt: null },
    });
    return { id: input.id, status: 'DRAFT' as const, publishedAt: null };
  }),

  // ─── Feedback (IFC-303) ─────────────────────────────────────────────────

  /**
   * Submit feedback for a help article.
   * Maps FeedbackValue ('helpful' | 'not_helpful') to boolean.
   */
  submitFeedback: tenantProcedure.input(submitFeedbackSchema).mutation(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;

    // The article may be the caller's own or a built-in (system) one (#533) —
    // never another tenant's authored content. The feedback row itself is
    // always written under the caller's own tenantId below, so per-tenant
    // feedback on shared built-in content stays segregated.
    const article = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.articleId, OR: [{ tenantId }, { isSystem: true }] },
      select: { id: true },
    });
    if (!article) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    const feedback = await ctx.prismaWithTenant.articleFeedback.create({
      data: {
        articleId: input.articleId,
        helpful: input.value === 'helpful',
        comment: input.comment,
        userId: ctx.tenant.userId,
        tenantId,
      },
    });

    return { id: feedback.id, helpful: feedback.helpful, createdAt: feedback.createdAt };
  }),

  /**
   * Get aggregated feedback stats for a help article.
   * Returns helpful count, not-helpful count, and total.
   */
  getFeedbackStats: tenantProcedure.input(getFeedbackStatsSchema).query(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;

    const [helpful, total] = await Promise.all([
      ctx.prismaWithTenant.articleFeedback.count({
        where: { articleId: input.articleId, tenantId, helpful: true },
      }),
      ctx.prismaWithTenant.articleFeedback.count({
        where: { articleId: input.articleId, tenantId },
      }),
    ]);

    return { helpful, notHelpful: total - helpful, total };
  }),

  // ─── Analytics Instrumentation (IFC-304 PR A) ────────────────────────────

  /**
   * Record a single article view.
   * Privacy-preserving: increments a per-tenant, per-day aggregate; no user or
   * session identity is retained. Atomic, and idempotent when an
   * `idempotencyKey` is supplied. Verifies the article belongs to the tenant so
   * bogus/cross-tenant ids cannot inflate counts.
   */
  recordView: tenantProcedure.input(recordViewSchema).mutation(async ({ ctx, input }) => {
    const tenantId = ctx.tenant.tenantId;

    // The article may be the caller's own or a built-in (system) one (#533) —
    // never another tenant's authored content. The view is always recorded
    // under the caller's own tenantId below, so analytics for shared
    // built-in content stay segregated per viewing tenant.
    const article = await ctx.prismaWithTenant.helpArticle.findFirst({
      where: { id: input.articleId, OR: [{ tenantId }, { isSystem: true }] },
      select: { id: true },
    });
    if (!article) {
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Article not found' });
    }

    const repo = new PrismaHelpArticleAnalyticsRepository(
      ctx.prismaWithTenant as unknown as PrismaClient
    );
    return repo.recordArticleView({
      tenantId,
      articleId: input.articleId,
      idempotencyKey: input.idempotencyKey,
    });
  }),

  /**
   * Record a search that returned no results.
   * The term is normalized + PII-redacted before storage (never the raw input);
   * terms that normalize to empty are silently ignored. Atomic, and idempotent
   * when an `idempotencyKey` is supplied.
   */
  recordSearchNoResult: tenantProcedure
    .input(recordSearchNoResultSchema)
    .mutation(async ({ ctx, input }) => {
      const tenantId = ctx.tenant.tenantId;

      const normalizedTerm = normalizeSearchTerm(input.term);
      if (!normalizedTerm) {
        return { recorded: false, deduped: false };
      }

      const repo = new PrismaHelpArticleAnalyticsRepository(
        ctx.prismaWithTenant as unknown as PrismaClient
      );
      return repo.recordSearchNoResult({
        tenantId,
        normalizedTerm,
        idempotencyKey: input.idempotencyKey,
        // Keyed hash of tenant, TERM and user (server secret): lets distinct readers of a term be
        // counted without storing who they are, and without linking one reader's terms together.
        readerKey: helpAnalyticsReaderKey(tenantId, normalizedTerm, ctx.tenant.userId),
        readerKeyId: helpAnalyticsReaderKeyId(),
      });
    }),

  // ─── Analytics Dashboard (IFC-304 PR B) ──────────────────────────────────

  /**
   * Article analytics for the admin dashboard: views over a window, the most and
   * least helpful articles (from articleFeedback), feedback counts and the most
   * frequent searches that found nothing. Tenant-scoped; ADMIN or MANAGER only.
   * Article titles resolve to the caller's own articles and built-in ones, never
   * another tenant's.
   */
  getAnalytics: tenantProcedure
    .input(getAnalyticsSchema)
    .query(async ({ ctx, input }): Promise<ArticleAnalyticsDto> => {
      assertAdminOrManager(ctx.tenant.role);
      const tenantId = ctx.tenant.tenantId;

      const repo = new PrismaHelpArticleAnalyticsRepository(
        ctx.prismaWithTenant as unknown as PrismaClient
      );
      return getArticleAnalytics(
        repo,
        (ids) =>
          ctx.prismaWithTenant.helpArticle.findMany({
            where: { id: { in: ids }, OR: [{ tenantId }, { isSystem: true }] },
            select: { id: true, title: true, slug: true },
          }),
        tenantId,
        input.days,
        new Date(),
        // Only readers recorded under the CURRENT key count; none when the server has no key.
        helpAnalyticsReaderKeyId() ?? NO_READER_KEY_ID
      );
    }),
});
