/**
 * Who started a payment that waits for the bank, and who ended it (#1697). Any administrator of the
 * workspace may end one, so that a payment nobody goes on with does not keep the others from the
 * plan. The person who started it hears whose doing it was.
 */

import { tenantUserWhere } from '@intelliflow/db';
import { isWithin, type Db } from './one-subscription';
import { readDbClock } from './db-clock';
import { planChangeIn, type PlanChange } from './plan-change-request';

const NOBODY_KNOWN = 'Another administrator';
/** How long the person who started it reads that it was ended, unless the plan changes before. */
const TOLD_FOR_MS = 7 * 24 * 60 * 60_000;

/** A person's name, while they are in the workspace. */
export async function nameOf(db: Db, tenantId: string, userId: string): Promise<string> {
  const person = await db.user.findFirst({
    where: { id: userId, ...tenantUserWhere(tenantId) },
    select: { name: true },
  });
  return person?.name?.trim() || NOBODY_KNOWN;
}

/** Whoever ended this person's payment, or undefined: they ended it themselves, or it ran out. */
export const endedByOther = ({ endedBy, refused }: PlanChange, userId: string) =>
  refused || endedBy === userId ? undefined : endedBy;

export const endedByMessage = (name: string): string =>
  `${name} ended this payment. Your plan has not changed.`;

/** The last change of the workspace, when it was this person's payment and somebody else ended it. */
export async function endedForPerson(
  db: Db,
  { tenantId, userId }: { tenantId: string; userId: string }
): Promise<{ by: string; priceId: string } | null> {
  await readDbClock(db);
  const last = await db.billingCheckoutAttempt.findFirst({
    where: { tenantId },
    orderBy: { createdAt: 'desc' },
  });
  if (last?.userId !== userId || last.state !== 'FAILED') return null;
  if (!isWithin(TOLD_FOR_MS, last.settledAt)) return null;
  const change = planChangeIn(last.request);
  const by = change && endedByOther(change, userId);
  return by ? { by: await nameOf(db, tenantId, by), priceId: change.priceId } : null;
}
