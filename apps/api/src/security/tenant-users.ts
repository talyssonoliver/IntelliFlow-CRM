/**
 * User ids that arrive in a request.
 *
 * The User model is outside the tenant filter on purpose (./tenant-filter.ts): a member of a
 * tenant can have their home elsewhere. So a procedure that stores a user id as an owner,
 * assignee or attendee checks here that the user belongs to the workspace.
 */

import { TRPCError } from '@trpc/server';
import { tenantUserWhere } from '@intelliflow/db';

interface UserCounter {
  user: { count(args: { where: Record<string, unknown> }): Promise<number> };
}

/** Throws NOT_FOUND unless every id is a user of the tenant; an unknown id fails the same way. */
export async function assertTenantUsers(
  db: unknown,
  tenantId: string,
  userIds: ReadonlyArray<string | null | undefined>,
  message = 'User not found'
): Promise<void> {
  const ids = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return;
  const found = await (db as UserCounter).user.count({
    where: { id: { in: ids }, ...tenantUserWhere(tenantId) },
  });
  if (found !== ids.length) throw new TRPCError({ code: 'NOT_FOUND', message });
}
