'use client';

/**
 * Changing the plan, for the Subscriptions page and the Upgrade page (#1697): what it costs and
 * when it happens as the server works it out, the bank's own step, and another card when the plan's
 * is refused. The new plan is on only when the server says so, and a payment that waits for the bank
 * goes on waiting until the bank has answered or an administrator ends it.
 */

import { useState } from 'react';
import {
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PLANNED_CHANGE_LOST_MESSAGE,
  PLANNED_CHANGE_REMOVED_MESSAGE,
  RESUME_CARD_REFUSED_MESSAGE,
  RESUME_NOT_APPROVED_MESSAGE,
  type BillingCycle,
} from '@intelliflow/validators';
import { Button } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { checkoutAnswer } from '@/lib/billing/checkout-answer';
import { getStripePromise } from '@/lib/billing/stripe-client';
import {
  formatBillingDate,
  formatCurrency,
  formatPlanDay,
  getPlanById,
  getPlanOfSubscription,
} from '@/lib/billing/stripe-portal';
import {
  BACKUP_CARD_TEXT,
  CARD_AGAIN_TEXT,
  intoView,
  isCardFormOpen,
  OtherCard,
  PaymentProblem,
  type Card,
} from './other-card';
import { useIsPlanManager } from './plan-managers';
import { isPauseShown, PlanPause } from './plan-pause';

export interface PlanChoice {
  planId: string;
  billingCycle: BillingCycle;
}

/** What was changed to. The server may not know a plan of ours for it. */
export interface MadeChoice extends Partial<PlanChoice> {
  /** It paid the month that ends a pause, and not another plan. */
  resumes?: boolean;
  nextBillAt?: Date | string;
}

/** How one step ended, as the server says. */
interface StepEnd {
  /** `price_changed`: nothing was charged, and the page that asked shows the new price. */
  status: 'changed' | 'planned' | 'cancelled' | 'needs_approval' | 'price_changed';
  /** The plan is on, and the other card that paid for it could not be taken off it yet. */
  cardNotBack?: boolean;
  subscription?: { currentPeriodEnd?: Date | string } | null;
}

/** What the server says to a press that pays: the end, or the bank's question. */
type Answer =
  | (StepEnd & { status: Exclude<StepEnd['status'], 'needs_approval'> })
  | (BankQuestion & { status: 'needs_approval' });

type Phase = 'choosing' | 'charging' | 'bank';

/** The bank's question, as the server gives it. */
interface BankQuestion {
  changeId: string;
  clientSecret: string;
}

/**
 * Opens the bank's window and waits until it is closed. What came of it is asked of the server, which
 * reads it from Stripe: a closed window, a script that failed or a lost connection says nothing here.
 */
async function askBank(clientSecret: string): Promise<void> {
  try {
    const stripe = await getStripePromise();
    await stripe?.confirmCardPayment(clientSecret);
  } catch (error) {
    console.error('[Billing] The window of the bank could not be used', error);
  }
}

/** What the server says when the bank's step ended without a payment. */
const NOT_APPROVED = [PLAN_CHANGE_NOT_APPROVED_MESSAGE, RESUME_NOT_APPROVED_MESSAGE];
const REFUSALS = [
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
  RESUME_CARD_REFUSED_MESSAGE,
  CARD_AGAIN_TEXT,
  ...NOT_APPROVED,
];
const isOneOf = (texts: string[], message: string) =>
  texts.some((text) => message.startsWith(text));
const isRefusal = (message: string) => isOneOf(REFUSALS, message);

