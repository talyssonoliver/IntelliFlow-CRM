'use client';

/**
 * A pause of the plan, on every page that shows the plan (#1697): when it starts and ends, what is
 * paid then, and the way out of it. All of it comes from the server, so it is there after a reload.
 */

import { useId, useRef, useState } from 'react';
import Link from 'next/link';
import {
  PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
} from '@intelliflow/validators';
import { Button } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import {
  formatCurrency,
  formatPlanDay,
  isPauseSet,
  NO_PRICE_YET,
  type ShownPause,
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
  const amount = bill?.amountDue ?? null;
  const price = bill && amount !== null ? ` for ${formatCurrency(amount, bill.currency)}` : '';
  const note = bill && amount === null ? ` ${NO_PRICE_YET}` : '';
  return state === 'planned'
    ? `Your plan pauses on ${formatPlanDay(from)} and starts again on ${end}${price}.${note}`
    : `Your plan is paused until ${end}. Then it starts again${price}.${note}`;
}

/** Takes the pause off before it begins. */
function RemovePause({ from }: Readonly<{ from: Date | string }>) {
  const textId = useId();
  const utils = trpc.useUtils();
  const remove = trpc.billing.removePause.useMutation({
    onSettled: () => utils.billing.invalidate(),
  });
  return (
    <>
      {remove.error && <p role="alert">{remove.error.message}</p>}
      <p id={textId}>
        Nothing is charged today. Your next bill then comes on {formatPlanDay(from)} as usual.
      </p>
      <Button
        aria-describedby={textId}
        variant="outline"
        size="sm"
        disabled={remove.isPending}
        onClick={() => remove.mutate(undefined)}
      >
        {remove.isPending ? 'Processing...' : 'Remove the pause'}
      </Button>
    </>
  );
}

interface Month {
  /** Null when only Stripe can say it. */
  amount: number | null;
  /** What the customer's credit pays before the card. */
  fromCredit: number;
  currency: string;
}

const priceOf = ({ amount, currency }: Month) =>
  amount === null ? null : formatCurrency(amount, currency);

/** What a press on the button does, and what is paid when it pays. */
function MonthTerms({ month, nextBillAt }: Readonly<{ month: Month; nextBillAt: Date | string }>) {
  const price = priceOf(month);
  const { fromCredit, amount, currency } = month;
  const next = `next bill on ${formatPlanDay(nextBillAt)}`;
  if (fromCredit > 0) {
    const credit = formatCurrency(fromCredit, currency);
    const [card, when] =
      amount === 0
        ? ['your card is not charged', 'at once']
        : [`your card pays ${price}`, 'as soon as this is paid'];
    return `A full month starts today. Your credit pays ${credit} and ${card}. If another of your plans uses your credit first, your card pays that part. Your billing day moves to today (${next}), and your plan is on again ${when}.`;
  }
  if (!price) {
    return `We work out the price of a full month from today when you press the button. Nothing is charged before you have seen it.`;
  }
  return `You pay ${price} today for a full month, your billing day moves to today (${next}), and your plan is on again as soon as this is paid.`;
}

/** The price at which nothing was charged, and what Stripe asks instead. */
interface OtherPrice {
  before: string | null;
  month: Month;
  /** The other card of the last press. It was not touched, so the next press names it again. */
  card: Card | null;
}

/** The answer to a card that was named before: it is asked for again, in words that say why. */
function askedAgain(problem: unknown): unknown {
  const { message, data } = problem as { message?: string; data?: unknown };
  if (message !== PLAN_CHANGE_CARD_UNUSABLE_MESSAGE) return problem;
  return Object.assign(new Error(CARD_AGAIN_TEXT, { cause: problem }), { data });
}

