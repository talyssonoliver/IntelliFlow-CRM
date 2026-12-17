import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

interface QueryState {
  data: unknown;
  isLoading: boolean;
  isError: boolean;
  refetch: ReturnType<typeof vi.fn>;
}

const query: QueryState = { data: undefined, isLoading: false, isError: false, refetch: vi.fn() };
const useQuery = vi.fn((_input?: unknown, _opts?: unknown) => query);

vi.mock('@/lib/trpc', () => ({
  trpc: { helpArticle: { getAnalytics: { useQuery: (...a: unknown[]) => useQuery(...a) } } },
}));

import { ArticleAnalytics, ArticleAnalyticsView, formatSince } from '../article-analytics';

const DATA = {
  periodDays: 30,
  since: '2026-11-14',
  totals: { views: 1250, feedback: 14, helpful: 10, helpfulPct: 71, searchesWithNoResult: 9 },
  topViewed: [
    { id: 'a1', title: 'Getting started', slug: 'getting-started', views: 800 },
    { id: 'a2', title: 'Billing', slug: 'billing', views: 450 },
  ],
  mostHelpful: [
    {
      id: 'a1',
      title: 'Getting started',
      slug: 'getting-started',
      helpful: 9,
      notHelpful: 1,
      total: 10,
      helpfulPct: 90,
    },
  ],
  leastHelpful: [
    {
      id: 'a2',
      title: 'Billing',
      slug: 'billing',
      helpful: 1,
      notHelpful: 3,
      total: 4,
      helpfulPct: 25,
    },
  ],
  noResultSearches: [
    { term: 'refunds', searches: 5 },
    { term: 'sso', searches: 2 },
  ],
};

const EMPTY = {
  periodDays: 30,
  since: '2026-11-14',
  totals: { views: 0, feedback: 0, helpful: 0, helpfulPct: null, searchesWithNoResult: 0 },
  topViewed: [],
  mostHelpful: [],
  leastHelpful: [],
  noResultSearches: [],
};

beforeEach(() => {
  query.data = undefined;
  query.isLoading = false;
  query.isError = false;
  query.refetch = vi.fn();
  useQuery.mockClear();
});

describe('formatSince', () => {
  it('writes a UTC day the British way', () => {
    expect(formatSince('2026-11-14')).toBe('14 Nov 2026');
    expect(formatSince('2026-12-01')).toBe('1 Dec 2026');
  });
});