/** One change of plan, from its price to its end. Without a choice it asks for no price. */
export function usePlanChange(
  choice: PlanChoice | null,
  onDone: (status: 'changed' | 'planned', made: MadeChoice, notice: string | null) => void
) {
  const utils = trpc.useUtils();
  const isPlanManager = useIsPlanManager();
  // Also for a page that was opened, or loaded again, after the payment began.
  const { data: waiting = null } = trpc.billing.getWaitingPlanChange.useQuery(undefined, {
    enabled: isPlanManager,
    staleTime: 0,
    retry: 1,
  });
  const preview = trpc.billing.previewPlanChange.useQuery(
    choice ?? { planId: 'none', billingCycle: 'monthly' },
    // An amount for today is good for this visit only.
    { enabled: choice !== null, staleTime: 0, gcTime: 0, retry: 1, refetchOnWindowFocus: false }
  );
  const usage = trpc.billing.getUsageMetrics.useQuery(undefined, {
    enabled: !!getPlanById(choice?.planId ?? '')?.maxUsers,
    staleTime: 5 * 60_000,
    retry: 1,
  });
  const update = trpc.billing.updateSubscription.useMutation();
  const finish = trpc.billing.finishPlanChange.useMutation();
  const [phase, setPhase] = useState<Phase>('choosing');
  const [error, setError] = useState<string | null>(null);
  const [cancelled, setCancelled] = useState<'change' | 'resume' | null>(null);
  const [bankRefused, setBankRefused] = useState(false);
  const [ownRefused, setOwnRefused] = useState(false);
  // Kept here, so that the form for another card is open again after a refusal.
  const typing = useState(false);

  /** The bank's step, and what Stripe says after it. The payment may still be waiting then. */
  async function atBank({ changeId, clientSecret }: BankQuestion) {
    setPhase('bank');
    await askBank(clientSecret);
    setPhase('charging');
    return checkoutAnswer(finish.mutateAsync({ changeId, gaveUp: false }));
  }

  /** Sends one press that pays, and goes to the bank when it asks. */
  async function send(request: Promise<Answer>, made: MadeChoice): Promise<StepEnd> {
    const answer = await checkoutAnswer(request);
    if (answer.status !== 'needs_approval') return answer;
    // The page knows from now on, also when the connection is lost at the bank.
    const { changeId } = answer;
    const { resumes = false, planId, billingCycle } = made;
    const opened = { changeId, isMine: true, startedBy: null, resumes, planId, billingCycle };
    utils.billing.getWaitingPlanChange.setData(undefined, opened);
    return atBank(answer);
  }

  function change(offer: NonNullable<typeof preview.data>, card: Card): Promise<StepEnd> {
    const { amount, currency, amountToday, prorationDate, replaces, kind, at } = offer;
    const expected = { amount, currency, amountToday, prorationDate, replaces, kind, at };
    return send(update.mutateAsync({ ...choice, expected, ...card }), choice ?? {});
  }

  /** Runs one step to its end. A payment that still waits for the bank is no end, and no problem. */
  async function run(step: () => Promise<StepEnd>, made: MadeChoice): Promise<string | null> {
    setPhase('charging');
    setError(null);
    setCancelled(null);
    try {
      const { status, cardNotBack, subscription } = await step();
      if (status !== 'needs_approval') utils.billing.getWaitingPlanChange.setData(undefined, null);
      if (status === 'cancelled') setCancelled(made.resumes ? 'resume' : 'change');
      if (status === 'changed' || status === 'planned') {
        const nextBillAt = subscription?.currentPeriodEnd;
        onDone(status, { ...made, nextBillAt }, cardNotBack ? PLAN_CARD_NOT_BACK_MESSAGE : null);
      }
      return null;
    } catch (problem) {
      const message = problem instanceof Error ? problem.message : 'The plan was not changed.';
      setError(message);
      if (isRefusal(message)) utils.billing.getWaitingPlanChange.setData(undefined, null);
      if (isOneOf(NOT_APPROVED, message)) setBankRefused(true);
      return message;
    } finally {
      setPhase('choosing');
      // Also after a failure: the price, the plan or a planned change may not be what the page shows.
      await utils.billing.invalidate();
    }
  }

  /** Runs one press that pays, and remembers which cards it tried. */
  async function payWith(card: Card, step: () => Promise<StepEnd>, made: MadeChoice) {
    if (waiting || phase !== 'choosing') return;
    setBankRefused(!!card.otherCardFirst);
    const isOwn = !!card.otherCardFirst && !card.paymentMethodId;
    if (!card.otherCardFirst) setOwnRefused(false);
    const problem = await run(step, made);
    if (isOwn && problem && isRefusal(problem)) setOwnRefused(true);
  }

  async function confirm(card: Card = {}) {
    // A price that could not be read again is not shown, so nobody agreed to it.
    const offer = preview.error ? undefined : preview.data;
    if (offer) await payWith(card, () => change(offer, card), choice ?? {});
  }

  /** Goes on with a payment that waits for the bank, or ends it. A colleague can only end it. */
  async function endWaiting(gaveUp: boolean) {
    if (!waiting || phase !== 'choosing' || (!waiting.isMine && !gaveUp)) return;
    const { changeId, planId, billingCycle, resumes } = waiting;
    await run(
      async () => {
        const answer = await checkoutAnswer(finish.mutateAsync({ changeId, gaveUp }));
        return answer.status === 'needs_approval' ? atBank(answer) : answer;
      },
      { planId, billingCycle, resumes }
    );
  }

  /** Any other press that pays, such as the month that ends a pause. */
  async function pay(request: () => Promise<Answer>, made: MadeChoice, card: Card = {}) {
    await payWith(card, () => send(request(), made), made);
  }

  return {
    preview,
    confirm,
    pay,
    phase,
    error: error ?? preview.error?.message ?? null,
    /** A press failed, and not only the question for the price. */
    hasFailed: !!error,
    typing,
    /** For a new choice: what came of the last one is read. */
    clear: () => {
      typing[1](false);
      setError(null);
      setCancelled(null);
    },
    ready:
      !preview.error &&
      !!preview.data &&
      preview.data.kind !== 'none' &&
      !preview.data.isEnding &&
      !preview.isFetching &&
      !usage.isLoading &&
      !waiting,
    /** How many people the workspace has, for a plan with a limit. Missing when nobody could say. */
    people: { isCounting: usage.isLoading, current: usage.data?.planLimits.activeUsers.current },
    /** A payment that waits for the bank. Nothing else is changed until it has ended. */
    waiting,
    endWaiting,
    /** What a waiting payment that has just been ended here was for. */
    cancelled,
    /** Another card may help: one was refused, or its payment was not confirmed at the bank. */
    cardRefused: !!error && isRefusal(error),
    /** The bank's step ended without a payment, or another card was tried already. */
    bankRefused,
    /** The customer's own other card was refused as well, so it is not offered again. */
    ownRefused,
  };
}

