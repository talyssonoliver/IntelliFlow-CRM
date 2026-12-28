'use client';

/**
 * Usage Dashboard Component
 *
 * Comprehensive usage overview showing:
 * - Plan limits with progress bars (Users, Contacts, AI Predictions), and storage as an estimate
 * - CRM data totals (Leads, Contacts, Accounts, Deals, Tasks, Tickets, Cases)
 * - Activity this period (AI Predictions, Conversations, Audit Logs, Notifications)
 * - Content totals (Documents, Calendar Events)
 *
 * @implements PG-172 (Billing Ghost Pages — Usage)
 */

import Link from 'next/link';
import { Card, CardHeader, CardTitle, CardContent, Progress, Badge, cn } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/lib/auth/AuthContext';
import {
  getUsagePercentage,
  isNearUsageLimit,
  isAtUsageLimit,
  formatStorageSize,
  getPlanOfSubscription,
  isPauseSet,
} from '@/lib/billing/stripe-portal';
import { ErrorState, CardSkeleton } from './billing-shared';
import { PlanPause } from './plan-pause';
import { PlanManagersNotice, isPlanInUse, useIsPlanManager } from './plan-managers';
import { KpiCard } from '@/components/dashboard/KpiCard';

const UNLIMITED = -1;

/** Wording for the plan the usage limits come from, as reported by the API. */
function describeEffectivePlan(plan: string | undefined): string {
  switch (plan) {
    case 'contract':
      return 'Usage is shown against the Contract plan (no limits).';
    case 'enterprise':
      return 'Usage is shown against the Enterprise plan (no limits).';
    case 'professional':
      return 'Usage is shown against the Professional plan limits.';
    case 'starter':
      return 'Usage is shown against the Starter plan limits.';
    default:
      return 'Usage is shown against the Free plan limits.';
  }
}

function isUnlimited(limit: number): boolean {
  return limit === UNLIMITED;
}

function getProgressColor(current: number, limit: number): string {
  if (isUnlimited(limit)) return 'text-green-600 dark:text-green-400';
  if (isAtUsageLimit(current, limit)) return 'text-red-600 dark:text-red-400';
  if (isNearUsageLimit(current, limit)) return 'text-amber-600 dark:text-amber-400';
  return 'text-green-600 dark:text-green-400';
}

function getProgressBarClass(current: number, limit: number): string {
  if (isUnlimited(limit)) return '[&>div]:bg-green-500';
  if (isAtUsageLimit(current, limit)) return '[&>div]:bg-red-500';
  if (isNearUsageLimit(current, limit)) return '[&>div]:bg-amber-500';
  return '[&>div]:bg-green-500';
}

function getStatusIcon(current: number, limit: number): string {
  if (isUnlimited(limit)) return 'all_inclusive';
  if (isAtUsageLimit(current, limit)) return 'error';
  if (isNearUsageLimit(current, limit)) return 'warning';
  return 'check_circle';
}

// ============================================
// Plan Limit Card (with progress bar)
// ============================================

interface LimitCardProps {
  title: string;
  icon: string;
  current: number;
  limit: number;
}

function LimitCard({ title, icon, current, limit }: Readonly<LimitCardProps>) {
  const unlimited = isUnlimited(limit);
  const percentage = unlimited ? Math.min(current, 100) : getUsagePercentage(current, limit);
  const colorClass = getProgressColor(current, limit);
  const barClass = getProgressBarClass(current, limit);
  const statusIcon = getStatusIcon(current, limit);

  return (
    <Card className="border border-slate-200 dark:border-slate-800">
      <CardContent className="p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <span
              className="material-symbols-outlined text-lg text-slate-500 dark:text-slate-400"
              aria-hidden="true"
            >
              {icon}
            </span>
            <h3 className="text-sm font-medium text-slate-700 dark:text-slate-300">{title}</h3>
          </div>
          <div className="flex items-center gap-1">
            <span
              className={cn('material-symbols-outlined text-lg', colorClass)}
              aria-hidden="true"
            >
              {statusIcon}
            </span>
            {unlimited ? (
              <span className={cn('text-sm font-semibold', colorClass)}>Unlimited</span>
            ) : (
              <span className={cn('text-sm font-semibold', colorClass)}>{percentage}%</span>
            )}
          </div>
        </div>
        {!unlimited && <Progress value={percentage} className={cn('h-2 mb-2', barClass)} />}
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {current.toLocaleString('en-GB')}
          {unlimited ? ' used' : ` of ${limit.toLocaleString('en-GB')} used`}
        </p>
      </CardContent>
    </Card>
  );
}

