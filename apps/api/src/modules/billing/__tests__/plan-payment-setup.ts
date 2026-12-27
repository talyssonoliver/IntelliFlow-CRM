/**
 * The set-up of the plan payment tests (#1697). The real router, attempt and Stripe adapter run. Only
 * the network and the database are replaced.
 */
import { afterEach, beforeEach, vi } from 'vitest';
import { billingRouter, clearBillingCache, followOpenPlanChange } from '../billing.router';
import { lookAtOpenChanges } from '../open-changes-look';
import { captureException } from '../../../tracing/sentry';
import { checkoutDb } from './checkout-db';
import { fakeStripePlan, PRICE_ENV } from './stripe-plan-fake';

export const STARTER = { price: 'price_starter', quantity: 1 };
export const PRO = { price: 'price_pro', quantity: 1 };
/** A plan that was given two seats by hand in Stripe. No change asks for more than one. */
export const TWO_SEATS = { price: 'price_starter', quantity: 2 };
/** The middle of the paid period, in which every test starts. */
const HALF_WAY = 1_898_790_400_000;
/** Half of the difference between Professional and Starter. */
export const TODAY = 2_500;
export const CHARGE = 'POST /subscriptions/sub_1';
export const PAY = 'POST /invoices/in_1/pay';
export const VOID = 'POST /invoices/in_1/void';
export const PLAN_LATER = 'POST /subscription_schedules';
export const RELEASE = 'POST /subscription_schedules/sched_1/release';
export const ATTACH = 'POST /payment_methods/pm_typed/attach';
export const DETACH = 'POST /payment_methods/pm_typed/detach';
export const MINUTE = 60_000;
/** The alarm for a plan that does not have its own card yet. */
export const CARD_BACK = 'The card of a plan could not be put back after a plan change';

export let db: ReturnType<typeof checkoutDb>;
export let stripe: ReturnType<typeof fakeStripePlan>;
export let switchedTo: string[];
/** What the page showed last as the amount of today: that is charged, or nothing. */
export let shownToday: number;
type Choice = { planId: string; billingCycle: 'monthly' | 'annual' };
type Person = {
  userId?: string;
  role?: string;
  stripeCustomerId?: string | null;
  tenantId?: string;
};

/** The module service, which switches a plan on for its workspace. */
export const container = {
  get: () => ({
    syncModulesToPlan: async (_tenant: string, plan: string) => void switchedTo.push(plan),
  }),
} as never;
/** Somebody else works for this customer, and does not come to an end. */
export const keepBusy = (customer = 'cus_1') =>
  void db.customers.set(customer, { holder: '/other', until: Infinity, askedAt: null });
const follow = (tenantId = 't1') => followOpenPlanChange(db as never, tenantId, container);

export const api = (person: Person = {}) =>
  billingRouter.createCaller({
    user: {
      ...{ userId: 'u1', email: 'a@example.invalid', role: 'ADMIN', tenantId: 't1' },
      ...{ stripeCustomerId: 'cus_1', emailVerified: true },
      ...person,
    },
    prisma: db,
    container,
  } as never);

/** Runs it to its end, however long it waits. A refusal is its message. */
export async function run<T>(work: Promise<T>): Promise<T | string> {
  const result = work.catch((error: Error) => error.message);
  await vi.advanceTimersByTimeAsync(120_000);
  return result;
}
export const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

type Offer = Awaited<ReturnType<ReturnType<typeof api>['previewPlanChange']>>;
/** What the page sends back of an offer: all that the customer was shown. */
export const shownOf = (offer: Offer) => {
  const { amount, currency, amountToday, prorationDate, replaces, kind, at } = offer;
  return { amount, currency, amountToday, prorationDate, replaces, kind, at };
};

/** What the page does: shows the offer, and sends back what it showed. */
type More = { paymentMethodId?: string; otherCardFirst?: boolean; person?: Person };
export async function confirm(choice: Choice, more: More = {}) {
  const { person, ...input } = more;
  const offer = await api(person).previewPlanChange(choice);
  shownToday = offer.amountToday;
  const expected = shownOf(offer);
  return () => api(person).updateSubscription({ ...choice, ...input, expected });
}
export const change = async (...order: Parameters<typeof confirm>) =>
  run((await confirm(...order))());
export const toPro = { planId: 'professional', billingCycle: 'monthly' } as const;
export const toStarter = { planId: 'starter', billingCycle: 'monthly' } as const;
/** More than Starter by the month, and less than Professional. */
export const toStarterYear = { planId: 'starter', billingCycle: 'annual' } as const;
export const toProYear = { planId: 'professional', billingCycle: 'annual' } as const;
export const states = () => db.attempts.map(({ state }) => state);
export const finish = (gaveUp = false) =>
  run(api().finishPlanChange({ changeId: db.attempts.at(-1)!.id, gaveUp }));
export const webhook = () => run(follow());
export const lookOnce = () => lookAtOpenChanges(db as never, follow);
/** The hourly look, when no event came. */
export const look = () => run(lookOnce());
export const alarms = () =>
  vi.mocked(captureException).mock.calls.map(([error]) => (error as Error).message);

/** Puts another plan in place of the one every test starts with. */
export function startWith(plan: typeof STARTER): void {
  stripe = fakeStripePlan(plan);
}

/** Called once by each test file, which also replaces the error reports: that is done per file. */
export function usePlanPayments(): void {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(HALF_WAY);
    vi.mocked(captureException).mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearBillingCache();
    for (const [name, value] of Object.entries(PRICE_ENV)) vi.stubEnv(name, value);
    db = checkoutDb();
    stripe = fakeStripePlan(STARTER);
    switchedTo = [];
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
}
