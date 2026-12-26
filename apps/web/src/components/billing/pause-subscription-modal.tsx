'use client';

/**
 * Pause Subscription Modal
 *
 * Card-based layout for selecting a 1, 2, or 3-month pause as an
 * alternative to cancellation. Shows when user clicks "Confirm Cancellation"
 * on Step 3 of the cancel flow.
 *
 * @implements PG-172 (Billing Ghost Pages — Cancel)
 */

import * as React from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Button,
} from '@intelliflow/ui';
import { type PauseDuration } from '@intelliflow/validators';
import { trpc } from '@/lib/trpc';
import { formatCurrency, formatPlanDay, NO_PRICE_YET } from '@/lib/billing/stripe-portal';

/** One length of the pause, with its days as the server worked them out. */
export interface PauseChoice {
  months: number;
  from: Date | string;
  until: Date | string;
  /** The first bill after it. Null when nobody can say that amount yet. */
  amountDue: number | null;
}

/** What the server offers: each length, and what its first bill is paid in. */
export interface PauseOffer {
  choices: PauseChoice[];
  currency: string | null;
}

const RECOMMENDED = 2;

/** How the sentence with the first day ends: with the price, or with the word that there is none. */
const priceOf = ({ amountDue }: PauseChoice, { currency }: PauseOffer): string =>
  amountDue !== null && currency
    ? ` for ${formatCurrency(amountDue, currency)}.`
    : `. ${NO_PRICE_YET}`;

/** What a pause does, in the customer's words. */
export function pauseText(choice: PauseChoice, offer: PauseOffer): string {
  const { from, until } = choice;
  const start = formatPlanDay(from);
  return `Your plan pauses on ${start} and starts again on ${formatPlanDay(until)}${priceOf(choice, offer)} You keep full access until ${start}.`;
}

function choiceText(choice: PauseChoice, offer: PauseOffer): string {
  const { months, from, until } = choice;
  const start = formatPlanDay(from);
  const skipped =
    months === 1 ? `No bill on ${start}.` : `No bills for ${months} months from ${start}.`;
  return `${skipped} Your plan starts again on ${formatPlanDay(until)}${priceOf(choice, offer)}`;
}

interface PauseSubscriptionModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  offer: PauseOffer;
  onContinueCancel: () => void;
  onPauseSuccess: (choice: PauseChoice) => void;
}

export function PauseSubscriptionModal({
  open,
  onOpenChange,
  offer,
  onContinueCancel,
  onPauseSuccess,
}: Readonly<PauseSubscriptionModalProps>) {
  const [selectedDuration, setSelectedDuration] = React.useState<number>(RECOMMENDED);
  const { choices } = offer;
  const selected = choices.find(({ months }) => months === selectedDuration) ?? choices[0];

  const pauseMutation = trpc.billing.pauseSubscription.useMutation({
    onSuccess: () => {
      if (selected) onPauseSuccess(selected);
    },
  });

  const handlePause = () => {
    if (!selected) return;
    pauseMutation.mutate({
      durationMonths: selected.months as PauseDuration,
      until: new Date(selected.until),
    });
  };

  if (!selected) return null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-xl font-bold text-slate-900 dark:text-white">
            Pause Your Subscription
          </DialogTitle>
          <DialogDescription className="text-sm text-slate-500 dark:text-slate-400">
            Pause your plan instead of cancelling it. It starts again by itself after the time you
            choose.
          </DialogDescription>
        </DialogHeader>

        {/* Duration selection */}
        <div className="flex flex-col gap-4 py-4">
          <p className="text-sm font-semibold text-slate-700 dark:text-slate-300">
            Select Pause Duration
          </p>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 sm:gap-3">
            {choices.map((option) => (
              <button
                key={option.months}
                type="button"
                aria-pressed={selected.months === option.months}
                onClick={() => setSelectedDuration(option.months)}
                className={`relative flex flex-col items-start p-4 rounded-xl border-2 transition-all text-left ${
                  selected.months === option.months
                    ? 'border-[#2a78f6] bg-[#2a78f6]/5 dark:border-[#2a78f6] dark:bg-[#2a78f6]/10 shadow-sm'
                    : 'border-slate-200 dark:border-slate-700 hover:border-slate-300 dark:hover:border-slate-600'
                }`}
              >
                {option.months === RECOMMENDED && (
                  <span className="absolute -top-2.5 left-1/2 -translate-x-1/2 inline-flex items-center rounded-full bg-[#2a78f6] text-white text-[10px] font-bold px-2 py-0.5 leading-none">
                    Recommended
                  </span>
                )}
                <span className="text-base font-bold text-slate-900 dark:text-white">
                  {option.months === 1 ? '1 Month' : `${option.months} Months`}
                </span>
                <span className="text-xs text-slate-500 dark:text-slate-400 mt-1 leading-relaxed">
                  {choiceText(option, offer)}
                </span>
              </button>
            ))}
          </div>

          {/* Data safety assurances */}
          <div className="flex flex-col gap-2 mt-2">
            <div className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
              <span
                className="material-symbols-outlined shrink-0 text-lg text-[#2a78f6]"
                aria-hidden="true"
              >
                shield
              </span>{' '}
              You keep full access until {formatPlanDay(selected.from)}. Your data stays safe during
              the pause.
            </div>
            <div className="flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
              <span
                className="material-symbols-outlined shrink-0 text-lg text-[#2a78f6]"
                aria-hidden="true"
              >
                event_repeat
              </span>{' '}
              You can pause once in 12 months.
            </div>
          </div>

          {pauseMutation.error && (
            <p
              role="alert"
              className="rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
            >
              {pauseMutation.error.message}
            </p>
          )}
        </div>

        <DialogFooter className="flex items-center justify-between sm:justify-between border-t border-slate-200 dark:border-slate-700 pt-4">
          <button
            type="button"
            onClick={onContinueCancel}
            className="px-4 py-2 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white transition-colors"
          >
            Continue to cancel
          </button>
          <Button
            onClick={handlePause}
            disabled={pauseMutation.isPending}
            className="flex items-center gap-2"
          >
            {pauseMutation.isPending ? (
              <>
                <svg className="animate-spin h-4 w-4" viewBox="0 0 24 24">
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                    fill="none"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
                  />
                </svg>
                Pausing...
              </>
            ) : (
              <>
                <span className="material-symbols-outlined text-lg" aria-hidden="true">
                  pause_circle
                </span>{' '}
                Pause Subscription
              </>
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
