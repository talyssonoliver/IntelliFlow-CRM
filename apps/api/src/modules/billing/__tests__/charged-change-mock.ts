import type { Mock } from 'vitest';

interface Plan {
  id: string;
  priceId: string;
  quantity: number;
}
const ok = <T>(value: T) => ({ isSuccess: true, isFailure: false, value });

/**
 * For tests that mock the adapter: a change that is charged reaches `updateSubscription`, and the
 * plan is the new one when it is read right after. Every price is 1.00 a seat, and every change
 * costs 1.00 today. How a change is paid is proven in billing.plan-payment.test.ts.
 */
export function chargedChanges(stripe: { listSubscriptions: Mock; updateSubscription: Mock }) {
  let changed: Plan | undefined;
  /** The last list before it was changed. A newer list says what the plan is after that. */
  let listedBefore: unknown[] | undefined;
  const lastList = (): unknown[] | undefined => stripe.listSubscriptions.mock.calls.at(-1);
  const listed = async (id: string): Promise<Plan | undefined> => {
    const answers = await Promise.all(stripe.listSubscriptions.mock.results.map((r) => r.value));
    const plans: Plan[] = answers.flatMap((answer) => answer.value ?? []);
    return plans.filter((plan) => plan.id === id).at(-1);
  };
  return {
    getPrice: async (id: string) =>
      ok({
        ...{ id, unitAmount: 100, currency: 'GBP' },
        billingCycle: id.includes('annual') ? 'annual' : 'monthly',
      }),
    previewPlanChange: async () => ok({ amountDue: 100, total: 100, currency: 'GBP' }),
    previewNextPeriod: async (_id: string, { quantity }: { quantity: number }) =>
      ok({ total: quantity * 100, currency: 'GBP' }),
    getSubscription: async (id: string) => {
      const isChanged = changed?.id === id && listedBefore === lastList();
      const now = isChanged ? changed : await listed(id);
      return ok(now ?? null);
    },
    chargePlanChange: async (id: string, change: Plan & { itemId: string }) => {
      const { itemId, priceId, quantity } = change;
      const answer = await stripe.updateSubscription(id, { itemId, priceId, quantity });
      if (!answer.isSuccess) return answer;
      changed = { ...(await listed(id)), id, priceId, quantity };
      listedBefore = lastList();
      return answer;
    },
  };
}

/** What the page showed for so many seats. */
export const shownFor = (seats: number) => ({
  ...{ amount: seats * 100, currency: 'GBP', amountToday: 100 },
  prorationDate: Math.floor(Date.now() / 1000),
  ...{ replaces: null, kind: 'now' as const, at: null },
});
/** What checkout showed. */
export const SHOWN_PRICE = { amount: 100, currency: 'GBP' };
