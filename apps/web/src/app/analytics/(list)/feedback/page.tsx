'use client';

/**
 * Feedback Analytics Page - IFC-068
 *
 * Dashboard showing NPS, CSAT, CES metrics with trend charts,
 * sentiment analysis, and export capabilities.
 */

import { Suspense, lazy, useState, useCallback, useEffect, useMemo, type ReactNode } from 'react';
import { EmptyState } from '@intelliflow/ui';
import { PageHeader, type PageAction } from '@/components/shared/page-header';
import { SendSurveyDialog } from '@/components/feedback-analytics/SendSurveyDialog';
import { AutoSurveySettings } from '@/components/feedback-analytics/AutoSurveySettings';
import { RecentComments } from '@/components/feedback-analytics/RecentComments';
import { api } from '@/lib/api';
import { useFeedbackSurveyDashboard } from '@/lib/feedback-survey/hooks';
import type { FeedbackDashboardFilters } from '@/lib/feedback-survey/types';

const NpsGauge = lazy(() => import('@/components/feedback-analytics/NpsGauge'));
const NpsTrendChart = lazy(() => import('@/components/feedback-analytics/NpsTrendChart'));
const SentimentDistributionChart = lazy(
  () => import('@/components/feedback-analytics/SentimentDistributionChart')
);
const NpsBreakdownBar = lazy(() => import('@/components/feedback-analytics/NpsBreakdownBar'));

type PeriodKey = '7d' | '30d' | '90d' | 'ytd';
type SurveyTab = 'All' | 'NPS' | 'CSAT' | 'CES' | 'CUSTOM';

const DAYS: Record<'7d' | '30d' | '90d', number> = { '7d': 7, '30d': 30, '90d': 90 };

/** Start of a period, counted back from `now` (epoch ms). */
function periodStart(period: PeriodKey, now: number): Date {
  if (period === 'ytd') return new Date(new Date(now).getFullYear(), 0, 1);
  const d = new Date(now);
  d.setUTCDate(d.getUTCDate() - DAYS[period]);
  return d;
}

const PERIOD_LABELS: Record<PeriodKey, string> = {
  '7d': 'Last 7 days',
  '30d': 'Last 30 days',
  '90d': 'Last 90 days',
  ytd: 'Year to date',
};

function ChartSkeleton() {
  return <div className="h-64 animate-pulse rounded-lg border bg-muted" />;
}

/** The empty page names the survey type picked, so an empty CES tab does not read as no answers at all. */
function emptyCopy(tab: SurveyTab): { title: string; description: string } {
  if (tab === 'All') {
    return {
      title: 'No survey responses yet',
      description: 'Send a short NPS or CSAT question to a customer. Their answers fill this page.',
    };
  }
  return {
    title: `No ${tab} responses in this period`,
    description: 'Pick another survey type or period, or send a survey to a customer.',
  };
}

/**
 * True once both requests answered the current period and tab, and kept true while the minute tick
 * refetches the same period and tab (the tick only moves the window). A new period or tab starts
 * again, so an old result is never shown as the answer for it.
 */
function useSettledForFilters(filterKey: string, freshlySettled: boolean): boolean {
  const [settledFor, setSettledFor] = useState({ key: filterKey, settled: freshlySettled });
  if (settledFor.key !== filterKey) {
    setSettledFor({ key: filterKey, settled: freshlySettled });
  } else if (freshlySettled && !settledFor.settled) {
    setSettledFor({ key: filterKey, settled: true });
  }
  return freshlySettled || (settledFor.key === filterKey && settledFor.settled);
}

