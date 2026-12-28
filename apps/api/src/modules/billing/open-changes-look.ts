/**
 * Looks at what was left open (#1697): a plan change whose card could not be put back or whose
 * payment we never heard of, and a purchase after which nobody has decided which card pays from now
 * on. The next Stripe event or plan action ends the first, but neither may come for weeks.
 *
 * What had to wait for somebody else is looked at after one and after six minutes too. That is kept in
 * the memory of this process only: a restart loses the time, and the look after the start finds it.
 *
 * It runs in the api, which holds the Stripe key, and not with the background jobs, which run in the
 * worker. Two api processes may look at once, as during a deploy: each row is taken over by one
 * conditional update, so the second leaves it alone. No database connection is held while Stripe
 * answers. Without an open change it is one small query, and Stripe is not asked.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { dbTime, readDbClock } from './db-clock';
import { CustomerBusyError } from './customer-lock';
import { looking, onLeftOpen } from './look-again';
import type { Db } from './one-subscription';
import { alarm } from './one-subscription';
import { PLAN_CHANGE_MARK } from './plan-change-request';

const HOURLY_MS = 60 * 60_000;
/** Soon after the start: an api that sleeps when nobody uses it never gets to the next hour. */
const FIRST_AFTER_MS = 60_000;

/** 0: off. Only a long-lived server that holds the Stripe key looks. */
export function openChangesIntervalFromEnv(env: NodeJS.ProcessEnv): number {
  if (env.NODE_ENV === 'test' || env.VITEST) return 0;
  if (env.VERCEL || env.AWS_LAMBDA_FUNCTION_NAME) return 0;
  return env.STRIPE_SECRET_KEY ? HOURLY_MS : 0;
}

/** Workspaces whose open change could not be followed: told once, until it can be again. */
const told = new Set<string>();

/**
 * One look, at all of them, the ones that wait longest first: a workspace has one open change at most,
 * and only its name is read here. A change that cannot be followed does not keep the others waiting.
 */
export async function lookAtOpenChanges(
  db: Pick<Db, 'billingCheckoutAttempt' | '$queryRaw'>,
  follow: (tenantId: string) => Promise<void>
): Promise<void> {
  await readDbClock(db);
  const open = await db.billingCheckoutAttempt.findMany({
    where: {
      state: 'ASKING',
      workedOnUntil: { lte: dbTime() },
      request: { startsWith: PLAN_CHANGE_MARK },
    },
    select: { tenantId: true },
    orderBy: { workedOnUntil: 'asc' },
  });
  for (const { tenantId } of open) {
    const followed = follow(tenantId).then(() => void told.delete(tenantId));
    await followed.catch((error: unknown) => {
      if (told.has(tenantId)) return;
      told.add(tenantId);
      alarm('An open plan change could not be followed', { tenantId }, error);
    });
  }
}

/** Plans of which it could not be settled which card pays: told once, until it can be. */
const cardsTold = new Set<string>();

/** The same for purchases: which card pays for the plan from now on. */
export async function lookAtPurchases(
  db: Pick<Db, 'billingCheckoutAttempt'>,
  settleCard: (subscriptionId: string) => Promise<unknown>
): Promise<void> {
  const bought = await db.billingCheckoutAttempt.findMany({
    where: {
      ...{ state: 'SETTLED', cardSettledAt: null, stripeSubscriptionId: { not: null } },
      NOT: { request: { startsWith: PLAN_CHANGE_MARK } },
    },
    select: { tenantId: true, stripeSubscriptionId: true },
    orderBy: { settledAt: 'asc' },
  });
  for (const { tenantId, stripeSubscriptionId } of bought) {
    if (!stripeSubscriptionId) continue;
    const settled = settleCard(stripeSubscriptionId).then(
      () => void cardsTold.delete(stripeSubscriptionId)
    );
    await settled.catch((error: unknown) => {
      if (error instanceof CustomerBusyError || cardsTold.has(stripeSubscriptionId)) return;
      cardsTold.add(stripeSubscriptionId);
      const names = { tenantId, stripeSubscriptionId };
      alarm('Which card pays for a plan could not be settled', names, error);
    });
  }
}

/** Looks again an hour after each look has ended, so there is one at a time. Returns its end. */
export function startOpenChangesLook({
  intervalMs,
  run,
}: {
  intervalMs: number;
  run: () => Promise<void>;
}): () => void {
  if (intervalMs <= 0) return () => undefined;
  /** Soon means a full minute of the clock: however much is left open, there is one look in each. */
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  let isStopped = false;
  let last = Promise.resolve();
  const look = () => {
    last = last
      .then(() => looking.run(true, run))
      .catch((error: unknown) => alarm('The look at open plan changes failed', {}, error));
    return last;
  };
  // Work that holds a lock may ask for a look. That one has to take its own: when it starts, the lock
  // of that work is long given back.
  const outside = AsyncLocalStorage.snapshot();
  const lookAfter = (ms: number, slot: number, then: () => void) => {
    if (isStopped || timers.has(slot)) return;
    const start = () => {
      timers.delete(slot);
      look().then(then, then);
    };
    const timer = outside(() => setTimeout(start, ms));
    timer.unref();
    timers.set(slot, timer);
  };
  const everyHour = () => lookAfter(intervalMs, 0, everyHour);
  const soon = (ms: number) => {
    const now = performance.now();
    const minute = Math.ceil((now + ms) / 60_000);
    lookAfter(minute * 60_000 - now, minute, () => {});
  };
  lookAfter(FIRST_AFTER_MS, 0, everyHour);
  const forget = onLeftOpen(soon);
  return () => {
    isStopped = true;
    forget();
    timers.forEach((timer) => clearTimeout(timer));
  };
}