export type PlanChangeInProgress = ReturnType<typeof usePlanChange>;

const PERIOD = { monthly: 'month', annual: 'year' } as const;

/** When the new plan starts, and what it costs from then on. */
function ChangeStart({
  offer: { kind, at, trialEnd },
  price,
}: Readonly<{
  offer: { kind: string; at: Date | string | null; trialEnd?: Date | string | null };
  price: string;
}>) {
  if (kind === 'later' && at) {
    return `Your current plan stays until ${formatBillingDate(at)}. After that you pay ${price}.`;
  }
  if (trialEnd) {
    const end = formatBillingDate(trialEnd);
    return `The new plan is on at once. Your trial goes on until ${end}, and you pay ${price} from then on.`;
  }
  return `The new plan is on as soon as this is paid. After that you pay ${price}.`;
}

/** The new plan is for fewer people than the workspace has, or may be: what that means for them. */
function PeopleNote({
  planId,
  people: { isCounting, current: people },
}: Readonly<{ planId: string; people: PlanChangeInProgress['people'] }>) {
  const { name, maxUsers } = getPlanById(planId) ?? {};
  if (!maxUsers) return null;
  if (isCounting) return <output className="block">Checking how many people you have…</output>;
  if (people === undefined) {
    return (
      <p>
        We could not check how many people your workspace has. {name} is for up to {maxUsers}. If
        you have more, everyone keeps access, but on that plan you cannot add anyone until there are
        fewer than {maxUsers}.
      </p>
    );
  }
  if (people <= maxUsers) return null;
  return (
    <p>
      {name} is for up to {maxUsers} people, and your workspace has {people}. Everyone keeps access,
      but on that plan you cannot add anyone until there are fewer than {maxUsers}.
    </p>
  );
}

