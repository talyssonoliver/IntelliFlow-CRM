/**
 * PG-207 (AC-EM-018, CA-8): a refused send shows a coded, linked alert that
 * takes focus and keeps the draft; skipped recipients are reported after a
 * partial send. Same for InlineCompose.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { armComposeMocks, createMockEmail, createMockEmailTrpc } from './email-test-utils';

const { trpc: mockTrpc, mocks } = createMockEmailTrpc();
vi.mock('@/lib/trpc', () => ({ trpc: mockTrpc }));
vi.mock('@/hooks/useDebounce', () => ({ useDebounce: (value: string) => value }));
const { mockToast } = vi.hoisted(() => ({ mockToast: vi.fn() }));
vi.mock('@intelliflow/ui', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  toast: mockToast,
}));

const { EmailCompose } = await import('../EmailCompose');
const { InlineCompose } = await import('../InlineCompose');

const refusal = (emailSendError: Record<string, unknown>) =>
  Object.assign(new Error('refused'), { data: { code: 'PRECONDITION_FAILED', emailSendError } });

let send: ReturnType<typeof vi.fn>;

function typeBody(label: string, html: string) {
  const body = screen.getByLabelText(label);
  body.innerHTML = html;
  fireEvent.input(body);
}

beforeEach(() => {
  armComposeMocks(mocks);
  send = vi.fn().mockResolvedValue({ id: 'rec-1', status: 'SENT', skipped: [] });
  mocks.sendEmail.mockReturnValue({ mutateAsync: send, isPending: false });
});

function renderCompose() {
  const onSent = vi.fn();
  const utils = render(
    <EmailCompose
      mode="new"
      initialTo={[{ name: 'A', email: 'a@example.invalid' }]}
      onDiscard={vi.fn()}
      onSent={onSent}
    />
  );
  typeBody('Message body', '<p>Hello there</p>');
  return { onSent, ...utils };
}

describe('EmailCompose coded send errors', () => {
  it('asks to connect a mailbox, links to Email Settings, takes focus and keeps the draft', async () => {
    send.mockRejectedValue(refusal({ code: 'NO_MAILBOX', mailboxErrorCode: null, skipped: [] }));
    const { onSent } = renderCompose();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Connect your mailbox to send');
    expect(screen.getByRole('link', { name: 'Open Email Settings' })).toHaveAttribute(
      'href',
      '/email/email-settings'
    );
    await waitFor(() => expect(document.activeElement).toBe(alert));
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message body').innerHTML).toContain('Hello there');
  });

  it('gives the mailbox reason for a failed send', async () => {
    send.mockRejectedValue(
      Object.assign(new Error('x'), {
        data: {
          code: 'BAD_GATEWAY',
          emailSendError: { code: 'SEND_FAILED', mailboxErrorCode: 'TIMEOUT', skipped: [] },
        },
      })
    );
    renderCompose();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/did not respond in time/);
  });

  it('says when the original draft is gone, keeps the text and lets the person send again (owner 25/12)', async () => {
    send.mockRejectedValueOnce(
      refusal({ code: 'SOURCE_NOT_FOUND', mailboxErrorCode: null, skipped: [] })
    );
    const { onSent } = renderCompose();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Not sent: the original draft or email is gone');
    expect(alert).toHaveTextContent('copy your text into a new email');
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message body').innerHTML).toContain('Hello there');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
  });

  it('clears the alert when the next send succeeds', async () => {
    send.mockRejectedValueOnce(
      refusal({ code: 'NO_MAILBOX', mailboxErrorCode: null, skipped: [] })
    );
    const { onSent } = renderCompose();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('reports skipped (suppressed) recipients after a partial send', async () => {
    send.mockResolvedValue({ id: 'rec-1', status: 'SENT', skipped: ['gone@example.invalid'] });
    const { onSent } = renderCompose();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    const notice =
      'Sent. 1 recipient was skipped because they are on the suppression list: gone@example.invalid.';
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Email sent', description: notice })
    );
    expect(screen.getByText(notice, { selector: 'p' })).toBeInTheDocument();
  });

  it.each([
    ['Send as a service email', 'SERVICE'],
    ['Send as marketing', 'MARKETING'],
  ])(
    'asks what an email to an objector is for, then resends it: %s (IFC-315)',
    async (button, purpose) => {
      send.mockRejectedValueOnce(
        refusal({
          code: 'PURPOSE_REQUIRED',
          mailboxErrorCode: null,
          skipped: ['a@example.invalid'],
        })
      );
      const { onSent } = renderCompose();
      fireEvent.click(screen.getByRole('button', { name: 'Send' }));
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'Is this email about their matter?'
      );
      expect(onSent).not.toHaveBeenCalled();
      expect(send.mock.calls[0][0]).not.toHaveProperty('purpose');
      fireEvent.click(screen.getByRole('button', { name: button }));
      await waitFor(() => expect(onSent).toHaveBeenCalled());
      expect(send.mock.calls[1][0]).toMatchObject({ purpose });
    }
  );

  it('sends with no purpose unless "Marketing email" is ticked (IFC-315)', async () => {
    const { onSent } = renderCompose();
    const box = screen.getByRole('checkbox', { name: 'Marketing email' });
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription('Not sent to people who objected to marketing.');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(send.mock.calls[0][0]).not.toHaveProperty('purpose');
  });

  it('marks a ticked email MARKETING and reports who was left out (IFC-315)', async () => {
    send.mockResolvedValue({
      id: 'rec-1',
      status: 'SENT',
      skipped: [],
      objected: ['a@example.invalid'],
    });
    const { onSent } = renderCompose();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Marketing email' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(send.mock.calls[0][0]).toMatchObject({ purpose: 'MARKETING' });
    const notice =
      'Sent. 1 recipient was left out because they objected to marketing email: a@example.invalid.';
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Email sent', description: notice })
    );
  });

  it('explains a marketing email nobody could receive and keeps the draft (IFC-315)', async () => {
    send.mockRejectedValue(
      refusal({ code: 'ALL_OBJECTED', mailboxErrorCode: null, skipped: ['a@example.invalid'] })
    );
    const { onSent } = renderCompose();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Marketing email' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/objected to marketing/);
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Message body').innerHTML).toContain('Hello there');
  });

  it('has no axe violations with the alert shown', async () => {
    send.mockRejectedValue(
      refusal({ code: 'MAILBOX_ERROR', mailboxErrorCode: 'AUTH_FAILED', skipped: [] })
    );
    const { container } = renderCompose();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    // Scoped to the alert: RecipientPicker's own aria-controls issue predates PG-207 (tracked separately).
    const alert = await screen.findByRole('alert');
    expect(container.contains(alert)).toBe(true);
    const results = await axe.run(alert);
    expect(results.violations).toEqual([]);
  });
});

describe('InlineCompose coded send errors', () => {
  const original = createMockEmail({ id: 'e1', from: { address: 'b@example.invalid', name: 'B' } });

  function renderInline() {
    const onSent = vi.fn();
    render(
      <InlineCompose mode="reply" originalMessage={original} onSent={onSent} onDiscard={vi.fn()} />
    );
    typeBody('Reply body', '<p>Thanks</p>');
    return { onSent };
  }

  it('shows the coded alert with the settings link and keeps the reply', async () => {
    send.mockRejectedValue(refusal({ code: 'NO_MAILBOX', mailboxErrorCode: null, skipped: [] }));
    const { onSent } = renderInline();
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    const alert = await screen.findByText('Connect your mailbox to send');
    expect(alert.closest('[role="alert"]')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Open Email Settings' })).toBeInTheDocument();
    expect(onSent).not.toHaveBeenCalled();
  });

  it('resends a reply to an objector as a service email once the sender says so (IFC-315)', async () => {
    send.mockRejectedValueOnce(
      refusal({ code: 'PURPOSE_REQUIRED', mailboxErrorCode: null, skipped: ['b@example.invalid'] })
    );
    const { onSent } = renderInline();
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    await screen.findByText('Is this email about their matter?');
    expect(send.mock.calls[0][0]).not.toHaveProperty('purpose');
    fireEvent.click(screen.getByRole('button', { name: 'Send as a service email' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(send.mock.calls[1][0]).toMatchObject({ purpose: 'SERVICE' });
  });

  describe('forwarding text with a gap (owner 25/12)', () => {
    const forward = (extra: Record<string, unknown>) => {
      render(
        <InlineCompose
          mode="forward"
          originalMessage={{
            ...createMockEmail({ id: 'e9', htmlBody: '<p>Our number is [COMPANY NUMBER].</p>' }),
            ...extra,
          }}
          onSent={vi.fn()}
          onDiscard={vi.fn()}
        />
      );
      fireEvent.input(screen.getByLabelText('Reply body'));
      fireEvent.change(screen.getByLabelText('Forward to'), {
        target: { value: 'c@example.invalid' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Send forward' }));
    };

    it('stops an unsent reply Aurora drafted, also one in the bin', async () => {
      forward({ isDraft: false, status: 'PENDING', isAuroraReply: true });
      expect(await screen.findByText('Not sent: the reply has gaps to fill')).toBeInTheDocument();
      expect(send).not.toHaveBeenCalled();
    });

    it('asks when an older server does not say whose unsent email it is', async () => {
      forward({ isDraft: false, status: 'PENDING', isAuroraReply: undefined });
      fireEvent.click(await screen.findByRole('button', { name: 'Send anyway' }));
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
      expect(send.mock.calls[0][0]).toMatchObject({ forwardOfId: 'e9' });
    });

    it('passes on a received email with brackets of its own, unasked', async () => {
      forward({ isDraft: false, status: 'DELIVERED', isAuroraReply: false });
      await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    });
  });

  it('keeps a typed forward note when the form re-renders', () => {
    render(
      <InlineCompose
        mode="forward"
        originalMessage={createMockEmail({ id: 'e2', htmlBody: '<p>Original</p>' })}
        onSent={vi.fn()}
        onDiscard={vi.fn()}
      />
    );
    const body = screen.getByLabelText('Reply body');
    body.innerHTML = '<p>FYI</p><p>Original</p>';
    fireEvent.input(body);
    fireEvent.change(screen.getByLabelText('Forward to'), {
      target: { value: 'c@example.invalid' },
    });
    expect(body.innerHTML).toContain('FYI');
  });

  it('reports skipped recipients in the success toast', async () => {
    send.mockResolvedValue({ id: 'rec-1', status: 'SENT', skipped: ['gone@example.invalid'] });
    const { onSent } = renderInline();
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Reply sent',
        description:
          'Sent. 1 recipient was skipped because they are on the suppression list: gone@example.invalid.',
      })
    );
  });
});