/** Worked out from the number of documents. No limit is enforced on it, so none is shown. */
function StorageCard({ sizeInGB }: Readonly<{ sizeInGB: number }>) {
  return (
    <Card className="border border-slate-200 dark:border-slate-800">
      <CardContent className="p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <span
              className="material-symbols-outlined text-lg text-slate-500 dark:text-slate-400"
              aria-hidden="true"
            >
              cloud
            </span>
            <h3 className="text-sm font-medium text-slate-700 dark:text-slate-300">Storage</h3>
          </div>
          <span className="text-sm font-semibold text-slate-500 dark:text-slate-400">Estimate</span>
        </div>
        <p className="text-xs text-slate-500 dark:text-slate-400">
          {`About ${formatStorageSize(sizeInGB)} used`}
        </p>
      </CardContent>
    </Card>
  );
}

// ============================================
// Dashboard
// ============================================

export function UsageDashboard() {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const isPlanManager = useIsPlanManager();
  const {
    data: usage,
    isLoading: usageLoading,
    error: usageError,
  } = trpc.billing.getUsageMetrics.useQuery(undefined, {
    enabled: isAuthenticated && !authLoading,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });
  const {
    data: subscription,
    isLoading: subLoading,
    error: subError,
  } = trpc.billing.getSubscription.useQuery(undefined, {
    enabled: isAuthenticated && !authLoading,
    staleTime: 5 * 60 * 1000,
    retry: 1,
  });

  const isLoading = usageLoading || subLoading || authLoading;

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <CardSkeleton rows={1} />
          <CardSkeleton rows={1} />
          <CardSkeleton rows={1} />
          <CardSkeleton rows={1} />
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-4">
          <CardSkeleton rows={1} />
          <CardSkeleton rows={1} />
          <CardSkeleton rows={1} />
          <CardSkeleton rows={1} />
        </div>
      </div>
    );
  }

  if (usageError || subError) {
    return <ErrorState message="Failed to load usage metrics. Please try again later." />;
  }

  if (!usage) {
    return <ErrorState message="Unable to load usage data. Please try again later." />;
  }

  const planInUse = isPlanInUse(subscription) ? subscription : null;
  const plan = getPlanOfSubscription(planInUse);
  const planName = plan?.name ?? 'Free';
  const { planLimits, crm, ai, activity, content } = usage;

  // Without a plan it is a purchase, which is open to everyone.
  const canUpgrade = isPlanManager || !planInUse;

  const isMetricNearLimit = (current: number, limit: number) =>
    !isUnlimited(limit) && isNearUsageLimit(current, limit);

  // A paused plan is not changed: the notice above says how the pause ends.
  const nearAnyLimit =
    !isPauseSet(subscription) &&
    (isMetricNearLimit(planLimits.activeUsers.current, planLimits.activeUsers.limit) ||
      isMetricNearLimit(planLimits.contacts.current, planLimits.contacts.limit) ||
      isMetricNearLimit(planLimits.aiPredictions.current, planLimits.aiPredictions.limit));

  return (
    <div className="space-y-8">
      {/* Plan context */}
      <Card className="border border-slate-200 dark:border-slate-800">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between">
            <CardTitle className="text-lg font-semibold flex items-center gap-2">
              <span className="material-symbols-outlined text-primary" aria-hidden="true">
                insights
              </span>{' '}
              Usage Overview
            </CardTitle>
            <Badge variant="outline">{planName}</Badge>
          </div>
        </CardHeader>
      </Card>

      {/* No paid subscription: a calm note, not an error */}
      {!planInUse && (
        <p
          role="note"
          className="text-sm text-slate-600 dark:text-slate-400 rounded-lg border border-slate-200 dark:border-slate-800 px-4 py-3"
        >
          No paid subscription on this workspace. {describeEffectivePlan(usage.effectivePlan)}
        </p>
      )}

      <PlanPause plan={subscription} />

      {usage.isPlanSwitching && (
        <output className="block text-sm text-slate-600 dark:text-slate-400 rounded-lg border border-slate-200 dark:border-slate-800 px-4 py-3">
          Your new plan is being switched on. New limits appear here in a few minutes.
        </output>
      )}

      {/* Plan limits (with progress bars) */}
      <div>
        <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-3">
          Plan Limits
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <LimitCard
            title="Active Users"
            icon="group"
            current={planLimits.activeUsers.current}
            limit={planLimits.activeUsers.limit}
          />
          <LimitCard
            title="Contacts"
            icon="contacts"
            current={planLimits.contacts.current}
            limit={planLimits.contacts.limit}
          />
          <LimitCard
            title="AI Predictions"
            icon="psychology"
            current={planLimits.aiPredictions.current}
            limit={planLimits.aiPredictions.limit}
          />
          <StorageCard sizeInGB={planLimits.storage.current} />
        </div>
      </div>

      {/* Upgrade CTA */}
      {nearAnyLimit && !canUpgrade && <PlanManagersNotice />}
      {nearAnyLimit && canUpgrade && (
        <Card className="border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20">
          <CardContent className="p-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <span
                className="material-symbols-outlined text-amber-600 dark:text-amber-400"
                aria-hidden="true"
              >
                trending_up
              </span>
              <p className="text-sm font-medium text-amber-800 dark:text-amber-300">
                You&apos;re approaching your plan limits. Consider upgrading for more capacity.
              </p>
            </div>
            <Link
              href="/billing/upgrade"
              className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-white font-medium text-sm rounded-lg hover:bg-primary/90 transition-colors whitespace-nowrap"
            >
              <span className="material-symbols-outlined text-lg" aria-hidden="true">
                upgrade
              </span>{' '}
              Upgrade Plan
            </Link>
          </CardContent>
        </Card>
      )}

      {/* CRM Data */}
      <div>
        <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-3">
          CRM Data
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-4">
          <KpiCard
            framed
            label="Leads"
            icon="person_search"
            value={crm.leads.toLocaleString('en-GB')}
            href="/leads"
          />
          <KpiCard
            framed
            label="Contacts"
            icon="contacts"
            value={crm.contacts.toLocaleString('en-GB')}
            href="/contacts"
          />
          <KpiCard
            framed
            label="Accounts"
            icon="business"
            value={crm.accounts.toLocaleString('en-GB')}
            href="/accounts"
          />
          <KpiCard
            framed
            label="Deals"
            icon="handshake"
            value={crm.deals.toLocaleString('en-GB')}
            href="/deals"
          />
          <KpiCard
            framed
            label="Tasks"
            icon="task_alt"
            value={crm.tasks.toLocaleString('en-GB')}
            href="/tasks"
          />
          <KpiCard
            framed
            label="Tickets"
            icon="confirmation_number"
            value={crm.tickets.toLocaleString('en-GB')}
            href="/tickets"
          />
          <KpiCard framed label="Cases" icon="gavel" value={crm.cases.toLocaleString('en-GB')} />
        </div>
      </div>

      {/* AI & Intelligence */}
      <div>
        <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-3">
          AI & Intelligence
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-4">
          <KpiCard
            framed
            label="AI Scores (total)"
            icon="psychology"
            value={ai.scores.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Scores This Month"
            icon="trending_up"
            value={ai.scoresThisPeriod.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Conversations"
            icon="chat"
            value={ai.conversations.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Messages"
            icon="forum"
            value={ai.messages.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Tool Calls"
            icon="build"
            value={ai.toolCalls.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="AI Insights"
            icon="lightbulb"
            value={ai.insights.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Lead Insights"
            icon="person_search"
            value={ai.leadInsights.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Contact Insights"
            icon="contacts"
            value={ai.contactInsights.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Output Reviews"
            icon="rate_review"
            value={ai.outputReviews.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Monitoring Events"
            icon="monitoring"
            value={ai.monitoringEvents.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Agent Actions"
            icon="smart_toy"
            value={ai.agentActions.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Chain Versions"
            icon="account_tree"
            value={ai.chainVersions.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Experiments"
            icon="science"
            value={ai.experiments.toLocaleString('en-GB')}
          />
        </div>
      </div>

      {/* Activity & Content */}
      <div>
        <h3 className="text-sm font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wide mb-3">
          Activity & Content
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
          <KpiCard
            framed
            label="Audit Logs"
            icon="history"
            value={activity.auditLogs.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Notifications"
            icon="notifications"
            value={activity.notifications.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Documents"
            icon="description"
            value={content.documents.toLocaleString('en-GB')}
          />
          <KpiCard
            framed
            label="Calendar Events"
            icon="calendar_month"
            value={content.calendarEvents.toLocaleString('en-GB')}
            href="/calendar"
          />
        </div>
      </div>

      {/* Disclaimer */}
      <p className="text-xs text-slate-500 dark:text-slate-400 text-center">
        Usage data updates periodically. AI Predictions and activity counts reset monthly.
      </p>
    </div>
  );
}
