/**
 * When a plan cannot be paused, and what a paused plan cannot do (#1697). Every refusal says why, and
 * is made twice: when it is asked for, and again when nobody else can change the plan any more.
 */

import { TRPCError } from '@trpc/server';
import { PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE } from '@intelliflow/validators';
import { dayOf } from './before-renewal';
import { hasPause, pauseOf, type Pausable } from './pause-dates';
import { billingCycleForPriceId } from './plan-price';
import { whyByHand } from './unsupported';

/**
 * A pause is set and taken off with one request, which can be on its way for minutes. Two hours
 * before a bill is made there is time for that and for the next look at it.
 */
export const BEFORE_BILL_MS = 2 * 60 * 60_000;

export const PAUSE_PLANNED_MESSAGE =
  'A pause is planned for your plan. Remove it first, then change it.';
export const PAUSE_RUNNING_MESSAGE = 'Your plan is paused. Resume it first, then change it.';
export const PAUSE_THERE_MESSAGE = 'Your workspace already has a pause.';
export const PAUSE_YEARLY_MESSAGE = 'Only monthly plans can be paused.';
export const PAUSE_TRIAL_MESSAGE = 'Your trial is free, so there is nothing to pause yet.';
export const PAUSE_ENDING_MESSAGE = 'Your plan is set to end. Keep it first, then pause.';
export const PAUSE_CHANGE_OPEN_MESSAGE =
  'A change to your plan is still waiting for its payment. Finish or cancel the plan change first, then pause.';
export const PAUSE_UNPAID_MESSAGE = 'Your last bill is not paid yet. Pay it first, then pause.';

export const cannot = (message: string): never => {
  throw new TRPCError({ code: 'PRECONDITION_FAILED', message });
};

/** A paused plan is not changed: Stripe would count a month that nobody paid for as paid. */
export function refusePaused(plan: Pausable, now = new Date()): void {
  if (!hasPause(plan, now)) return;
  const { state, from } = pauseOf(plan, now)!;
  if (state === 'planned') cannot(PAUSE_PLANNED_MESSAGE);
  cannot(from ? PAUSE_RUNNING_MESSAGE : PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE);
}

export interface ToPause extends Pausable {
  priceId?: string;
  handMade?: string[];
  billingCycle?: 'monthly' | 'annual';
  cancelAtPeriodEnd: boolean;
  plannedChange?: { priceId: string; at: Date };
  /** A change of plan that is on only when its payment has gone through. */
  hasPendingUpdate?: boolean;
}

/** Yearly plans, trials and plans set up by hand have no pause at all, so the page does not offer it. */
export function whyNeverPaused(plan: ToPause): string | null {
  const { status, billingCycle, plannedChange } = plan;
  if (status === 'trialing') return PAUSE_TRIAL_MESSAGE;
  const next = plannedChange && billingCycleForPriceId(plannedChange.priceId);
  if (billingCycle !== 'monthly' || next === 'annual') return PAUSE_YEARLY_MESSAGE;
  return whyByHand(plan);
}

/** Why this plan cannot be paused now, or null. The bill is known only when Stripe was asked for it. */
export function whyNotPaused(plan: ToPause, now = new Date()): string | null {
  const never = whyNeverPaused(plan);
  if (never) return never;
  if (hasPause(plan, now)) return PAUSE_THERE_MESSAGE;
  if (plan.cancelAtPeriodEnd) return PAUSE_ENDING_MESSAGE;
  if (plan.plannedChange) {
    const day = dayOf(plan.plannedChange.at);
    return `A change to your plan is planned for ${day}. Keep your current plan first, then pause.`;
  }
  const { latestInvoice, currentPeriodEnd } = plan;
  // `void`: a payment that was taken back, such as the one of a plan change that was refused.
  if (latestInvoice && !['paid', 'void'].includes(latestInvoice.status)) {
    return plan.hasPendingUpdate ? PAUSE_CHANGE_OPEN_MESSAGE : PAUSE_UNPAID_MESSAGE;
  }
  if (!isTimeBefore(currentPeriodEnd, now)) {
    const day = dayOf(currentPeriodEnd);
    return `Your next bill is being made. You can pause after ${day}, or cancel now.`;
  }
  return null;
}

/** Whether there is still time for a request before a bill is made. */
export const isTimeBefore = (bill: Date, now: Date): boolean =>
  bill.getTime() - now.getTime() > BEFORE_BILL_MS;
