/** What the tests of a pause share: one workspace whose paid month runs from 20 December to 20 January. */
import { vi } from 'vitest';
import { billingRouter, clearBillingCache, followOpenPlanChange } from '../billing.router';
import { lookAtOpenChanges } from '../open-changes-look';
import { captureException } from '../../../tracing/sentry';
import { checkoutDb } from './checkout-db';
import { fakeStripePlan, PRICE_ENV } from './stripe-plan-fake';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
/** The time of day at which this plan renews. */
export const on = (day: string, time = '17:46:40') => new Date(`${day}T${time}Z`);
export const seconds = (date: Date) => date.getTime() / 1_000;

export type Person = {
  userId?: string;
  role?: string;
  tenantId?: string;
  stripeCustomerId?: string | null;
};

export function pauseSetup() {
  vi.useFakeTimers();
  vi.setSystemTime(on('2027-01-05', '12:00:00'));
  vi.mocked(captureException).mockClear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  clearBillingCache();
  for (const [name, value] of Object.entries(PRICE_ENV)) vi.stubEnv(name, value);
  vi.stubEnv('BILLING_PAUSE_ENABLED', 'true');
  const db = checkoutDb();
  const stripe = fakeStripePlan({ price: 'price_pro', quantity: 1 });
  stripe.anchor = seconds(on('2026-11-20'));
  stripe.periodStart = seconds(on('2026-12-20'));
  stripe.periodEnd = seconds(on('2027-01-20'));
  const published: { eventType: string; resumesAt?: Date }[] = [];
  const switchedTo: string[] = [];

  const api = (person: Person = {}) =>
    billingRouter.createCaller({
      user: {
        ...{ userId: 'u1', email: 'a@example.invalid', role: 'ADMIN', tenantId: 't1' },
        ...{ stripeCustomerId: 'cus_1', emailVerified: true },
        ...person,
      },
      prisma: db,
      container: {
        get: () => ({
          syncModulesToPlan: async (_tenant: string, plan: string) => void switchedTo.push(plan),
        }),
        adapters: { eventBus: { publish: async (event: never) => void published.push(event) } },
      },
    } as never);

  /** Runs it to its end, however long it waits. A refusal is its message. */
  async function run<T>(work: Promise<T>): Promise<T | string> {
    const result = work.catch((error: Error) => error.message);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    return result;
  }
  const setPause =
    (durationMonths: 1 | 2 | 3 = 1, person?: Person) =>
    async () => {
      const { choices } = await api(person).previewPause();
      const until = choices.find(({ months }) => months === durationMonths)?.until ?? new Date(0);
      return api(person).pauseSubscription({ durationMonths, until });
    };
  const follow = () => followOpenPlanChange(db as never, 't1');
  return {
    db,
    stripe,
    api,
    run,
    published,
    switchedTo,
    /** What the page does: shows the days, and sends the chosen one back. */
    pause: (months?: 1 | 2 | 3, person?: Person) => run(setPause(months, person)()),
    setPause,
    /** Time goes on, and Stripe does what is due. */
    async goTo(date: Date) {
      vi.setSystemTime(date);
      clearBillingCache();
      return api().getSubscription();
    },
    webhook: () => run(follow()),
    /** The hourly look, when no event came. */
    look: () => run(lookAtOpenChanges(db as never, follow)),
    states: () => db.attempts.map(({ state }) => state),
    alarms: () => vi.mocked(captureException).mock.calls.map(([error]) => (error as Error).message),
  };
}

export function pauseTeardown() {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
}
