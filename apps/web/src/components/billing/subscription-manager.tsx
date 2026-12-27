'use client';

/**
 * Subscription Manager Component
 *
 * Full subscription management UI including plan selection,
 * upgrade/downgrade flow, and cancellation handling.
 *
 * @implements PG-030 (Subscriptions)
 */

import { useState, useMemo, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import pricingData from '@/data/pricing-data.json';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/lib/auth/AuthContext';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Button,
  Badge,
  Skeleton,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  EmptyState,
  cn,
} from '@intelliflow/ui';
import {
  type Plan,
  formatBillingDate,
  getNextBillDay,
  getPlanStatusDisplay,
  isPauseSet,
  isPlanPaused,
  type ShownPause,
  getPlanById,
  getPlanOfSubscription,
  getAnnualSavingsPercent,
} from '@/lib/billing/stripe-portal';
import {
  type PlanChangeDirection,
  comparePlans,
  getPlanChangeDirectionDisplay,
  getPlanOption,
  canChangeToPlan,
  getCancellationInfo,
  formatCancellationMessage,
  getPlansWithSelectionState,
  getBillingIntervals,
  getPlanPriceForInterval,
  CANCELLATION_REASONS,
  CANCELLATION_REASON_LABELS,
} from '@/lib/billing/plan-changes';
import { ERROR_TEXT_CLASS, ErrorMessage } from './error-message';
import { isPauseShown, PlanPause } from './plan-pause';
import { PlanManagersNotice, isPlanInUse, useIsPlanManager } from './plan-managers';
import {
  doneMessage,
  keptWithoutChange,
  PlanChangeDone,
  PlanChangeOtherCard,
  PlanChangeProblem,
  PlanChangeTerms,
  isTypingCard,
  PlannedChange,
  PlannedChangeGoes,
  usePlanChange,
  WaitingPlanChange,
  type PlanChangeInProgress,
} from './plan-change';

// ============================================
// Types
// ============================================

// Subscription type that matches tRPC response (dates as strings from serialization)
interface Subscription {
  id: string;
  status:
    | 'incomplete'
    | 'incomplete_expired'
    | 'trialing'
    | 'active'
    | 'past_due'
    | 'canceled'
    | 'unpaid'
    | 'paused';
  priceId: string;
  planId?: string;
  billingCycle?: BillingInterval;
  plannedChange?: { planId?: string; billingCycle?: BillingInterval; at: string };
  /** What was planned before the plan was set to end. */
  removedChange?: { planId?: string } | null;
  pause?: ShownPause | null;
  quantity: number;
  currency: string;
  currentPeriodStart: string;
  currentPeriodEnd: string;
  cancelAtPeriodEnd: boolean;
  canceledAt?: string;
  trialStart?: string;
  trialEnd?: string;
}

interface SubscriptionManagerProps {
  subscription?: Subscription | null;
  onPlanChange?: () => void;
}

type BillingInterval = 'monthly' | 'annual';

// ============================================
// Sub-components
// ============================================

/**
 * Current subscription status card
 */
