// @vitest-environment jsdom
/**
 * PG-084: the Compose sheet opened from a lead's or contact's page. Named and described for
 * assistive technology, the recipient pre-filled, the person it is about passed on to Compose,
 * and focus back on the button that opened it.
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';

vi.mock('@/components/email/EmailCompose', () => ({
  EmailCompose: ({
    initialTo,
    link,
    onDiscard,
    onSent,
  }: {
    initialTo?: Array<{ name: string; email: string }>;
    link?: { leadId?: string; contactId?: string };
    onDiscard: () => void;
    onSent?: () => void;
  }) => (
    <div data-testid="email-compose">
      <span data-testid="to">{initialTo?.[0]?.email}</span>
      <span data-testid="link">{JSON.stringify(link)}</span>
      <button type="button" onClick={onDiscard}>
        Discard
      </button>
      <button type="button" onClick={onSent}>
        Sent
      </button>
    </div>
  ),
}));

import { EntityComposeSheet } from '../EntityComposeSheet';

function Harness({ onSent = vi.fn() }: Readonly<{ onSent?: () => void }>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Compose
      </button>
      <EntityComposeSheet
        open={open}
        onOpenChange={setOpen}
        name="Ada Lovelace"
        email="ada@example.invalid"
        link={{ leadId: 'lead-1' }}
        onSent={onSent}
      />
    </>
  );
}

describe('EntityComposeSheet (PG-084)', () => {
  it('is a dialog named for the person, with a description, the address and the link given to Compose', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Compose' }));
    const dialog = screen.getByRole('dialog', { name: 'Email Ada Lovelace' });
    expect(dialog).toHaveAccessibleDescription(/ada@example\.invalid/);
    expect(within(dialog).getByTestId('to')).toHaveTextContent('ada@example.invalid');
    expect(within(dialog).getByTestId('link')).toHaveTextContent('{"leadId":"lead-1"}');
  });

  it('closes on Discard, on Escape and after a send, and tells the page about the send', () => {
    const onSent = vi.fn();
    render(<Harness onSent={onSent} />);
    const open = () => fireEvent.click(screen.getByRole('button', { name: 'Compose' }));

    open();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    open();
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    open();
    fireEvent.click(screen.getByRole('button', { name: 'Sent' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('puts keyboard focus inside the sheet when it opens', () => {
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Compose' }));
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
  });
  it.each([
    ['Discard', (): void => void fireEvent.click(screen.getByRole('button', { name: 'Discard' }))],
    ['Escape', (): void => void fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })],
    ['a send', (): void => void fireEvent.click(screen.getByRole('button', { name: 'Sent' }))],
  ])('hands focus back to the button that opened it when it closes on %s', async (_how, close) => {
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Compose' });
    opener.focus();
    fireEvent.click(opener);
    expect(screen.getByRole('dialog').contains(document.activeElement)).toBe(true);
    close();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());
  });
});
