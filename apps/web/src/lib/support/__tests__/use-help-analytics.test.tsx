/**
 * Collection hooks for help-center analytics (IFC-304 PR B).
 *
 * One article view per load and one zero-result search per settled term, sent
 * from the browser after the page rendered, so the page itself stays static and
 * no per-request server work is added.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';

const recordViewMutate = vi.fn();
const recordSearchMutate = vi.fn();

vi.mock('@/lib/trpc', () => ({
  trpc: {
    helpArticle: {
      recordView: { useMutation: () => ({ mutate: recordViewMutate }) },
      recordSearchNoResult: { useMutation: () => ({ mutate: recordSearchMutate }) },
    },
  },
}));

import {
  useRecordArticleView,
  useRecordNoResultSearch,
  SEARCH_SETTLE_MS,
} from '../use-help-analytics';

beforeEach(() => {
  recordViewMutate.mockReset();
  recordSearchMutate.mockReset();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useRecordArticleView', () => {
  it('records one view with an idempotency key once the article is known', () => {
    renderHook(() => useRecordArticleView('art-1'));

    expect(recordViewMutate).toHaveBeenCalledTimes(1);
    const [input] = recordViewMutate.mock.calls[0];
    expect(input.articleId).toBe('art-1');
    expect(typeof input.idempotencyKey).toBe('string');
    expect(input.idempotencyKey.length).toBeGreaterThan(0);
    expect(input.idempotencyKey.length).toBeLessThanOrEqual(100);
  });

  it('records nothing while the article has not loaded', () => {
    renderHook(() => useRecordArticleView(undefined));
    expect(recordViewMutate).not.toHaveBeenCalled();
  });

  it('does not record again when the component re-renders', () => {
    const { rerender } = renderHook(({ id }) => useRecordArticleView(id), {
      initialProps: { id: 'art-1' as string | undefined },
    });
    rerender({ id: 'art-1' });
    rerender({ id: 'art-1' });
    expect(recordViewMutate).toHaveBeenCalledTimes(1);
  });

  it('records the next article when the reader moves to another one, with a new key', () => {
    const { rerender } = renderHook(({ id }) => useRecordArticleView(id), {
      initialProps: { id: 'art-1' as string | undefined },
    });
    rerender({ id: 'art-2' });

    expect(recordViewMutate).toHaveBeenCalledTimes(2);
    const keys = recordViewMutate.mock.calls.map(([i]) => i.idempotencyKey);
    expect(recordViewMutate.mock.calls[1][0].articleId).toBe('art-2');
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('counts a fresh load of the same article again', () => {
    renderHook(() => useRecordArticleView('art-1')).unmount();
    renderHook(() => useRecordArticleView('art-1'));
    expect(recordViewMutate).toHaveBeenCalledTimes(2);
    const keys = recordViewMutate.mock.calls.map(([i]) => i.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('does not count a React strict-mode double effect twice', async () => {
    const React = await import('react');
    renderHook(() => useRecordArticleView('art-1'), { wrapper: React.StrictMode });
    expect(recordViewMutate).toHaveBeenCalledTimes(1);
  });

  it('builds the key from secure random bytes when randomUUID is missing', () => {
    const real = globalThis.crypto;
    const getRandomValues = vi.fn((bytes: Uint8Array) => bytes.fill(171));
    vi.stubGlobal('crypto', { getRandomValues });
    const random = vi.spyOn(Math, 'random');
    try {
      renderHook(() => useRecordArticleView('art-1'));
      const [input] = recordViewMutate.mock.calls[0];
      expect(getRandomValues).toHaveBeenCalledTimes(1);
      expect(input.idempotencyKey).toBe('ab'.repeat(16));
      expect(random).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      vi.stubGlobal('crypto', real);
    }
  });

  it('passes a failure handler so a refused write never surfaces to the reader', () => {
    renderHook(() => useRecordArticleView('art-1'));
    const options = recordViewMutate.mock.calls[0][1];
    expect(() => options.onError(new Error('UNAUTHORIZED'))).not.toThrow();
  });
});

describe('useRecordNoResultSearch', () => {
  it('records a term that found nothing once the reader stopped typing', () => {
    renderHook(() => useRecordNoResultSearch('refund policy', 0));

    expect(recordSearchMutate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).toHaveBeenCalledTimes(1);
    const [input] = recordSearchMutate.mock.calls[0];
    expect(input.term).toBe('refund policy');
    expect(typeof input.idempotencyKey).toBe('string');
  });

  it('never records a search that found something', () => {
    renderHook(() => useRecordNoResultSearch('billing', 3));
    vi.advanceTimersByTime(SEARCH_SETTLE_MS * 2);
    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('never records when the result count is unknown (filters narrowed the list)', () => {
    renderHook(() => useRecordNoResultSearch('billing', undefined));
    vi.advanceTimersByTime(SEARCH_SETTLE_MS * 2);
    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('never records an empty or blank query', () => {
    renderHook(() => useRecordNoResultSearch('', 0));
    renderHook(() => useRecordNoResultSearch('   ', 0));
    vi.advanceTimersByTime(SEARCH_SETTLE_MS * 2);
    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('ignores the half-typed terms the reader passed through', () => {
    const { rerender } = renderHook(({ q }) => useRecordNoResultSearch(q, 0), {
      initialProps: { q: 'ref' },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS - 100);
    rerender({ q: 'refu' });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS - 100);
    rerender({ q: 'refunds' });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).toHaveBeenCalledTimes(1);
    expect(recordSearchMutate.mock.calls[0][0].term).toBe('refunds');
  });

  it('drops a pending record when the term starts finding results', () => {
    const { rerender } = renderHook(({ n }) => useRecordNoResultSearch('refunds', n), {
      initialProps: { n: 0 as number | undefined },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS - 100);
    rerender({ n: 2 });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('records the same term once per page, however often it is re-evaluated', () => {
    const { rerender } = renderHook(({ q }) => useRecordNoResultSearch(q, 0), {
      initialProps: { q: 'refunds' },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    rerender({ q: 'refunds ' });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    rerender({ q: 'REFUNDS' });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).toHaveBeenCalledTimes(1);
  });

  it('records two different terms separately, with different keys', () => {
    const { rerender } = renderHook(({ q }) => useRecordNoResultSearch(q, 0), {
      initialProps: { q: 'refunds' },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    rerender({ q: 'sso' });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).toHaveBeenCalledTimes(2);
    const keys = recordSearchMutate.mock.calls.map(([i]) => i.idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('cuts a very long term to what the server accepts', () => {
    renderHook(() => useRecordNoResultSearch('x'.repeat(500), 0));
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    expect(recordSearchMutate.mock.calls[0][0].term.length).toBeLessThanOrEqual(200);
  });

  it('records nothing when the reader leaves before the term settled', () => {
    const { unmount } = renderHook(() => useRecordNoResultSearch('refunds', 0));
    unmount();
    vi.advanceTimersByTime(SEARCH_SETTLE_MS * 2);
    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('swallows a refused write', () => {
    renderHook(() => useRecordNoResultSearch('refunds', 0));
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    const options = recordSearchMutate.mock.calls[0][1];
    expect(() => options.onError(new Error('UNAUTHORIZED'))).not.toThrow();
  });
});
