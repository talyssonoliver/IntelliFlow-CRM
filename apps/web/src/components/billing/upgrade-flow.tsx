'use client';

/**
 * Upgrade Flow Component
 *
 * Two modes:
 * 1. No ?plan= param → shows full plan cards (non-compact, with features) for selection
 * 2. ?plan=X param → shows confirmation with proration preview
 *
 * @implements PG-172 (Billing Ghost Pages — Upgrade)
 */

import * as React from 'react';
import Link from 'next/link';
import { useSearchParams, useRouter } from 'next/navigation';
import { Card, CardHeader, CardTitle, CardContent, Badge, Button, cn } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/lib/auth/AuthContext';
import {
  PLANS,
  getPlanById,
  getPlanOfSubscription,
  getAnnualSavingsPercent,
  isPauseSet,
  type Plan,
} from '@/lib/billing/stripe-portal';
import {
  comparePlans,
  getPlanChangeDirectionDisplay,
  getPlanOption,
  getPlanPriceForInterval,
  canChangeToPlan,
  getFeatureChangeBadge,
  type PlanComparison,
} from '@/lib/billing/plan-changes';
import {
  PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_ISSUE_SUBSCRIPTION_STATUSES,
  PLAN_MANAGERS_ONLY_MESSAGE,
} from '@intelliflow/validators';
import pricingData from '@/data/pricing-data.json';
import { PlanCard } from './plan-card';
import { ErrorState, CardSkeleton } from './billing-shared';
import { pauseBlocks, PlanPause } from './plan-pause';
import { PlanManagersNotice, isPlanInUse, useIsPlanManager } from './plan-managers';
import {
  doneMessage,
  PlanChangeDone,
  PlanChangeOtherCard,
  PlanChangeProblem,
  PlanChangeTerms,
  isTypingCard,
  usePlanChange,
  WaitingPlanChange,
  type PlanChangeInProgress,
} from './plan-change';

// =============================================
// Helpers
// =============================================

function directionBannerClass(variant: string): string {
  if (variant === 'success') {
    return 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800';
  }
  if (variant === 'warning') {
    return 'bg-amber-50 dark:bg-amber-900/20 border-amber-200 dark:border-amber-800';
  }
  return 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700';
}

// =============================================
// Mode 1: Plan selection view
// =============================================

interface PlanSelectionViewProps {
  currentPlanId: string | null;
  /** The period the workspace pays for now. */
  currentCycle?: 'monthly' | 'annual';
  subscriptionQuantity: number;
  /** The workspace has a plan, and this person may not change it. */
  locked: boolean;
  /** Nobody changes a plan while a pause is planned or on. */
  paused: boolean;
  /** What to do about that pause first. */
  pauseNote?: string;
}

function PlanSelectionView({
  currentPlanId,
  currentCycle,
  subscriptionQuantity,
  locked,
  paused,
  pauseNote,
}: Readonly<PlanSelectionViewProps>) {
  const [interval, setInterval] = React.useState<'monthly' | 'annual'>('annual');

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
            <span className="text-xs bg-[#10b981] text-white px-2 py-0.5 rounded">
              Save {pricingData.metadata.annualDiscountPercent}%
            </span>
          </button>
        </div>
      </div>

      {locked && <PlanManagersNotice />}

      {/* Full plan cards (non-compact — with features) */}
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        {PLANS.map((plan) => {
          const option = getPlanOption(plan.id, interval, {
            planId: currentPlanId,
            billingCycle: currentCycle,
          });
          const priceInfo = getPlanPriceForInterval(plan, interval);
          const savings = getAnnualSavingsPercent(plan);
          const changeCheck = canChangeToPlan(currentPlanId, plan.id, subscriptionQuantity);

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
              changeAllowed={(changeCheck.allowed || option.isSwitch) && !locked && !paused}
              changeBlockedReason={locked ? PLAN_MANAGERS_ONLY_MESSAGE : changeCheck.reason}
              changeNote={locked ? undefined : pauseNote}
              href={`/billing/upgrade?plan=${plan.id}&cycle=${interval}`}
            />
          );
        })}

        {/* Custom tier */}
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
              features={customTier.features.map((f) => ({ name: f, included: true }))}
              isCurrent={false}
              direction="upgrade"
              directionLabel="Contact Sales"
              directionIcon="handshake"
              changeAllowed={true}
              href="/contact?plan=custom"
            />
          );
        })()}
      </div>
    </div>
  );
}

// =============================================
// Mode 2: Confirmation view
// =============================================

