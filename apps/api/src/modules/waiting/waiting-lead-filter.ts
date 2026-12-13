/**
 * The leads list filter "Waiting for reply" (MVP-014). It narrows lead.list's `ids` to the leads
 * the card lists, so the list and the dashboard card are built from the same statement.
 */

import { mailViewerOf } from '@intelliflow/db';
import type { TenantAwareContext } from '../../security/tenant-context';
import { loadWaitingLeadSince } from './waiting-sql';

/**
 * The leads-list "Waiting for reply" scope: the `ids` to list (unchanged when the filter is off,
 * otherwise only the waiting leads, within any `ids`) and, when it is on, since when each lead has
 * been waiting, the same moment the dashboard card counts from.
 */
export async function waitingScope(
  ctx: TenantAwareContext,
  filters: { ids?: string[] | undefined; waitingForReply?: boolean | undefined }
): Promise<{ ids: string[] | undefined; since: Map<string, Date> | null }> {
  if (!filters.waitingForReply) return { ids: filters.ids, since: null };
  // Decided in SQL (waiting-sql.ts, the card's statement): only the waiting leads come back, not
  // the tenant's mail. A lead and a contact with one email merge their histories there, so the
  // filter and the card decide each lead the same way.
  const waiting = await loadWaitingLeadSince(ctx.prismaWithTenant, mailViewerOf(ctx.tenant));
  const allowed = filters.ids ? new Set(filters.ids) : undefined;
  const kept = allowed ? waiting.filter((w) => allowed.has(w.id)) : waiting;
  return { ids: kept.map((w) => w.id), since: new Map(kept.map((w) => [w.id, w.since])) };
}

/** `ids` unchanged when the filter is off; otherwise only the waiting leads (within any `ids`). */
export async function narrowToWaiting(
  ctx: TenantAwareContext,
  filters: { ids?: string[] | undefined; waitingForReply?: boolean | undefined }
): Promise<string[] | undefined> {
  return (await waitingScope(ctx, filters)).ids;
}
