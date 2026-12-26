/**
 * When a pause of the plan starts and ends, and whether it is on (#1697).
 *
 * A pause starts when the paid period ends and skips whole monthly bills. Its dates come from
 * Stripe's record of the plan and are kept on the plan at Stripe, so nothing here depends on this
 * server's clock but the question "is it time yet", which takes the time as a parameter.
 *
 * `pauseOf` is the one place that says whether a plan is paused.
 */

const DAY_MS = 24 * 60 * 60_000;

/** The names of our dates on the plan at Stripe, in Unix seconds, and of the row that set them. */
export interface PauseMarks {
  pauseId: string;
  pauseFrom: string;
  pauseUntil: string;
  /** Set by the payment that ends a pause: from then on its dates mean nothing. */
  resumeId: string;
}
/** An empty value takes a name off the plan. */
export const NO_PAUSE_MARKS: PauseMarks = {
  pauseId: '',
  pauseFrom: '',
  pauseUntil: '',
  resumeId: '',
};

export interface PauseDates {
  /** The end of the paid period: the first bill that is skipped would be made then. */
  from: Date;
  /** The day of the first bill after the pause. */
  until: Date;
  /**
   * When Stripe stops skipping bills: a day before the next one is made, and weeks after the last
   * one that is skipped.
   */
  resumesAt: Date;
}

/** Stripe counts a plan's months from its first day, in UTC, and cuts the day to the month's length. */
export function addMonths(day: Date, months: number): Date {
  const [year, month] = [day.getUTCFullYear(), day.getUTCMonth() + months];
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const moved = new Date(day);
  moved.setUTCFullYear(year, month, Math.min(day.getUTCDate(), lastDay));
  return moved;
}

export const resumesAtFor = (until: Date): Date => new Date(until.getTime() - DAY_MS);

interface Billed {
  billingCycleAnchor?: Date;
  currentPeriodEnd: Date;
}

/** The dates of a pause of so many months, or undefined when our sum does not give Stripe's own day. */
export function pauseDates(
  { billingCycleAnchor: anchor, currentPeriodEnd: from }: Billed,
  months: number
): PauseDates | undefined {
  if (!anchor) return undefined;
  const years = from.getUTCFullYear() - anchor.getUTCFullYear();
  const passed = years * 12 + from.getUTCMonth() - anchor.getUTCMonth();
  if (addMonths(anchor, passed).getTime() !== from.getTime()) return undefined;
  const until = addMonths(anchor, passed + months);
  return { from, until, resumesAt: resumesAtFor(until) };
}

export const secondsOf = (date: Date): number => Math.floor(date.getTime() / 1_000);
export const dateOf = (seconds: number): Date => new Date(seconds * 1_000);

export const marksOf = (
  pauseId: string,
  { from, until }: Pick<PauseDates, 'from' | 'until'>
): PauseMarks => ({
  ...NO_PAUSE_MARKS,
  pauseId,
  pauseFrom: String(secondsOf(from)),
  pauseUntil: String(secondsOf(until)),
});

export interface PlanPause {
  /** `ended`: the first bill after it is being taken. */
  state: 'planned' | 'running' | 'ended';
  /** Null for a pause we did not set: one made at Stripe by hand, or a trial without a card. */
  from: Date | null;
  until: Date | null;
}

export interface Pausable {
  status: string;
  currentPeriodEnd: Date;
  metadata?: Record<string, string>;
  pauseCollection?: { resumesAt?: Date };
  latestInvoice?: { status: string };
}

const ENDED = new Set(['canceled', 'incomplete_expired']);
const NOT_TAKEN_YET = new Set(['draft', 'open']);
const WITHOUT_DATES: PlanPause = { state: 'running', from: null, until: null };

function markedDate(value: string | undefined): Date | null {
  const seconds = Number(value);
  return value && Number.isFinite(seconds) ? dateOf(seconds) : null;
}

/**
 * The pause of a plan, or null. Our dates on the plan decide, not whether Stripe skips bills at this
 * moment: that is off for the last day, and while a payment that ends the pause is on its way. The
 * dates go only with that payment, so until it is made the plan counts as paused.
 */
export function pauseOf(plan: Pausable, now = new Date()): PlanPause | null {
  if (ENDED.has(plan.status)) return null;
  if (plan.status === 'paused') return WITHOUT_DATES;
  const isSkipping = !!plan.pauseCollection;
  const marks = plan.metadata?.resumeId ? undefined : plan.metadata;
  const from = markedDate(marks?.pauseFrom);
  const until = markedDate(marks?.pauseUntil);
  if (from && until && now < until) {
    if (now >= from) return { state: 'running', from, until };
    // Someone took it off at Stripe before it began: the next bill will be taken.
    return isSkipping ? { state: 'planned', from, until } : null;
  }
  if (isSkipping) return WITHOUT_DATES;
  if (!from || !until || !NOT_TAKEN_YET.has(plan.latestInvoice?.status ?? '')) return null;
  // The dates stay on the plan. The month after the one this bill is for has nothing to do with them.
  return plan.currentPeriodEnd < addMonths(until, 2) ? { state: 'ended', from, until } : null;
}

/** A pause that is set, whether or not it has begun. */
export const hasPause = (plan: Pausable, now = new Date()): boolean => {
  const state = pauseOf(plan, now)?.state;
  return state === 'planned' || state === 'running';
};
