/**
 * Gives a workspace the plan Stripe has for it NOW (#1697).
 *
 * What was read a moment ago can be old by the time it is stored: a change, or a late event, may
 * come in between. So the plan is read again after every write, until two reads are the same.
 * Whoever finishes last has then stored the newest plan.
 */

import type { PlanTier } from '@intelliflow/domain';
import { grantsPlan, planTierOfPaidPrice } from './plan-price';

/** What decides which plan a workspace has, as Stripe has it at one moment. */
export interface PlanNow {
  status: string;
  priceId: string;
  /** The label on the price: only one made by hand in Stripe needs it. */
  priceMetadata?: Record<string, string>;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd?: boolean;
  /** Which workspace it is for, or whose client portal. */
  metadata?: Record<string, string>;
}

/** A plan that keeps changing is followed this often. */
const FOLLOW_AT_MOST = 4;

const stateOf = (plan: PlanNow): string =>
  JSON.stringify([
    plan.status,
    plan.priceId,
    plan.priceMetadata?.planTier ?? null,
    plan.currentPeriodEnd.getTime(),
    !!plan.cancelAtPeriodEnd,
    plan.metadata?.tenantId ?? null,
    plan.metadata?.tenantSlug ?? null,
  ]);

/** Writes the plan, and again for as long as it is another one when it is read after that. */
export async function followPlan<T extends PlanNow>(
  first: T,
  read: () => Promise<T>,
  write: (now: T) => Promise<void>
): Promise<void> {
  let now = first;
  for (let round = 0; round < FOLLOW_AT_MOST; round++) {
    await write(now);
    const after = await read();
    if (stateOf(after) === stateOf(now)) return;
    now = after;
  }
  throw new Error('the subscription keeps changing');
}

export interface ModuleSwitch {
  syncModulesToPlan(tenantId: string, planTier: PlanTier): Promise<unknown>;
}

/**
 * Switches a paid plan on for the workspace, and says whether it did. A client portal's subscription
 * is for the client's own service, never for a plan of ours, and one that names another workspace is
 * that workspace's. A paid plan that cannot be switched on is an error: someone has paid for it.
 */
export async function switchPlanOn(
  modules: ModuleSwitch | null | undefined,
  tenantId: string,
  plan: PlanNow
): Promise<boolean> {
  const { tenantSlug, tenantId: named = tenantId } = plan.metadata ?? {};
  if (tenantSlug || named !== tenantId) return false;
  if (!grantsPlan('customer.subscription.updated', plan.status)) return false;
  const tier = planTierOfPaidPrice({ id: plan.priceId, metadata: plan.priceMetadata });
  if (!tier) throw new Error('a paid price belongs to no plan');
  if (!modules) throw new Error('no module service to switch the plan on');
  await modules.syncModulesToPlan(tenantId, tier);
  return true;
}
