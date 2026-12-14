'use client';

/**
 * Collection hooks for help-center analytics (IFC-304 PR B).
 *
 * Both calls are sent from the browser after the page has rendered, so the
 * pages stay static and no per-request server work is added. They are fire and
 * forget: a refused or failed write is dropped, never shown to the reader.
 *
 * No user or session identity is sent from the browser (the server derives, per term, a keyed
 * hash of the signed-in user with a server-only secret, kept up to 90 days after the reader's last
 * search, to count distinct readers of a term). Each load of an article and each settled
 * search term carries a fresh random idempotency key, which the API uses to
 * ignore a retried request (the existing dedup), not to recognise a reader.
 */

import { useEffect, useRef } from 'react';
import { normalizeSearchTerm } from '@intelliflow/domain';
import { trpc } from '@/lib/trpc';

/** How long a term must stay unchanged before it counts as a search. */
export const SEARCH_SETTLE_MS = 1200;

function newIdempotencyKey(): string {
  const c = globalThis.crypto;
  if (typeof c?.randomUUID === 'function') return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Drop a failed write. Takes the promise so a rejection is never left unhandled. */
function fireAndForget(write: Promise<unknown>): void {
  write.catch(() => {
    // Analytics must never get in the reader's way.
  });
}

/** Record one view of an article per load, and again when the reader opens another. */
export function useRecordArticleView(articleId: string | undefined): void {
  const { client } = trpc.useUtils();
  const recordedFor = useRef<string | null>(null);

  useEffect(() => {
    if (!articleId || recordedFor.current === articleId) return;
    recordedFor.current = articleId;
    fireAndForget(
      client.helpArticle.recordView.mutate({ articleId, idempotencyKey: newIdempotencyKey() })
    );
  }, [articleId, client]);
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
  const { client } = trpc.useUtils();
  const recorded = useRef(new Set<string>());

  useEffect(() => {
    // Redact the whole query before anything is cut: the same normalizer the server
    // runs, so an address straddling a cut can never leave a fragment behind.
    const term = normalizeSearchTerm(query);
    // Page-local dedup key from the whole query, spacing kept as the search matcher keeps it:
    // two queries that only differ past the stored length, or in inner spacing, are two searches.
    // It stays in memory and is never sent.
    const seenKey = query.trim().toLowerCase();
    if (!term || resultCount !== 0 || recorded.current.has(seenKey)) return;

    const timer = setTimeout(() => {
      recorded.current.add(seenKey);
      fireAndForget(
        client.helpArticle.recordSearchNoResult.mutate({
          term,
          idempotencyKey: newIdempotencyKey(),
        })
      );
    }, SEARCH_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [query, resultCount, client]);
}