/** What the customer agrees to with Confirm: what is charged now, what comes later, on which card. */
export function PlanChangeTerms({
  change: { preview, cardRefused, people },
  planId,
  billingCycle,
}: Readonly<{ change: PlanChangeInProgress } & PlanChoice>) {
  const offer = preview.data;
  if (preview.error) {
    return <p className="text-sm text-muted-foreground">No amount can be shown right now.</p>;
  }
  if (!offer) {
    return <output className="block text-sm text-muted-foreground">Working out the price…</output>;
  }
  if (offer.kind === 'none') {
    return <p className="text-sm text-muted-foreground">Your workspace has this plan already.</p>;
  }
  if (offer.isEnding) {
    return (
      <p role="note" className="text-sm text-muted-foreground">
        {ENDING_BLOCKS_PLAN_CHANGE_MESSAGE}
      </p>
    );
  }
  const money = (amount: number) => formatCurrency(amount, offer.currency);
  const price = `${money(offer.amount)} a ${PERIOD[billingCycle]}`;
  return (
    <div className="space-y-2 rounded-lg bg-blue-50 p-3 text-sm text-blue-800 dark:bg-blue-900/20 dark:text-blue-200">
      <p className="flex justify-between gap-4 font-medium">
        <span>To pay today</span>
        <span>{money(offer.amountToday)}</span>
      </p>
      <p>
        <ChangeStart offer={offer} price={price} />
      </p>
      {offer.fromCredit > 0 && (
        <p>
          {money(offer.fromCredit)} more comes from the credit of the person who pays for this plan.
          If another plan of theirs uses it first, their card pays that part.
        </p>
      )}
      {offer.credit > 0 && (
        <p>{money(offer.credit)} is left from your current plan and pays for your next bills.</p>
      )}
      {offer.hasBackupCard && !cardRefused && <p>{BACKUP_CARD_TEXT}</p>}
      {offer.replacesPlanned && <p>This replaces the change you had planned.</p>}
      <PeopleNote planId={planId} people={people} />
    </div>
  );
}

/** Whether the form for another card pays for this change, so that Confirm is not shown beside it. */
export const isTypingCard = (change: PlanChangeInProgress | null): boolean =>
  !!change?.ready && isCardFormOpen(change, change.preview.data?.amountToday ?? 0);

/** Says why the change was not made. With a pause, the part about the pause says it. */
export function PlanChangeProblem({
  change,
  plan,
}: Readonly<{ change: PlanChangeInProgress; plan?: Parameters<typeof isPauseShown>[0] }>) {
  return isPauseShown(plan) ? null : <PaymentProblem change={change} />;
}

/** Another card for the change, after one was refused. It stands below Confirm, the main way. */
export function PlanChangeOtherCard({ change }: Readonly<{ change: PlanChangeInProgress | null }>) {
  if (!change?.error || !change.cardRefused || !change.ready) return null;
  const { amountToday = 0, currency = '', hasBackupCard = false } = change.preview.data ?? {};
  return (
    <div className="text-muted-foreground">
      <OtherCard
        price={{ amount: amountToday, currency }}
        hasBackupCard={hasBackupCard}
        again="confirm once more"
        change={change}
        onPay={change.confirm}
      />
    </div>
  );
}

/** Shown in the page while the bank has its own window open over it. */
export function BankStep({ change }: Readonly<{ change: PlanChangeInProgress }>) {
  if (change.phase !== 'bank') return null;
  return (
    <output
      ref={intoView}
      className="flex items-center gap-2 rounded-lg border border-border p-4 text-sm"
    >
      <span className="material-symbols-outlined shrink-0 animate-spin" aria-hidden="true">
        progress_activity
      </span>
      <span>
        Your bank asks you to approve this payment.{' '}
        {change.waiting?.resumes
          ? 'Your plan is on again once it is approved.'
          : 'Your plan changes once it is approved.'}
      </span>
    </output>
  );
}

const PAY_BY = { monthly: 'by the month', annual: 'by the year' } as const;

/** The plan, and the period it is paid for: a change may be of the period alone. */
function planAndPeriod(of: { planId?: string | null; billingCycle?: BillingCycle | null }): string {
  const name = getPlanById(of.planId ?? '')?.name ?? 'another plan';
  return of.billingCycle ? `${name} paid ${PAY_BY[of.billingCycle]}` : name;
}

