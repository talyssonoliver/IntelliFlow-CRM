'use client';

/**
 * Plan Comparison Component
 *
 * Plan selection grid with billing toggle, comparison table, and FAQ.
 * Links to /billing/upgrade for plan change confirmation.
 * Uses shared PlanCard and PlanComparisonTable components.
 *
 * @implements PG-172 (Billing Ghost Pages — Plans)
 */

import * as React from 'react';
import { cn } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/lib/auth/AuthContext';
import {
  PLANS,
  getPlanOfSubscription,
  getAnnualSavingsPercent,
  isPauseSet,
} from '@/lib/billing/stripe-portal';
import {
  getPlanPriceForInterval,
  getPlanOption,
  canChangeToPlan,
} from '@/lib/billing/plan-changes';
import pricingData from '@/data/pricing-data.json';
import { PlanCard } from './plan-card';
import { PlanComparisonTable, PlanFaq } from './plan-comparison-table';
import { ErrorState, CardSkeleton } from './billing-shared';
import { pauseBlocks, PlanPause } from './plan-pause';
import { PlanManagersNotice, isPlanInUse, useIsPlanManager } from './plan-managers';
import { PLAN_MANAGERS_ONLY_MESSAGE } from '@intelliflow/validators';

export function PlanComparison() {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const isPlanManager = useIsPlanManager();
  const [interval, setInterval] = React.useState<'monthly' | 'annual'>('annual');

  const {
    data: subscription,
    isLoading,
    error,
  } = trpc.billing.getSubscription.useQuery(undefined, {
    enabled: isAuthenticated && !authLoading,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  if (isLoading || authLoading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <CardSkeleton rows={4} />
        <CardSkeleton rows={4} />
        <CardSkeleton rows={4} />
      </div>
    );
  }

  if (error) {
    return <ErrorState message="Failed to load subscription data. Please try again later." />;
  }

  // What was never paid for, or has ended, can be bought: it is not the current plan.
  const planInUse = isPlanInUse(subscription) ? subscription : null;
  const currentPlanId = getPlanOfSubscription(planInUse)?.id ?? null;
  const locked = !!planInUse && !isPlanManager;
  const isPaused = isPauseSet(subscription);
  const pauseNote = locked ? undefined : pauseBlocks(subscription);

  return (
    <div className="space-y-8">
      {/* Billing interval toggle */}
      <div className="flex justify-center">
        <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 p-1 bg-slate-50 dark:bg-slate-800">
          <button
            type="button"
            onClick={() => setInterval('monthly')}
            className={cn(
              'px-4 py-2 text-sm font-medium rounded-md transition-colors',
              interval === 'monthly'
                ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'
            )}
          >
            Monthly
          </button>
          <button
            type="button"
            onClick={() => setInterval('annual')}
            className={cn(
              'px-4 py-2 text-sm font-medium rounded-md transition-colors flex items-center gap-2',
              interval === 'annual'
                ? 'bg-white dark:bg-slate-700 text-slate-900 dark:text-white shadow-sm'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300'
            )}
          >
            Annual{' '}
            <span className="text-xs bg-[#10b981] text-white px-2 py-0.5 rounded">Save 17%</span>
          </button>
        </div>
      </div>

      <PlanPause plan={subscription} />
      {locked && <PlanManagersNotice />}

      {/* Plan cards grid */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        {PLANS.map((plan) => {
          const option = getPlanOption(plan.id, interval, {
            planId: currentPlanId,
            billingCycle: planInUse?.billingCycle,
          });
          const priceInfo = getPlanPriceForInterval(plan, interval);
          const savings = getAnnualSavingsPercent(plan);
          const changeCheck = canChangeToPlan(currentPlanId, plan.id);

          return (
            <PlanCard
              key={plan.id}
              variant="billing"
              id={plan.id}
              name={plan.name}
              description={plan.description}
              priceFormatted={priceInfo.formattedPerMonth}
              priceSubtext={interval === 'annual' ? priceInfo.formatted : undefined}
              savingsBadge={
                interval === 'annual' && priceInfo.savings ? priceInfo.savings : undefined
              }
              savingsPercent={interval === 'annual' ? savings : undefined}
              features={plan.features}
              isPopular={plan.popular}
              isCurrent={option.isCurrent}
              direction={option.direction}
              directionLabel={option.label}
              directionIcon={option.icon}
              changeAllowed={(changeCheck.allowed || option.isSwitch) && !locked && !isPaused}
              changeBlockedReason={locked ? PLAN_MANAGERS_ONLY_MESSAGE : changeCheck.reason}
              changeNote={pauseNote}
              href={`/billing/upgrade?plan=${plan.id}&cycle=${interval}`}
              compact
            />
          );
        })}

        {/* Custom tier (from pricing-data.json, not in PLANS) */}
        {(() => {
          const customTier = pricingData.tiers.find((t) => t.id === 'custom');
          if (!customTier) return null;
          return (
            <PlanCard
              key="custom"
              variant="billing"
              id="custom"
              name={customTier.name}
              description={customTier.description}
              priceFormatted="Contact Sales"
              priceSubtext={
                interval === 'annual' ? 'Volume discounts on annual contracts' : undefined
              }
              savingsBadge={interval === 'annual' ? 'Custom annual pricing' : undefined}
              features={[]}
              isCurrent={false}
              compact
              direction="upgrade"
              directionLabel="Contact Sales"
              directionIcon="handshake"
              changeAllowed={true}
              href="/contact?plan=custom"
            />
          );
        })()}
      </div>

      {/* Comparison table + FAQ */}
      <PlanComparisonTable className="pt-4" />
      <PlanFaq className="pt-4" />
    </div>
  );
}
