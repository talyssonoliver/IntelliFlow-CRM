/**
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  counts: vi.fn(),
  overrule: { mutateAsync: vi.fn(), isPending: false },
  invalidateList: vi.fn(),
  invalidateCounts: vi.fn(),
  toast: vi.fn(),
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
      list: { useQuery: (...a: unknown[]) => api.list(...a) },
      counts: { useQuery: (...a: unknown[]) => api.counts(...a) },
      overrule: { useMutation: () => api.overrule },
    },
  },
}));
vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));
vi.mock('@intelliflow/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@intelliflow/ui')>()),
  toast: (...a: unknown[]) => api.toast(...a),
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

beforeEach(() => {
  vi.clearAllMocks();
  api.counts.mockReturnValue({ data: { notEnquiry: 1, needsLook: 2 } });
  api.list.mockReturnValue({ isLoading: false, data: { items: [item()] } });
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
    expect(api.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Marked as an enquiry' })
    );
  });

  it('shows the needs-a-look list with no class when the model was unsure', () => {
    api.list.mockReturnValue({
      isLoading: false,
      data: { items: [item({ triageClass: null, confidence: 0.4, reason: 'monthly-budget' })] },
    });
    render(<TriageContent />);
    fireEvent.click(screen.getByRole('tab', { name: 'Needs a look (2)' }));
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
      data: { items: [item({ overrideClass: 'spam_automated' })] },
    });
    render(<TriageContent />);
    expect(screen.getByText('Set by you')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark as spam or automated' })).toBeNull();
  });

  it('says so when a list is empty', () => {
    api.list.mockReturnValue({ isLoading: false, data: { items: [] } });
    render(<TriageContent />);
    expect(screen.getByText('Nothing here yet')).toBeInTheDocument();
  });

  it('tells the person when the change failed', async () => {
    api.overrule.mutateAsync.mockRejectedValue(new Error('Email not found.'));
    render(<TriageContent />);
    fireEvent.click(screen.getByRole('button', { name: 'It is an enquiry' }));
    await waitFor(() =>
      expect(api.toast).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Could not change it', description: 'Email not found.' })
      )
    );
  });

  it('shows an error state when the list cannot be loaded', () => {
    api.list.mockReturnValue({ isLoading: false, data: undefined, error: new Error('boom') });
    render(<TriageContent />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load this list. boom');
  });
});