function CurrentPlanCard({
  subscription,
  canManage,
  onCancelClick,
  onReactivate,
  isReactivating,
  problem,
}: Readonly<{
  subscription: Subscription;
  /** Whether this person may cancel or resume the plan. */
  canManage: boolean;
  onCancelClick: () => void;
  onReactivate: () => void;
  isReactivating: boolean;
  /** Why the plan could not be resumed. */
  problem?: string;
}>) {
  const statusDisplay = getPlanStatusDisplay(subscription);
  const nextBillDay = getNextBillDay(subscription);
  const nextInvoice = nextBillDay ? formatBillingDate(nextBillDay) : '--';
  const currentPlan = getPlanOfSubscription(subscription);
  const lostChange = keptWithoutChange(
    subscription,
    canManage ? 'reactivate-first' : 'not-by-them'
  );

  const badgeVariantMap: Record<string, 'default' | 'secondary' | 'destructive' | 'outline'> = {
    success: 'default',
    warning: 'secondary',
    error: 'destructive',
    default: 'outline',
  };

  return (
    <Card className="border-2 border-[#2a78f6]/20 bg-[#2a78f6]/5 dark:bg-[#2a78f6]/10">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#2a78f6]/10">
              <span className="material-symbols-outlined text-[#2a78f6]">workspace_premium</span>
            </div>
            <div>
              <CardTitle className="text-lg">{currentPlan?.name ?? 'Current Plan'}</CardTitle>
              <CardDescription>
                {currentPlan?.description ?? 'Your active subscription'}
              </CardDescription>
            </div>
          </div>
          <Badge variant={badgeVariantMap[statusDisplay.variant]}>{statusDisplay.label}</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span className="text-slate-500 dark:text-slate-400">Billing Period</span>
            <p className="font-medium text-slate-900 dark:text-white">
              {formatBillingDate(subscription.currentPeriodStart)} -{' '}
              {formatBillingDate(subscription.currentPeriodEnd)}
            </p>
          </div>
          <div>
            <span className="text-slate-500 dark:text-slate-400">Next Invoice</span>
            <p className="font-medium text-slate-900 dark:text-white">
              {subscription.cancelAtPeriodEnd ? 'Cancelled' : nextInvoice}
            </p>
          </div>
        </div>

        {subscription.cancelAtPeriodEnd && (
          <div className="rounded-lg bg-amber-50 p-3 dark:bg-amber-900/20">
            <div className="flex items-start gap-2">
              <span className="material-symbols-outlined shrink-0 text-amber-600 dark:text-amber-400">
                warning
              </span>
              <div className="text-sm">
                <p className="font-medium text-amber-800 dark:text-amber-200">
                  Subscription Ending
                </p>
                <p className="text-amber-700 dark:text-amber-300">
                  {formatCancellationMessage(
                    new Date(subscription.currentPeriodEnd),
                    true,
                    isPlanPaused(subscription)
                  )}
                </p>
                {lostChange && (
                  <p className="mt-1 text-amber-700 dark:text-amber-300">{lostChange}</p>
                )}
              </div>
            </div>
            {canManage && (
              <Button
                variant="outline"
                size="sm"
                onClick={onReactivate}
                disabled={isReactivating}
                className="mt-3 border-green-300 text-green-700 hover:bg-green-50 dark:border-green-700 dark:text-green-400 dark:hover:bg-green-900/20"
              >
                <span className="material-symbols-outlined mr-2 text-lg">refresh</span>{' '}
                {isReactivating ? 'Processing...' : 'Reactivate Subscription'}
              </Button>
            )}
          </div>
        )}

        <PlannedChange planned={subscription.plannedChange} canManage={canManage} />

        {problem && <ErrorMessage>{problem}</ErrorMessage>}

        {!canManage && isPlanInUse(subscription) && <PlanManagersNotice />}

        {canManage && !subscription.cancelAtPeriodEnd && (
          <Button
            variant="outline"
            size="sm"
            onClick={onCancelClick}
            className="text-slate-600 hover:text-red-600 dark:text-slate-400 dark:hover:text-red-400"
          >
            <span className="material-symbols-outlined mr-2 text-lg">cancel</span> Cancel
            Subscription
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Plan selection card
 */
function PlanCard({
  plan,
  interval,
  isCurrent,
  changeDirection,
  isSelected,
  onSelect,
  disabled,
  action,
}: Readonly<{
  plan: Plan;
  interval: BillingInterval;
  isCurrent: boolean;
  changeDirection: PlanChangeDirection;
  isSelected: boolean;
  onSelect: () => void;
  disabled?: boolean;
  /** What the button does, when it is not a move to another plan. */
  action?: string;
}>) {
  const priceInfo = getPlanPriceForInterval(plan, interval);
  const directionDisplay = getPlanChangeDirectionDisplay(changeDirection);
  const annualSavings = getAnnualSavingsPercent(plan);

  const currentOrDefaultBorderClass = isCurrent
    ? 'border-2 border-slate-300 dark:border-slate-600'
    : 'border hover:border-slate-300 dark:hover:border-slate-600';
  const cardBorderClass = isSelected
    ? 'border-2 border-[#2a78f6] ring-2 ring-[#2a78f6]/20'
    : currentOrDefaultBorderClass;
  const downgradeOrNeutralColorClass =
    changeDirection === 'downgrade' ? 'bg-amber-500 hover:bg-amber-600' : '';
  const buttonColorClass =
    changeDirection === 'upgrade'
      ? 'bg-[#2a78f6] hover:bg-[#1f63d4]'
      : downgradeOrNeutralColorClass;
  return (
    <Card
      className={`relative cursor-pointer transition-all ${cardBorderClass} ${disabled ? 'cursor-not-allowed opacity-50' : ''}`}
      onClick={disabled ? undefined : onSelect}
    >
      {plan.popular && (
        <div className="absolute -top-3 left-1/2 -translate-x-1/2">
          <Badge className="bg-[#2a78f6] text-white hover:bg-[#2a78f6]">Most Popular</Badge>
        </div>
      )}

      {isCurrent && (
        <div className="absolute right-3 top-3">
          <Badge variant="secondary">Current</Badge>
        </div>
      )}

      <CardHeader className="pb-2 pt-6">
        <CardTitle className="text-xl">{plan.name}</CardTitle>
        <CardDescription>{plan.description}</CardDescription>
      </CardHeader>

      <CardContent className="space-y-4">
        <div>
          <span className="text-3xl font-bold text-slate-900 dark:text-white">
            {priceInfo.formattedPerMonth}
          </span>
          {interval === 'annual' && priceInfo.savings && (
            <span className="ml-2 text-sm text-green-600 dark:text-green-400">
              {priceInfo.savings}
            </span>
          )}
        </div>

        {interval === 'annual' && annualSavings > 0 && (
          <div className="text-sm text-slate-500 dark:text-slate-400">
            Billed {priceInfo.formatted}
          </div>
        )}

        <ul className="space-y-2">
          {plan.features.map((feature) => (
            <li key={feature.name} className="flex items-start gap-2 text-sm">
              <span
                className={`material-symbols-outlined text-lg ${
                  feature.included
                    ? 'text-green-600 dark:text-green-400'
                    : 'text-slate-300 dark:text-slate-600'
                }`}
              >
                {feature.included ? 'check_circle' : 'cancel'}
              </span>
              <span
                className={
                  feature.included
                    ? 'text-slate-700 dark:text-slate-300'
                    : 'text-slate-400 dark:text-slate-500'
                }
              >
                {feature.name}
              </span>
            </li>
          ))}
        </ul>

        {!isCurrent && (
          <div className="pt-2">
            <Button className={`w-full ${buttonColorClass}`} disabled={disabled}>
              <span className="material-symbols-outlined mr-2 text-lg">
                {directionDisplay.icon}
              </span>{' '}
              {action ?? `${directionDisplay.label} to ${plan.name}`}
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

/**
 * Billing interval toggle
 */
function IntervalToggle({
  value,
  onChange,
}: Readonly<{
  value: BillingInterval;
  onChange: (interval: BillingInterval) => void;
}>) {
  const intervals = getBillingIntervals();

  return (
    <div className="flex items-center justify-center gap-2 rounded-lg bg-slate-100 p-1 dark:bg-slate-800">
      {intervals.map((interval) => (
        <button
          key={interval.id}
          onClick={() => onChange(interval.id)}
          className={`rounded-md px-4 py-2 text-sm font-medium transition-colors ${
            value === interval.id
              ? 'bg-white text-slate-900 shadow dark:bg-slate-700 dark:text-white'
              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
          }`}
        >
          {interval.label}
          {interval.id === 'annual' && (
            <span className="ml-1 text-xs text-green-600 dark:text-green-400">
              Save {pricingData.metadata.annualDiscountPercent}%
            </span>
          )}
        </button>
      ))}
    </div>
  );
}

/**
 * Plan change confirmation dialog
 */
function ChangePlanDialog({
  open,
  onOpenChange,
  currentPlanId,
  targetPlan,
  interval,
  change,
  onConfirm,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  currentPlanId: string | null;
  targetPlan: Plan | null;
  interval: BillingInterval;
  /** The change of the plan in use. Without one it is a purchase, made on the checkout page. */
  change: PlanChangeInProgress | null;
  onConfirm: () => void;
}>) {
  if (!targetPlan) return null;

  const comparison = comparePlans(currentPlanId, targetPlan.id);
  if (!comparison) return null;

  const directionDisplay = getPlanChangeDirectionDisplay(comparison.direction);
  // The same plan with the other period: there is nothing to compare.
  const isSwitch = targetPlan.id === currentPlanId;
  const period = interval === 'annual' ? 'yearly' : 'monthly';

  const isLoading = !!change && change.phase !== 'choosing';

  const gainedFeatures = comparison.featureChanges.filter((f) => f.change === 'gained');
  const lostFeatures = comparison.featureChanges.filter((f) => f.change === 'lost');

  return (
    <Dialog open={open} onOpenChange={(next) => !isLoading && onOpenChange(next)}>
      <DialogContent className="max-h-[90dvh] max-w-md overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span
              className={`material-symbols-outlined ${
                comparison.direction === 'upgrade' ? 'text-green-600' : 'text-amber-600'
              }`}
            >
              {directionDisplay.icon}
            </span>{' '}
            {isSwitch
              ? `Switch to ${period} billing`
              : `${directionDisplay.label} to ${targetPlan.name}`}
          </DialogTitle>
          <DialogDescription>
            {isSwitch
              ? `You keep ${targetPlan.name}. Only the period you pay for changes.`
              : directionDisplay.description}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {change ? (
            <PlanChangeTerms change={change} billingCycle={interval} />
          ) : (
            <div className="rounded-lg bg-slate-50 p-4 dark:bg-slate-800">
              <div className="flex items-center justify-between">
                <span className="text-sm text-slate-600 dark:text-slate-400">Price</span>
                <span className="font-semibold">
                  {getPlanPriceForInterval(targetPlan, interval).formatted}
                </span>
              </div>
            </div>
          )}

          {gainedFeatures.length > 0 && (
            <div>
              <h4 className="mb-2 text-sm font-medium text-green-700 dark:text-green-400">
                {comparison.direction === 'downgrade'
                  ? `What ${targetPlan.name} includes`
                  : "Features You'll Gain"}
              </h4>
              <ul className="space-y-1">
                {gainedFeatures.map((f) => (
                  <li key={f.name} className="flex items-center gap-2 text-sm">
                    <span className="material-symbols-outlined text-green-600">add_circle</span>{' '}
                    {f.name}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {lostFeatures.length > 0 && (
            <div>
              <h4 className="mb-2 text-sm font-medium text-amber-700 dark:text-amber-400">
                Features You'll Lose
              </h4>
              <ul className="space-y-1">
                {lostFeatures.map((f) => (
                  <li key={f.name} className="flex items-center gap-2 text-sm">
                    <span className="material-symbols-outlined text-amber-600">remove_circle</span>{' '}
                    {f.name}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {change ? (
            <PlanChangeProblem change={change} />
          ) : (
            <p className="text-sm text-slate-500 dark:text-slate-400">
              You enter your card on the next page. Nothing is charged before that.
            </p>
          )}
        </div>

        {!isTypingCard(change) && (
          <DialogFooter className="gap-2 sm:gap-0">
            <Button variant="outline" onClick={() => onOpenChange(false)} disabled={isLoading}>
              Cancel
            </Button>
            <Button
              onClick={onConfirm}
              disabled={isLoading || (!!change && !change.ready)}
              className={
                comparison.direction === 'upgrade'
                  ? 'bg-[#2a78f6] hover:bg-[#1f63d4]'
                  : 'bg-amber-500 hover:bg-amber-600'
              }
            >
              {isLoading ? (
                <>
                  <span className="material-symbols-outlined mr-2 animate-spin">
                    progress_activity
                  </span>{' '}
                  Processing...
                </>
              ) : (
                <>Confirm {isSwitch ? 'Switch' : directionDisplay.label}</>
              )}
            </Button>
          </DialogFooter>
        )}
        <PlanChangeOtherCard change={change} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * Cancel subscription dialog
 */
function CancelDialog({
  open,
  onOpenChange,
  subscription,
  isLoading,
  onConfirm,
  problem,
}: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  subscription: Subscription | null;
  isLoading: boolean;
  onConfirm: (atPeriodEnd: boolean, reason?: string) => void;
  /** Why the plan could not be cancelled. */
  problem?: string;
}>) {
  const [reason, setReason] = useState<string>('');

  if (!subscription) return null;

  const cancellationInfo = getCancellationInfo(
    new Date(subscription.currentPeriodEnd),
    subscription.status
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className={cn('flex items-center gap-2', ERROR_TEXT_CLASS)}>
            <span className="material-symbols-outlined">warning</span> Cancel Subscription
          </DialogTitle>
          <DialogDescription>Are you sure you want to cancel your subscription?</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          <div className="rounded-lg bg-amber-50 p-4 dark:bg-amber-900/20">
            <p className="text-sm text-amber-800 dark:text-amber-200">
              {isPlanPaused(subscription)
                ? 'Your subscription is paused and will end on '
                : 'Your subscription will remain active until '}
              <strong>{formatBillingDate(cancellationInfo.effectiveDate)}</strong>.{' '}
              {isPlanPaused(subscription)
                ? 'It does not start again after that.'
                : "After that, you'll lose access to premium features."}
            </p>
          </div>

          <PlannedChangeGoes planned={subscription.plannedChange} />

          <div className="text-sm text-slate-600 dark:text-slate-400">
            <p className="mb-2">You'll lose access to:</p>
            <ul className="list-inside list-disc space-y-1">
              <li>AI-powered lead scoring</li>
              <li>Advanced analytics</li>
            </ul>
            <p className="mt-2">
              You can still write to us after that. We reply by email within one working day, UK
              time.
            </p>
          </div>

          <div className="space-y-2">
            <label
              htmlFor="cancellation-reason"
              className="text-sm font-medium text-slate-700 dark:text-slate-300"
            >
              Cancellation reason
            </label>
            <select
              id="cancellation-reason"
              aria-label="Cancellation reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              <option value="">Select a reason (optional)</option>
              {CANCELLATION_REASONS.map((r) => (
                <option key={r} value={r}>
                  {CANCELLATION_REASON_LABELS[r]}
                </option>
              ))}
            </select>
          </div>
          {problem && <ErrorMessage>{problem}</ErrorMessage>}
        </div>

        <DialogFooter className="flex-col gap-2 sm:flex-row">
          <Button
            variant="outline"
            onClick={() => onOpenChange(false)}
            className="w-full sm:w-auto"
          >
            Keep Subscription
          </Button>
          <Button
            variant="destructive"
            onClick={() => onConfirm(true, reason || undefined)}
            disabled={isLoading}
            className="w-full sm:w-auto"
          >
            {isLoading ? (
              <>
                <span className="material-symbols-outlined mr-2 animate-spin">
                  progress_activity
                </span>{' '}
                Cancelling...
              </>
            ) : (
              <>Cancel at Period End</>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Empty state when no subscription
 */
function NoSubscriptionState({ onSelectPlan }: Readonly<{ onSelectPlan: () => void }>) {
  return (
    <Card className="border-dashed">
      <CardContent className="py-12">
        <EmptyState entity="subscriptions" showCta={false} />
        <div className="flex justify-center mt-4">
          <Button onClick={onSelectPlan} className="bg-[#2a78f6] hover:bg-[#1f63d4]">
            <span className="material-symbols-outlined mr-2">rocket_launch</span> View Plans
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/**
 * Loading skeleton
 */
function LoadingSkeleton() {
  return (
    <div className="space-y-6">
      <Skeleton className="h-48 w-full" />
      <div className="flex justify-center">
        <Skeleton className="h-10 w-64" />
      </div>
      <div className="grid gap-6 md:grid-cols-3">
        {[1, 2, 3].map((i) => (
          <Skeleton key={i} className="h-96" />
        ))}
      </div>
    </div>
  );
}

// ============================================
// Main Component
// ============================================

export function SubscriptionManager({
  subscription: externalSubscription,
  onPlanChange,
}: Readonly<SubscriptionManagerProps>) {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const isPlanManager = useIsPlanManager();
  const router = useRouter();

  // State
  const [chosenInterval, setInterval] = useState<BillingInterval | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState<string | null>(null);
  const [showChangePlanDialog, setShowChangePlanDialog] = useState(false);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [showPlanSelector, setShowPlanSelector] = useState(false);

  // Queries
  const { data: fetchedSubscription, isLoading: isLoadingSubscription } =
    trpc.billing.getSubscription.useQuery(undefined, {
      enabled: !externalSubscription && isAuthenticated && !authLoading,
    });

  // Cast tRPC response to our Subscription type (dates come as ISO strings)
  const subscription = (externalSubscription ?? fetchedSubscription) as
    | Subscription
    | null
    | undefined;

  const planInUse = isPlanInUse(subscription);
  const canChoosePlan = !isPauseSet(subscription) && (isPlanManager || !planInUse);
  // The period the workspace pays for now, until the customer chooses one.
  const interval = (chosenInterval ?? (planInUse && subscription?.billingCycle)) || 'monthly';

  // A plan that has ended can be bought again, so it is not the current one.
  const currentPlanId = useMemo(
    () => (planInUse ? (getPlanOfSubscription(subscription)?.id ?? null) : null),
    [subscription, planInUse]
  );

  // Mutations
  const utils = trpc.useUtils();
  const change = usePlanChange(
    planInUse && isPlanManager && showChangePlanDialog && selectedPlanId
      ? { planId: selectedPlanId, billingCycle: interval }
      : null,
    (status, made, notice) => {
      setDone(doneMessage(status, made, { before: currentPlanId, notice }));
      setShowChangePlanDialog(false);
      setSelectedPlanId(null);
      onPlanChange?.();
    }
  );
  const lostChange = keptWithoutChange(subscription);
  const resume = trpc.billing.updateSubscription.useMutation({
    onSuccess: () => {
      setDone(lostChange);
      onPlanChange?.();
      return utils.billing.invalidate();
    },
  });

  const cancelSubscription = trpc.billing.cancelSubscription.useMutation({
    onSuccess: () => {
      setShowCancelDialog(false);
      onPlanChange?.();
      return utils.billing.invalidate();
    },
  });

  const notEnding = subscription?.cancelAtPeriodEnd ? null : subscription;
  // Closed while the payment is at the bank: a modal dialog would keep the customer from its window.
  // Also once they have taken the change back.
  const isDialogOpen =
    showChangePlanDialog && change.phase !== 'bank' && !change.waiting && !change.cancelled;

  const plansWithState = useMemo(() => getPlansWithSelectionState(currentPlanId), [currentPlanId]);

  const selectedPlan = useMemo(
    () => (selectedPlanId ? getPlanById(selectedPlanId) : null),
    [selectedPlanId]
  );

  // Handlers
  const handleSelectPlan = (planId: string) => {
    change.clear();
    setDone(null);
    setSelectedPlanId(planId);
    setShowChangePlanDialog(true);
  };

  const handleConfirmChange = async () => {
    if (!selectedPlan) return;
    // Without a plan there is nothing to change: it is a purchase, which is open to everyone.
    if (!planInUse) {
      router.push(`/billing/checkout?plan=${selectedPlan.id}&cycle=${interval}`);
      return;
    }
    // The server resolves plan and period to the real Stripe price (#1239).
    await change.confirm();
  };

  const handleCancelSubscription = useCallback(
    (atPeriodEnd: boolean, reason?: string) => {
      cancelSubscription.mutate({ atPeriodEnd, reason });
    },
    [cancelSubscription]
  );

  // Render
  if (isLoadingSubscription && !externalSubscription) {
    return <LoadingSkeleton />;
  }

  return (
    <div className="space-y-8">
      <WaitingPlanChange change={change} />
      <PlanPause plan={notEnding} change={change} />
      {!isDialogOpen && !isPauseShown(notEnding) && change.error && (
        <ErrorMessage>{change.error}</ErrorMessage>
      )}
      {done && <PlanChangeDone>{done}</PlanChangeDone>}

      {/* Current Plan */}
      {subscription ? (
        <CurrentPlanCard
          subscription={subscription}
          canManage={isPlanManager}
          onCancelClick={() => setShowCancelDialog(true)}
          onReactivate={() => resume.mutate({ cancelAtPeriodEnd: false })}
          isReactivating={resume.isPending}
          problem={resume.error?.message}
        />
      ) : (
        <NoSubscriptionState onSelectPlan={() => setShowPlanSelector(true)} />
      )}

      {/* Plan Selection */}
      {(subscription || showPlanSelector) && canChoosePlan && (
        <div className="space-y-6">
          <div className="flex flex-col items-center gap-4 sm:flex-row sm:justify-between">
            <div>
              <h2 className="text-xl font-semibold text-slate-900 dark:text-white">
                {subscription ? 'Change Plan' : 'Choose a Plan'}
              </h2>
              <p className="text-sm text-slate-500 dark:text-slate-400">
                {subscription
                  ? 'Upgrade or downgrade your subscription'
                  : 'Select the plan that best fits your needs'}
              </p>
            </div>
            <IntervalToggle value={interval} onChange={setInterval} />
          </div>

          <div className="grid gap-6 md:grid-cols-3">
            {plansWithState.map((plan) => {
              const validation = canChangeToPlan(
                currentPlanId,
                plan.id,
                subscription?.quantity ?? 1
              );

              const option = getPlanOption(plan.id, interval, {
                planId: currentPlanId,
                billingCycle: subscription?.billingCycle,
              });

              return (
                <PlanCard
                  key={plan.id}
                  plan={plan}
                  interval={interval}
                  isCurrent={option.isCurrent}
                  changeDirection={option.direction}
                  action={option.isSwitch ? option.label : undefined}
                  isSelected={selectedPlanId === plan.id}
                  onSelect={() => handleSelectPlan(plan.id)}
                  disabled={!(validation.allowed || option.isSwitch) || !!change.waiting}
                />
              );
            })}
          </div>
        </div>
      )}

      {/* Change Plan Dialog */}
      <ChangePlanDialog
        open={isDialogOpen}
        onOpenChange={(open) => {
          setShowChangePlanDialog(open);
          change.clear();
        }}
        currentPlanId={currentPlanId}
        targetPlan={selectedPlan ?? null}
        interval={interval}
        change={planInUse ? change : null}
        onConfirm={handleConfirmChange}
      />

      {/* Cancel Dialog */}
      <CancelDialog
        open={showCancelDialog}
        onOpenChange={setShowCancelDialog}
        subscription={subscription ?? null}
        isLoading={cancelSubscription.isPending}
        onConfirm={handleCancelSubscription}
        problem={cancelSubscription.error?.message}
      />
    </div>
  );
}
