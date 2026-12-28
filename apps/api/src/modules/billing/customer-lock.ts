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
 *   in that time, also when the holder is gone or has given the lock back. Only the same piece of work
 *   may go on: a customer who presses again, or an event that ends what was left open.
 *
 * Taken after the row of a workspace, never before it, and never two of them at a time.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import type { StripeGuard } from '@intelliflow/adapters';
import { Prisma, type PrismaClient } from '@intelliflow/db';
import { PAYER_IS_BUSY_MESSAGE } from '@intelliflow/validators';
import { alarm, IN_FLIGHT_MS, pause } from './one-subscription';

type LockDb = Pick<PrismaClient, '$executeRaw' | '$queryRaw'>;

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

interface Taking {
  /** The piece of work it is for, when that may be taken up again: the id of its row. */
  workId?: string;
  /** It never jumps, unlike the time. */
  clock?: () => number;
}

/** Takes the lock, or returns null when someone else has it. */
export async function takeCustomer(
  db: LockDb,
  stripeCustomerId: string,
  { workId = '', clock = () => performance.now() }: Taking = {}
): Promise<CustomerLock | null> {
  const holder = `${workId}/${randomUUID()}`;
  const inFlight = Prisma.sql`held."askedAt" > now() - ${IN_FLIGHT_MS}::int * interval '1 millisecond'`;
  const [taken] = await db.$queryRaw<{ isAsked: boolean }[]>`
    INSERT INTO "billing_customer_locks" AS held ("stripeCustomerId", "holder", "heldUntil")
    VALUES (${stripeCustomerId}, ${holder}, now() + ${HOLD_MS}::int * interval '1 millisecond')
    ON CONFLICT ("stripeCustomerId") DO UPDATE
    SET "holder" = EXCLUDED."holder", "heldUntil" = EXCLUDED."heldUntil",
      "askedAt" = CASE WHEN ${inFlight} THEN held."askedAt" END
    WHERE held."heldUntil" <= now()
      AND (${inFlight} IS NOT TRUE
        OR (${workId} <> '' AND split_part(held."holder", '/', 1) = ${workId}))
    RETURNING "askedAt" IS NOT NULL AS "isAsked"`;
  return taken ? holdOf(db, { stripeCustomerId, holder, ...taken }, clock) : null;
}

function holdOf(
  db: LockDb,
  {
    stripeCustomerId,
    holder,
    isAsked,
  }: { stripeCustomerId: string; holder: string; isAsked: boolean },
  clock: () => number
): CustomerLock {
  /** Writes without a known result. True: one try of it had no answer, so a refusal says nothing. */
  const open = new Map<string, boolean>(isAsked ? [['before', true]] : []);
  let isOver = false;
  let isTold = false;

  /** Whatever was under way has stopped halfway, so a person hears of it, once. */
  const tell = () => {
    if (!isTold)
      alarm('The lock of a customer was lost during work at Stripe', { stripeCustomerId });
    isTold = true;
  };
  const lose = () => {
    if (!isOver) tell();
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
      // Nobody has it, but the work stops all the same.
      if (!isInTime && isWrite) tell();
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

/** Someone else works for this customer. Nothing was begun. */
export class CustomerBusyError extends TRPCError {
  constructor() {
    super({ code: 'CONFLICT', message: PAYER_IS_BUSY_MESSAGE });
  }
}

/** The lock that the work of this moment has. No step can forget to hand it on. */
const works = new AsyncLocalStorage<{ stripeCustomerId: string; lock: CustomerLock }>();

/** What changes a plan, its cards or its bills. Setup fees, checkout pages and portals do not. */
const NEEDS_LOCK = [
  /^\/subscriptions(\/|$)/,
  /^\/subscription_schedules(\/|$)/,
  /^\/payment_methods\/[^/]+\/(attach|detach)$/,
  /^\/customers\/[^/]+$/,
  /^\/invoices\/[^/]+(\/(void|pay))?$/,
  /^\/credit_notes$/,
];
const knowingly = new AsyncLocalStorage<true>();
/** The kinds of request the alarm was raised for since this process began. */
const told = new Set<string>();

/** For the few writes that are safe beside all other work. Say there why. */
export const knowinglyWithoutLock = <T>(work: () => Promise<T>): Promise<T> =>
  knowingly.run(true, work);

/**
 * A path that was forgotten. It is an error while we build it. In production it is sent all the same:
 * nobody is kept from paying or cancelling by a fault of ours.
 */
function noteMissingLock(method: string, endpoint: string): void {
  if (knowingly.getStore() || !NEEDS_LOCK.some((one) => one.test(endpoint))) return;
  const message = 'A plan or a card was changed without the lock';
  const request = `${method} ${endpoint.replace(/(?<=^\/\w+\/)[^/]+/, 'id')}`;
  if (process.env.NODE_ENV !== 'production') throw new Error(`${message}: ${request}`);
  if (told.has(request)) return;
  told.add(request);
  alarm(message, { request });
}

/** Stands before every request to Stripe. A read changes nothing, so it is never held back. */
export const lockGuard: StripeGuard = {
  async mayAsk(request) {
    const now = works.getStore();
    if (now) return (await now.lock.mayAsk(request)) || !request.isWrite;
    if (request.isWrite) noteMissingLock(request.method, request.endpoint);
    return true;
  },
  answered: (request, outcome) => works.getStore()?.lock.answered(request, outcome),
};

/** Does the work under the lock, and gives it back whatever comes of it. Refuses when it is not free. */
export async function underCustomerLock<T>(
  db: LockDb,
  stripeCustomerId: string,
  work: (lock: CustomerLock) => Promise<T>,
  workId?: string
): Promise<T> {
  const now = works.getStore();
  if (now?.stripeCustomerId === stripeCustomerId) return work(now.lock);
  // Two at a time could wait for each other.
  if (now) throw new Error('One Stripe customer at a time: give the first one back before');
  const giveUp = performance.now() + WAIT_MS;
  let lock = await takeCustomer(db, stripeCustomerId, { workId });
  while (!lock && performance.now() < giveUp) {
    await pause(TRY_EVERY_MS);
    lock = await takeCustomer(db, stripeCustomerId, { workId });
  }
  if (!lock) throw new CustomerBusyError();
  const taken = lock;
  try {
    return await works.run({ stripeCustomerId, lock: taken }, () => work(taken));
  } finally {
    await taken.release();
  }
}
