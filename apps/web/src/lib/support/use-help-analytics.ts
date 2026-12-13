'use client';

/**
 * Collection hooks for help-center analytics (IFC-304 PR B).
 *
 * Both calls are sent from the browser after the page has rendered, so the
 * pages stay static and no per-request server work is added. They are fire and
 * forget: a refused or failed write is dropped, never shown to the reader.
 *
 * No user or session identity is sent. Each load of an article and each settled
 * search term carries a fresh random idempotency key, which the API uses to
 * ignore a retried request (the existing dedup), not to recognise a reader.
 */

import { useEffect, useRef } from 'react';
import { trpc } from '@/lib/trpc';

/** How long a term must stay unchanged before it counts as a search. */
export const SEARCH_SETTLE_MS = 1200;

/** Longest term the API accepts. */
const MAX_TERM_LENGTH = 200;

function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function ignoreFailure(): void {
  // Analytics must never get in the reader's way.
}

/** Record one view of an article per load, and again when the reader opens another. */
export function useRecordArticleView(articleId: string | undefined): void {
  const { mutate } = trpc.helpArticle.recordView.useMutation();
  const recordedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!articleId || recordedFor.current === articleId) return;
    recordedFor.current = articleId;
    mutate({ articleId, idempotencyKey: newIdempotencyKey() }, { onError: ignoreFailure });
  }, [articleId, mutate]);
}

/**
 * Record a search that found nothing, once the reader stopped typing.
 *
 * Pass `resultCount` only when it reflects the whole help content: with a
 * category or popularity filter on, an empty list says nothing about the term,
 * so pass `undefined` and nothing is recorded. The same term is recorded once
 * per page, however the query is re-evaluated.
 */
export function useRecordNoResultSearch(query: string, resultCount: number | undefined): void {
  const { mutate } = trpc.helpArticle.recordSearchNoResult.useMutation();
  const recorded = useRef(new Set<string>());

  useEffect(() => {
    const term = query.trim().replaceAll(/\s+/g, ' ').toLowerCase().slice(0, MAX_TERM_LENGTH);
    if (!term || resultCount !== 0 || recorded.current.has(term)) return;

    const timer = setTimeout(() => {
      recorded.current.add(term);
      mutate({ term, idempotencyKey: newIdempotencyKey() }, { onError: ignoreFailure });
    }, SEARCH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [query, resultCount, mutate]);
}
