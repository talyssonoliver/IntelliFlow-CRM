/**
 * "What customers said" (MVP-012): written answers with their score, newest first, and an empty
 * state when nobody wrote anything. Names are invented.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const query = { data: undefined as unknown, isLoading: false };
const useQuery = vi.fn(() => query);
vi.mock('@/lib/api', () => ({
  api: { feedbackSurvey: { recentComments: { useQuery } } },
}));

const { RecentComments } = await import('../RecentComments');
const FILTERS = { granularity: 'month' as const };

describe('RecentComments', () => {
  beforeEach(() => {
    query.data = undefined;
    query.isLoading = false;
    useQuery.mockClear();
  });

  it('lists each comment with its score, scale, customer and date', () => {
    query.data = [
      {
        id: 's1',
        type: 'NPS',
        score: 9,
        comment: 'Setup took one afternoon.',
        sentiment: 'POSITIVE',
        contactName: 'Mara Quill',
        respondedAt: '2026-11-20T10:00:00Z',
      },
      {
        id: 's2',
        type: 'CSAT',
        score: 2,
        comment: 'It took three replies.',
        sentiment: 'NEGATIVE',
        contactName: 'Orin Vale',
        respondedAt: '2026-11-18T10:00:00Z',
      },
    ];
    render(<RecentComments filters={FILTERS} />);
    expect(screen.getByText('What customers said')).toBeInTheDocument();
    expect(screen.getByText('Setup took one afternoon.')).toBeInTheDocument();
    expect(screen.getByLabelText('NPS score 9/10')).toBeInTheDocument();
    expect(screen.getByLabelText('CSAT score 2/5')).toBeInTheDocument();
    expect(screen.getByText(/Mara Quill · NPS · 20 Nov/)).toBeInTheDocument();
    expect(useQuery).toHaveBeenCalledWith(FILTERS, expect.anything());
  });

  it('says so when nobody wrote a comment', () => {
    query.data = [];
    render(<RecentComments filters={FILTERS} />);
    expect(screen.getByText('No written answers yet')).toBeInTheDocument();
  });

  it('is read only: the empty panel offers no composer that would discard a typed comment', () => {
    query.data = [];
    render(<RecentComments filters={FILTERS} />);
    const region = screen.getByRole('region', { name: /comments empty state/i });
    fireEvent.mouseEnter(region);
    fireEvent.focus(region);
    expect(screen.queryByRole('button', { name: /add/i })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('shows a placeholder while the first load runs', () => {
    query.isLoading = true;
    const { container } = render(<RecentComments filters={FILTERS} />);
    expect(container.querySelector('.animate-pulse')).not.toBeNull();
  });
});
