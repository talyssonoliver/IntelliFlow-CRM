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
const globalMutationError = vi.fn();

// The hooks send through the imperative client. useMutation stays mocked with the
// real TanStack one so that, if a hook went back to it, a rejected write would
// reach the global MutationCache handler exactly as in providers.tsx.
vi.mock('@/lib/trpc', async () => {
  const { useMutation, MutationCache, QueryClient } = await import('@tanstack/react-query');
  // Same shape as providers.tsx: one global handler on the mutation cache.
  const queryClient = new QueryClient({
    mutationCache: new MutationCache({ onError: (e) => globalMutationError(e) }),
  });
  return {
    trpc: {
      useUtils: () => ({
        client: {
          helpArticle: {
            recordView: { mutate: (...a: unknown[]) => recordViewMutate(...a) },
            recordSearchNoResult: { mutate: (...a: unknown[]) => recordSearchMutate(...a) },
          },
        },
      }),
      helpArticle: {
        recordView: {
          useMutation: () =>
            useMutation({ mutationFn: (i: unknown) => recordViewMutate(i) }, queryClient),
        },
        recordSearchNoResult: {
          useMutation: () =>
            useMutation({ mutationFn: (i: unknown) => recordSearchMutate(i) }, queryClient),
        },
      },
    },
  };
});

import {
  useRecordArticleView,
  useRecordNoResultSearch,
  SEARCH_SETTLE_MS,
} from '../use-help-analytics';

beforeEach(() => {
  recordViewMutate.mockReset().mockResolvedValue(undefined);
  recordSearchMutate.mockReset().mockResolvedValue(undefined);
  globalMutationError.mockReset();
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

  it('sends nothing for a query holding an email address, even one straddling the old cut', async () => {
    // Built at runtime. The address starts just before the old 200-character cut, so a
    // cut-then-redact order leaves a fragment of it with no "@" to detect. The padding holds
    // no digit, so the digit rule cannot be what drops the term.
    const digits = 'x'.repeat(182);
    const local = ['employee', 'name', 'example', 'person'].join('.');
    const email = `${local}@${['corp', 'example', 'invalid'].join('.')}`;
    const query = `${digits} ${email}`;
    expect(query.indexOf('@')).toBeGreaterThan(200);

    renderHook(() => useRecordNoResultSearch(query, 0));
    await vi.advanceTimersByTimeAsync(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('sends nothing for a name with a slash-separated phone number', async () => {
    renderHook(() => useRecordNoResultSearch('john smith 020/7946/0018', 0));
    await vi.advanceTimersByTimeAsync(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).not.toHaveBeenCalled();
  });

  it('counts two queries that differ only in inner spacing as two searches', () => {
    const prefix = 'x'.repeat(120);
    const { rerender } = renderHook(({ q }) => useRecordNoResultSearch(q, 0), {
      initialProps: { q: `${prefix} alpha beta` },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    rerender({ q: `${prefix} alpha  beta` });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).toHaveBeenCalledTimes(2);
  });

  it('counts two different long queries that share the stored prefix as two searches', () => {
    const prefix = 'x'.repeat(120);
    const { rerender } = renderHook(({ q }) => useRecordNoResultSearch(q, 0), {
      initialProps: { q: `${prefix} alpha` },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    rerender({ q: `${prefix} beta` });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);

    expect(recordSearchMutate).toHaveBeenCalledTimes(2);
  });

  it('sends the same term the server would store, so repeats are still recorded once', () => {
    const { rerender } = renderHook(({ q }) => useRecordNoResultSearch(q, 0), {
      initialProps: { q: 'Refunds' },
    });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    rerender({ q: '  refunds  ' });
    vi.advanceTimersByTime(SEARCH_SETTLE_MS);
    expect(recordSearchMutate).toHaveBeenCalledTimes(1);
    expect(recordSearchMutate.mock.calls[0][0].term).toBe('refunds');
  });
});

describe('a refused background write never reaches the global auth handler', () => {
  const unauthorized = () =>
    Object.assign(new Error('UNAUTHORIZED'), { data: { code: 'UNAUTHORIZED' } });

  it('swallows an UNAUTHORIZED article view', async () => {
    recordViewMutate.mockRejectedValue(unauthorized());
    renderHook(() => useRecordArticleView('art-1'));
    await vi.advanceTimersByTimeAsync(10);

    expect(recordViewMutate).toHaveBeenCalledTimes(1);
    expect(globalMutationError).not.toHaveBeenCalled();
  });

  it('swallows an UNAUTHORIZED no-result search', async () => {
    recordSearchMutate.mockRejectedValue(unauthorized());
    renderHook(() => useRecordNoResultSearch('refunds', 0));
    await vi.advanceTimersByTimeAsync(SEARCH_SETTLE_MS + 10);

    expect(recordSearchMutate).toHaveBeenCalledTimes(1);
    expect(globalMutationError).not.toHaveBeenCalled();
  });

  it('leaves no unhandled rejection behind', async () => {
    const seen = vi.fn();
    process.on('unhandledRejection', seen);
    try {
      recordViewMutate.mockRejectedValue(unauthorized());
      renderHook(() => useRecordArticleView('art-1'));
      await vi.advanceTimersByTimeAsync(10);
      await vi.advanceTimersByTimeAsync(10);
      expect(seen).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', seen);
    }
  });
});
