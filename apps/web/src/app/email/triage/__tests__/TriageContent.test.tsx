/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  counts: vi.fn(),
  overrule: { mutateAsync: vi.fn(), isPending: false },
  invalidateList: vi.fn(),
  invalidateCounts: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      emailTriage: {
        list: { invalidate: api.invalidateList },
        counts: { invalidate: api.invalidateCounts },
      },
    }),
    emailTriage: {
      list: { useInfiniteQuery: (...a: unknown[]) => api.list(...a) },
      counts: { useQuery: (...a: unknown[]) => api.counts(...a) },
      overrule: { useMutation: () => api.overrule },
    },
  },
}));
vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));

import TriageContent from '../TriageContent';

const item = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  fromEmail: 'sales@supplier.example.invalid',
  fromName: 'Pipes Ltd',
  subject: 'Pipe fittings offer',
  snippet: 'We sell pipes',
  receivedAt: '2026-12-11T10:00:00.000Z',
  triageClass: 'supplier',
  overrideClass: null,
  confidence: 0.91,
  reason: 'sells goods to the business',
  modelVersion: 'enquiry-triage-v1',
  leadId: null,
  ...over,
});

/** What the infinite query holds: the pages fetched so far. */
const pages = (...sets: unknown[][]) => ({
  pages: sets.map((items, i) => ({ items, nextCursor: i < sets.length - 1 ? `c${i}` : null })),
});

beforeEach(() => {
  vi.clearAllMocks();
  api.counts.mockReturnValue({ data: { notEnquiry: 1, needsLook: 2 } });
  api.list.mockReturnValue({ isLoading: false, data: pages([item()]) });
  api.overrule.mutateAsync.mockResolvedValue({});
});