/** What is paid today and what changes, before the press that pays it. */
function ResumeTerms({
  change,
  onClose,
  focusOn,
}: Readonly<{ change: PlanChangeInProgress; onClose: () => void; focusOn: FocusOn }>) {
  // An amount for today is good for this visit only.
  const preview = trpc.billing.previewResume.useQuery(undefined, {
    ...{ enabled: true, staleTime: 0, gcTime: 0, retry: 1, refetchOnWindowFocus: false },
  });
  const resume = trpc.billing.resumePlan.useMutation();
  const isBusy = change.phase !== 'choosing';
  // That price counts from then on.
  const [other, setOther] = useState<OtherPrice | null>(null);
  const shown = preview.data?.month;
  const month = shown && (other?.month ?? shown);
  const price = month ? priceOf(month) : null;
  // A card that was refused is not named again.
  const kept = change.cardRefused || month?.amount === 0 ? null : (other?.card ?? null);
  const ask = async ({ amount, currency }: Month, card: Card) => {
    const expected = amount === null ? null : { amount, currency };
    const pressed = card.otherCardFirst ? card : null;
    setOther((before) => before && { ...before, card: pressed });
    const isSecond = !!card.paymentMethodId && card.paymentMethodId === kept?.paymentMethodId;
    const answer = await resume.mutateAsync({ expected, ...card }).catch((problem: unknown) => {
      throw isSecond ? askedAgain(problem) : problem;
    });
    if (answer.status === 'price_changed') {
      setOther({ before: price, month: answer.month, card: pressed });
    }
    return answer;
  };
  const pay = async (card: Card = kept ?? {}) => {
    if (month) await change.pay(() => ask(month, card), { resumes: true }, card);
  };
  // Before the first press. After a refusal the offer of the other cards says what comes next.
  const isBackupNews = shown?.hasBackupCard && !kept && !change.cardRefused && month?.amount !== 0;
  let payLabel = price ? `Pay ${price} and resume` : 'Show the price';
  if (month?.amount === 0) payLabel = 'Resume my plan';
  return (
    <section
      ref={focusOn}
      tabIndex={-1}
      aria-label="Resume your plan"
      className="space-y-3 focus:outline-none"
    >
      {preview.error && <p role="alert">{preview.error.message}</p>}
      {month && other?.before && (
        <p key={price} ref={intoView} role="alert">
          {`The price for today is ${price}, not ${other.before}. Nothing was charged. Your plan is still paused.`}
        </p>
      )}
      {/* One region from the start: what it says when the price is there is read out. */}
      <output className="block empty:hidden">
        {!preview.data && !preview.error && 'Working out the price…'}
        {preview.data?.reason}
        {month && <MonthTerms month={month} nextBillAt={shown.nextBillAt} />}
      </output>
      {kept && (
        <p>
          {kept.paymentMethodId ? 'The card you typed' : 'Your own default card'} pays this. The
          card on your plan stays for renewals.
        </p>
      )}
      {isBackupNews && <p>{BACKUP_CARD_TEXT}</p>}
      {!isCardFormOpen(change, month?.amount ?? 0) && (
        <div className="flex flex-col gap-2 sm:flex-row">
          {month && (
            <Button size="sm" disabled={isBusy || preview.isFetching} onClick={() => pay()}>
              {isBusy ? 'Processing...' : payLabel}
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={isBusy} onClick={onClose}>
            Not now
          </Button>
        </div>
      )}
      {month && !isBusy && change.cardRefused && (
        <OtherCard
          price={{ amount: month.amount ?? 0, currency: month.currency }}
          hasBackupCard={shown.hasBackupCard}
          again={`press ${payLabel}`}
          change={change}
          onPay={pay}
        />
      )}
    </section>
  );
}

/** Moves the focus to a part of the page as it appears, when a press has brought it there. */
type FocusOn = (element: HTMLElement | null) => void;

/** Ends the pause while it runs. */
function ResumeNow({ change }: Readonly<{ change: PlanChangeInProgress }>) {
  // After the bank's step this is a new part of the page. What did not go through is still open.
  const [isAsked, setIsAsked] = useState(change.cardRefused);
  // The button that was pressed goes away with the press, and the focus would be lost with it.
  const isPressed = useRef(false);
  const focusOn: FocusOn = (element) => {
    if (!element || !isPressed.current) return;
    isPressed.current = false;
    element.focus();
  };
  const show = (terms: boolean) => {
    isPressed.current = true;
    setIsAsked(terms);
  };
  if (isAsked) {
    return <ResumeTerms change={change} onClose={() => show(false)} focusOn={focusOn} />;
  }
  return (
    <Button
      ref={focusOn}
      variant="outline"
      size="sm"
      onClick={() => {
        change.clear();
        show(true);
      }}
    >
      Resume now
    </Button>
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

/** Why no other plan can be chosen now, for each plan that is shown. Undefined without a pause. */
export function pauseBlocks(
  plan: { pause?: ShownPause | null; cancelAtPeriodEnd?: boolean } | null | undefined
): string | undefined {
  if (!plan?.pause || !isPauseSet(plan)) return undefined;
  if (plan.cancelAtPeriodEnd) return 'Your plan is set to end. Keep it first to change it.';
  return plan.pause.state === 'planned'
    ? 'Remove the pause to change your plan.'
    : 'Resume your plan to change it.';
}

/** Whether the page has a part about a pause. The plan may end on the day the pause was to begin. */
export const isPauseShown = (
  plan: { pause?: ShownPause | null; cancelAtPeriodEnd?: boolean } | null | undefined
): boolean => !!plan?.pause && !(plan.cancelAtPeriodEnd && plan.pause.state === 'planned');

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
  if (!plan || !pause || !isPauseShown(plan)) return null;
  const paused = { ...plan, pause };
  return (
    <section
      aria-label="Pause of your plan"
      className="space-y-3 rounded-lg bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-900/20 dark:text-amber-200"
    >
      {change && <PaymentProblem change={change} />}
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