describe('ArticleAnalyticsView', () => {
  it('shows each measured figure', () => {
    render(<ArticleAnalyticsView data={DATA} />);

    expect(screen.getByText('1,250')).toBeInTheDocument();
    expect(screen.getByText('71%')).toBeInTheDocument();
    expect(screen.getByText('14')).toBeInTheDocument();
    expect(screen.getByText('9')).toBeInTheDocument();
  });

  it('states the window it describes', () => {
    render(<ArticleAnalyticsView data={DATA} />);
    expect(screen.getByText(/last 30 days, from 14 Nov 2026/i)).toBeInTheDocument();
  });

  it('lists the most viewed articles as a table with a caption and headers', () => {
    render(<ArticleAnalyticsView data={DATA} />);

    const table = screen.getByRole('table', { name: /most viewed articles/i });
    expect(within(table).getByRole('columnheader', { name: 'Article' })).toBeInTheDocument();
    expect(within(table).getByRole('columnheader', { name: 'Views' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: 'Getting started' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: '800' })).toBeInTheDocument();
  });

  it('links an article to its help page', () => {
    render(<ArticleAnalyticsView data={DATA} />);
    const table = screen.getByRole('table', { name: /most viewed articles/i });
    expect(within(table).getByRole('link', { name: 'Getting started' })).toHaveAttribute(
      'href',
      '/help-center/getting-started'
    );
  });

  it('lists the most and least helpful articles with their share and responses', () => {
    render(<ArticleAnalyticsView data={DATA} />);

    const best = screen.getByRole('table', { name: /most helpful articles/i });
    expect(within(best).getByRole('cell', { name: '90%' })).toBeInTheDocument();
    expect(within(best).getByRole('cell', { name: '10' })).toBeInTheDocument();

    const worst = screen.getByRole('table', { name: /least helpful articles/i });
    expect(within(worst).getByRole('cell', { name: '25%' })).toBeInTheDocument();
    expect(within(worst).getByRole('cell', { name: '4' })).toBeInTheDocument();
  });

  it('lists the searches that found nothing', () => {
    render(<ArticleAnalyticsView data={DATA} />);

    const table = screen.getByRole('table', { name: /searches that found nothing/i });
    expect(within(table).getByRole('cell', { name: 'refunds' })).toBeInTheDocument();
    expect(within(table).getByRole('cell', { name: '5' })).toBeInTheDocument();
  });

  it('shows a dash, not 0%, when nobody has left feedback', () => {
    render(
      <ArticleAnalyticsView
        data={{ ...DATA, totals: { ...DATA.totals, feedback: 0, helpful: 0, helpfulPct: null } }}
      />
    );
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.getByText('No feedback yet')).toBeInTheDocument();
  });

  it('says so in each list that has no rows, without a table', () => {
    render(
      <ArticleAnalyticsView
        data={{ ...DATA, mostHelpful: [], leastHelpful: [], noResultSearches: [] }}
      />
    );
    expect(screen.queryByRole('table', { name: /most helpful articles/i })).not.toBeInTheDocument();
    expect(screen.getByText(/no reader has marked an article helpful/i)).toBeInTheDocument();
    expect(screen.getByText(/no reader has marked an article unhelpful/i)).toBeInTheDocument();
    expect(screen.getByText(/no search came back empty/i)).toBeInTheDocument();
  });

  it('uses the repo empty state, not figures, when nothing has been recorded', () => {
    render(<ArticleAnalyticsView data={EMPTY} />);

    expect(screen.getByText(/no help-center activity recorded yet/i)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
  });

  it('hides decorative icons from assistive technology', () => {
    const { container } = render(<ArticleAnalyticsView data={DATA} />);
    const icons = container.querySelectorAll('.material-symbols-outlined');
    expect(icons.length).toBeGreaterThan(0);
    icons.forEach((icon) => expect(icon).toHaveAttribute('aria-hidden', 'true'));
  });

  it('gives each list a heading so the page can be navigated by heading', () => {
    render(<ArticleAnalyticsView data={DATA} />);
    expect(screen.getAllByRole('heading', { level: 3 }).length).toBe(4);
  });
});

describe('ArticleAnalytics', () => {
  it('asks for 30 days first', () => {
    query.data = DATA;
    render(<ArticleAnalytics />);
    expect(useQuery).toHaveBeenCalledWith({ days: 30 }, expect.anything());
  });

  it('does not refetch on every window focus (a dashboard, not a feed)', () => {
    query.data = DATA;
    render(<ArticleAnalytics />);
    expect(useQuery.mock.calls[0][1]).toMatchObject({ refetchOnWindowFocus: false });
  });

  it('marks the chosen period as pressed and switches period on click', async () => {
    const user = userEvent.setup();
    query.data = DATA;
    render(<ArticleAnalytics />);

    const group = screen.getByRole('group', { name: /period/i });
    expect(within(group).getByRole('button', { name: '30 days' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(within(group).getByRole('button', { name: '7 days' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );

    await user.click(within(group).getByRole('button', { name: '7 days' }));

    expect(useQuery).toHaveBeenLastCalledWith({ days: 7 }, expect.anything());
    expect(within(group).getByRole('button', { name: '7 days' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });

  it('offers 7, 30 and 90 days', () => {
    query.data = DATA;
    render(<ArticleAnalytics />);
    const group = screen.getByRole('group', { name: /period/i });
    expect(
      within(group)
        .getAllByRole('button')
        .map((b) => b.textContent)
    ).toEqual(['7 days', '30 days', '90 days']);
  });

  it('announces loading politely', () => {
    query.isLoading = true;
    render(<ArticleAnalytics />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent(/loading analytics/i);
  });

  it('shows an alert with a retry when the analytics cannot be loaded', async () => {
    const user = userEvent.setup();
    query.isError = true;
    render(<ArticleAnalytics />);

    expect(screen.getByRole('alert')).toHaveTextContent(/could not be loaded/i);
    await user.click(screen.getByRole('button', { name: /try again/i }));
    expect(query.refetch).toHaveBeenCalledTimes(1);
  });

  it('shows the figures when the query returns data', () => {
    query.data = DATA;
    render(<ArticleAnalytics />);
    expect(screen.getByText('1,250')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
