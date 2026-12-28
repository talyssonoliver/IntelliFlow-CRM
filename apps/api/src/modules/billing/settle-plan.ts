/**
 * Gives a workspace the plan Stripe has for it NOW (#1697).
 *
 * What was read a moment ago can be old by the time it is stored: a change, or a late event, may
 * come in between. So the plan is read again after every write, until two reads are the same.
 * Whoever finishes last has then stored the newest plan.
 *
 * A workspace can have had more than one plan. An event of the one that ended may be on its way when
 * the next one is on already, so what is paid for the workspace as a whole decides in the end.
 */

import { PLAN_TIERS, type PlanTier } from '@intelliflow/domain';
import { alarm } from './one-subscription';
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
 * Switches a paid plan on for the workspace, and says which level that is. A client portal's
 * subscription is for the client's own service, never for a plan of ours, and one that names another
 * workspace is that workspace's. A paid plan that cannot be switched on is an error: someone has paid
 * for it. It waits for nothing else: see `settleLevel`.
 */
export async function switchPlanOn(
  modules: ModuleSwitch | null | undefined,
  tenantId: string,
  plan: PlanNow
): Promise<PlanTier | undefined> {
  if (!isPaidFor(tenantId, plan)) return undefined;
  const tier = tierOf(plan);
  if (!tier) throw new Error('a paid price belongs to no plan');
  await switchTo(modules, tenantId, tier);
  return tier;
}

const tierOf = ({ priceId: id, priceMetadata: metadata }: PlanNow) =>
  planTierOfPaidPrice({ id, metadata });

/** In use now, and for this workspace. */
function isPaidFor(tenantId: string, { status, metadata = {} }: PlanNow): boolean {
  const { tenantSlug, tenantId: named = tenantId } = metadata;
  return !tenantSlug && named === tenantId && grantsPlan('customer.subscription.updated', status);
}

async function switchTo(
  modules: ModuleSwitch | null | undefined,
  tenantId: string,
  tier: PlanTier
): Promise<void> {
  if (!modules) throw new Error('no module service to switch the plan on');
  await modules.syncModulesToPlan(tenantId, tier);
}

/** Told once for each workspace, until the api starts again. */
const toldSeveral = new Set<string>();
function tellSeveral(tenantId: string, count: number): void {
  if (count < 2 || toldSeveral.has(tenantId)) return;
  toldSeveral.add(tenantId);
  alarm('A workspace pays for more than one plan: check which one it wants', { tenantId });
}

/**
 * The second look, after one plan was switched on or was found ended: the level of the workspace is
 * the highest of the plans that are paid for it now. It decides which level, never that there is none:
 * without a plan in use nothing is written. When the plans cannot be read it throws, and nothing is
 * written either. `written` is the level that was just switched on.
 */
export async function settleLevel(
  modules: ModuleSwitch | null | undefined,
  tenantId: string,
  written: PlanTier | undefined,
  readAll: () => Promise<PlanNow[]>
): Promise<void> {
  let last = written;
  for (let round = 0; round < FOLLOW_AT_MOST; round++) {
    const paid = (await readAll()).filter((plan) => isPaidFor(tenantId, plan));
    tellSeveral(tenantId, paid.length);
    const tiers = new Set(paid.map(tierOf));
    const highest = [...PLAN_TIERS].reverse().find((tier) => tiers.has(tier));
    if (!highest || highest === last) return;
    await switchTo(modules, tenantId, highest);
    last = highest;
  }
  throw new Error('the plans of the workspace keep changing');
}
