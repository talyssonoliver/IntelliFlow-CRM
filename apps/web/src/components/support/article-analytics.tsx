'use client';

/**
 * Help-center analytics for admins and managers (IFC-304 PR B).
 *
 * Shows what helpArticle.getAnalytics measured for the chosen period: article
 * views, reader feedback and the searches that found nothing. Every figure comes
 * from recorded data. A figure with nothing behind it reads as a dash or a plain
 * sentence, never as an invented 0%.
 */

import * as React from 'react';
import Link from 'next/link';
import { Button, EmptyState } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';

export const PERIODS = [7, 30, 90] as const;
type Period = (typeof PERIODS)[number];

interface ArticleRef {
  id: string;
  title: string;
  slug: string;
}

interface FeedbackFigures {
  helpful: number;
  notHelpful: number;
  total: number;
  helpfulPct: number;
}

/** What helpArticle.getAnalytics returns. */
export interface ArticleAnalyticsData {
  periodDays: number;
  since: string;
  totals: {
    views: number;
    feedback: number;
    helpful: number;
    helpfulPct: number | null;
    searchesWithNoResult: number;
  };
  topViewed: Array<ArticleRef & { views: number }>;
  mostHelpful: Array<ArticleRef & FeedbackFigures>;
  leastHelpful: Array<ArticleRef & FeedbackFigures>;
  noResultSearches: Array<{ term: string; searches: number }>;
}

const numberFormat = new Intl.NumberFormat('en-GB');
const fmt = (n: number) => numberFormat.format(n);

/** "14 Nov 2026" from "2026-11-14", read as a UTC date. */
export function formatSince(day: string): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

function Stat({
  icon,
  label,
  value,
  note,
}: Readonly<{ icon: string; label: string; value: string; note?: string }>) {
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <dt className="flex items-center gap-1.5 text-sm text-muted-foreground">
        <span className="material-symbols-outlined text-base" aria-hidden="true">
          {icon}
        </span>
        {label}
      </dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums text-foreground">{value}</dd>
      {note && <dd className="mt-0.5 text-xs text-muted-foreground">{note}</dd>}
    </div>
  );
}

interface Column<Row> {
  header: string;
  cell: (row: Row) => React.ReactNode;
  numeric?: boolean;
}

