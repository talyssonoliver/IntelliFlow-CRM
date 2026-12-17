// @vitest-environment jsdom
/**
 * PG-084: the email list on a lead's or a contact's page, from the CRM's own email records
 * (email.listEmails), with Compose opening the shared sheet and honest loading, error and empty
 * states. No record means no row: nothing is made up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';

const { query, invalidate, fetchPage, cachedFetch, listEmails, cacheErrors } = vi.hoisted(() => ({
  query: { current: {} as Record<string, unknown> },
  invalidate: vi.fn(async () => undefined),
  fetchPage: vi.fn(),
  cachedFetch: vi.fn(),
  listEmails: vi.fn(),
  cacheErrors: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      email: { listEmails: { invalidate, fetch: cachedFetch } },
      client: { email: { listEmails: { query: fetchPage } } },
    }),
    email: {
      listEmails: {
        useQuery: (input: unknown, opts: unknown) => {
          listEmails(input, opts);
          return query.current;
        },
      },
    },
  },
}));

vi.mock('@intelliflow/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@intelliflow/ui')>()),
  EmptyState: ({
    entity,
    ctaLabel,
    onCtaClick,
    showCta,
  }: Readonly<{
    entity?: string;
    ctaLabel?: string;
    onCtaClick?: () => void;
    showCta?: boolean;
    children?: ReactNode;
  }>) => (
    <div data-testid={`empty-state-${entity}`}>
      {`No ${entity} yet`}
      {showCta !== false && onCtaClick ? (
        <button type="button" onClick={onCtaClick}>
          {ctaLabel}
        </button>
      ) : null}
    </div>
  ),
}));

vi.mock('@/components/email/EntityComposeSheet', () => ({
  EntityComposeSheet: ({
    open,
    name,
    email,
    link,
    onSent,
  }: Readonly<{
    open: boolean;
    name: string;
    email: string;
    link: object;
    onSent?: () => void;
  }>) =>
    open ? (
      <dialog open aria-label={`sheet ${name}`}>
        <span data-testid="sheet-email">{email}</span>
        <span data-testid="sheet-link">{JSON.stringify(link)}</span>
        <button type="button" onClick={onSent}>
          Sent
        </button>
      </dialog>
    ) : null,
}));

vi.mock('@/components/email/EmailBody', () => ({
  EmailBody: ({ emailId, htmlBody }: Readonly<{ emailId: string; htmlBody?: string }>) => (
    <div data-testid="body">{`${emailId}:${htmlBody}`}</div>
  ),
}));

import { EntityEmailsPanel } from '../EntityEmailsPanel';

const ADA = 'ada@example.invalid';
// The server leaves drafts, trash and spam out (archived mail stays); the panel only asks.
const EXCLUDED = ['drafts', 'trash', 'spam'];
const mail = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  subject: 'Proposal',
  direction: 'outbound',
  status: 'SENT',
  receivedAt: '2026-12-01T09:00:00.000Z',
  htmlBody: '<p>Hi</p>',
  attachments: [],
  ...over,
});

// The app wires session recovery (sign-in redirect, stale workspace reset) into the
// QueryCache's onError; cacheErrors stands in for it here.
const newClient = () =>
  new QueryClient({
    queryCache: new QueryCache({ onError: (error) => cacheErrors(error) }),
    defaultOptions: { queries: { retry: false } },
  });

const renderPanel = (
  props: Partial<Parameters<typeof EntityEmailsPanel>[0]> = {},
  client: QueryClient = newClient()
) => {
  // As a wrapper, the provider stays in place when a test rerenders the panel.
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(
    <EntityEmailsPanel
      entity={{ leadId: 'lead-1' }}
      name="Ada Lovelace"
      address={ADA}
      timezone="Europe/London"
      {...props}
    />,
    { wrapper }
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  query.current = { data: { emails: [mail()] }, isLoading: false, isError: false };
});

describe('EntityEmailsPanel (PG-084)', () => {
  it('asks the email records for this lead, and for this contact on a contact page', () => {
    renderPanel();
    expect(listEmails).toHaveBeenLastCalledWith(
      { leadId: 'lead-1', excludeFolders: EXCLUDED, limit: 50, offset: 0 },
      expect.anything()
    );
    renderPanel({ entity: { contactId: 'contact-1' } });
    expect(listEmails).toHaveBeenLastCalledWith(
      { contactId: 'contact-1', excludeFolders: EXCLUDED, limit: 50, offset: 0 },
      expect.anything()
    );
  });

  it('lists the records, labelled by which way the mail went', () => {
    query.current = {
      data: {
        emails: [
          mail({ id: 'in', subject: 'Re: Proposal', direction: 'inbound', status: 'DELIVERED' }),
          mail({ id: 'out', status: 'OPENED' }),
        ],
      },
      isLoading: false,
      isError: false,
    };
    renderPanel();
    expect(screen.getAllByTestId('email-row-label').map((l) => l.textContent)).toEqual([
      'Received',
      'Opened',
    ]);
    expect(screen.getByText('Re: Proposal')).toBeInTheDocument();
  });

  it('opens a mail in place with its own body, and closes it again', () => {
    renderPanel();
    const toggle = screen.getByRole('button', { name: 'Read "Proposal"' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByTestId('body')).toHaveTextContent('e1:<p>Hi</p>');
    expect(screen.getByRole('button', { name: 'Hide "Proposal"' })).toHaveAttribute(
      'aria-expanded',
      'true'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hide "Proposal"' }));
    expect(screen.queryByTestId('body')).not.toBeInTheDocument();
  });

  it('opens a mail logged on the timeline there, and offers it for no other', () => {
    const onOpenActivity = vi.fn();
    query.current = {
      data: { emails: [mail({ leadActivityId: 'act-9' }), mail({ id: 'e2', subject: 'Plain' })] },
      isLoading: false,
      isError: false,
    };
    renderPanel({ onOpenActivity });
    fireEvent.click(
      screen.getByRole('button', { name: /Open "Proposal" in the activity timeline/ })
    );
    expect(onOpenActivity).toHaveBeenCalledWith('act-9');
    expect(screen.queryByRole('button', { name: /Open "Plain"/ })).not.toBeInTheDocument();
  });

  it('offers no timeline button when the page cannot show one (a contact)', () => {
    query.current = {
      data: { emails: [mail({ leadActivityId: 'act-9' })] },
      isLoading: false,
      isError: false,
    };
    renderPanel();
    expect(
      screen.queryByRole('button', { name: /in the activity timeline/ })
    ).not.toBeInTheDocument();
  });

  it('opens the shared Compose sheet from the header, filled in and linked to the lead', () => {
    renderPanel();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Compose/ }));
    const sheet = screen.getByRole('dialog', { name: 'sheet Ada Lovelace' });
    expect(within(sheet).getByTestId('sheet-email')).toHaveTextContent(ADA);
    expect(within(sheet).getByTestId('sheet-link')).toHaveTextContent('{"leadId":"lead-1"}');
  });

  it('links a contact page to the contact', () => {
    renderPanel({ entity: { contactId: 'contact-1' } });
    fireEvent.click(screen.getByRole('button', { name: /Compose/ }));
    expect(screen.getByTestId('sheet-link')).toHaveTextContent('{"contactId":"contact-1"}');
  });

  it('refreshes the list once a mail was sent', () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /Compose/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Sent' }));
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  describe('older mail', () => {
    const cur = (n: number) => ({
      createdAt: `2026-12-01T00:00:${String(n).padStart(2, '0')}.000Z`,
      id: `id${n}`,
    });
    const page = (ids: string[], hasMore: boolean, n: number) => ({
      data: {
        emails: ids.map((id) => mail({ id, subject: `Mail ${id}` })),
        hasMore,
        nextCursor: hasMore ? cur(n) : null,
      },
      isLoading: false,
      isError: false,
      dataUpdatedAt: 1,
    });

    it('offers nothing more when the history fits on one page', () => {
      query.current = page(['a'], false, 1);
      renderPanel();
      expect(screen.queryByRole('button', { name: 'Show older emails' })).not.toBeInTheDocument();
    });

    it('reads every older page with its own server request, never through the shared query cache', async () => {
      query.current = page(['a'], true, 1);
      fetchPage.mockResolvedValueOnce({ emails: [], hasMore: false, nextCursor: null });
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
      // A cached or in-flight query could be one started before the first page refreshed.
      expect(cachedFetch).not.toHaveBeenCalled();
    });

    it('hands an older-page failure to the app session recovery, such as an expired sign-in', async () => {
      query.current = page(['a'], true, 1);
      const expired = Object.assign(new Error('UNAUTHORIZED'), { data: { code: 'UNAUTHORIZED' } });
      fetchPage.mockRejectedValueOnce(expired);
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(cacheErrors).toHaveBeenCalledWith(expired));
    });

    it('asks the server again on every click for the same page, never a shared answer', async () => {
      query.current = page(['a'], true, 1);
      fetchPage.mockRejectedValueOnce(new Error('network'));
      fetchPage.mockResolvedValueOnce({ emails: [], hasMore: false, nextCursor: null });
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
      fireEvent.click(await screen.findByRole('button', { name: /try again|show older emails/i }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    });

    it('starts a new request after the tab is closed and reopened mid-load, never the old one', async () => {
      query.current = page(['a'], true, 1);
      fetchPage.mockReturnValueOnce(new Promise(() => undefined));
      fetchPage.mockResolvedValueOnce({ emails: [], hasMore: false, nextCursor: null });
      const client = newClient();
      const first = renderPanel({}, client);
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));
      first.unmount();

      renderPanel({}, client);
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
    });

    it('reads the next page from where the last stopped and adds it below, without repeats', async () => {
      query.current = page(['a', 'b'], true, 3);
      fetchPage.mockResolvedValueOnce({
        emails: [mail({ id: 'b', subject: 'Mail b' }), mail({ id: 'c', subject: 'Mail c' })],
        hasMore: false,
        nextCursor: cur(5),
      });
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      expect(await screen.findByText('Mail c')).toBeInTheDocument();
      expect(fetchPage).toHaveBeenCalledWith({
        leadId: 'lead-1',
        excludeFolders: EXCLUDED,
        limit: 50,
        before: cur(3),
      });
      expect(screen.getAllByText('Mail b')).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Show older emails' })).not.toBeInTheDocument();
    });

    it('shows every row the server returns and pages on from the rows it returned', async () => {
      // The server cut the page after leaving drafts and spam out: one row, and more behind it.
      query.current = page(['only'], true, 1);
      fetchPage.mockResolvedValueOnce({
        emails: [mail({ id: 'older', subject: 'Mail older' })],
        hasMore: false,
        nextCursor: cur(2),
      });
      renderPanel();
      expect(screen.getAllByTestId('email-row-label')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      expect(await screen.findByText('Mail older')).toBeInTheDocument();
      expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ before: cur(1) }));
      expect(screen.getAllByTestId('email-row-label')).toHaveLength(2);
    });

    it('keeps going from the new offset while there is more', async () => {
      query.current = page(['a'], true, 1);
      fetchPage
        .mockResolvedValueOnce({
          emails: [mail({ id: 'b', subject: 'Mail b' })],
          hasMore: true,
          nextCursor: cur(2),
        })
        .mockResolvedValueOnce({ emails: [mail({ id: 'c', subject: 'Mail c' })], hasMore: false });
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
      expect(fetchPage).toHaveBeenLastCalledWith({
        leadId: 'lead-1',
        excludeFolders: EXCLUDED,
        limit: 50,
        before: cur(2),
      });
    });

    const deferred = <T,>() => {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };

    it('drops a page that was requested before the first page refreshed, and pages on from the refreshed first page', async () => {
      query.current = page(['a'], true, 1);
      fetchPage.mockResolvedValueOnce({
        emails: [mail({ id: 'b', subject: 'Mail b' })],
        hasMore: true,
        nextCursor: cur(2),
      });
      const stale = deferred<{ emails: unknown[]; hasMore: boolean; nextCursor: unknown }>();
      fetchPage.mockReturnValueOnce(stale.promise);
      const view = renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      expect(await screen.findByText('Mail b')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2));
      expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ before: cur(2) }));

      // The first page refreshes (a new mail arrived) while page 3 is still in flight.
      query.current = { ...page(['a2', 'a'], true, 2), dataUpdatedAt: 2 };
      view.rerender(
        <EntityEmailsPanel
          entity={{ leadId: 'lead-1' }}
          name="Ada Lovelace"
          address={ADA}
          timezone="Europe/London"
        />
      );
      expect(screen.queryByText('Mail b')).not.toBeInTheDocument();
      stale.resolve({
        emails: [mail({ id: 'c', subject: 'Mail c' })],
        hasMore: false,
        nextCursor: cur(3),
      });
      await act(async () => {
        await stale.promise;
      });
      expect(screen.queryByText('Mail c')).not.toBeInTheDocument();

      // The offset stays that of the refreshed first page, and the button works again.
      fetchPage.mockResolvedValueOnce({
        emails: [mail({ id: 'z', subject: 'Mail z' })],
        hasMore: false,
        nextCursor: cur(3),
      });
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      expect(await screen.findByText('Mail z')).toBeInTheDocument();
      expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ before: cur(2) }));
    });

    it('drops a page that arrives after switching to another lead or contact', async () => {
      query.current = page(['a'], true, 1);
      const stale = deferred<{ emails: unknown[]; hasMore: boolean; nextCursor: unknown }>();
      fetchPage.mockReturnValueOnce(stale.promise);
      const view = renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(1));

      query.current = {
        ...page(['x'], true, 1),
        data: { emails: [mail({ id: 'x', subject: 'Mail x' })], hasMore: true, nextCursor: cur(1) },
      };
      view.rerender(
        <EntityEmailsPanel
          entity={{ contactId: 'contact-9' }}
          name="Grace"
          address={ADA}
          timezone="Europe/London"
        />
      );
      stale.resolve({
        emails: [mail({ id: 'c', subject: 'Mail c' })],
        hasMore: false,
        nextCursor: cur(2),
      });
      await act(async () => {
        await stale.promise;
      });
      expect(screen.queryByText('Mail c')).not.toBeInTheDocument();
      expect(screen.getByText('Mail x')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show older emails' })).toBeEnabled();
    });

    it('does not load the same page twice on two quick clicks', async () => {
      query.current = page(['a'], true, 1);
      const pending = deferred<{ emails: unknown[]; hasMore: boolean; nextCursor: unknown }>();
      fetchPage.mockReturnValueOnce(pending.promise);
      renderPanel();
      const button = screen.getByRole('button', { name: 'Show older emails' });
      act(() => {
        button.click();
        button.click();
      });
      expect(fetchPage).toHaveBeenCalledTimes(1);
      pending.resolve({
        emails: [mail({ id: 'b', subject: 'Mail b' })],
        hasMore: false,
        nextCursor: cur(2),
      });
      expect(await screen.findByText('Mail b')).toBeInTheDocument();
    });

    it('says when older mail could not be loaded, keeps what is shown and lets the user retry', async () => {
      query.current = page(['a'], true, 1);
      fetchPage.mockRejectedValueOnce(new Error('network'));
      renderPanel();
      fireEvent.click(screen.getByRole('button', { name: 'Show older emails' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load older emails');
      expect(screen.getByText('Mail a')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Show older emails' })).toBeEnabled();
    });
  });

  it('shows the empty state with a Compose action, and nothing invented, when there is no mail', () => {
    query.current = { data: { emails: [] }, isLoading: false, isError: false };
    renderPanel();
    const empty = screen.getByTestId('empty-state-emails');
    expect(screen.queryByTestId('email-row-label')).not.toBeInTheDocument();
    fireEvent.click(within(empty).getByRole('button', { name: 'Compose email' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('offers no Compose, anywhere, when there is no address', () => {
    query.current = { data: { emails: [] }, isLoading: false, isError: false };
    renderPanel({ address: null });
    expect(screen.queryByRole('button', { name: /Compose/ })).not.toBeInTheDocument();
    expect(screen.getByTestId('empty-state-emails')).toBeInTheDocument();
  });

  it('says it is loading, announced politely, and shows no empty state meanwhile', () => {
    query.current = { data: undefined, isLoading: true, isError: false };
    renderPanel();
    expect(screen.getByRole('status')).toHaveTextContent('Loading emails');
    expect(screen.queryByTestId('empty-state-emails')).not.toBeInTheDocument();
  });

  it('says the emails could not be loaded, with a retry, never an empty list', () => {
    const refetch = vi.fn();
    query.current = { data: undefined, isLoading: false, isError: true, refetch };
    renderPanel();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the emails');
    expect(screen.queryByTestId('empty-state-emails')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('shows what it is given above the list (the replies Aurora drafted)', () => {
    renderPanel({ children: <div data-testid="above">drafts</div> });
    const above = screen.getByTestId('above');
    const first = screen.getAllByTestId(/above|email-row-label/)[0];
    expect(first).toBe(above);
  });
});
