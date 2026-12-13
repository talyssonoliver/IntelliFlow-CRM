/**
 * Help Center landing search — zero-result collection (IFC-304 PR B).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act } from '@testing-library/react';

const mockRecord = vi.fn();
let mockParams = new URLSearchParams();

vi.mock('next/navigation', () => ({
  useSearchParams: () => mockParams,
  useRouter: () => ({ replace: vi.fn() }),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    helpArticle: {
      getCategoryCounts: { useQuery: () => ({ data: undefined }) },
      recordSearchNoResult: { useMutation: () => ({ mutate: mockRecord }) },
    },
  },
}));

vi.mock('@/components/shared', () => ({
  PageHeader: () => null,
  SearchFilterBar: () => null,
}));

import HelpCenterPage from '../(list)/page';
import { SEARCH_SETTLE_MS } from '@/lib/support/use-help-analytics';

function renderWith(params: Record<string, string>) {
  mockParams = new URLSearchParams(params);
  return render(<HelpCenterPage />);
}

function settle() {
  act(() => {
    vi.advanceTimersByTime(SEARCH_SETTLE_MS + 50);
  });
}

describe('HelpCenterPage zero-result collection', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockRecord.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('records a term that matches nothing', () => {
    renderWith({ q: 'xyznonexistent' });
    settle();
    expect(mockRecord).toHaveBeenCalledTimes(1);
    expect(mockRecord.mock.calls[0][0]).toMatchObject({ term: 'xyznonexistent' });
  });

  it('records nothing for a term that finds results', () => {
    renderWith({ q: 'billing' });
    settle();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('records nothing when no search was made', () => {
    renderWith({});
    settle();
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it('records nothing when a filter, not the term, emptied the list', () => {
    renderWith({ q: 'billing', category: 'getting-started' });
    settle();
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
