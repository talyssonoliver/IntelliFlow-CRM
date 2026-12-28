/**
 * The time of the database (#1697). Two api processes on two machines may have clocks that differ, and
 * a row that says until when someone works on it must mean the same to both.
 *
 * It is read with the row that is about to be worked on, and goes on from there by a clock of ours that
 * never jumps.
 */

import type { PrismaClient } from '@intelliflow/db';

let read: { time: number; at: number } | undefined;

/** Asks the database. What it says can only be older than its time now, which waits a little longer. */
export async function readDbClock(db: Pick<PrismaClient, '$queryRaw'>): Promise<void> {
  const [{ now }] = await db.$queryRaw<[{ now: Date }]>`SELECT now() AS "now"`;
  read = { time: now.getTime(), at: performance.now() };
}

/** Its time, `ms` from now. */
export function dbTime(ms = 0): Date {
  const now = read ? read.time + performance.now() - read.at : Date.now();
  return new Date(Math.floor(now) + ms);
}

/**
 * For a row that nobody works on any more. A minute back, because the clock of a database can be set
 * back a little, and the row must be free at once all the same.
 */
export const freeSince = (): Date => dbTime(-60_000);
