'use client';

/**
 * A pause of the plan, on every page that shows the plan (#1697): when it starts and ends, what is
 * paid then, and the way out of it. All of it comes from the server, so it is there after a reload.
 */

import { useState } from 'react';
import Link from 'next/link';
import {
  PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
  RESUME_CARD_REFUSED_MESSAGE,
} from '@intelliflow/validators';
import { Button } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import {
  formatCurrency,
  formatPlanDay,
  isPauseSet,
  type ShownPause,
} from '@/lib/billing/stripe-portal';
import type { PlanChangeInProgress } from './plan-change';
import { useIsPlanManager } from './plan-managers';

interface PausedPlan {
  pause?: ShownPause | null;
  cancelAtPeriodEnd?: boolean;
  currentPeriodEnd: Date | string;
}

/** What the pause means for the customer, in one sentence. */
function PauseSentence({ plan }: Readonly<{ plan: PausedPlan & { pause: ShownPause } }>) {
  const { state, from, until } = plan.pause;
  const isSet = isPauseSet(plan);
  const { data: bill } = trpc.billing.getUpcomingInvoice.useQuery(
    {},
    { enabled: isSet, staleTime: 5 * 60 * 1000, retry: 1 }
  );
  if (!from || !until) return PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE;
  const end = formatPlanDay(until);
  if (state === 'ended') {
    return `Your pause ended on ${end}. Your bill for the new month is being taken.`;
  }
  if (plan.cancelAtPeriodEnd) {
    const day = formatPlanDay(plan.currentPeriodEnd);
    return `Your plan is paused and ends on ${day}. Keep it first, then resume it.`;
  }
  const price = bill ? ` for ${formatCurrency(bill.amountDue, bill.currency)}` : '';
  return state === 'planned'
    ? `Your plan pauses on ${formatPlanDay(from)} and starts again on ${end}${price}.`
    : `Your plan is paused until ${end}. Then it starts again${price}.`;
}

/** Takes the pause off before it begins. */
function RemovePause({ from }: Readonly<{ from: Date | string }>) {
  const utils = trpc.useUtils();
  const remove = trpc.billing.removePause.useMutation({
    onSettled: () => utils.billing.invalidate(),
  });
  return (
    <>
      {remove.error && <p role="alert">{remove.error.message}</p>}
      <Button
        variant="outline"
        size="sm"
        disabled={remove.isPending}
        onClick={() => remove.mutate(undefined)}
      >
        {remove.isPending ? 'Processing...' : 'Remove the pause'}
      </Button>
      <p>Nothing is charged today. Your next bill then comes on {formatPlanDay(from)} as usual.</p>
    </>
  );
}

/** What is paid today and what changes, before the press that pays it. */
function ResumeTerms({
  change,
  onClose,
}: Readonly<{ change: PlanChangeInProgress; onClose: () => void }>) {
  // An amount for today is good for this visit only.
  const preview = trpc.billing.previewResume.useQuery(undefined, {
    ...{ enabled: true, staleTime: 0, gcTime: 0, retry: 1, refetchOnWindowFocus: false },
  });
  const resume = trpc.billing.resumePlan.useMutation();
  const isBusy = change.phase !== 'choosing';
  const month = preview.data?.month;
  const price = month ? formatCurrency(month.amount, month.currency) : '';
  const pay = () => {
    if (!month) return undefined;
    const expected = { amount: month.amount, currency: month.currency };
    return change.pay(() => resume.mutateAsync({ expected }), { resumes: true });
  };
  return (
    <div className="space-y-3">
      {!preview.data && !preview.error && <output className="block">Working out the price…</output>}
      {preview.error && <p role="alert">{preview.error.message}</p>}
      {preview.data?.reason && <p>{preview.data.reason}</p>}
      {month && (
        <p>
          {`You pay ${price} today for a full month, your billing day moves to today (next bill on ${formatPlanDay(month.nextBillAt)}), and your plan is on again as soon as this is paid.`}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row">
        {month && (
          <Button size="sm" disabled={isBusy || preview.isFetching} onClick={pay}>
            {isBusy ? 'Processing...' : `Pay ${price} and resume`}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={isBusy} onClick={onClose}>
          Not now
        </Button>
      </div>
    </div>
  );
}

/** Ends the pause while it runs. */
function ResumeNow({ change }: Readonly<{ change: PlanChangeInProgress }>) {
  const [isAsked, setIsAsked] = useState(false);
  const isRefused = !!change.error?.startsWith(RESUME_CARD_REFUSED_MESSAGE);
  return (
    <>
      {isAsked ? (
        <ResumeTerms change={change} onClose={() => setIsAsked(false)} />
      ) : (
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            change.clear();
            setIsAsked(true);
          }}
        >
          Resume now
        </Button>
      )}
      {isRefused && (
        <p>
          <Link href="/billing/payment-methods" className="font-medium underline">
            Use another card
          </Link>
        </p>
      )}
    </>
  );
}

function PauseAction({
  plan,
  change,
}: Readonly<{ plan: PausedPlan & { pause: ShownPause }; change?: PlanChangeInProgress }>) {
  const { state, from, until } = plan.pause;
  if (!from || !until) {
    return (
      <Button variant="outline" size="sm" asChild>
        <Link href="/contact">Contact us</Link>
      </Button>
    );
  }
  if (state === 'ended') return null;
  if (!change || plan.cancelAtPeriodEnd) {
    return (
      <Button variant="outline" size="sm" asChild>
        <Link href="/billing">Go to Billing</Link>
      </Button>
    );
  }
  if (state === 'planned') return <RemovePause from={from} />;
  // The payment at the bank has its own buttons.
  return change.waiting || change.phase === 'bank' ? null : <ResumeNow change={change} />;
}

/**
 * The pause of the plan, and the button that ends it. A page without a `change` of its own leads to
 * Billing instead.
 */
export function PlanPause({
  plan,
  change,
}: Readonly<{ plan: PausedPlan | null | undefined; change?: PlanChangeInProgress }>) {
  const isPlanManager = useIsPlanManager();
  const { pause } = plan ?? {};
  if (!plan || !pause) return null;
  const paused = { ...plan, pause };
  return (
    <section
      aria-label="Pause of your plan"
      className="space-y-3 rounded-lg bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
    >
      <p className="flex items-start gap-2">
        <span className="material-symbols-outlined shrink-0 text-lg" aria-hidden="true">
          pause_circle
        </span>
        <span>
          <PauseSentence plan={paused} />
        </span>
      </p>
      {isPlanManager && <PauseAction plan={paused} change={change} />}
    </section>
  );
}
