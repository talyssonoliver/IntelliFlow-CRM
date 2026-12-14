/**
 * Read side of help-article analytics (IFC-304 PR B).
 *
 * Assembles the admin dashboard from what the analytics repository measured:
 * per-day article views, per-day searches that found nothing, and reader
 * feedback (articleFeedback). Everything is read for one tenant. Views and
 * feedback on built-in (system) articles count too, because they are recorded
 * under the viewing tenant.
 */

import {
  analyticsWindowStart,
  helpfulnessPercent,
  MIN_TERM_SEARCHES_SHOWN,
  rankByHelpfulness,
  type AnalyticsWindowDays,
} from '@intelliflow/domain';
import type { HelpArticleAnalyticsRepository } from '@intelliflow/application';

const TOP_ARTICLES = 5;
const TOP_SEARCH_TERMS = 10;

export interface ArticleRef {
  id: string;
  title: string;
  slug: string;
}

export interface ArticleAnalyticsDto {
  periodDays: AnalyticsWindowDays;
  /** First day counted (UTC, inclusive), as YYYY-MM-DD. */
  since: string;
  totals: {
    views: number;
    feedback: number;
    helpful: number;
    /** Null when there is no feedback, so the UI never shows an invented 0%. */
    helpfulPct: number | null;
    searchesWithNoResult: number;
  };
  topViewed: Array<ArticleRef & { views: number }>;
  mostHelpful: Array<ArticleRef & FeedbackFigures>;
  leastHelpful: Array<ArticleRef & FeedbackFigures>;
  noResultSearches: Array<{ term: string; searches: number }>;
}

interface FeedbackFigures {
  helpful: number;
  notHelpful: number;
  total: number;
  helpfulPct: number;
}

/** Titles of the articles a tenant may see: its own and the built-in ones. */
export type FindVisibleArticles = (ids: string[]) => Promise<ArticleRef[]>;

export async function getArticleAnalytics(
  repo: HelpArticleAnalyticsRepository,
  findVisibleArticles: FindVisibleArticles,
  tenantId: string,
  periodDays: AnalyticsWindowDays,
  now: Date = new Date()
): Promise<ArticleAnalyticsDto> {
  const since = analyticsWindowStart(now, periodDays);

  const [views, feedback, terms, searchesWithNoResult] = await Promise.all([
    repo.getViewTotalsByArticle(tenantId, since),
    repo.getFeedbackTotalsByArticle(tenantId, since),
    repo.getNoResultSearchTerms(tenantId, since, TOP_SEARCH_TERMS),
    repo.countNoResultSearches(tenantId, since),
  ]);

  const ids = [...new Set([...views.map((v) => v.articleId), ...feedback.map((f) => f.articleId)])];
  const articles = ids.length > 0 ? await findVisibleArticles(ids) : [];
  const byId = new Map(articles.map((a) => [a.id, a]));

  const topViewed = views
    .filter((v) => byId.has(v.articleId))
    .slice(0, TOP_ARTICLES)
    .map((v) => ({ ...byId.get(v.articleId)!, views: v.views }));

  const { top, bottom } = rankByHelpfulness(
    feedback.filter((f) => byId.has(f.articleId)),
    TOP_ARTICLES
  );
  const withArticle = ({ articleId, helpful, notHelpful, total, helpfulPct }: (typeof top)[0]) => ({
    ...byId.get(articleId)!,
    helpful,
    notHelpful,
    total,
    helpfulPct,
  });

  const feedbackTotal = feedback.reduce((sum, f) => sum + f.total, 0);
  const helpfulTotal = feedback.reduce((sum, f) => sum + f.helpful, 0);

  return {
    periodDays,
    since: since.toISOString().slice(0, 10),
    totals: {
      views: views.reduce((sum, v) => sum + v.views, 0),
      feedback: feedbackTotal,
      helpful: helpfulTotal,
      helpfulPct: helpfulnessPercent(helpfulTotal, feedbackTotal),
      searchesWithNoResult,
    },
    topViewed,
    mostHelpful: top.map(withArticle),
    leastHelpful: bottom.map(withArticle),
    // A term searched once or twice may be one reader's typed name: never shown.
    noResultSearches: terms.filter((t) => t.searches >= MIN_TERM_SEARCHES_SHOWN),
  };
}