describe('TriageContent', () => {
  it('lists what Aurora read, with its class, confidence and reason', () => {
    render(<TriageContent />);
    expect(screen.getByText('Pipe fittings offer')).toBeInTheDocument();
    expect(screen.getByText(/Aurora read it as supplier \(91%\): sells goods/)).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Not an enquiry (1)' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
    expect(api.list).toHaveBeenCalledWith({ bucket: 'not_enquiry', limit: 50 }, expect.anything());
  });

  it('overrules to a new enquiry in one click and refreshes both lists', async () => {
    render(<TriageContent />);
    fireEvent.click(screen.getByRole('button', { name: 'It is an enquiry' }));
    await waitFor(() =>
      expect(api.overrule.mutateAsync).toHaveBeenCalledWith({
        emailId: 'e1',
        triageClass: 'new_enquiry',
      })
    );
    await waitFor(() => expect(api.invalidateList).toHaveBeenCalled());
    expect(api.invalidateCounts).toHaveBeenCalled();
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Pipe fittings offer: marked as an enquiry. A lead is made from it within a few minutes.'
    );
  });

  it('shows the needs-a-look list with no class when the model was unsure', async () => {
    api.list.mockReturnValue({
      isLoading: false,
      data: pages([item({ triageClass: null, confidence: 0.4, reason: 'monthly-budget' })]),
    });
    render(<TriageContent />);
    await userEvent.click(screen.getByRole('tab', { name: 'Needs a look (2)' }));
    expect(api.list).toHaveBeenLastCalledWith(
      { bucket: 'needs_look', limit: 50 },
      expect.anything()
    );
    expect(screen.getByText(/Aurora could not decide: monthly-budget/)).toBeInTheDocument();
    // all four classes are offered when there is no class yet
    expect(screen.getAllByRole('button', { name: /Mark as|It is an enquiry/ })).toHaveLength(4);
  });

  it('marks a mail a person has set, and offers the other classes', () => {
    api.list.mockReturnValue({
      isLoading: false,
      data: pages([item({ overrideClass: 'spam_automated' })]),
    });
    render(<TriageContent />);
    expect(screen.getByText('Set by you')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark as spam or automated' })).toBeNull();
  });

  it('says so when a list is empty', () => {
    api.list.mockReturnValue({ isLoading: false, data: pages([]) });
    render(<TriageContent />);
    expect(screen.getByText('Nothing here yet')).toBeInTheDocument();
  });

  it('tells the person when the change failed', async () => {
    api.overrule.mutateAsync.mockRejectedValue(new Error('Email not found.'));
    render(<TriageContent />);
    fireEvent.click(screen.getByRole('button', { name: 'It is an enquiry' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not change it. Email not found.'
    );
  });

  it('shows an error state when the list cannot be loaded', () => {
    api.list.mockReturnValue({ isLoading: false, data: undefined, error: new Error('boom') });
    render(<TriageContent />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load this list. boom');
  });

  describe('accessibility (IFC-333 review)', () => {
    it('follows the ARIA tabs pattern: arrow keys move and select, the panel is named by its tab', async () => {
      const user = userEvent.setup();
      render(<TriageContent />);
      const first = screen.getByRole('tab', { name: 'Not an enquiry (1)' });
      const second = screen.getByRole('tab', { name: 'Needs a look (2)' });
      expect(screen.getByRole('tablist', { name: 'Triage lists' })).toBeInTheDocument();
      expect(screen.getByRole('tabpanel', { name: 'Not an enquiry (1)' })).toBeInTheDocument();
      first.focus();
      await user.keyboard('{ArrowRight}');
      expect(second).toHaveFocus();
      expect(second).toHaveAttribute('aria-selected', 'true');
      expect(first).toHaveAttribute('aria-selected', 'false');
      expect(screen.getByRole('tabpanel', { name: 'Needs a look (2)' })).toBeInTheDocument();
    });

    it('keeps the tab list mounted, and focus on the tab, while the other list loads', async () => {
      const user = userEvent.setup();
      api.list.mockImplementation((input: { bucket: string }) =>
        input.bucket === 'needs_look'
          ? { isLoading: true, data: undefined }
          : { isLoading: false, data: pages([item()]) }
      );
      render(<TriageContent />);
      const second = screen.getByRole('tab', { name: 'Needs a look (2)' });
      await user.click(second);
      expect(screen.getByRole('tab', { name: 'Needs a look (2)' })).toBe(second);
      expect(second).toHaveFocus();
      expect(within(screen.getByRole('tabpanel')).getByRole('status')).toHaveTextContent(
        'Loading needs a look'
      );
      expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Enquiry triage');
    });

    it('has no axe violations with a list, an empty list, an error and a loading list', async () => {
      const states = [
        { isLoading: false, data: pages([item(), item({ id: 'e2', triageClass: null })]) },
        { isLoading: false, data: pages([]) },
        { isLoading: false, data: undefined, error: new Error('boom') },
        { isLoading: true, data: undefined },
      ];
      for (const state of states) {
        api.list.mockReturnValue(state);
        const { container, unmount } = render(<TriageContent />);
        const results = await axe.run(container, { rules: { region: { enabled: false } } });
        expect(results.violations).toEqual([]);
        unmount();
      }
    });

    it('keeps heading levels in order: h1, a hidden h2 naming the list, then the empty state h3', () => {
      api.list.mockReturnValue({ isLoading: false, data: pages([]) });
      render(<TriageContent />);
      const levels = screen.getAllByRole('heading').map((h) => h.tagName);
      expect(levels).toEqual(['H1', 'H2', 'H3']);
      expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Not an enquiry');
    });

    it('has one h1, from the shared page hero', () => {
      render(<TriageContent />);
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    });

    it('announces the overrule result in a live region that is mounted before it happens', async () => {
      render(<TriageContent />);
      const region = screen.getByRole('status');
      expect(region).toHaveAttribute('aria-live', 'polite');
      expect(region).toBeEmptyDOMElement();
      fireEvent.click(screen.getByRole('button', { name: 'Mark as spam or automated' }));
      await waitFor(() => expect(region).toHaveTextContent('changed to spam or automated'));
      expect(screen.getByRole('status')).toBe(region);
    });

    it('does not leave a stale failure on screen once the next change works', async () => {
      api.overrule.mutateAsync.mockRejectedValueOnce(new Error('Email not found.'));
      render(<TriageContent />);
      fireEvent.click(screen.getByRole('button', { name: 'It is an enquiry' }));
      expect(await screen.findByRole('alert')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'It is an enquiry' }));
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    });

    it('moves focus to the neighbouring row when the overruled row leaves the list', async () => {
      const two = [item({ id: 'e1' }), item({ id: 'e2', subject: 'Second mail' })];
      let items = two;
      api.list.mockImplementation(() => ({ isLoading: false, data: pages(items) }));
      api.invalidateList.mockImplementation(async () => {
        items = two.filter((i) => i.id !== 'e1');
      });
      const { rerender } = render(<TriageContent />);
      fireEvent.click(
        within(screen.getAllByRole('listitem')[0]!).getByRole('button', {
          name: 'It is an enquiry',
        })
      );
      await waitFor(() => expect(api.invalidateList).toHaveBeenCalled());
      rerender(<TriageContent />);
      await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(1));
      await waitFor(() => expect(screen.getByRole('listitem')).toHaveFocus());
      expect(screen.getByRole('listitem')).toHaveTextContent('Second mail');
    });

    it('moves focus to the list panel when the last row leaves', async () => {
      let items = [item()];
      api.list.mockImplementation(() => ({ isLoading: false, data: pages(items) }));
      api.invalidateList.mockImplementation(async () => {
        items = [];
      });
      const { rerender } = render(<TriageContent />);
      fireEvent.click(screen.getByRole('button', { name: 'It is an enquiry' }));
      await waitFor(() => expect(api.invalidateList).toHaveBeenCalled());
      rerender(<TriageContent />);
      await waitFor(() =>
        expect(screen.getByRole('tabpanel', { name: 'Not an enquiry (1)' })).toHaveFocus()
      );
      expect(screen.getByText('Nothing here yet')).toBeInTheDocument();
    });

    it('keeps the buttons focusable (aria-disabled, not disabled) while a change is saving', () => {
      api.overrule.isPending = true;
      render(<TriageContent />);
      const button = screen.getByRole('button', { name: 'It is an enquiry' });
      expect(button).toHaveAttribute('aria-disabled', 'true');
      expect(button).not.toBeDisabled();
      fireEvent.click(button);
      expect(api.overrule.mutateAsync).not.toHaveBeenCalled();
      api.overrule.isPending = false;
    });

    it('ties each row button to its mail and keeps the group named when there is no subject', () => {
      api.list.mockReturnValue({ isLoading: false, data: pages([item({ subject: '' })]) });
      render(<TriageContent />);
      expect(
        screen.getByRole('group', { name: 'Set the class of (No subject)' })
      ).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'It is an enquiry' })).toHaveAccessibleDescription(
        '(No subject)'
      );
    });

    it('gives every button an accessible name and the date a machine-readable time', () => {
      render(<TriageContent />);
      for (const b of screen.getAllByRole('button')) {
        expect(b).toHaveAccessibleName();
      }
      expect(document.querySelector('time')).toHaveAttribute(
        'datetime',
        '2026-12-11T10:00:00.000Z'
      );
    });

    describe('paging', () => {
      const second = item({ id: 'e2', subject: 'Second mail' });
      const fetchNextPage = vi.fn();
      const withMore = (over: Record<string, unknown> = {}) => ({
        isLoading: false,
        data: pages([item()]),
        hasNextPage: true,
        isFetchingNextPage: false,
        fetchNextPage,
        ...over,
      });

      it('has no Load more button when there is no next page', () => {
        render(<TriageContent />);
        expect(screen.queryByRole('button', { name: 'Load more mail' })).toBeNull();
      });

      it('loads the next page from a named button, keeps focus on it and announces the new rows', async () => {
        const user = userEvent.setup();
        api.list.mockReturnValue(withMore());
        fetchNextPage.mockResolvedValue({
          data: pages([item()], [second]),
          hasNextPage: true,
          isError: false,
        });
        render(<TriageContent />);
        const button = screen.getByRole('button', { name: 'Load more mail' });
        await user.click(button);
        expect(fetchNextPage).toHaveBeenCalledTimes(1);
        await waitFor(() =>
          expect(screen.getByRole('status')).toHaveTextContent('Loaded 1 more message.')
        );
        expect(screen.getByRole('status')).toHaveAttribute('aria-live', 'polite');
        expect(screen.getByRole('button', { name: 'Load more mail' })).toBe(button);
        expect(button).toHaveFocus();
      });

      it('shows every fetched page in one list', () => {
        api.list.mockReturnValue(withMore({ data: pages([item()], [second]) }));
        render(<TriageContent />);
        expect(screen.getAllByRole('listitem')).toHaveLength(2);
      });

      it('does not ask twice while a page is loading', async () => {
        api.list.mockReturnValue(withMore({ isFetchingNextPage: true }));
        render(<TriageContent />);
        const button = screen.getByRole('button', { name: 'Load more mail' });
        expect(button).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(button);
        expect(fetchNextPage).not.toHaveBeenCalled();
      });

      it('moves focus to the first new row when the last page is loaded and the button goes', async () => {
        let current = withMore();
        api.list.mockImplementation(() => current);
        fetchNextPage.mockImplementation(async () => {
          current = withMore({ data: pages([item()], [second]), hasNextPage: false });
          return { data: current.data, hasNextPage: false, isError: false };
        });
        const { rerender } = render(<TriageContent />);
        fireEvent.click(screen.getByRole('button', { name: 'Load more mail' }));
        await waitFor(() => expect(fetchNextPage).toHaveBeenCalled());
        rerender(<TriageContent />);
        await waitFor(() => expect(screen.getAllByRole('listitem')).toHaveLength(2));
        await waitFor(() => expect(screen.getAllByRole('listitem')[1]).toHaveFocus());
        expect(screen.queryByRole('button', { name: 'Load more mail' })).toBeNull();
        expect(screen.getByRole('status')).toHaveTextContent('That is all of them.');
      });

      it('says so when the next page cannot be loaded', async () => {
        api.list.mockReturnValue(withMore());
        fetchNextPage.mockResolvedValue({
          data: undefined,
          isError: true,
          error: new Error('boom'),
        });
        render(<TriageContent />);
        fireEvent.click(screen.getByRole('button', { name: 'Load more mail' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('Could not load more. boom');
      });
    });
  });
});
