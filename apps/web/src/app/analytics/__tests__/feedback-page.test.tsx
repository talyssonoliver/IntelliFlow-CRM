/**
 * Feedback Analytics Page Tests - IFC-068
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';

// Mock Recharts
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div data-testid="responsive-container">{children}</div>
  ),
  BarChart: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div data-testid="bar-chart">{children}</div>
  ),
  Bar: () => <div data-testid="bar" />,
  LineChart: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div data-testid="line-chart">{children}</div>
  ),
  Line: () => <div data-testid="line" />,
  PieChart: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div data-testid="pie-chart">{children}</div>
  ),
  Pie: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div data-testid="pie">{children}</div>
  ),
  Cell: () => <div data-testid="cell" />,
  AreaChart: ({ children }: Readonly<{ children: React.ReactNode }>) => (
    <div data-testid="area-chart">{children}</div>
  ),
  Area: () => <div data-testid="area" />,
  XAxis: () => <div data-testid="x-axis" />,
  YAxis: () => <div data-testid="y-axis" />,
  CartesianGrid: () => <div data-testid="cartesian-grid" />,
  Tooltip: () => <div data-testid="tooltip" />,
  Legend: () => <div data-testid="legend" />,
}));

// Mock hooks
const mockDashboardData = {
  data: undefined as unknown,
  isLoading: false,
  isError: false,
  isPlaceholderData: false,
  refetch: vi.fn(),
};

const dashboardFilters: unknown[] = [];
vi.mock('@/lib/feedback-survey/hooks', () => ({
  useFeedbackSurveyDashboard: (filters: unknown) => {
    dashboardFilters.push(filters);
    return mockDashboardData;
  },
}));
// The written answers come from their own query; the page asks it too, to decide on the empty page.
const mockComments = {
  data: [] as unknown[] | undefined,
  isLoading: false,
  isSuccess: true,
  isError: false,
  isPlaceholderData: false,
  refetch: () => {},
};
vi.mock('@/lib/api', () => ({
  api: { feedbackSurvey: { recentComments: { useQuery: () => mockComments } } },
}));
vi.mock('@/components/feedback-analytics/RecentComments', () => ({
  RecentComments: () => <div data-testid="recent-comments" />,
}));

// The send dialog and settings card talk to tRPC; they have their own tests.
vi.mock('@/components/feedback-analytics/SendSurveyDialog', () => ({
  SendSurveyDialog: ({ open }: { open: boolean }) =>
    open ? <div data-testid="send-dialog">Send survey dialog</div> : null,
}));
vi.mock('@/components/feedback-analytics/AutoSurveySettings', () => ({
  AutoSurveySettings: () => <div data-testid="auto-survey-settings" />,
}));

// Mock export utilities
vi.mock('@/lib/export/csv', () => ({
  exportToCSV: vi.fn(),
}));

// Import after mocks
const { default: FeedbackAnalyticsPage } = await import('../(list)/feedback/page');

describe('FeedbackAnalyticsPage', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mockDashboardData.data = undefined;
    mockDashboardData.isLoading = false;
    mockDashboardData.isError = false;
    mockDashboardData.isPlaceholderData = false;
    mockComments.data = [];
    mockComments.isLoading = false;
    mockComments.isSuccess = true;
    mockComments.isError = false;
    mockComments.isPlaceholderData = false;
  });

  it('keeps the same query filters across re-renders, so the stats do not refetch in a loop', () => {
    dashboardFilters.length = 0;
    mockDashboardData.isLoading = true;
    const { rerender } = render(<FeedbackAnalyticsPage />);
    rerender(<FeedbackAnalyticsPage />);
    rerender(<FeedbackAnalyticsPage />);
    expect(dashboardFilters.length).toBeGreaterThanOrEqual(3);
    expect(new Set(dashboardFilters).size).toBe(1);
  });

  it('has no upper date bound, so a survey sent after the page opened still counts', () => {
    dashboardFilters.length = 0;
    mockDashboardData.isLoading = true;
    render(<FeedbackAnalyticsPage />);
    const filters = dashboardFilters[0] as { dateFrom?: Date; dateTo?: Date };
    expect(filters.dateFrom).toBeInstanceOf(Date);
    expect(filters.dateTo).toBeUndefined();
  });

  it('moves the start of a rolling period forward while the page stays open', () => {
    vi.useFakeTimers();
    try {
      dashboardFilters.length = 0;
      mockDashboardData.isLoading = true;
      render(<FeedbackAnalyticsPage />);
      const first = (dashboardFilters.at(-1) as { dateFrom: Date }).dateFrom.getTime();
      act(() => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      const later = (dashboardFilters.at(-1) as { dateFrom: Date }).dateFrom.getTime();
      expect(later - first).toBeGreaterThanOrEqual(4 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders loading skeleton during data fetch', () => {
    mockDashboardData.isLoading = true;
    mockDashboardData.data = undefined;

    render(<FeedbackAnalyticsPage />);

    expect(screen.getByText('Feedback Analytics')).toBeInTheDocument();
  });

  it('renders "No responses yet" when hasData: false', () => {
    mockDashboardData.data = {
      hasData: false,
      nps: null,
      csat: null,
      ces: null,
      sentiment: null,
      trends: [],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    expect(screen.getByText('No survey responses yet')).toBeInTheDocument();
  });

  const NO_SUMMARY = {
    hasData: false,
    nps: null,
    csat: null,
    ces: null,
    sentiment: null,
    trends: [],
    responseRates: [],
  };

  it('still shows written answers the endpoint returns when the score summary has no data', () => {
    mockDashboardData.data = NO_SUMMARY;
    mockComments.data = [{ id: 's1', comment: 'Quick and clear.' }];
    render(<FeedbackAnalyticsPage />);
    expect(screen.getByTestId('recent-comments')).toBeInTheDocument();
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
    expect(screen.getByTestId('auto-survey-settings')).toBeInTheDocument();
  });

  it('shows the page-wide empty message only once both the summary and the comments are empty', () => {
    mockDashboardData.data = NO_SUMMARY;
    mockComments.isLoading = true;
    mockComments.isSuccess = false;
    mockComments.data = undefined;
    const { rerender } = render(<FeedbackAnalyticsPage />);
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
    mockComments.isLoading = false;
    mockComments.isSuccess = true;
    mockComments.data = [];
    rerender(<FeedbackAnalyticsPage />);
    expect(screen.getByText('No survey responses yet')).toBeInTheDocument();
    expect(screen.queryByTestId('recent-comments')).not.toBeInTheDocument();
  });

  it('does not say there are no responses while the comments are placeholder data for old filters', () => {
    mockDashboardData.data = NO_SUMMARY;
    // TanStack reports success with the previous (empty) result while the new filters load.
    mockComments.isPlaceholderData = true;
    render(<FeedbackAnalyticsPage />);
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
  });

  it('does not say there are no responses while the summary is placeholder data for old filters', () => {
    mockDashboardData.data = NO_SUMMARY;
    mockDashboardData.isPlaceholderData = true;
    render(<FeedbackAnalyticsPage />);
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
  });

  it('keeps the survey-type tabs on a tab with no answers, so the user can go back to All', () => {
    mockDashboardData.data = { ...NO_SUMMARY, hasData: true };
    const { rerender } = render(<FeedbackAnalyticsPage />);
    fireEvent.click(screen.getByRole('button', { name: 'CES' }));
    mockDashboardData.data = NO_SUMMARY;
    rerender(<FeedbackAnalyticsPage />);

    expect(screen.getByText('No CES responses in this period')).toBeInTheDocument();
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
    dashboardFilters.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    const filters = dashboardFilters.at(-1) as { surveyType?: string };
    expect(filters.surveyType).toBeUndefined();
  });

  it('keeps the empty message while a clock tick refetches the same period and tab', () => {
    mockDashboardData.data = NO_SUMMARY;
    const { rerender } = render(<FeedbackAnalyticsPage />);
    expect(screen.getByText('No survey responses yet')).toBeInTheDocument();

    // The minute tick gives the queries a new key; TanStack serves the last result as placeholder.
    mockComments.isPlaceholderData = true;
    mockDashboardData.isPlaceholderData = true;
    rerender(<FeedbackAnalyticsPage />);
    expect(screen.getByText('No survey responses yet')).toBeInTheDocument();

    // A new period is a real change: the old empty result is not shown as the answer for it.
    fireEvent.change(screen.getByLabelText('Period'), { target: { value: '30d' } });
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
  });

  it('Try again refetches the summary when only the summary failed', () => {
    mockDashboardData.data = NO_SUMMARY;
    mockDashboardData.isError = true;
    const commentsRefetch = vi.fn();
    mockComments.refetch = commentsRefetch;
    render(<FeedbackAnalyticsPage />);
    fireEvent.click(screen.getByRole('button', { name: /try again/i }));
    expect(mockDashboardData.refetch).toHaveBeenCalledOnce();
    expect(commentsRefetch).not.toHaveBeenCalled();
  });

  it('shows an error with a retry, not the empty message, when the comments request failed', () => {
    mockDashboardData.data = NO_SUMMARY;
    mockComments.isError = true;
    mockComments.isSuccess = false;
    mockComments.data = undefined;
    render(<FeedbackAnalyticsPage />);
    expect(screen.queryByText('No survey responses yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });

  it('shows the shared hero with breadcrumbs, and the empty state offers "Send a survey"', () => {
    mockDashboardData.data = {
      hasData: false,
      nps: null,
      csat: null,
      ces: null,
      sentiment: null,
      trends: [],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    expect(
      screen.getByRole('heading', { level: 1, name: 'Feedback Analytics' })
    ).toBeInTheDocument();
    expect(screen.getAllByText('Dashboard').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Analytics').length).toBeGreaterThan(0);
    expect(screen.getByTestId('auto-survey-settings')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Send a survey' }));
    expect(screen.getByTestId('send-dialog')).toBeInTheDocument();
  });

  it('renders NPS gauge when data is available', async () => {
    mockDashboardData.data = {
      hasData: true,
      nps: { score: 42, distribution: { promoters: 5, passives: 3, detractors: 2, total: 10 } },
      csat: null,
      ces: null,
      sentiment: { positive: 6, neutral: 2, negative: 2, total: 10 },
      trends: [{ period: '2025-01', nps: 40, csat: null, ces: null, responseCount: 10 }],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    // Wait for the dashboard to render its data (the default 1 s window elapses under load).
    await waitFor(
      () => {
        expect(screen.getByText('Net Promoter Score')).toBeInTheDocument();
      },
      { timeout: 10_000 }
    );
    expect(await screen.findByText('+42', undefined, { timeout: 10_000 })).toBeInTheDocument();
  });

  it('renders period selector (7d/30d/90d/ytd) and is interactive', () => {
    mockDashboardData.data = {
      hasData: true,
      nps: null,
      csat: null,
      ces: null,
      sentiment: null,
      trends: [],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    const picker = screen.getByLabelText('Period') as HTMLSelectElement;
    expect(Array.from(picker.options).map((o) => o.value)).toEqual(['7d', '30d', '90d', 'ytd']);
    expect(picker.value).toBe('90d');

    fireEvent.change(picker, { target: { value: '30d' } });
    expect(picker.value).toBe('30d');
  });

  it('renders survey type tabs (NPS/CSAT/CES/CUSTOM/All)', () => {
    mockDashboardData.data = {
      hasData: true,
      nps: null,
      csat: null,
      ces: null,
      sentiment: null,
      trends: [],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    expect(screen.getByText('All')).toBeInTheDocument();
    expect(screen.getByText('NPS')).toBeInTheDocument();
    expect(screen.getByText('CSAT')).toBeInTheDocument();
    expect(screen.getByText('CES')).toBeInTheDocument();
    expect(screen.getByText('CUSTOM')).toBeInTheDocument();
  });

  it('renders export button', () => {
    mockDashboardData.data = {
      hasData: true,
      nps: null,
      csat: null,
      ces: null,
      sentiment: null,
      trends: [],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    expect(screen.getAllByText('Export CSV').length).toBeGreaterThan(0);
  });

  it('renders CSAT and CES scores when available', () => {
    mockDashboardData.data = {
      hasData: true,
      nps: null,
      csat: { score: 80, totalResponses: 25 },
      ces: { score: 4.2, totalResponses: 15 },
      sentiment: null,
      trends: [],
      responseRates: [],
    };

    render(<FeedbackAnalyticsPage />);

    expect(screen.getByText('CSAT Score')).toBeInTheDocument();
    expect(screen.getByText('80%')).toBeInTheDocument();
    expect(screen.getByText('CES Score')).toBeInTheDocument();
    expect(screen.getByText('4.2')).toBeInTheDocument();
  });

  it('renders response rates when available', () => {
    mockDashboardData.data = {
      hasData: true,
      nps: null,
      csat: null,
      ces: null,
      sentiment: null,
      trends: [],
      responseRates: [{ type: 'NPS', sent: 100, responded: 75, rate: 75 }],
    };

    render(<FeedbackAnalyticsPage />);

    expect(screen.getByText('Response Rates')).toBeInTheDocument();
    expect(screen.getByText('75%')).toBeInTheDocument();
  });
});
