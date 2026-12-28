'use client';

/**
 * Payment Methods Component
 *
 * Full payment methods management UI with:
 * - List all payment methods with default indicator
 * - Set default payment method
 * - Remove payment method (with confirmation)
 * - Add new card (dialog with form)
 * - Expiring card warnings
 *
 * @implements PG-029 (Payment Methods)
 */

import * as React from 'react';
import { useCallback, useId, useState } from 'react';
import {
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Button,
  Badge,
  EmptyState,
  Skeleton,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
  Input,
  cn,
} from '@intelliflow/ui';
import {
  CardNumberElement,
  CardExpiryElement,
  CardCvcElement,
  Elements,
  useStripe,
  useElements,
} from '@stripe/react-stripe-js';
import { trpc } from '@/lib/trpc';
import { useAuth } from '@/lib/auth/AuthContext';
import { getStripePromise } from '@/lib/billing/stripe-client';
import {
  CARD_FIELD_BOX_CLASS,
  CARD_FORM_INPUT_CLASS,
  useCardFieldStyle,
} from '@/lib/billing/card-field-style';
import {
  getCardDisplayInfo,
  sortPaymentMethods,
  canRemoveCard,
  formatCardDisplayString,
  formatMaskedCardNumber,
} from '@/lib/billing/card-manager';
import type { BillingPaymentMethod } from '@/lib/billing/stripe-portal';
import { ERROR_TEXT_CLASS, ErrorMessage } from './error-message';

// ============================================
// Types
// ============================================

interface PaymentMethodsProps {
  className?: string;
}

// ============================================
// Sub-Components
// ============================================

/**
 * Individual Payment Method Card
 */
interface PaymentMethodCardProps {
  paymentMethod: BillingPaymentMethod;
  onSetDefault: (id: string) => void;
  onRemove: (id: string) => void;
  isSettingDefault: boolean;
  isRemoving: boolean;
  /** The note that says what a new default card does. */
  defaultNoteId?: string;
}

function PaymentMethodCard({
  paymentMethod,
  onSetDefault,
  onRemove,
  isSettingDefault,
  isRemoving,
  defaultNoteId,
}: Readonly<PaymentMethodCardProps>) {
  const displayInfo = getCardDisplayInfo(paymentMethod);

  if (!displayInfo) {
    return null;
  }

  const { brandName, last4, expiry, status, isDefault } = displayInfo;
  const isActionInProgress = isSettingDefault || isRemoving;

  return (
    <div
      className={cn(
        'flex items-center gap-4 p-4 rounded-lg border transition-colors',
        isDefault
          ? 'bg-primary/5 border-primary/20 dark:bg-primary/10'
          : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700',
        status.isExpired && 'border-destructive/30 bg-destructive/5'
      )}
    >
      {/* Card Icon */}
      <div
        className={cn(
          'flex-shrink-0 w-12 h-8 rounded flex items-center justify-center',
          'bg-slate-100 dark:bg-slate-700'
        )}
      >
        <span
          className={cn(
            'material-symbols-outlined text-2xl',
            isDefault ? 'text-primary' : 'text-slate-500 dark:text-slate-400'
          )}
          aria-hidden="true"
        >
          credit_card
        </span>
      </div>

      {/* Card Details */}
      <div className="flex-1 min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">
            {brandName} {formatMaskedCardNumber(last4).slice(-9)}
          </span>
          {isDefault && (
            <Badge variant="secondary" className="text-xs">
              Default
            </Badge>
          )}
          {paymentMethod.paysForPlan && (
            <Badge variant="secondary" className="text-xs">
              Pays for this plan
            </Badge>
          )}
          {status.isExpired && (
            <Badge variant="destructive" className="text-xs">
              Expired
            </Badge>
          )}
          {status.isExpiringSoon && !status.isExpired && (
            <Badge variant="outline" className="text-xs border-amber-500 text-amber-600">
              Expiring Soon
            </Badge>
          )}
        </div>
        <p className="text-sm text-muted-foreground mt-0.5">Expires {expiry}</p>
      </div>

      {/* Actions */}
      <div className="flex items-center gap-1">
        {/* Set Default */}
        {!isDefault && !status.isExpired && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onSetDefault(paymentMethod.id)}
            disabled={isActionInProgress}
            title="Set as default"
            aria-describedby={defaultNoteId}
            className="h-8 w-8 p-0"
          >
            {isSettingDefault ? (
              <span className="material-symbols-outlined animate-spin text-lg" aria-hidden="true">
                progress_activity
              </span>
            ) : (
              <span className="material-symbols-outlined text-lg text-amber-500" aria-hidden="true">
                star
              </span>
            )}
            <span className="sr-only">Set as default</span>
          </Button>
        )}

        {/* Remove */}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => onRemove(paymentMethod.id)}
          disabled={isActionInProgress}
          title="Remove card"
          className="h-8 w-8 p-0 hover:text-destructive hover:bg-destructive/10"
        >
          {isRemoving ? (
            <span className="material-symbols-outlined animate-spin text-lg" aria-hidden="true">
              progress_activity
            </span>
          ) : (
            <span className="material-symbols-outlined text-lg" aria-hidden="true">
              delete
            </span>
          )}
          <span className="sr-only">Remove card</span>
        </Button>
      </div>
    </div>
  );
}

