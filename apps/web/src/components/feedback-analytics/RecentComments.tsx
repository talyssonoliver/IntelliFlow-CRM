'use client';

/**
 * "What customers said" (MVP-012): the latest written answers in the selected period, newest
 * first, with the score each customer gave. Up to 20, from feedbackSurvey.recentComments.
 */
import { EmptyState } from '@intelliflow/ui';
import { api } from '@/lib/api';
import type { FeedbackDashboardFilters } from '@/lib/feedback-survey/types';

type Sentiment = 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | null;

const SCORE_TONE: Record<'POSITIVE' | 'NEUTRAL' | 'NEGATIVE', string> = {
  POSITIVE: 'bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-200',
  NEUTRAL: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-200',
  NEGATIVE: 'bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200',
};

const SCALE: Record<string, string> = { NPS: '/10', CSAT: '/5' };

function answeredOn(value: string | Date | null): string {
  if (!value) return '';
  return new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
}

export function RecentComments({ filters }: Readonly<{ filters: FeedbackDashboardFilters }>) {
  const { data, isLoading } = api.feedbackSurvey.recentComments.useQuery(filters, {
    placeholderData: (prev: unknown) => prev as never,
  });
  const rows = data ?? [];

  return (
    <section className="rounded-lg border bg-card p-6" aria-labelledby="recent-comments-title">
      <h3 id="recent-comments-title" className="mb-4 text-sm font-medium text-muted-foreground">
        What customers said
      </h3>
      {isLoading && rows.length === 0 && (
        <div className="h-24 animate-pulse rounded-md bg-muted" aria-hidden="true" />
      )}
      {!isLoading && rows.length === 0 && (
        <EmptyState
          entity="comments"
          title="No written answers yet"
          description="Comments customers add to their answer appear here."
          className="py-4"
          showCta={false}
        />
      )}
      {rows.length > 0 && (
        <ul className="divide-y">
          {rows.map((row) => {
            const tone = SCORE_TONE[(row.sentiment as Sentiment) ?? 'NEUTRAL'];
            return (
              <li key={row.id} className="flex gap-3 py-3 first:pt-0 last:pb-0">
                <span
                  className={`mt-0.5 inline-flex h-8 min-w-12 shrink-0 items-center justify-center rounded-md px-2 text-sm font-semibold ${tone}`}
                  aria-label={`${row.type} score ${row.score ?? '-'}${SCALE[row.type] ?? ''}`}
                >
                  {row.score ?? '-'}
                  <span className="text-xs font-normal opacity-70">{SCALE[row.type] ?? ''}</span>
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm">{row.comment}</p>
                  <p className="mt-1 text-xs text-muted-foreground">
                    {row.contactName} · {row.type} · {answeredOn(row.respondedAt)}
                  </p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
