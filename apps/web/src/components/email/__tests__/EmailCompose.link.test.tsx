/**
 * PG-084: Compose opened on a lead's or a contact's page names that person to the send, so the
 * sent mail is linked to them; the ordinary Compose sends nothing extra.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { armComposeMocks, createMockEmailTrpc } from './email-test-utils';

const { trpc: mockTrpc, mocks } = createMockEmailTrpc();
vi.mock('@/lib/trpc', () => ({ trpc: mockTrpc }));
vi.mock('@/hooks/useDebounce', () => ({ useDebounce: (value: string) => value }));

const { EmailCompose } = await import('../EmailCompose');

let send: ReturnType<typeof vi.fn>;

beforeEach(() => {
  armComposeMocks(mocks);
  send = vi.fn().mockResolvedValue({ id: 'rec-1', status: 'SENT', skipped: [] });
  mocks.sendEmail.mockReturnValue({ mutateAsync: send, isPending: false });
});

async function sendWith(link?: { leadId?: string; contactId?: string }) {
  render(
    <EmailCompose
      mode="new"
      initialTo={[{ name: 'Ada', email: 'ada@example.invalid' }]}
      link={link}
      onDiscard={vi.fn()}
      onSent={vi.fn()}
    />
  );
  const body = screen.getByLabelText('Message body');
  body.innerHTML = '<p>Hello</p>';
  fireEvent.input(body);
  fireEvent.click(screen.getByRole('button', { name: 'Send' }));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  return send.mock.calls[0]![0];
}

describe('EmailCompose link (PG-084)', () => {
  it('sends the lead it was opened from', async () => {
    expect(await sendWith({ leadId: 'lead-1' })).toMatchObject({
      to: ['ada@example.invalid'],
      leadId: 'lead-1',
    });
  });

  it('sends the contact it was opened from', async () => {
    expect(await sendWith({ contactId: 'contact-1' })).toMatchObject({ contactId: 'contact-1' });
  });

  it('names nobody when opened from /email', async () => {
    const input = await sendWith();
    expect(input).not.toHaveProperty('leadId');
    expect(input).not.toHaveProperty('contactId');
  });
});