interface ConfirmViewProps {
  targetPlan: Plan;
  currentPlan: Plan | null;
  currentPlanId: string | null;
  /** The period the workspace pays for now. */
  currentCycle: 'monthly' | 'annual';
  /** The billing period chosen on the plan cards (#1220). */
  cycle: 'monthly' | 'annual';
  onConfirm: () => void;
  /** The change of the plan in use. Without one it is a purchase, made on the checkout page. */
  change: PlanChangeInProgress | null;
}

function ConfirmView({
  targetPlan,
  currentPlan,
  currentPlanId,
  currentCycle,
  cycle,
  onConfirm,
  change,
}: Readonly<ConfirmViewProps>) {
  const isPending = !!change && change.phase !== 'choosing';
  // The price for the period being bought, so an annual purchase never shows a monthly price.
  const price = getPlanPriceForInterval(targetPlan, cycle);
  const isSamePlan = targetPlan.id === currentPlanId;
  const isNewSubscription = !change;
  const comparison =
    !isNewSubscription && currentPlanId && !isSamePlan
      ? comparePlans(currentPlanId, targetPlan.id)
      : null;

  const dirDisplay = comparison ? getPlanChangeDirectionDisplay(comparison.direction) : null;

  let confirmLabel: string;
  if (isPending) {
    confirmLabel = 'Processing...';
  } else if (isNewSubscription) {
    confirmLabel = `Subscribe to ${targetPlan.name}`;
  } else {
    confirmLabel = `Confirm ${dirDisplay?.label ?? 'Change'}`;
  }

  return (
    <div className="max-w-2xl mx-auto space-y-6">
      {/* Direction indicator (plan change only) */}
      {dirDisplay && comparison && (
        <div
          className={cn(
            'flex items-center gap-3 p-4 rounded-lg border',
            directionBannerClass(dirDisplay.variant)
          )}
        >
          <span className="material-symbols-outlined text-xl" aria-hidden="true">
            {dirDisplay.icon}
          </span>
          <div>
            <p className="font-semibold">{dirDisplay.label}</p>
            <p className="text-sm text-slate-600 dark:text-slate-400">{dirDisplay.description}</p>
          </div>
        </div>
      )}

      {/* Current plan (only when switching) */}
      {currentPlan && !isSamePlan && (
        <Card className="border border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">Current Plan</CardTitle>
          </CardHeader>
          <CardContent>
            <div className="flex items-center justify-between">
              <div>
                <p className="font-semibold text-lg">{currentPlan.name}</p>
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  {getPlanPriceForInterval(currentPlan, currentCycle).formatted}
                </p>
              </div>
              <Badge variant="outline">{currentPlan.name}</Badge>
            </div>
          </CardContent>
        </Card>
      )}

      {/* New plan details */}
      <Card className="border border-slate-200 dark:border-slate-800">
        <CardHeader className="pb-3">
          <CardTitle className="text-base font-semibold">
            {isNewSubscription ? 'Selected Plan' : 'New Plan'}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center justify-between max-[374px]:flex-col max-[374px]:items-start max-[374px]:gap-2">
            <div>
              <p className="font-semibold text-lg">{targetPlan.name}</p>
              <p className="text-sm text-slate-500 dark:text-slate-400">{targetPlan.description}</p>
            </div>
            <div className="text-right max-[374px]:text-left">
              <p className="text-2xl font-bold text-slate-900 dark:text-white">{price.formatted}</p>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {cycle === 'annual'
                  ? `Billed annually (${price.formattedPerMonth})`
                  : 'Billed monthly'}
              </p>
            </div>
          </div>

          <ul className="space-y-2 pt-3 border-t border-slate-200 dark:border-slate-700">
            {targetPlan.features
              .filter((f) => f.included)
              .map((feature) => (
                <li key={feature.name} className="flex items-center gap-2 text-sm">
                  <span
                    className="material-symbols-outlined text-green-600 dark:text-green-400 text-lg"
                    aria-hidden="true"
                  >
                    check_circle
                  </span>
                  <span className="text-slate-700 dark:text-slate-300">{feature.name}</span>
                </li>
              ))}
          </ul>
        </CardContent>
      </Card>

      {/* What the change costs and when it happens, as the server works it out */}
      {change && (
        <Card className="border border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">What you pay</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <PlanChangeTerms change={change} billingCycle={cycle} />
          </CardContent>
        </Card>
      )}

      {/* Feature comparison (plan change only) */}
      {comparison && (
        <Card className="border border-slate-200 dark:border-slate-800">
          <CardHeader className="pb-3">
            <CardTitle className="text-base font-semibold">Feature Changes</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-2">
              {comparison.featureChanges
                .filter((f) => f.change !== 'unchanged')
                .map((feature) => {
                  const badge = badgeOf(comparison.direction, feature.change);
                  return (
                    <li key={feature.name} className="flex items-center justify-between text-sm">
                      <span>{feature.name}</span>
                      <Badge
                        variant="outline"
                        className={cn(
                          badge.variant === 'success' &&
                            'text-green-700 border-green-300 dark:text-green-400 dark:border-green-700',
                          badge.variant === 'warning' &&
                            'text-amber-700 border-amber-300 dark:text-amber-400 dark:border-amber-700'
                        )}
                      >
                        <span className="material-symbols-outlined text-sm mr-1" aria-hidden="true">
                          {badge.icon}
                        </span>{' '}
                        {badge.label}
                      </Badge>
                    </li>
                  );
                })}
            </ul>
          </CardContent>
        </Card>
      )}

      {isNewSubscription && (
        <p className="text-xs text-slate-500 dark:text-slate-400 text-center">
          You enter your card on the next page. Nothing is charged before that.
        </p>
      )}

      {change && <WaitingPlanChange change={change} />}
      {change && <PlanChangeProblem change={change} />}

      {/* Confirm buttons */}
      {!isTypingCard(change) && (
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button variant="outline" className="w-full sm:flex-1" asChild>
            <Link href="/billing/plans">Cancel</Link>
          </Button>
          <Button
            className="w-full sm:flex-1"
            onClick={onConfirm}
            disabled={isPending || (!!change && !change.ready)}
            aria-label="Confirm plan change"
          >
            {confirmLabel}
          </Button>
        </div>
      )}
      <PlanChangeOtherCard change={change} />
    </div>
  );
}