/** Whose payment waits, what for, and what holds until the bank has answered. */
function waitingText(waiting: NonNullable<PlanChangeInProgress['waiting']>): string {
  const { isMine, startedBy, resumes } = waiting;
  if (resumes) {
    return isMine
      ? 'The payment to resume your plan still waits for your bank. Nothing is charged and your plan stays paused until your bank approves it.'
      : `A payment to resume the plan, started by ${startedBy}, is waiting for the bank. End it first to change the plan.`;
  }
  const name = planAndPeriod(waiting);
  return isMine
    ? `The payment for your change to ${name} still waits for your bank. Nothing is charged and your plan stays as it is until your bank approves it.`
    : `A payment for ${name}, started by ${startedBy}, is waiting for the bank. End it first to change the plan.`;
}

/**
 * A payment that waits for the bank, on every page that shows the plan: the person who started it goes
 * on with it or ends it, and a colleague reads whose it is and can end it. Also what came of that.
 */
export function WaitingPlanChange({ change }: Readonly<{ change: PlanChangeInProgress }>) {
  const { waiting, cancelled, phase, endWaiting } = change;
  if (phase === 'bank') return <BankStep change={change} />;
  if (!waiting) {
    return cancelled ? (
      <output className="block rounded-lg border border-border p-4 text-sm">
        {cancelled === 'resume'
          ? 'The payment was cancelled. Nothing was charged, and your plan is still paused.'
          : 'The change was cancelled. Nothing was charged, and your plan has not changed.'}
      </output>
    ) : null;
  }
  const isBusy = phase !== 'choosing';
  const cancelLabel = waiting.resumes ? 'Cancel this payment' : 'Cancel this change';
  return (
    <section
      aria-label="Payment waiting for the bank"
      className="space-y-3 rounded-lg bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
    >
      <p className="flex items-start gap-2">
        <span className="material-symbols-outlined shrink-0 text-lg" aria-hidden="true">
          account_balance
        </span>
        <span>{waitingText(waiting)}</span>
      </p>
      <div className="flex flex-col gap-2 sm:flex-row">
        {waiting.isMine && (
          <Button size="sm" disabled={isBusy} onClick={() => endWaiting(false)}>
            {isBusy ? 'Processing...' : "Go back to your bank's step"}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={isBusy} onClick={() => endWaiting(true)}>
          {waiting.isMine ? cancelLabel : 'End this payment'}
        </Button>
      </div>
    </section>
  );
}

/**
 * The same for a page where no plan is chosen: Billing, and the page that ends the plan. Also the
 * pause of that plan, because ending it is a payment of the same kind.
 */
export function PaymentAtBank({
  plan,
}: Readonly<{ plan?: Parameters<typeof PlanPause>[0]['plan'] }>) {
  const [approved, setApproved] = useState<string | null>(null);
  const change = usePlanChange(null, (_status, made, notice) => {
    const text = made.resumes
      ? resumedText(made)
      : 'Your payment went through and your new plan is on.';
    setApproved([text, notice].filter(Boolean).join(' '));
  });
  return (
    <div className="space-y-3 empty:hidden">
      <WaitingPlanChange change={change} />
      <PlanPause plan={plan} change={change} />
      <PlanChangeProblem change={change} plan={plan} />
      {approved && (
        <output className="block rounded-lg border border-green-300 p-3 text-sm text-green-800 dark:border-green-800 dark:text-green-200">
          {approved}
        </output>
      )}
    </div>
  );
}

/** For the person whose waiting payment a colleague has ended, until the plan changes again. */
export function EndedPlanChange() {
  const isPlanManager = useIsPlanManager();
  const { data: ended } = trpc.billing.getEndedPlanChange.useQuery(undefined, {
    enabled: isPlanManager,
    retry: 1,
  });
  if (!ended) return null;
  return (
    <output className="block rounded-lg border border-border p-4 text-sm">
      {ended.by} ended your payment for {planAndPeriod(ended)}. Your plan has not changed.
    </output>
  );
}

/** What the customer has after a change of the plan `before`, and what is still to be put right. */
export function doneMessage(
  status: 'changed' | 'planned',
  made: MadeChoice,
  { before, notice }: { before: string | null | undefined; notice: string | null }
): string {
  return [whatIsOn(status, made, before), notice].filter(Boolean).join(' ');
}

const resumedText = ({ nextBillAt }: MadeChoice): string =>
  nextBillAt
    ? `Your plan is on again. Your next bill is on ${formatPlanDay(nextBillAt)}.`
    : 'Your plan is on again.';

function whatIsOn(
  status: 'changed' | 'planned',
  made: MadeChoice,
  before: string | null | undefined
): string {
  if (made.resumes) return resumedText(made);
  const { planId, billingCycle } = made;
  const isOn = status === 'changed';
  // The same plan: only its period has changed.
  if (planId === before && billingCycle) {
    const pay = `pay ${PAY_BY[billingCycle]}`;
    return isOn ? `You ${pay} now.` : `You ${pay} from the end of the period you paid for.`;
  }
  const name = getPlanById(planId ?? '')?.name ?? 'The new plan';
  return isOn
    ? `${name} is your plan now.`
    : `${name} starts at the end of the period you paid for.`;
}

/** The change is made. */
export function PlanChangeDone({ children }: Readonly<{ children: string }>) {
  return (
    <output
      ref={intoView}
      className="flex items-center gap-2 rounded-lg bg-green-50 p-3 text-sm text-green-800 dark:bg-green-900/20 dark:text-green-200"
    >
      <span className="material-symbols-outlined text-lg" aria-hidden="true">
        check_circle
      </span>
      {children}
    </output>
  );
}

const PAID_BY = { monthly: ', paid by the month,', annual: ', paid by the year,' } as const;

/** In both cancel windows: the plan and what was planned for it cannot both stay. */
export function PlannedChangeGoes({
  planned,
}: Readonly<{
  planned?: { planId?: string; billingCycle?: BillingCycle; at: Date | string } | null;
}>) {
  if (!planned) return null;
  const name = getPlanById(planned.planId ?? '')?.name ?? 'another plan';
  // The plan may stay the same, and only how it is paid change.
  const paidBy = planned.billingCycle ? PAID_BY[planned.billingCycle] : '';
  return (
    <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
      Your change to {name}
      {paidBy} on {formatBillingDate(planned.at)} will be removed. If you keep your plan after all,
      plan it again.
    </p>
  );
}

/** Whether the person reading can plan the change again: at once, once the plan is kept, or not at all. */
type PlanAgain = 'now' | 'reactivate-first' | 'not-by-them';
const GONE_MESSAGE: Record<PlanAgain, string> = {
  now: PLANNED_CHANGE_LOST_MESSAGE,
  'reactivate-first': `${PLANNED_CHANGE_REMOVED_MESSAGE} You can plan it again once you have reactivated your plan.`,
  'not-by-them': PLANNED_CHANGE_REMOVED_MESSAGE,
};

/** For a customer who keeps a plan that was to end: what does not come back, and what they pay. */
export function keptWithoutChange(
  plan?: {
    priceId: string;
    planId?: string;
    billingCycle?: BillingCycle;
    removedChange?: object | null;
  } | null,
  again: PlanAgain = 'now'
): string | null {
  const gone = GONE_MESSAGE[again];
  if (!plan?.removedChange) return null;
  const kept = getPlanOfSubscription(plan);
  if (!kept) return gone;
  const isAnnual = plan.billingCycle === 'annual';
  const price = formatCurrency(isAnnual ? kept.priceAnnual : kept.priceMonthly, kept.currency);
  const each = isAnnual ? 'year' : 'month';
  return `${gone} ${kept.name} is ${price} a ${each}, before any discount.`;
}

/** The smaller plan that starts at the end of the paid period, and the way back from it. */
export function PlannedChange({
  planned,
  canManage,
}: Readonly<{
  planned?: { planId?: string; billingCycle?: BillingCycle; at: Date | string } | null;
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
        Your plan changes to {name}
        {planned.billingCycle && PAID_BY[planned.billingCycle]} on {formatBillingDate(planned.at)}.
        Until then you keep the plan you paid for.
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
