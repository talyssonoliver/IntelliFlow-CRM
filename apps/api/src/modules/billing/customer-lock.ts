/**
 * One piece of work at a time for one Stripe customer (#1697).
 *
 * Their default card and their saved cards are the same for every workspace they pay for, so the lock
 * of a workspace does not cover them. This one does. It is a row that says who holds it and until
 * when, because no database connection may be held while Stripe answers.
 *
 * - Only the clock of the database counts: two api processes may run on two machines.
 * - It is renewed before every request to Stripe, and nothing is sent when that fails.
 * - A request without an answer can still be carried out by Stripe for some minutes. Nobody takes over
 *   in that time, also when the holder is gone or has given the lock back.
 *
 * Taken after the row of a workspace, never before it, and never two of them at a time.
 */

import { randomUUID } from 'node:crypto';
import { Prisma, type PrismaClient } from '@intelliflow/db';
import { PLAN_BEING_CHANGED_MESSAGE } from '@intelliflow/validators';
import { alarm, IN_FLIGHT_MS, pause, refuse } from './one-subscription';

type LockDb = Pick<PrismaClient, '$executeRaw'>;

/** One request to Stripe. Sent again with the same key, it is the same one. */
export interface StripeRequest {
  id: string;
  isWrite: boolean;
}
/** `unknown`: Stripe may have done it, or may do it yet. */
export type StripeOutcome = 'done' | 'refused' | 'unknown';

export interface CustomerLock {
  /** Before each request: still ours, for one request more. False: it must not be sent. */
  mayAsk(request: StripeRequest): Promise<boolean>;
  /** What became of a request that was sent. */
  answered(request: StripeRequest, outcome: StripeOutcome): void;
  /** Gives it back. It never fails: the work before it is done, and the lock ends by itself. */
  release(): Promise<void>;
}

const HOLD_MS = 75_000;
/** What must be left of that when a request goes out: its limit of 20 s, and a margin. */
const NEEDED_MS = 25_000;
/** How long someone waits for the one before them. */
const WAIT_MS = 3_000;
const TRY_EVERY_MS = 300;

/** Takes the lock, or returns null when someone else has it. `clock` never jumps, unlike the time. */
export async function takeCustomer(
  db: LockDb,
  stripeCustomerId: string,
  clock: () => number = () => performance.now()
): Promise<CustomerLock | null> {
  const holder = randomUUID();
  const taken = await db.$executeRaw`
    INSERT INTO "billing_customer_locks" AS held ("stripeCustomerId", "holder", "heldUntil")
    VALUES (${stripeCustomerId}, ${holder}, now() + ${HOLD_MS}::int * interval '1 millisecond')
    ON CONFLICT ("stripeCustomerId") DO UPDATE
    SET "holder" = EXCLUDED."holder", "heldUntil" = EXCLUDED."heldUntil", "askedAt" = NULL
    WHERE held."heldUntil" <= now()
      AND (held."askedAt" IS NULL
        OR held."askedAt" <= now() - ${IN_FLIGHT_MS}::int * interval '1 millisecond')`;
  return taken === 1 ? holdOf(db, { stripeCustomerId, holder }, clock) : null;
}

function holdOf(
  db: LockDb,
  { stripeCustomerId, holder }: { stripeCustomerId: string; holder: string },
  clock: () => number
): CustomerLock {
  /** Writes without a known result. True: one try of it had no answer, so a refusal says nothing. */
  const open = new Map<string, boolean>();
  let isOver = false;

  const lose = () => {
    if (!isOver)
      alarm('The lock of a customer was lost during work at Stripe', { stripeCustomerId });
    isOver = true;
  };

  const renew = (isWrite: boolean) => db.$executeRaw`
    UPDATE "billing_customer_locks"
    SET "heldUntil" = now() + ${HOLD_MS}::int * interval '1 millisecond',
      "askedAt" = CASE WHEN ${isWrite}::boolean THEN now()
        WHEN ${open.size > 0}::boolean THEN "askedAt" END
    WHERE "stripeCustomerId" = ${stripeCustomerId} AND "holder" = ${holder}
      AND "heldUntil" > now()`;

  return {
    async mayAsk({ id, isWrite }) {
      if (isOver) return false;
      const isNew = isWrite && !open.has(id);
      if (isNew) open.set(id, false);
      const started = clock();
      const kept = await renew(isWrite).catch((error: unknown) => {
        console.error('[Billing] The lock of a customer could not be renewed', { error });
        return null;
      });
      if (kept === 0) lose();
      const isInTime = kept === 1 && clock() - started <= HOLD_MS - NEEDED_MS;
      if (!isInTime && isNew) open.delete(id);
      return isInTime;
    },

    answered({ id, isWrite }, outcome) {
      if (!isWrite) return;
      if (outcome === 'unknown') open.set(id, true);
      else if (outcome === 'done' || !open.get(id)) open.delete(id);
    },

    async release() {
      if (isOver) return;
      try {
        const ours = Prisma.sql`"stripeCustomerId" = ${stripeCustomerId} AND "holder" = ${holder}`;
        const given =
          open.size > 0
            ? await db.$executeRaw`
              UPDATE "billing_customer_locks" SET "heldUntil" = now() WHERE ${ours}`
            : await db.$executeRaw`DELETE FROM "billing_customer_locks" WHERE ${ours}`;
        if (given === 0) lose();
      } catch (error) {
        console.error('[Billing] The lock of a customer could not be given back', { error });
      }
      isOver = true;
    },
  };
}

/** Does the work under the lock, and gives it back whatever comes of it. Refuses when it is not free. */
export async function underCustomerLock<T>(
  db: LockDb,
  stripeCustomerId: string,
  work: (lock: CustomerLock) => Promise<T>
): Promise<T> {
  const giveUp = performance.now() + WAIT_MS;
  let lock = await takeCustomer(db, stripeCustomerId);
  while (!lock && performance.now() < giveUp) {
    await pause(TRY_EVERY_MS);
    lock = await takeCustomer(db, stripeCustomerId);
  }
  if (!lock) return refuse(PLAN_BEING_CHANGED_MESSAGE);
  try {
    return await work(lock);
  } finally {
    await lock.release();
  }
}
