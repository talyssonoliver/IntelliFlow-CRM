/**
 * Looks at plan changes that were left open (#1697): a card that could not be put back on the plan,
 * or a payment whose news never reached us. The next Stripe event or plan action ends them, but
 * neither may come for weeks.
 *
 * It runs in the api, which holds the Stripe key, and not with the background jobs, which run in the
 * worker. Two api processes may look at once, as during a deploy: each row is taken over by one
 * conditional update, so the second leaves it alone. No database connection is held while Stripe
 * answers. Without an open change it is one small query, and Stripe is not asked.
 */
import { dbTime, readDbClock } from './db-clock';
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
    await follow(tenantId).catch((error: unknown) => {
      alarm('An open plan change could not be followed', { tenantId }, error);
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
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isStopped = false;
  const lookAfter = (ms: number) => {
    if (isStopped) return;
    timer = setTimeout(() => {
      run()
        .catch((error: unknown) => alarm('The look at open plan changes failed', {}, error))
        .finally(() => lookAfter(intervalMs));
    }, ms);
    timer.unref();
  };
  lookAfter(FIRST_AFTER_MS);
  return () => {
    isStopped = true;
    clearTimeout(timer);
  };
}
