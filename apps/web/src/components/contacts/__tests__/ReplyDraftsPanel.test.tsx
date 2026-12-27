/**
 * @vitest-environment jsdom
 *
 * MVP-012: a reply Aurora drafted waits on the contact for Send, Edit or Dismiss. Only the Send
 * click sends it; Edit opens it in Compose; Dismiss sets it aside.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import axe from 'axe-core';

type Draft = { id: string; draftSubject: string; draftBody: string; status: string };

const api = vi.hoisted(() => ({
  drafts: [] as Draft[],
  leadDrafts: [] as Draft[],
  isLoading: false,
  preview: vi.fn(),
  leadQueries: [] as unknown[],
  send: { mutateAsync: vi.fn(), isPending: false },
  openInCompose: { mutateAsync: vi.fn(), isPending: false },
  dismiss: { mutateAsync: vi.fn(), isPending: false },
  invalidate: vi.fn(async () => undefined),
  invalidateLead: vi.fn(async () => undefined),
  invalidateLeadPage: vi.fn(async () => undefined),
  push: vi.fn(),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: api.push }) }));
vi.mock('@intelliflow/api-client', () => ({
  trpc: {
    useUtils: () => ({
      contact: { listReplyDrafts: { invalidate: api.invalidate } },
      replyDraft: { listForLead: { invalidate: api.invalidateLead } },
      lead: { getById: { invalidate: api.invalidateLeadPage } },
    }),
    contact: {
      listReplyDrafts: {
        useQuery: (_input: unknown, options?: { enabled?: boolean }) => ({
          data: options?.enabled ? { drafts: api.drafts } : undefined,
          isLoading: api.isLoading,
        }),
      },
    },
    replyDraft: {
      listForLead: {
        useQuery: (input: unknown, options?: { enabled?: boolean }) => {
          if (options?.enabled) api.leadQueries.push(input);
          return {
            data: options?.enabled ? { drafts: api.leadDrafts } : undefined,
            isLoading: false,
          };
        },
      },
      preview: { useQuery: api.preview },
      send: { useMutation: () => api.send },
      openInCompose: { useMutation: () => api.openInCompose },
      dismiss: { useMutation: () => api.dismiss },
    },
  },
}));

import { ReplyDraftsPanel, WAITING_TITLE } from '../ReplyDraftsPanel';

const waiting: Draft = {
  id: 'd1',
  draftSubject: 'Re: Gutter repair',
  draftBody: 'Hi Sam,\n\nFriday at 10 works.',
  status: 'DRAFT',
};

beforeEach(() => {
  vi.clearAllMocks();
  // A server from before the design: the text is shown and sent as it is.
  api.preview.mockReturnValue({
    data: undefined,
    isError: true,
    error: new Error('No procedure found on path "replyDraft.preview"'),
  });
  api.drafts = [waiting];
  api.leadDrafts = [];
  api.leadQueries = [];
  api.isLoading = false;
  api.send.mutateAsync.mockResolvedValue({ id: 'e1', status: 'SENT', skipped: [] });
  api.openInCompose.mutateAsync.mockResolvedValue({ emailDraftId: 'em/9' });
  api.dismiss.mutateAsync.mockResolvedValue({ dismissed: true });
});

const renderPanel = () => render(<ReplyDraftsPanel contactId="c-1" enabled />);

describe('ReplyDraftsPanel (MVP-012)', () => {
  it('blocks Send and lists the gaps while the draft has any (owner 25/12)', () => {
    api.drafts = [
      { ...waiting, draftBody: 'Our number is [COMPANY NUMBER].\n\nThanks,\n[Your name]' },
    ];
    renderPanel();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    const gaps = within(screen.getByTestId('reply-draft-gaps')).getAllByRole('listitem');
    expect(gaps.map((g) => g.textContent)).toEqual(['COMPANY NUMBER', 'Your name']);
    expect(screen.getByText('[COMPANY NUMBER]').tagName).toBe('MARK');
    expect(screen.getByTestId('reply-draft-item')).toHaveTextContent(
      'Our number is [COMPANY NUMBER]. Thanks, [Your name]'
    );
    const fill = screen.getByRole('button', { name: 'Fill in and edit' });
    expect(fill).toBeEnabled();
    // A disabled Send cannot be reached by keyboard: the button that can says what is missing.
    expect(fill).toHaveAccessibleDescription(/Fill these in before sending.*COMPANY NUMBER/);
  });

  it('blocks Send for a gap between angle brackets too', () => {
    api.drafts = [{ ...waiting, draftBody: 'Write to <info@[YOUR DOMAIN]>.' }];
    renderPanel();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
  });

  it('shows a waiting draft in full, with Send, Edit and Dismiss', () => {
    renderPanel();
    const item = screen.getByTestId('reply-draft-item');
    expect(item).toHaveTextContent(WAITING_TITLE);
    expect(item).toHaveTextContent('Reply drafted by Aurora: waiting for you');
    expect(item).toHaveTextContent('Re: Gutter repair');
    expect(item).toHaveTextContent('Friday at 10 works.');
    for (const name of ['Send', 'Edit', 'Dismiss']) {
      expect(within(item).getByRole('button', { name })).toBeEnabled();
    }
  });

  it('shows a finished reply as the email that will arrive (owner 25/12)', () => {
    api.preview.mockReturnValue({ data: { html: '<div>Designed</div>' }, isError: false });
    renderPanel();
    const frame = screen.getByTitle('The email as it will arrive');
    expect(frame.getAttribute('srcdoc')).toContain('Designed');
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    expect(api.preview).toHaveBeenCalledWith(
      { draftId: 'd1' },
      expect.objectContaining({ enabled: true })
    );
  });

  it('shows the text, and asks for no email, while there are gaps to fill', () => {
    api.preview.mockReturnValue({ data: { html: '<div>Designed</div>' }, isError: false });
    api.drafts = [{ ...waiting, draftBody: 'We start on [START DATE].' }];
    renderPanel();
    expect(screen.queryByTitle('The email as it will arrive')).toBeNull();
    expect(screen.getByTestId('reply-draft-item')).toHaveTextContent('We start on [START DATE].');
    expect(api.preview.mock.calls.every(([, options]) => options.enabled === false)).toBe(true);
  });

  it('holds Send while the finished email loads', () => {
    api.preview.mockReturnValue({ data: undefined, isError: false, isFetching: true });
    renderPanel();
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send).toBeDisabled();
    expect(send).toHaveAccessibleDescription(/Loading the finished email/);
    expect(screen.getByRole('button', { name: 'Edit' })).toBeEnabled();
  });

  it('says why Send is off while an email already shown is checked again', () => {
    api.preview.mockReturnValue({
      data: { html: '<div>Designed</div>' },
      isError: false,
      isFetching: true,
    });
    renderPanel();
    expect(screen.getByTitle('The email as it will arrive')).toBeInTheDocument();
    const send = screen.getByRole('button', { name: 'Send' });
    // Off, but still there for the keyboard: it was on a moment ago.
    expect(send).toBeEnabled();
    expect(send).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(send);
    expect(api.send.mutateAsync).not.toHaveBeenCalled();
    expect(send).toHaveAccessibleDescription(/Checking that this is still how it will arrive/);
  });

  it('says when only the text could be loaded, but not on a server without the design', () => {
    const refetch = vi.fn();
    api.preview.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('down'),
      refetch,
    });
    const { unmount } = renderPanel();
    // Nobody could see the mail: it is not sent from here until it loads.
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/Only the text is shown/)).toBeInTheDocument();
    expect(screen.getByTestId('reply-draft-item')).toHaveTextContent('Friday at 10 works.');
    unmount();
    api.preview.mockReturnValue({
      data: undefined,
      isError: true,
      error: new Error('No procedure found on path "replyDraft.preview"'),
    });
    renderPanel();
    expect(screen.queryByText(/Only the text is shown/)).toBeNull();
    expect(screen.getByTestId('reply-draft-item')).toHaveTextContent('Friday at 10 works.');
  });

  it('keeps the keyboard\u2019s place while and after "Try again" (with a real query)', async () => {
    let answer: (value: { html: string }) => void = () => undefined;
    const load = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    api.preview.mockImplementation((_input: unknown, options: { enabled: boolean }) =>
      useQuery({ queryKey: ['preview'], queryFn: load, enabled: options.enabled, retry: false })
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ReplyDraftsPanel contactId="c-1" enabled />
      </QueryClientProvider>
    );
    const again = await screen.findByRole('button', { name: 'Try again' });
    again.focus();
    fireEvent.click(again);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    // The query forgets its error while it asks again; the button stays under the finger.
    expect(again).toHaveFocus();
    expect(again).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    answer({ html: '<div>Designed</div>' });
    const frame = await screen.findByTitle('The email as it will arrive');
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toContainElement(frame);
  });

  it('sends nothing until Send is clicked', () => {
    renderPanel();
    expect(api.send.mutateAsync).not.toHaveBeenCalled();
    expect(api.openInCompose.mutateAsync).not.toHaveBeenCalled();
    expect(api.dismiss.mutateAsync).not.toHaveBeenCalled();
  });

  it('Send sends that draft, says so and refreshes the list', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByTestId('reply-draft-notice')).toHaveTextContent(
      'Reply sent from your mailbox.'
    );
    expect(api.send.mutateAsync).toHaveBeenCalledWith({ draftId: 'd1' });
    expect(api.invalidate).toHaveBeenCalledWith({ contactId: 'c-1' });
  });

  it('shows why a send failed, as Compose does', async () => {
    api.send.mutateAsync.mockRejectedValue(
      Object.assign(new Error('x'), {
        data: { emailSendError: { code: 'NO_MAILBOX', mailboxErrorCode: null, skipped: [] } },
      })
    );
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/mailbox/i);
  });

  it('Edit opens the draft in Compose and sends nothing', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await waitFor(() =>
      expect(api.push).toHaveBeenCalledWith('/email/compose?draftId=em%2F9&aurora=1')
    );
    expect(api.openInCompose.mutateAsync).toHaveBeenCalledWith({ draftId: 'd1' });
    expect(api.send.mutateAsync).not.toHaveBeenCalled();
  });

  it('Dismiss sets the draft aside and sends nothing', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(api.invalidate).toHaveBeenCalled());
    expect(api.dismiss.mutateAsync).toHaveBeenCalledWith({ draftId: 'd1' });
    expect(api.send.mutateAsync).not.toHaveBeenCalled();
  });

  it('shows a draft already acted on without actions, and hides dismissed ones', () => {
    api.drafts = [
      { ...waiting, id: 'd2', status: 'SENT' },
      { ...waiting, id: 'd3', status: 'EDITED', draftSubject: 'Re: Fence' },
      { ...waiting, id: 'd4', status: 'DISMISSED', draftSubject: 'Re: Gone' },
    ];
    renderPanel();
    expect(screen.getAllByTestId('reply-draft-item')).toHaveLength(2);
    expect(screen.getByText('Sent from your mailbox.')).toBeInTheDocument();
    expect(
      screen.getByText('Opened in Compose. Find it in your email drafts.')
    ).toBeInTheDocument();
    expect(screen.queryByText('Re: Gone')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
  });

  it('renders nothing without drafts, and nothing when disabled', () => {
    api.drafts = [];
    const { container } = renderPanel();
    expect(container).toBeEmptyDOMElement();
    const off = render(<ReplyDraftsPanel contactId="c-1" enabled={false} />);
    expect(off.container).toBeEmptyDOMElement();
  });

  it('has no axe violations', async () => {
    const { container } = renderPanel();
    expect((await axe.run(container)).violations).toEqual([]);
  });
});

describe('ReplyDraftsPanel on a lead (MVP-012 PR B)', () => {
  it('shows the lead’s drafts, read through listForLead, with the same actions', async () => {
    api.drafts = [];
    api.leadDrafts = [{ ...waiting, id: 'ld1', draftSubject: 'Re: Fence repair quote' }];
    render(<ReplyDraftsPanel leadId="lead-1" enabled />);
    expect(api.leadQueries).toEqual([{ leadId: 'lead-1', limit: 5 }]);
    const item = screen.getByTestId('reply-draft-item');
    expect(item).toHaveTextContent(WAITING_TITLE);
    expect(item).toHaveTextContent('Re: Fence repair quote');
    fireEvent.click(within(item).getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.send.mutateAsync).toHaveBeenCalledWith({ draftId: 'ld1' }));
    await waitFor(() => expect(api.invalidateLead).toHaveBeenCalledWith({ leadId: 'lead-1' }));
    // The lead's Emails tab and timeline are read from the lead: refreshed too (codex).
    expect(api.invalidateLeadPage).toHaveBeenCalledWith({ id: 'lead-1' });
    expect(api.invalidate).not.toHaveBeenCalled();
  });

  it('does not read the lead’s drafts on a contact', () => {
    render(<ReplyDraftsPanel contactId="c-1" enabled />);
    expect(api.leadQueries).toEqual([]);
  });
});
