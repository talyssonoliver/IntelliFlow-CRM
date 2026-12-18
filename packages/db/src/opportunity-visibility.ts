/**
 * Archived deals (PG-074) are hidden by default everywhere a deal is listed or counted: lists,
 * pipeline and forecast, analytics, search, home widgets, account and contact pages, and the AI
 * inputs. Trashed deals (deletedAt) are never in those places either. The two are independent
 * states, archiving does not set deletedAt and trashing does not set archivedAt, so the filter
 * names both. A lookup by id is NOT filtered by archivedAt, so an archived deal still opens and
 * can be unarchived.
 *
 * Spread `ACTIVE_OPPORTUNITY` into a `where`, or wrap one in `activeOpportunityWhere`. For a
 * relation filter or select on a parent (contact.opportunities, account._count), use the same
 * object inside `where`. It describes the state now: a query about a past date needs its own rule.
 */
export const ACTIVE_OPPORTUNITY = { archivedAt: null, deletedAt: null } as const;

export function activeOpportunityWhere<T extends object>(
  where?: T
): T & { archivedAt: null; deletedAt: null } {
  return { ...(where ?? ({} as T)), ...ACTIVE_OPPORTUNITY };
}
