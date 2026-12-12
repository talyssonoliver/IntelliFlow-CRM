/**
 * Archived deals (PG-074) are hidden by default everywhere a deal is listed or counted: lists,
 * pipeline and forecast, analytics, search, home widgets, account and contact pages, and the AI
 * inputs. A lookup by id is NOT filtered, so an archived deal still opens and can be unarchived.
 *
 * Spread `ACTIVE_OPPORTUNITY` into a `where`, or wrap one in `activeOpportunityWhere`. For a
 * relation filter or select on a parent (contact.opportunities, account._count), use the same
 * object inside `where`.
 */
export const ACTIVE_OPPORTUNITY = { archivedAt: null } as const;

export function activeOpportunityWhere<T extends object>(where?: T): T & { archivedAt: null } {
  return { ...(where ?? ({} as T)), archivedAt: null };
}
