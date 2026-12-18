/**
 * AddDealProductDialog (PG-074)
 *
 * The "Add product" action on the deal page: a line item (name, quantity, unit price) saved to the
 * deal through `opportunity.addProduct`. The line total is shown as quantity x unit price; the
 * server works out the stored total itself.
 *
 * Radix only restores focus to a Dialog.Trigger, and this dialog is opened by the page's own
 * button, so the opener is remembered and focused when the dialog has closed.
 */

'use client';

import * as React from 'react';
import { useLayoutEffect, useRef, useState } from 'react';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  toast,
} from '@intelliflow/ui';
import { api } from '@/lib/api';
import { useTenantCurrency } from '@/lib/format/useTenantCurrency';
import { formatMoney } from '@/lib/format/money';

interface AddDealProductDialogProps {
  readonly dealId: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /**
   * The button that opened the dialog, taken from its click event. Safari does not focus a button
   * on click, so the focused element at open time is not reliably that button; without this prop
   * the focused element is used.
   */
  readonly opener?: React.RefObject<HTMLElement | null>;
}

const INPUT_CLASS =
  'w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2';
const LABEL_CLASS = 'mb-1.5 block text-sm font-medium text-foreground';

export function AddDealProductDialog({
  dealId,
  open,
  onOpenChange,
  opener: openerRef,
}: Readonly<AddDealProductDialogProps>) {
  const currency = useTenantCurrency();
  const utils = api.useUtils();
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [unitPrice, setUnitPrice] = useState('');
  // Taken in a layout effect: it runs before the dialog's own focus scope moves focus inside.
  const opener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (open) opener.current = document.activeElement as HTMLElement | null;
  }, [open]);

  const reset = () => {
    setName('');
    setDescription('');
    setQuantity('1');
    setUnitPrice('');
  };

  const addProduct = api.opportunity.addProduct.useMutation({
    onSuccess: async () => {
      reset();
      onOpenChange(false);
      toast({ title: 'Product added' });
      await utils.opportunity.getProducts.invalidate({ opportunityId: dealId });
    },
    onError: (err) => {
      toast({
        title: 'Could not add the product',
        description: err.message,
        variant: 'destructive',
      });
    },
  });

  const qty = Number(quantity);
  const price = Number(unitPrice);
  const quantityValid = Number.isInteger(qty) && qty >= 1;
  const priceValid =
    unitPrice.trim() !== '' &&
    Number.isFinite(price) &&
    price >= 0 &&
    Number(price.toFixed(2)) === price; // whole pence, as the server requires
  const canSubmit = name.trim().length > 0 && quantityValid && priceValid && !addProduct.isPending;
  const lineTotal = quantityValid && priceValid ? Math.round(qty * price * 100) / 100 : null;

  const submit = () => {
    if (!canSubmit) return;
    const trimmedDescription = description.trim();
    addProduct.mutate({
      opportunityId: dealId,
      name: name.trim(),
      ...(trimmedDescription ? { description: trimmedDescription } : {}),
      quantity: qty,
      unitPrice: price,
    });
  };

  // A save in flight still resolves into this dialog: closing now would let its late success
  // reset a draft the user has started since, so the dialog stays until the save is done.
  const saving = addProduct.isPending;
  const close = () => {
    if (saving) return;
    reset();
    onOpenChange(false);
  };
  const keepOpenWhileSaving = (event: { preventDefault: () => void }) => {
    if (saving) event.preventDefault();
  };

  return (
    <Dialog open={open} onOpenChange={(isOpen) => !isOpen && close()}>
      <DialogContent
        onEscapeKeyDown={keepOpenWhileSaving}
        onInteractOutside={keepOpenWhileSaving}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const target = openerRef?.current ?? opener.current;
          if (target?.isConnected && target !== document.body) target.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Add product</DialogTitle>
          <DialogDescription>
            A line item on this deal. It is listed under Products with its total.
          </DialogDescription>
        </DialogHeader>

        <form
          className="space-y-4 py-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div>
            <label htmlFor="deal-product-name" className={LABEL_CLASS}>
              Product name
            </label>
            <input
              id="deal-product-name"
              disabled={saving}
              className={INPUT_CLASS}
              value={name}
              maxLength={200}
              onChange={(e) => setName(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor="deal-product-description" className={LABEL_CLASS}>
              Description
            </label>
            <input
              id="deal-product-description"
              disabled={saving}
              className={INPUT_CLASS}
              value={description}
              maxLength={500}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label htmlFor="deal-product-quantity" className={LABEL_CLASS}>
                Quantity
              </label>
              <input
                id="deal-product-quantity"
                disabled={saving}
                type="number"
                inputMode="numeric"
                min={1}
                step={1}
                className={INPUT_CLASS}
                value={quantity}
                onChange={(e) => setQuantity(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="deal-product-price" className={LABEL_CLASS}>
                Unit price
              </label>
              <input
                id="deal-product-price"
                disabled={saving}
                type="number"
                inputMode="decimal"
                min={0}
                step="0.01"
                className={INPUT_CLASS}
                value={unitPrice}
                onChange={(e) => setUnitPrice(e.target.value)}
              />
            </div>
          </div>
          <p className="flex items-center justify-between text-sm text-muted-foreground">
            <span>Line total</span>
            <span data-testid="line-total" className="font-semibold text-foreground">
              {lineTotal === null ? '-' : formatMoney(lineTotal, currency, { fractionDigits: 2 })}
            </span>
          </p>
          {/* Enter in a field submits through this hidden button, like the visible one below. */}
          <button type="submit" hidden tabIndex={-1} aria-hidden="true" />
        </form>

        <DialogFooter>
          <button
            type="button"
            onClick={close}
            disabled={saving}
            className="min-h-11 rounded-md border border-input bg-background px-4 py-2 text-sm font-medium hover:bg-accent hover:text-accent-foreground disabled:cursor-not-allowed disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit}
            className="min-h-11 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {addProduct.isPending ? 'Adding...' : 'Add product'}
          </button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