/**
 * Loading Skeleton
 */
function LoadingSkeleton() {
  return (
    <div className="space-y-3">
      {[1, 2].map((i) => (
        <div
          key={i}
          className="flex items-center gap-4 p-4 rounded-lg border border-slate-200 dark:border-slate-700"
        >
          <Skeleton className="w-12 h-8 rounded" />
          <div className="flex-1">
            <Skeleton className="h-5 w-32 mb-1" />
            <Skeleton className="h-4 w-24" />
          </div>
          <Skeleton className="h-8 w-8 rounded" />
        </div>
      ))}
    </div>
  );
}

/**
 * Add Card Dialog — Inner form (must be inside <Elements>)
 */
interface AddCardFormProps {
  onSuccess: (paymentMethodId: string) => void;
  onClose: () => void;
  isAdding: boolean;
  setIsAdding: (v: boolean) => void;
  /** Why the card could not be saved. Shown here: a message on the page is hidden by the dialog. */
  problem?: string | null;
  submitLabel?: string;
  busyLabel?: string;
}

export function AddCardForm({
  onSuccess,
  onClose,
  isAdding,
  setIsAdding,
  problem,
  submitLabel,
  busyLabel = 'Adding...',
}: Readonly<AddCardFormProps>) {
  const stripe = useStripe();
  const elements = useElements();
  const [cardholderName, setCardholderName] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const fieldOptions = { style: useCardFieldStyle() };
  const shownError = formError ?? problem;

  const handleSubmit = async (e: React.SyntheticEvent) => {
    e.preventDefault();
    if (!stripe || !elements) return;

    setFormError(null);
    setIsAdding(true);

    try {
      const cardElement = elements.getElement(CardNumberElement);
      if (!cardElement) {
        setFormError('Card element not ready');
        setIsAdding(false);
        return;
      }

      const { error, paymentMethod } = await stripe.createPaymentMethod({
        type: 'card',
        card: cardElement,
        billing_details: { name: cardholderName || undefined },
      });

      if (error) {
        setFormError(error.message ?? 'Failed to create payment method');
        setIsAdding(false);
        return;
      }

      if (paymentMethod) {
        onSuccess(paymentMethod.id);
        setCardholderName('');
      }
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to add card');
      setIsAdding(false);
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <div className="space-y-4 py-4">
        {shownError && <ErrorMessage hasIcon>{shownError}</ErrorMessage>}

        {/* Card Number — Stripe Element */}
        <div className="space-y-1.5">
          <p className="text-sm font-medium">Card Number</p>
          <div className={CARD_FIELD_BOX_CLASS}>
            <CardNumberElement options={fieldOptions} />
          </div>
        </div>

        {/* Expiry and CVC — Stripe Elements */}
        <div className="grid grid-cols-2 gap-4">
          <div className="space-y-1.5">
            <p className="text-sm font-medium">Expiry Date</p>
            <div className={CARD_FIELD_BOX_CLASS}>
              <CardExpiryElement options={fieldOptions} />
            </div>
          </div>
          <div className="space-y-1.5">
            <p className="text-sm font-medium">CVC</p>
            <div className={CARD_FIELD_BOX_CLASS}>
              <CardCvcElement options={fieldOptions} />
            </div>
          </div>
        </div>

        {/* Cardholder Name — regular Input (not PCI scope) */}
        <div className="space-y-1.5">
          <label htmlFor="billing-cardholder-name" className="text-sm font-medium">
            Cardholder Name
          </label>
          <Input
            id="billing-cardholder-name"
            className={CARD_FORM_INPUT_CLASS}
            type="text"
            autoComplete="cc-name"
            placeholder="John Doe"
            value={cardholderName}
            onChange={(e) => setCardholderName(e.target.value)}
            disabled={isAdding}
          />
        </div>
      </div>

      <DialogFooter className="gap-2 sm:gap-0">
        <Button type="button" variant="outline" onClick={onClose} disabled={isAdding}>
          Cancel
        </Button>
        <Button type="submit" disabled={isAdding || !stripe}>
          {isAdding ? (
            <>
              <span
                className="material-symbols-outlined animate-spin text-lg mr-2"
                aria-hidden="true"
              >
                progress_activity
              </span>{' '}
              {busyLabel}
            </>
          ) : (
            <>
              <span className="material-symbols-outlined text-lg mr-2" aria-hidden="true">
                {submitLabel ? 'lock' : 'add'}
              </span>{' '}
              {submitLabel ?? 'Add Card'}
            </>
          )}
        </Button>
      </DialogFooter>
    </form>
  );
}

/**
 * Add Card Dialog
 */
interface AddCardDialogProps {
  isOpen: boolean;
  onClose: () => void;
  onAddSuccess: (paymentMethodId: string) => void;
  isAdding: boolean;
  setIsAdding: (v: boolean) => void;
  problem: string | null;
}

function AddCardDialog({
  isOpen,
  onClose,
  onAddSuccess,
  isAdding,
  setIsAdding,
  problem,
}: Readonly<AddCardDialogProps>) {
  const handleClose = () => {
    if (!isAdding) {
      onClose();
    }
  };

  return (
    <Dialog open={isOpen} onOpenChange={(open) => !open && handleClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add Payment Method</DialogTitle>
          <DialogDescription>
            Enter your card details below. Your information is encrypted and secure.
          </DialogDescription>
        </DialogHeader>
        {getStripePromise() === null ? (
          <div className="py-4 text-center text-muted-foreground text-sm">
            <p>Payment processing is not configured. Please contact support.</p>
          </div>
        ) : (
          <Elements stripe={getStripePromise()}>
            <AddCardForm
              onSuccess={onAddSuccess}
              onClose={handleClose}
              isAdding={isAdding}
              setIsAdding={setIsAdding}
              problem={problem}
            />
          </Elements>
        )}
      </DialogContent>
    </Dialog>
  );
}

/**
 * Remove Card Confirmation Dialog (shadcn AlertDialog)
 */
interface RemoveCardDialogProps {
  isOpen: boolean;
  card: BillingPaymentMethod | null;
  onClose: () => void;
  onConfirm: () => void;
  isRemoving: boolean;
  warningMessage?: string;
  canRemove?: boolean;
}

/** What the default card takes over. The default itself cannot be removed while it pays for a plan. */
function paidWithIt({ isDefault, paysForPlan, paysElsewhere }: BillingPaymentMethod): string {
  const plans = [
    paysForPlan && "for this workspace's plan",
    paysElsewhere && 'for another plan of yours',
  ].filter(Boolean);
  if (isDefault || plans.length === 0) return '';
  const all = plans.length > 1 ? 'them' : 'it';
  return ` It pays ${plans.join(' and ')}. Your default card will pay for ${all} from then on.`;
}

function RemoveCardDialog({
  isOpen,
  card,
  onClose,
  onConfirm,
  isRemoving,
  warningMessage,
  canRemove = true,
}: Readonly<RemoveCardDialogProps>) {
  if (!card?.card) return null;

  const displayString = formatCardDisplayString(card.card.brand, card.card.last4);

  return (
    <AlertDialog open={isOpen} onOpenChange={(open) => !open && !isRemoving && onClose()}>
      <AlertDialogContent className="sm:max-w-sm">
        <AlertDialogHeader className="text-center">
          {/* Icon */}
          <div className="w-12 h-12 mx-auto mb-2 rounded-full bg-destructive/10 flex items-center justify-center">
            <span
              className={cn('material-symbols-outlined text-2xl', ERROR_TEXT_CLASS)}
              aria-hidden="true"
            >
              delete
            </span>
          </div>
          <AlertDialogTitle>Remove Payment Method?</AlertDialogTitle>
          <AlertDialogDescription>
            Are you sure you want to remove <strong>{displayString}</strong>?{paidWithIt(card)}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {/* Warning */}
        {warningMessage && (
          <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 text-left">
            <div className="flex items-start gap-2">
              <span
                className="material-symbols-outlined text-amber-600 dark:text-amber-400 text-lg flex-shrink-0"
                aria-hidden="true"
              >
                warning
              </span>
              <p className="text-sm text-amber-700 dark:text-amber-300">{warningMessage}</p>
            </div>
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel disabled={isRemoving}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            onClick={onConfirm}
            disabled={isRemoving || !canRemove}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {isRemoving ? (
              <>
                <span
                  className="material-symbols-outlined animate-spin text-lg mr-2"
                  aria-hidden="true"
                >
                  progress_activity
                </span>{' '}
                Removing...
              </>
            ) : (
              'Remove'
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// ============================================
// Main Component
// ============================================

const DEFAULT_CHANGED =
  'Default card changed. Your plans are charged to it from now on, and a plan with a payment under way once that is done.';

export function PaymentMethods({ className }: Readonly<PaymentMethodsProps>) {
  const { isAuthenticated, isLoading: authLoading } = useAuth();
  const utils = trpc.useUtils();
  const defaultNoteId = useId();

  // State
  const [isAddDialogOpen, setIsAddDialogOpen] = useState(false);
  const [removeCard, setRemoveCard] = useState<BillingPaymentMethod | null>(null);
  const [settingDefaultId, setSettingDefaultId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  // tRPC queries and mutations
  const {
    data: paymentMethods,
    isLoading,
    error,
  } = trpc.billing.getPaymentMethods.useQuery(undefined, {
    enabled: isAuthenticated && !authLoading,
  });

  const updatePaymentMethodMutation = trpc.billing.updatePaymentMethod.useMutation({
    onSuccess: (_answer, { setAsDefault }) => {
      // Someone's first card becomes the default, too, but changes nothing else.
      const isChange = setAsDefault && !!paymentMethods?.length;
      showToast('success', isChange ? DEFAULT_CHANGED : 'Card added');
      return utils.billing.getPaymentMethods.invalidate();
    },
    onError: (error) => {
      showToast('error', error.message || 'Failed to update payment method');
    },
  });

  const removePaymentMethodMutation = trpc.billing.removePaymentMethod.useMutation({
    onSuccess: () => {
      showToast('success', 'Payment method removed');
      return utils.billing.getPaymentMethods.invalidate();
    },
    onError: (error) => {
      showToast('error', error.message || 'Failed to remove payment method');
    },
  });

  // Toast helper
  const showToast = useCallback((type: 'success' | 'error', message: string) => {
    setToast({ type, message });
    setTimeout(() => setToast(null), 4000);
  }, []);

  // Handlers
  const handleSetDefault = useCallback(
    async (paymentMethodId: string) => {
      setSettingDefaultId(paymentMethodId);
      try {
        await updatePaymentMethodMutation.mutateAsync({ paymentMethodId, setAsDefault: true });
      } finally {
        setSettingDefaultId(null);
      }
    },
    [updatePaymentMethodMutation]
  );

  const handleRemoveClick = useCallback(
    (paymentMethodId: string) => {
      const card = paymentMethods?.find((pm) => pm.id === paymentMethodId);
      if (card) {
        setRemoveCard(card);
      }
    },
    [paymentMethods]
  );

  const handleRemoveConfirm = useCallback(async () => {
    if (!removeCard) return;

    setRemovingId(removeCard.id);
    try {
      await removePaymentMethodMutation.mutateAsync({ paymentMethodId: removeCard.id });
      setRemoveCard(null);
    } finally {
      setRemovingId(null);
    }
  }, [removeCard, removePaymentMethodMutation]);

  const [isAddingCard, setIsAddingCard] = useState(false);
  const [addProblem, setAddProblem] = useState<string | null>(null);

  const handleAddCardSuccess = useCallback(
    async (paymentMethodId: string) => {
      setAddProblem(null);
      try {
        await updatePaymentMethodMutation.mutateAsync({
          paymentMethodId,
          setAsDefault: !paymentMethods || paymentMethods.length === 0,
        });
        setIsAddDialogOpen(false);
      } catch (problem) {
        setAddProblem(problem instanceof Error ? problem.message : 'Failed to add card');
      } finally {
        setIsAddingCard(false);
      }
    },
    [updatePaymentMethodMutation, paymentMethods]
  );

  // Get sorted payment methods
  const sortedPaymentMethods = paymentMethods ? sortPaymentMethods(paymentMethods) : [];

  // Get remove check result (subscription-aware)
  const removeCheck =
    removeCard && paymentMethods
      ? canRemoveCard(removeCard.id, paymentMethods)
      : { canRemove: true };

  return (
    <div className={cn('space-y-6', className)}>
      {/* Toast Notification */}
      {toast && (
        <div
          role="alert"
          className={cn(
            'fixed top-4 right-4 z-50 px-4 py-3 rounded-lg shadow-lg flex items-center gap-2',
            'animate-in slide-in-from-top-2 fade-in',
            toast.type === 'success'
              ? 'bg-green-50 dark:bg-green-900/30 border border-green-200 dark:border-green-800 text-green-800 dark:text-green-200'
              : 'bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
          )}
        >
          <span className="material-symbols-outlined text-lg" aria-hidden="true">
            {toast.type === 'success' ? 'check_circle' : 'error'}
          </span>
          <span className="text-sm font-medium">{toast.message}</span>
        </div>
      )}

      {/* Main Card */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle>Payment Methods</CardTitle>
              <CardDescription className="mt-1">Manage your saved payment methods</CardDescription>
            </div>
            {!isLoading && paymentMethods && paymentMethods.length > 0 && (
              <Button onClick={() => setIsAddDialogOpen(true)}>
                <span className="material-symbols-outlined text-lg mr-2" aria-hidden="true">
                  add
                </span>{' '}
                Add Card
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent>
          {/* Loading State */}
          {isLoading && <LoadingSkeleton />}

          {/* Error State */}
          {error && (
            <div className="text-center py-8">
              <span
                className={cn('material-symbols-outlined text-4xl mb-2 block', ERROR_TEXT_CLASS)}
                aria-hidden="true"
              >
                error
              </span>
              <p className={cn('mb-4', ERROR_TEXT_CLASS)}>Failed to load payment methods</p>
              <Button
                variant="outline"
                onClick={() => utils.billing.getPaymentMethods.invalidate()}
              >
                Try Again
              </Button>
            </div>
          )}

          {/* Empty State */}
          {!isLoading && !error && sortedPaymentMethods.length === 0 && (
            <div className="flex flex-col items-center">
              <EmptyState entity="payment-methods" showCta={false} />
              <Button onClick={() => setIsAddDialogOpen(true)}>
                <span className="material-symbols-outlined text-lg mr-2" aria-hidden="true">
                  add
                </span>{' '}
                Add Payment Method
              </Button>
            </div>
          )}

          {/* Payment Methods List */}
          {!isLoading && !error && sortedPaymentMethods.length > 0 && (
            <div className="space-y-3">
              {sortedPaymentMethods.map((pm) => (
                <PaymentMethodCard
                  key={pm.id}
                  paymentMethod={pm}
                  onSetDefault={handleSetDefault}
                  onRemove={handleRemoveClick}
                  isSettingDefault={settingDefaultId === pm.id}
                  isRemoving={removingId === pm.id}
                  defaultNoteId={sortedPaymentMethods.length > 1 ? defaultNoteId : undefined}
                />
              ))}
              {sortedPaymentMethods.length > 1 && (
                <p id={defaultNoteId} className="text-sm text-muted-foreground">
                  Make a card the default and all your plans are charged to it from then on, in
                  every workspace you pay for.
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Security Note */}
      <div className="flex items-center justify-center gap-2 text-xs text-muted-foreground">
        <span className="material-symbols-outlined text-sm" aria-hidden="true">
          lock
        </span>
        <span>Your payment information is encrypted and secure</span>
      </div>

      {/* Add Card Dialog */}
      <AddCardDialog
        isOpen={isAddDialogOpen}
        onClose={() => {
          setIsAddDialogOpen(false);
          setAddProblem(null);
        }}
        onAddSuccess={handleAddCardSuccess}
        isAdding={isAddingCard}
        setIsAdding={setIsAddingCard}
        problem={addProblem}
      />

      {/* Remove Card Dialog */}
      <RemoveCardDialog
        isOpen={!!removeCard}
        card={removeCard}
        onClose={() => setRemoveCard(null)}
        onConfirm={handleRemoveConfirm}
        isRemoving={!!removingId}
        warningMessage={removeCheck.reason}
        canRemove={removeCheck.canRemove}
      />
    </div>
  );
}
