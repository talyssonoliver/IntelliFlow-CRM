/**
 * @vitest-environment jsdom
 * AddDealProductDialog (PG-074): the "Add product" action on the deal page saves a real line item.
 */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const mockMutate = vi.fn();
const mockInvalidateProducts = vi.fn();
const mockToast = vi.fn();
let capturedConfig: {
  onSuccess?: () => unknown;
  onError?: (err: { message: string }) => void;
} = {};
let pending = false;
let capturedCloseAutoFocus: ((event: { preventDefault: () => void }) => void) | undefined;

vi.mock('@/lib/api', () => ({
  api: {
    opportunity: {
      addProduct: {
        useMutation: (config: typeof capturedConfig) => {
          capturedConfig = config;
          return { mutate: mockMutate, isPending: pending };
        },
      },
    },
    useUtils: () => ({ opportunity: { getProducts: { invalidate: mockInvalidateProducts } } }),
  },
}));

vi.mock('@intelliflow/ui', () => ({
  toast: (args: unknown) => mockToast(args),
  Dialog: ({ open, children }: Record<string, unknown>) =>
    (open as boolean) ? <div data-testid="dialog">{children as React.ReactNode}</div> : null,
  DialogContent: ({ children, onCloseAutoFocus }: Record<string, unknown>) => {
    capturedCloseAutoFocus = onCloseAutoFocus as typeof capturedCloseAutoFocus;
    return <div>{children as React.ReactNode}</div>;
  },
  DialogHeader: ({ children }: Record<string, unknown>) => <div>{children as React.ReactNode}</div>,
  DialogTitle: ({ children }: Record<string, unknown>) => <h2>{children as React.ReactNode}</h2>,
  DialogDescription: ({ children }: Record<string, unknown>) => (
    <p>{children as React.ReactNode}</p>
  ),
  DialogFooter: ({ children }: Record<string, unknown>) => <div>{children as React.ReactNode}</div>,
}));

vi.mock('@/lib/format/useTenantCurrency', () => ({ useTenantCurrency: () => 'GBP' }));

import { AddDealProductDialog } from '../AddDealProductDialog';

function renderDialog(onOpenChange = vi.fn()) {
  render(<AddDealProductDialog dealId="deal-1" open onOpenChange={onOpenChange} />);
  return onOpenChange;
}

describe('AddDealProductDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pending = false;
    capturedConfig = {};
  });

  it('renders nothing while closed', () => {
    render(<AddDealProductDialog dealId="deal-1" open={false} onOpenChange={vi.fn()} />);
    expect(screen.queryByTestId('dialog')).toBeNull();
  });

  it('keeps Add disabled until the product has a name and a price', () => {
    renderDialog();
    const add = screen.getByRole('button', { name: 'Add product' });
    expect(add).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Product name'), { target: { value: 'Licence' } });
    expect(add).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '500' } });
    expect(add).toBeEnabled();
  });

  it('shows the line total as quantity times unit price', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '19.99' } });
    expect(screen.getByTestId('line-total')).toHaveTextContent('59.97');
  });

  it('sends the typed values to opportunity.addProduct', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Product name'), { target: { value: ' Onboarding ' } });
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Workshop' } });
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '250' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    expect(mockMutate).toHaveBeenCalledWith({
      opportunityId: 'deal-1',
      name: 'Onboarding',
      description: 'Workshop',
      quantity: 2,
      unitPrice: 250,
    });
  });

  it('omits an empty description', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Product name'), { target: { value: 'Licence' } });
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add product' }));
    expect(mockMutate.mock.calls[0][0]).not.toHaveProperty('description');
    expect(mockMutate.mock.calls[0][0].quantity).toBe(1);
  });

  it('refuses a quantity below one or a negative price', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Product name'), { target: { value: 'Licence' } });
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '-4' } });
    expect(screen.getByRole('button', { name: 'Add product' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Add product' })).toBeDisabled();
  });

  it('refuses a price with more than two decimal places, as the server does', () => {
    renderDialog();
    fireEvent.change(screen.getByLabelText('Product name'), { target: { value: 'Licence' } });
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '19.999' } });
    expect(screen.getByRole('button', { name: 'Add product' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Unit price'), { target: { value: '19.99' } });
    expect(screen.getByRole('button', { name: 'Add product' })).toBeEnabled();
  });

  it('on success closes, refreshes the products list and confirms', async () => {
    const onOpenChange = renderDialog();
    await capturedConfig.onSuccess?.();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mockInvalidateProducts).toHaveBeenCalledWith({ opportunityId: 'deal-1' });
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Product added' }));
  });

  it('on failure shows the server message and stays open', () => {
    const onOpenChange = renderDialog();
    capturedConfig.onError?.({ message: 'Opportunity not found' });
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'destructive', description: 'Opportunity not found' })
    );
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('Cancel closes without saving', () => {
    const onOpenChange = renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('disables Add while the save is running', () => {
    pending = true;
    renderDialog();
    expect(screen.getByRole('button', { name: /Adding/ })).toBeDisabled();
  });

  it('hands focus back to the button that opened it when it closes', () => {
    // Radix only restores focus to a Dialog.Trigger; this dialog is opened by the page's own button.
    const Harness = () => {
      const [open, setOpen] = React.useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Add product
          </button>
          <AddDealProductDialog dealId="deal-1" open={open} onOpenChange={setOpen} />
        </>
      );
    };
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Add product' });
    opener.focus();
    fireEvent.click(opener);
    (document.activeElement as HTMLElement).blur(); // focus moves into the dialog and leaves the opener
    expect(opener).not.toHaveFocus();

    const preventDefault = vi.fn();
    capturedCloseAutoFocus?.({ preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    expect(opener).toHaveFocus();
  });

  it('hands focus back to the opening button even when the click never focused it (Safari)', () => {
    // Safari does not focus a button on click, so document.activeElement is the body at open time.
    const Harness = () => {
      const [open, setOpen] = React.useState(false);
      const opener = React.useRef<HTMLElement | null>(null);
      return (
        <>
          <button
            type="button"
            onClick={(event) => {
              opener.current = event.currentTarget;
              setOpen(true);
            }}
          >
            Add product
          </button>
          <AddDealProductDialog
            dealId="deal-1"
            open={open}
            onOpenChange={setOpen}
            opener={opener}
          />
        </>
      );
    };
    render(<Harness />);
    const button = screen.getByRole('button', { name: 'Add product' });
    (document.activeElement as HTMLElement).blur();
    fireEvent.click(button);
    expect(button).not.toHaveFocus();

    capturedCloseAutoFocus?.({ preventDefault: vi.fn() });

    expect(button).toHaveFocus();
  });
});
