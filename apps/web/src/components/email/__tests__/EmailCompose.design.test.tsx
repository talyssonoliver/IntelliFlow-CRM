/**
 * MVP-012 (owner 25/12): a reply Aurora drafted goes out in the design unless its sender picks an
 * ordinary email; Compose tells the server which, and only when it was picked.
 *
 * @vitest-environment jsdom
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { armComposeMocks, createMockEmailTrpc } from './email-test-utils';

const { trpc: mockTrpc, mocks } = createMockEmailTrpc();
const build = vi.fn();
vi.mock('@/lib/trpc', () => ({
  trpc: {
    ...mockTrpc,
    replyDraft: {
      previewComposed: { useMutation: () => ({ mutateAsync: build, isPending: false }) },
    },
  },
}));
vi.mock('@/hooks/useDebounce', () => ({ useDebounce: (value: string) => value }));

const { EmailCompose } = await import('../EmailCompose');

let send: ReturnType<typeof vi.fn>;

beforeEach(() => {
  armComposeMocks(mocks);
  build.mockReset().mockResolvedValue({ html: '<p>Designed</p>', signed: true });
  send = vi.fn().mockResolvedValue({ id: 'rec-1', status: 'SENT', skipped: [] });
  mocks.sendEmail.mockReturnValue({ mutateAsync: send, isPending: false });
});

const open = (isAuroraReply: boolean) =>
  render(
    <EmailCompose
      mode="new"
      initialDraft={{
        id: 'em-1',
        to: ['ada@example.invalid'],
        cc: [],
        bcc: [],
        subject: 'Re: Quote',
        htmlBody: '<p>Hello</p>',
      }}
      isAuroraReply={isAuroraReply}
      onDiscard={vi.fn()}
      onSent={vi.fn()}
    />
  );
const sent = async () => {
  const button = screen.getByRole('button', { name: 'Send' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  return send.mock.calls[0]![0];
};

describe('EmailCompose: the look of a reply Aurora drafted', () => {
  it('names the draft and says nothing about the look by default', async () => {
    open(true);
    await screen.findByRole('button', { name: 'Preview email' });
    const input = await sent();
    expect(input).toMatchObject({ draftId: 'em-1' });
    expect(input).not.toHaveProperty('asOrdinaryEmail');
  });

  it('asks for an ordinary email when the person picked it', async () => {
    open(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Send as ordinary email' }));
    expect(await sent()).toMatchObject({ draftId: 'em-1', asOrdinaryEmail: true });
  });

  it('sends nothing while the look is unknown, and sends once the person has chosen', async () => {
    build.mockRejectedValue(new Error('down'));
    open(true);
    await screen.findByRole('alert');
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button).toBeDisabled();
    fireEvent.submit(button.closest('form')!);
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use the design' }));
    expect(await sent()).not.toHaveProperty('asOrdinaryEmail');
  });

  it('keeps the look as chosen while the mail is on its way', async () => {
    send.mockReturnValue(new Promise(() => undefined));
    open(true);
    await screen.findByRole('button', { name: 'Preview email' });
    await sent();
    expect(screen.getByRole('button', { name: 'Send as ordinary email' })).toBeDisabled();
  });

  it('offers no choice for the person’s own drafts', async () => {
    open(false);
    await sent();
    expect(build).not.toHaveBeenCalled();
  });
});
