'use client';

/**
 * Changing the plan, for the Subscriptions page and the Upgrade page (#1697): what it costs and
 * when it happens as the server works it out, the bank's own step, and another card when the plan's
 * is refused. The new plan is on only when the server says so.
 */

import { useState } from 'react';
import { Elements } from '@stripe/react-stripe-js';
import {
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  type BillingCycle,
} from '@intelliflow/validators';
import { Button } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { checkoutAnswer } from '@/lib/billing/checkout-answer';
import { getStripePromise } from '@/lib/billing/stripe-client';
import { formatBillingDate, formatCurrency, getPlanById } from '@/lib/billing/stripe-portal';
import { AddCardForm } from './payment-methods';

export interface PlanChoice {
  planId: string;
  billingCycle: BillingCycle;
}

type Phase = 'choosing' | 'charging' | 'bank';

/** True when the customer's bank approved the payment. The server checks it again either way. */
async function askBank(clientSecret: string): Promise<boolean> {
  try {
    const stripe = await getStripePromise();
    const answer = await stripe?.confirmCardPayment(clientSecret);
    return !!answer && !answer.error;
  } catch {
    return false;
  }
}

/** One change of plan, from its price to its end. Without a choice it asks the server nothing. */
export function usePlanChange(
  choice: PlanChoice | null,
  onDone: (status: 'changed' | 'planned') => void
) {
  const utils = trpc.useUtils();
  const preview = trpc.billing.previewPlanChange.useQuery(
    choice ?? { planId: 'none', billingCycle: 'monthly' },
    // An amount for today is good for this visit only.
    { enabled: choice !== null, staleTime: 0, gcTime: 0, retry: 1, refetchOnWindowFocus: false }
  );
  const update = trpc.billing.updateSubscription.useMutation();
  const finish = trpc.billing.finishPlanChange.useMutation();
  const [phase, setPhase] = useState<Phase>('choosing');
  const [error, setError] = useState<string | null>(null);

  async function change(offer: NonNullable<typeof preview.data>, paymentMethodId?: string) {
    const { amount, currency, amountToday, prorationDate } = offer;
    const expected = { amount, currency, amountToday, prorationDate };
    const answer = await checkoutAnswer(
      update.mutateAsync({ ...choice, expected, paymentMethodId })
    );
    if (answer.status !== 'needs_approval') return answer.status;
    setPhase('bank');
    const approved = await askBank(answer.clientSecret);
    setPhase('charging');
    const { changeId } = answer;
    const end = await checkoutAnswer(finish.mutateAsync({ changeId, gaveUp: !approved }));
    if (end.status === 'needs_approval') throw new Error(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
    return end.status;
  }

  async function confirm(paymentMethodId?: string) {
    if (!preview.data || phase !== 'choosing') return;
    setPhase('charging');
    setError(null);
    try {
      onDone(await change(preview.data, paymentMethodId));
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The plan was not changed.');
    } finally {
      setPhase('choosing');
      // Also after a failure: the price, the plan or a planned change may not be what the page shows.
      await utils.billing.invalidate();
    }
  }

  return {
    preview,
    confirm,
    phase,
    error: error ?? preview.error?.message ?? null,
    clearError: () => setError(null),
    ready: !!preview.data && preview.data.kind !== 'none' && !preview.isFetching,
    /** Another card may help: the plan's was refused, or the bank did not approve it. */
    cardRefused: [PLAN_CHANGE_CARD_REFUSED_MESSAGE, PLAN_CHANGE_NOT_APPROVED_MESSAGE].some(
      (message) => error?.startsWith(message)
    ),
  };
}

export type PlanChangeInProgress = ReturnType<typeof usePlanChange>;

const PERIOD = { monthly: 'month', annual: 'year' } as const;

/** What the customer agrees to with Confirm: what is charged now, what comes later, on which card. */
export function PlanChangeTerms({
  change: { preview },
  billingCycle,
}: Readonly<{ change: PlanChangeInProgress; billingCycle: BillingCycle }>) {
  const offer = preview.data;
  if (preview.error) return null;
  if (!offer) {
    return <output className="block text-sm text-muted-foreground">Working out the price…</output>;
  }
  if (offer.kind === 'none') {
    return <p className="text-sm text-muted-foreground">Your workspace has this plan already.</p>;
  }
  const money = (amount: number) => formatCurrency(amount, offer.currency);
  const price = `${money(offer.amount)} a ${PERIOD[billingCycle]}`;
  return (
    <div className="space-y-2 rounded-lg bg-blue-50 p-3 text-sm text-blue-800 dark:bg-blue-900/20 dark:text-blue-200">
      <p className="flex justify-between gap-4 font-medium">
        <span>To pay today</span>
        <span>{money(offer.amountToday)}</span>
      </p>
      {offer.kind === 'later' && offer.at ? (
        <p>
          Your current plan stays until {formatBillingDate(offer.at)}. After that you pay {price}.
        </p>
      ) : (
        <p>The new plan is on as soon as this is paid. After that you pay {price}.</p>
      )}
      {offer.credit > 0 && (
        <p>{money(offer.credit)} is left from your current plan and pays for your next bills.</p>
      )}
      {offer.hasBackupCard && (
        <p>
          We charge the card on your plan. If it is refused, we charge your own default card for
          today&apos;s payment only. The card on your plan stays for renewals.
        </p>
      )}
      {offer.replacesPlanned && <p>This replaces the change you had planned.</p>}
    </div>
  );
}

/** Says why the change was not made, and offers another card when that may help. */
export function PlanChangeProblem({ change }: Readonly<{ change: PlanChangeInProgress }>) {
  const [typing, setTyping] = useState(false);
  const [adding, setAdding] = useState(false);
  if (!change.error) return null;
  const canPay = change.ready && (change.preview.data?.amountToday ?? 0) > 0;
  const stripe = change.cardRefused && canPay ? getStripePromise() : null;
  return (
    <div className="space-y-3">
      <p
        role="alert"
        className="rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
      >
        {change.error}
      </p>
      {stripe && !typing && (
        <Button variant="outline" size="sm" onClick={() => setTyping(true)}>
          Pay with another card
        </Button>
      )}
      {stripe && typing && (
        <div className="rounded-lg border border-border px-4">
          <p className="pt-4 text-sm text-muted-foreground">
            This card pays today&apos;s amount only. The card on your plan stays for renewals.
          </p>
          <Elements stripe={stripe}>
            <AddCardForm
              submitLabel="Pay with this card"
              busyLabel="Paying..."
              isAdding={adding || change.phase !== 'choosing'}
              setIsAdding={setAdding}
              onClose={() => setTyping(false)}
              onSuccess={async (paymentMethodId) => {
                await change.confirm(paymentMethodId);
                setAdding(false);
              }}
            />
          </Elements>
        </div>
      )}
    </div>
  );
}

/** Shown in the page while the bank has its own window open over it. */
export function BankStep({ change }: Readonly<{ change: PlanChangeInProgress }>) {
  if (change.phase !== 'bank') return null;
  return (
    <output className="flex items-center gap-2 rounded-lg border border-border p-4 text-sm">
      <span className="material-symbols-outlined animate-spin" aria-hidden="true">
        progress_activity
      </span>
      <span>
        Your bank asks you to approve this payment. Your plan changes once it is approved.
      </span>
    </output>
  );
}

/** The smaller plan that starts at the end of the paid period, and the way back from it. */
export function PlannedChange({
  planned,
  canManage,
}: Readonly<{
  planned?: { planId?: string; at: Date | string } | null;
  canManage: boolean;
}>) {
  const utils = trpc.useUtils();
  const keep = trpc.billing.keepPlan.useMutation({
    onSettled: () => utils.billing.invalidate(),
  });
  if (!planned) return null;
  const name = getPlanById(planned.planId ?? '')?.name ?? 'another plan';
  return (
    <div className="space-y-3 rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
      <p>
        Your plan changes to {name} on {formatBillingDate(planned.at)}. Until then you keep the plan
        you paid for.
      </p>
      {keep.error && <p role="alert">{keep.error.message}</p>}
      {canManage && (
        <Button
          variant="outline"
          size="sm"
          disabled={keep.isPending}
          onClick={() => keep.mutate(undefined)}
        >
          {keep.isPending ? 'Processing...' : 'Keep my plan'}
        </Button>
      )}
    </div>
  );
}