// =============================================
// Main export
// =============================================

/**
 * Shown instead of a plan change while the subscription can't change: its last payment
 * hasn't gone through (fix the payment method), or Stripe paused it (we resume it: contact us).
 */
function PlanChangeBlockedNotice({ paused }: Readonly<{ paused: boolean }>) {
  return (
    <Card className="max-w-2xl mx-auto border border-amber-300 dark:border-amber-700">
      <CardHeader className="pb-3">
        <CardTitle className="text-base font-semibold">
          {paused ? PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE : PAYMENT_ISSUE_BLOCKS_PLAN_CHANGE_MESSAGE}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-slate-600 dark:text-slate-400">
          {paused
            ? 'A paused subscription has to be resumed before its plan can change.'
            : "Your last payment didn't go through. Once your payment method is updated and the payment is made, you can change your plan here."}
        </p>
        <div className="flex flex-col gap-3 sm:flex-row">
          <Button variant="outline" className="w-full sm:flex-1" asChild>
            <Link href="/billing/plans">Back to plans</Link>
          </Button>
          <Button className="w-full sm:flex-1" asChild>
            {paused ? (
              <Link href="/contact">Contact us</Link>
            ) : (
              <Link href="/billing/payment-methods">Update payment method</Link>
            )}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/** A smaller plan's own limits are what is left, not something new. */
function badgeOf(
  direction: PlanComparison['direction'],
  change: PlanComparison['featureChanges'][number]['change']
) {
  const isLeft = direction === 'downgrade' && change === 'gained';
  return getFeatureChangeBadge(isLeft ? 'unchanged' : change);
}

/** Why this person cannot change this plan now, or null when they can. */
function changeBlocker(
  plan: ({ status: string } & Parameters<typeof PlanPause>[0]['plan']) | null,
  locked: boolean,
  change: PlanChangeInProgress
) {
  const status = plan?.status;
  if (isPauseSet(plan) && plan?.pause?.until) {
    return (
      <div className="max-w-2xl mx-auto space-y-4">
        <WaitingPlanChange change={change} />
        <PlanPause plan={plan} change={change} />
        <PlanChangeProblem change={change} plan={plan} />
        <Button variant="outline" asChild>
          <Link href="/billing/plans">Back to plans</Link>
        </Button>
      </div>
    );
  }
  if (locked) {
    return (
      <div className="max-w-2xl mx-auto space-y-4">
        <PlanManagersNotice />
        <Button variant="outline" asChild>
          <Link href="/billing/plans">Back to plans</Link>
        </Button>
      </div>
    );
  }
  // A subscription whose last payment failed can't change plan until the payment is fixed.
  if (isPauseSet(plan)) return <PlanChangeBlockedNotice paused />;
  return (PAYMENT_ISSUE_SUBSCRIPTION_STATUSES as readonly (string | undefined)[]).includes(
    status
  ) ? (
    <PlanChangeBlockedNotice paused={false} />
  ) : null;
}

/** Statuses after which a subscription can't be changed any more (#1220). */
const ENDED_SUBSCRIPTION_STATUSES = new Set(['canceled', 'incomplete_expired']);

/** Only these can change plan: the others are ended, paused or have a payment to fix (#1239). */
const CHANGEABLE_SUBSCRIPTION_STATUSES = new Set(['active', 'trialing']);

const isChangeable = (
  plan: ({ status: string } & Parameters<typeof isPauseSet>[0]) | null | undefined
): boolean => !!plan && CHANGEABLE_SUBSCRIPTION_STATUSES.has(plan.status) && !isPauseSet(plan);

export function UpgradeFlow() {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const isPlanManager = useIsPlanManager();
  const searchParams = useSearchParams();
  const router = useRouter();
  const planId = searchParams.get('plan');
  // The period chosen on the plan cards; links without one keep the old monthly default.
  const cycle: 'monthly' | 'annual' = searchParams.get('cycle') === 'annual' ? 'annual' : 'monthly';

  const {
    data: subscription,
    isLoading,
    error,
  } = trpc.billing.getSubscription.useQuery(undefined, {
    enabled: isAuthenticated && !authLoading,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  /** Set when the change is made and there is something to read before the customer leaves. */
  const [done, setDone] = React.useState<string | null>(null);
  const canChange = isPlanManager && isChangeable(subscription);
  const change = usePlanChange(
    canChange && planId && getPlanById(planId) ? { planId, billingCycle: cycle } : null,
    (status, made, notice) => {
      if (!notice && !made.resumes) return router.push('/billing');
      const before = getPlanOfSubscription(subscription)?.id;
      setDone(doneMessage(status, made, { before, notice }));
    }
  );

  if (isLoading || authLoading) {
    return (
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
        <CardSkeleton rows={6} />
        <CardSkeleton rows={6} />
        <CardSkeleton rows={6} />
        <CardSkeleton rows={6} />
      </div>
    );
  }

  if (error) {
    return <ErrorState message="Failed to load subscription data. Please try again later." />;
  }

  if (done) {
    return (
      <div className="max-w-2xl mx-auto space-y-4">
        <PlanChangeDone>{done}</PlanChangeDone>
        <Button variant="outline" asChild>
          <Link href="/billing">Go to Billing</Link>
        </Button>
      </div>
    );
  }

  // An ended subscription can't be changed, only replaced: treat it as none, so buying a plan
  // goes to checkout (#1220). A past-due one is still live: it can't go to checkout (that would
  // start a second subscription), and it waits for its payment to be fixed (#1239).
  const liveSubscription =
    subscription && !ENDED_SUBSCRIPTION_STATUSES.has(subscription.status) ? subscription : null;
  const currentPlan = getPlanOfSubscription(liveSubscription) ?? null;
  const currentPlanId = currentPlan?.id ?? null;
  const targetPlan = planId ? getPlanById(planId) : null;
  const locked = isPlanInUse(liveSubscription) && !isPlanManager;

  // MODE 1: No ?plan= param → full plan selection
  if (!planId || !targetPlan) {
    return (
      <div className="space-y-8">
        <WaitingPlanChange change={change} />
        <PlanPause plan={liveSubscription} change={change} />
        <PlanChangeProblem change={change} plan={liveSubscription} />
        <PlanSelectionView
          currentPlanId={currentPlanId}
          currentCycle={liveSubscription?.billingCycle}
          subscriptionQuantity={liveSubscription?.quantity ?? 0}
          locked={locked}
          paused={isPauseSet(liveSubscription)}
          pauseNote={pauseBlocks(liveSubscription)}
        />
      </div>
    );
  }

  // MODE 2: ?plan=X → confirmation with proration
  async function handleConfirm() {
    // No subscription yet (a trial, or an ended trial): buying a plan is a checkout, since
    // there is nothing to change, and updateSubscription would refuse it (#1220).
    if (!liveSubscription) {
      router.push(`/billing/checkout?plan=${encodeURIComponent(planId ?? '')}&cycle=${cycle}`);
      return;
    }
    // The server resolves the plan and period to the Stripe price, as checkout does (#1239).
    await change.confirm();
  }

  const blocker = changeBlocker(liveSubscription, locked, change);
  if (blocker) return blocker;

  return (
    <ConfirmView
      targetPlan={targetPlan}
      currentPlan={currentPlan}
      currentPlanId={currentPlanId}
      currentCycle={liveSubscription?.billingCycle ?? 'monthly'}
      cycle={cycle}
      onConfirm={handleConfirm}
      change={liveSubscription ? change : null}
    />
  );
}
