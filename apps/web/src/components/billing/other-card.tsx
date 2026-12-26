'use client';

/**
 * Another card for one payment, after a card was refused or its payment was not confirmed at the bank
 * (#1697): the person's own default card, or one they type. The plan still renews from its own card.
 */

import { useState, type Dispatch, type SetStateAction } from 'react';
import { Elements } from '@stripe/react-stripe-js';
import { Button } from '@intelliflow/ui';
import { getStripePromise } from '@/lib/billing/stripe-client';
import { formatCurrency } from '@/lib/billing/stripe-portal';
import { AddCardForm } from './payment-methods';

/** Another card for this payment, after one was refused. It alone is charged. */
export interface Card {
  paymentMethodId?: string;
  otherCardFirst?: boolean;
}

/** Said before the first press, to whoever has a card of their own that may be charged. */
export const BACKUP_CARD_TEXT =
  "We charge the card on your plan. If it is refused, we charge your own default card for today's payment only. The card on your plan stays for renewals.";

/** Stripe takes no card again that was saved and removed, as after a press that broke off. */
export const CARD_AGAIN_TEXT =
  'The card you typed cannot be used a second time. Nothing was charged and your plan is still paused. Please type the card again.';

interface OtherCardProps {
  /** What is paid today. */
  price: { amount: number; currency: string };
  hasBackupCard: boolean;
  /** How the card on the plan is tried once more, as the end of a sentence. */
  again: string;
  /** What came of the cards until now. */
  change: { bankRefused: boolean; ownRefused: boolean; phase: string };
  onPay: (card: Card) => Promise<void>;
  /** Whether the form is open. Kept by the page, so that it is open again after a refusal. */
  typing: [boolean, Dispatch<SetStateAction<boolean>>];
}

/** The ways to pay after a refusal. After the bank's step, one press charges the customer's own. */
function OtherCardButtons({
  price: { amount, currency },
  hasBackupCard,
  again,
  change: { bankRefused, ownRefused, phase },
  onPay,
  onType,
}: Readonly<OtherCardProps & { onType: () => void }>) {
  const hasOwn = hasBackupCard && !ownRefused;
  if (!bankRefused) {
    return (
      <Button variant="outline" size="sm" onClick={onType}>
        Pay with another card
      </Button>
    );
  }
  const today = formatCurrency(amount, currency);
  return (
    <div className="space-y-3 text-sm">
      <p>
        {hasOwn
          ? `You can pay the ${today} for today with your other card, the default one in your payment methods.`
          : `You can pay the ${today} for today with another card.`}{' '}
        The card on your plan stays for renewals. To try the card on your plan again, {again}.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={phase !== 'choosing'}
          onClick={hasOwn ? () => onPay({ otherCardFirst: true }) : onType}
        >
          {hasOwn ? 'Pay with my other card' : 'Type another card'}
        </Button>
        {hasOwn && (
          <Button variant="outline" size="sm" onClick={onType}>
            Type another card
          </Button>
        )}
      </div>
    </div>
  );
}

export function OtherCard(props: Readonly<OtherCardProps>) {
  const [adding, setAdding] = useState(false);
  const { price, change, onPay } = props;
  const [isTyping, setTyping] = props.typing;
  const stripe = price.amount > 0 ? getStripePromise() : null;
  if (!stripe) return null;
  if (!isTyping) return <OtherCardButtons {...props} onType={() => setTyping(true)} />;
  return (
    <div className="rounded-lg border border-border bg-background px-4 pb-4 text-foreground">
      <p className="pt-4 text-sm text-muted-foreground">
        This card pays today&apos;s amount only: {formatCurrency(price.amount, price.currency)}. The
        card on your plan stays for renewals.
      </p>
      <Elements stripe={stripe}>
        <AddCardForm
          submitLabel="Pay with this card"
          busyLabel="Paying..."
          isAdding={adding || change.phase !== 'choosing'}
          setIsAdding={setAdding}
          onClose={() => setTyping(false)}
          onSuccess={async (paymentMethodId) => {
            await onPay({ paymentMethodId, otherCardFirst: true });
            setAdding(false);
          }}
        />
      </Elements>
    </div>
  );
}