function RankTable<Row extends { key: string }>({
  title,
  caption,
  rows,
  columns,
  empty,
}: Readonly<{
  title: string;
  caption: string;
  rows: Row[];
  columns: Column<Row>[];
  empty: string;
}>) {
  return (
    <section>
      <h3 className="mb-2 text-sm font-medium text-foreground">{title}</h3>
      {rows.length === 0 ? (
        <p className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
          {empty}
        </p>
      ) : (
        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-sm">
            <caption className="sr-only">{caption}</caption>
            <thead>
              <tr className="border-b border-border bg-muted/50 text-left text-xs text-muted-foreground">
                {columns.map((c) => (
                  <th
                    key={c.header}
                    scope="col"
                    className={`px-3 py-2 font-medium ${c.numeric ? 'text-right' : ''}`}
                  >
                    {c.header}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.key} className="border-b border-border last:border-0">
                  {columns.map((c) => (
                    <td
                      key={c.header}
                      className={`px-3 py-2 ${c.numeric ? 'text-right tabular-nums' : ''}`}
                    >
                      {c.cell(row)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

const articleColumn: Column<ArticleRef> = {
  header: 'Article',
  cell: (r) => (
    <Link
      href={`/help-center/${r.slug}`}
      className="rounded-sm text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {r.title}
    </Link>
  ),
};

function hasNoActivity(data: ArticleAnalyticsData): boolean {
  const { totals } = data;
  return (
    totals.views === 0 &&
    totals.feedback === 0 &&
    totals.searchesWithNoResult === 0 &&
    data.noResultSearches.length === 0
  );
}

export function ArticleAnalyticsView({ data }: Readonly<{ data: ArticleAnalyticsData }>) {
  const { totals } = data;
  const period = `in the last ${data.periodDays} days`;

  if (hasNoActivity(data)) {
    return (
      <EmptyState
        entity="insights"
        showCta={false}
        title="No help-center activity recorded yet"
        description={`Nobody has opened an article, left feedback or searched for something that was not found ${period}. Figures appear here as readers use the help center.`}
      />
    );
  }

  return (
    <div className="space-y-6">
      <p className="text-xs text-muted-foreground">
        Showing the last {data.periodDays} days, from {formatSince(data.since)}. Views and searches
        are counted per day; no reader is identified.
      </p>

      <dl className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat icon="visibility" label="Article views" value={fmt(totals.views)} />
        <Stat icon="rate_review" label="Feedback received" value={fmt(totals.feedback)} />
        <Stat
          icon="thumb_up"
          label="Found it helpful"
          value={totals.helpfulPct === null ? '—' : `${totals.helpfulPct}%`}
          note={
            totals.helpfulPct === null
              ? 'No feedback yet'
              : `${fmt(totals.helpful)} of ${fmt(totals.feedback)} responses`
          }
        />
        <Stat
          icon="search_off"
          label="Searches with no result"
          value={fmt(totals.searchesWithNoResult)}
        />
      </dl>

      <div className="grid gap-6 lg:grid-cols-2">
        <RankTable
          title="Most viewed"
          caption="Most viewed articles"
          rows={data.topViewed.map((r) => ({ ...r, key: r.id }))}
          columns={[articleColumn, { header: 'Views', cell: (r) => fmt(r.views), numeric: true }]}
          empty={`No article views recorded ${period}.`}
        />
        <RankTable
          title="Searches that found nothing"
          caption="Searches that found nothing"
          rows={data.noResultSearches.map((r) => ({ ...r, key: r.term }))}
          columns={[
            { header: 'Search', cell: (r) => r.term },
            { header: 'Times', cell: (r) => fmt(r.searches), numeric: true },
          ]}
          empty={`No search came back empty ${period}.`}
        />
        <RankTable
          title="Most helpful"
          caption="Most helpful articles"
          rows={data.mostHelpful.map((r) => ({ ...r, key: r.id }))}
          columns={[
            articleColumn,
            { header: 'Responses', cell: (r) => fmt(r.total), numeric: true },
            { header: 'Helpful', cell: (r) => `${r.helpfulPct}%`, numeric: true },
          ]}
          empty={`No reader has marked an article helpful ${period}.`}
        />
        <RankTable
          title="Least helpful"
          caption="Least helpful articles"
          rows={data.leastHelpful.map((r) => ({ ...r, key: r.id }))}
          columns={[
            articleColumn,
            { header: 'Responses', cell: (r) => fmt(r.total), numeric: true },
            { header: 'Helpful', cell: (r) => `${r.helpfulPct}%`, numeric: true },
          ]}
          empty={`No reader has marked an article unhelpful ${period}.`}
        />
      </div>
    </div>
  );
}

export function ArticleAnalytics() {
  const [days, setDays] = React.useState<Period>(30);
  const { data, isLoading, isError, refetch } = trpc.helpArticle.getAnalytics.useQuery(
    { days },
    { refetchOnWindowFocus: false }
  );

  return (
    <div className="space-y-4">
      <fieldset className="m-0 flex flex-wrap items-center gap-2 border-0 p-0">
        <legend className="sr-only">Period</legend>
        {PERIODS.map((p) => (
          <Button
            key={p}
            type="button"
            size="sm"
            variant={days === p ? 'default' : 'outline'}
            aria-pressed={days === p}
            onClick={() => setDays(p)}
          >
            {p} days
          </Button>
        ))}
      </fieldset>

      {isLoading && (
        <output className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="material-symbols-outlined animate-spin text-base" aria-hidden="true">
            progress_activity
          </span>{' '}
          Loading analytics…
        </output>
      )}

      {!isLoading && (isError || !data) && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-foreground">
          <span className="material-symbols-outlined text-base text-destructive" aria-hidden="true">
            error
          </span>
          <span>The analytics could not be loaded.</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void refetch()}>
            Try again
          </Button>
        </div>
      )}

      {!isLoading && data && <ArticleAnalyticsView data={data} />}
    </div>
  );
}