export default function FeedbackAnalyticsPage() {
  const [period, setPeriod] = useState<PeriodKey>('90d');
  const [surveyTab, setSurveyTab] = useState<SurveyTab>('All');
  const [sendOpen, setSendOpen] = useState(false);
  // A rolling period moves with the clock: once a minute its start is worked out again, so a page
  // left open never shows more than the selected days.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  // Built once per period/tab: a fresh `new Date()` on every render made a new query key each
  // render, so the query refetched, re-rendered and refetched again without end. There is no upper
  // bound: the window runs to "now" on the server at every poll, so a survey sent after the page
  // opened still counts once the customer answers.
  const filters = useMemo<FeedbackDashboardFilters>(
    () => ({
      dateFrom: periodStart(period, now),
      surveyType: surveyTab === 'All' ? undefined : surveyTab,
      granularity: (() => {
        if (period === '7d') return 'day';
        if (period === '30d') return 'week';
        return 'month';
      })() as 'day' | 'week' | 'month',
    }),
    [period, surveyTab, now]
  );

  const summary = useFeedbackSurveyDashboard(filters);
  const { data, isLoading, isError: summaryFailed } = summary;
  // The written answers have their own query (the same one RecentComments reads, so one request).
  // The page-wide empty message waits for both: an answer with a comment is never hidden because the
  // score summary has nothing to chart.
  const comments = api.feedbackSurvey.recentComments.useQuery(filters, {
    placeholderData: (prev: unknown) => prev as never,
  });
  const hasComments = (comments.data?.length ?? 0) > 0;
  // The minute tick only moves the window, so a result already settled for this period and tab
  // still answers it while the refetch runs: no skeleton flicker once a minute. A new period or tab
  // forgets it and waits for its own answer.
  const filterKey = `${period}|${surveyTab}`;
  const freshlySettled =
    comments.isSuccess && !comments.isPlaceholderData && !summary.isPlaceholderData;
  const settled = useSettledForFilters(filterKey, freshlySettled);

  const handleExportCSV = useCallback(() => {
    if (!data) return;
    // Dynamic import to avoid bundling export utils unnecessarily
    import('@/lib/export/csv')
      .then(({ exportToCSV }) => {
        const rows = data.trends.map((t) => ({
          Period: t.period,
          NPS: t.nps ?? '',
          CSAT: t.csat ?? '',
          CES: t.ces ?? '',
          Responses: t.responseCount,
        }));
        exportToCSV(rows, { filename: `feedback-analytics-${period}.csv` });
      })
      .catch((error) => {
        console.error('Failed to export feedback analytics CSV:', error);
      });
  }, [data, period]);

  const actions: PageAction[] = [
    { label: 'Send a survey', icon: 'send', variant: 'primary', onClick: () => setSendOpen(true) },
    {
      label: 'Export CSV',
      icon: 'download',
      variant: 'secondary',
      onClick: handleExportCSV,
      disabled: !data?.hasData,
    },
  ];

  const header = (
    <PageHeader
      breadcrumbs={[
        { label: 'Dashboard', href: '/dashboard' },
        { label: 'Analytics', href: '/analytics' },
      ]}
      title="Feedback Analytics"
      description="NPS, CSAT and customer comments from the surveys you send."
      actions={actions}
    >
      <label className="mt-3 inline-flex items-center gap-2 text-sm text-white/80">
        <span className="sr-only sm:not-sr-only">Period</span>
        <select
          aria-label="Period"
          value={period}
          onChange={(e) => setPeriod(e.target.value as PeriodKey)}
          className="rounded-md border border-white/20 bg-white/10 px-3 py-1.5 text-sm text-white"
        >
          {(Object.keys(PERIOD_LABELS) as PeriodKey[]).map((p) => (
            <option key={p} value={p} className="text-foreground">
              {PERIOD_LABELS[p]}
            </option>
          ))}
        </select>
      </label>
    </PageHeader>
  );

  const surveyTabs = (
    <div className="flex flex-wrap gap-2">
      {(['All', 'NPS', 'CSAT', 'CES', 'CUSTOM'] as const).map((tab) => (
        <button
          key={tab}
          onClick={() => setSurveyTab(tab)}
          className={`rounded-md px-3 py-1.5 text-sm font-medium transition-colors ${
            surveyTab === tab
              ? 'bg-primary text-primary-foreground'
              : 'border bg-card hover:bg-accent'
          }`}
        >
          {tab}
        </button>
      ))}
    </div>
  );

  if (isLoading) {
    return (
      <div className="space-y-6">
        {header}
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          <ChartSkeleton />
          <ChartSkeleton />
          <ChartSkeleton />
        </div>
        <ChartSkeleton />
        <SendSurveyDialog open={sendOpen} onOpenChange={setSendOpen} />
      </div>
    );
  }

  if (!data?.hasData) {
    // "No responses" is only said once both requests resolved for these filters. While the comments
    // are still loading (or only the previous filters' result is on screen) a skeleton shows, and
    // a failed request shows a retry instead of a false empty page.
    const failed = summaryFailed || comments.isError;
    let body: ReactNode;
    if (hasComments) {
      body = <RecentComments filters={filters} />;
    } else if (failed) {
      body = (
        <div role="alert" className="rounded-lg border bg-card p-6 text-center">
          <p className="mb-3 text-sm text-muted-foreground">
            The survey responses could not be loaded.
          </p>
          <button
            type="button"
            onClick={() => {
              // Whichever request failed is asked again; a new failure shows through the query state.
              if (summaryFailed) summary.refetch().catch(() => undefined);
              if (comments.isError) comments.refetch().catch(() => undefined);
            }}
            className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-accent"
          >
            Try again
          </button>
        </div>
      );
    } else if (settled) {
      body = (
        <EmptyState
          entity="insights"
          title={emptyCopy(surveyTab).title}
          description={emptyCopy(surveyTab).description}
          ctaLabel="Send a survey"
          onCtaClick={() => setSendOpen(true)}
        />
      );
    } else {
      body = <ChartSkeleton />;
    }
    return (
      <div className="space-y-6">
        {header}
        {surveyTab === 'All' ? null : surveyTabs}
        {body}
        <AutoSurveySettings />
        <SendSurveyDialog open={sendOpen} onOpenChange={setSendOpen} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {header}

      {surveyTabs}

      {/* Score Cards */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
        {data.nps && (
          <Suspense fallback={<ChartSkeleton />}>
            <NpsGauge score={data.nps.score} distribution={data.nps.distribution} />
          </Suspense>
        )}
        {data.csat && (
          <div className="flex flex-col items-center gap-2 rounded-lg border bg-card p-6">
            <h3 className="text-sm font-medium text-muted-foreground">CSAT Score</h3>
            <div className="text-5xl font-bold text-blue-600">{data.csat.score}%</div>
            <div className="text-sm text-muted-foreground">
              {data.csat.totalResponses} responses
            </div>
          </div>
        )}
        {data.ces && (
          <div className="flex flex-col items-center gap-2 rounded-lg border bg-card p-6">
            <h3 className="text-sm font-medium text-muted-foreground">CES Score</h3>
            <div className="text-5xl font-bold text-purple-600">{data.ces.score}</div>
            <div className="text-sm text-muted-foreground">{data.ces.totalResponses} responses</div>
          </div>
        )}
      </div>

      {/* Charts */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Suspense fallback={<ChartSkeleton />}>
          <NpsTrendChart trends={data.trends} granularity={filters.granularity} />
        </Suspense>
        {data.sentiment && (
          <Suspense fallback={<ChartSkeleton />}>
            <SentimentDistributionChart sentiment={data.sentiment} />
          </Suspense>
        )}
      </div>

      <RecentComments filters={filters} />

      {data.nps && (
        <Suspense fallback={<ChartSkeleton />}>
          <NpsBreakdownBar distribution={data.nps.distribution} />
        </Suspense>
      )}

      {/* Response Rates */}
      {data.responseRates.length > 0 && (
        <div className="rounded-lg border bg-card p-6">
          <h3 className="mb-4 text-sm font-medium text-muted-foreground">Response Rates</h3>
          <div className="space-y-3">
            {data.responseRates.map((rr) => (
              <div key={rr.type} className="flex items-center justify-between">
                <span className="text-sm font-medium">{rr.type}</span>
                <div className="flex items-center gap-3">
                  <div className="h-2 w-32 rounded-full bg-muted">
                    <div className="h-2 rounded-full bg-primary" style={{ width: `${rr.rate}%` }} />
                  </div>
                  <span className="text-sm text-muted-foreground">{rr.rate}%</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <AutoSurveySettings />
      <SendSurveyDialog open={sendOpen} onOpenChange={setSendOpen} />
    </div>
  );
}
