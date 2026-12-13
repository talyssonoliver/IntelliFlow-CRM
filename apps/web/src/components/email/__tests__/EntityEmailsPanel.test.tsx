// @vitest-environment jsdom
/**
 * PG-084: the email list on a lead's or a contact's page, from the CRM's own email records
 * (email.listEmails), with Compose opening the shared sheet and honest loading, error and empty
 * states. No record means no row: nothing is made up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';

const { query, invalidate, listEmails } = vi.hoisted(() => ({
  query: { current: {} as Record<string, unknown> },
  invalidate: vi.fn(async () => undefined),
  listEmails: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ email: { listEmails: { invalidate } } }),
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
const mail = (over: Record<string, unknown> = {}) => ({
  id: 'e1',
  subject: 'Proposal',
  from: { address: 'me@acme.example.invalid' },
  to: [{ address: ADA }],
  status: 'SENT',
  receivedAt: '2026-12-01T09:00:00.000Z',
  htmlBody: '<p>Hi</p>',
  attachments: [],
  ...over,
});

const renderPanel = (props: Partial<Parameters<typeof EntityEmailsPanel>[0]> = {}) =>
  render(
    <EntityEmailsPanel
      entity={{ leadId: 'lead-1' }}
      name="Ada Lovelace"
      address={ADA}
      timezone="Europe/London"
      {...props}
    />
  );

beforeEach(() => {
  vi.clearAllMocks();
  query.current = { data: { emails: [mail()] }, isLoading: false, isError: false };
});

describe('EntityEmailsPanel (PG-084)', () => {
  it('asks the email records for this lead, and for this contact on a contact page', () => {
    renderPanel();
    expect(listEmails).toHaveBeenLastCalledWith(
      { leadId: 'lead-1', limit: 50, offset: 0 },
      expect.anything()
    );
    renderPanel({ entity: { contactId: 'contact-1' } });
    expect(listEmails).toHaveBeenLastCalledWith(
      { contactId: 'contact-1', limit: 50, offset: 0 },
      expect.anything()
    );
  });

  it('lists the records, labelled by which way the mail went', () => {
    query.current = {
      data: {
        emails: [
          mail({ id: 'in', subject: 'Re: Proposal', from: { address: ADA }, status: 'DELIVERED' }),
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
