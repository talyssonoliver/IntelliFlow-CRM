/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';
import { smtpAccountSummary, smtpEndpointFields, type MailboxDto } from '@intelliflow/validators';

const api = vi.hoisted(() => ({
  oauthStart: { mutateAsync: vi.fn(), isPending: false },
  testConnection: { mutateAsync: vi.fn(), isPending: false },
  disconnect: { mutateAsync: vi.fn(), isPending: false },
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    emailMailbox: {
      oauthStart: { useMutation: () => api.oauthStart },
      testConnection: { useMutation: () => api.testConnection },
      disconnect: { useMutation: () => api.disconnect },
    },
  },
}));
vi.mock('../SendFromHint', () => ({
  SendFromHint: (p: { onProvider: (provider: 'ZOHO') => void }) => (
    <button type="button" onClick={() => p.onProvider('ZOHO')}>
      stub hint zoho
    </button>
  ),
}));
vi.mock('../SmtpMailboxForm', () => ({
  SmtpMailboxForm: (p: {
    scope: string;
    onSaved: (d: unknown) => void;
    onCancel: () => void;
    microsoftAvailable?: boolean;
    onConnectMicrosoft?: () => void;
  }) => (
    <div data-testid="smtp-form">
      form for {p.scope}
      <span data-testid="microsoft-available">{String(p.microsoftAvailable)}</span>
      <button type="button" onClick={p.onConnectMicrosoft}>
        stub connect microsoft
      </button>
      <button type="button" onClick={() => p.onSaved({})}>
        stub save
      </button>
      <button type="button" onClick={p.onCancel}>
        stub cancel
      </button>
    </div>
  ),
}));

import { MyMailboxCard } from '../MyMailboxCard';

const mailbox = (over: Partial<MailboxDto> = {}): MailboxDto => ({
  id: 'mb1',
  scope: 'USER',
  kind: 'SMTP',
  status: 'ACTIVE',
  lastErrorCode: null,
  fromAddress: 'me@mail.example.invalid',
  fromName: null,
  ...smtpEndpointFields('smtp.mail.example.invalid', 587, 'STARTTLS'),
  ...smtpAccountSummary('me@mail.example.invalid', true),
  imapHost: null,
  imapPort: null,
  imapUsername: null,
  hasImapPassword: false,
  bounceReadingEnabled: false,
  accountAddress: null,
  updatedAt: '2026-10-20T00:00:00.000Z',
  ...over,
});

function renderCard(props: Partial<Parameters<typeof MyMailboxCard>[0]> = {}) {
  const onChanged = vi.fn();
  const announce = vi.fn();
  const utils = render(
    <MyMailboxCard
      mailbox={null}
      providersAvailable={{ GMAIL: true, MICROSOFT: false, ZOHO: false }}
      companyFallbackAddress={null}
      onChanged={onChanged}
      announce={announce}
      {...props}
    />
  );
  return { onChanged, announce, ...utils };
}

const assign = vi.fn();
const originalLocation = window.location;

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, assign },
  });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('MyMailboxCard', () => {
  it('is a labelled section with one h2', () => {
    renderCard();
    expect(screen.getByRole('region', { name: 'My mailbox' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'My mailbox' })).toBeInTheDocument();
  });

  it('explains how to connect when nothing is connected', () => {
    renderCard();
    expect(screen.getByText('Not connected')).toBeInTheDocument();
    expect(screen.getByText('Connect your mailbox to send email.')).toBeInTheDocument();
  });

  it('says the calendar comes with the user’s own Google connection, and not on the company mailbox', () => {
    renderCard();
    expect(screen.getByTestId('calendar-with-google')).toHaveTextContent(
      'Connect with Google to also see your appointments in Google Calendar'
    );
  });

  it('offers only what works, and says in one line what does not yet', () => {
    renderCard();
    expect(screen.queryByRole('button', { name: 'Connect Microsoft' })).not.toBeInTheDocument();
    expect(
      screen.getByText("One-click Microsoft and Zoho Mail sign-in isn't available yet.")
    ).toBeVisible();
    expect(screen.getByRole('button', { name: 'Connect Google' })).toBeEnabled();
  });

  it('hands the form what it needs to offer Microsoft sign-in for Outlook, Hotmail or Live', async () => {
    api.oauthStart.mutateAsync.mockResolvedValue({
      url: 'https://login.microsoft.example.invalid/authorize?state=m1',
    });
    renderCard({ providersAvailable: { GMAIL: true, MICROSOFT: true, ZOHO: false } });
    fireEvent.click(screen.getByRole('button', { name: 'Set Up Mailbox' }));
    expect(await screen.findByTestId('microsoft-available')).toHaveTextContent('true');
    fireEvent.click(await screen.findByRole('button', { name: 'stub connect microsoft' }));
    await waitFor(() =>
      expect(api.oauthStart.mutateAsync).toHaveBeenCalledWith({
        provider: 'MICROSOFT',
        scope: 'USER',
      })
    );
  });

  it('tells the form Microsoft sign-in is off when it is not set up', async () => {
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Set Up Mailbox' }));
    expect(await screen.findByTestId('microsoft-available')).toHaveTextContent('false');
  });

  it('offers Connect Zoho Mail once Zoho is configured, and starts its sign-in', async () => {
    api.oauthStart.mutateAsync.mockResolvedValue({
      url: 'https://accounts.zoho.example.invalid/oauth/v2/auth?state=z1',
    });
    renderCard({ providersAvailable: { GMAIL: true, MICROSOFT: true, ZOHO: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect Zoho Mail' }));
    await waitFor(() =>
      expect(api.oauthStart.mutateAsync).toHaveBeenCalledWith({ provider: 'ZOHO', scope: 'USER' })
    );
    expect(screen.queryByText(/isn't available yet/)).not.toBeInTheDocument();
  });

  it('puts the button of the provider that runs the send-from address first', () => {
    renderCard({ providersAvailable: { GMAIL: true, MICROSOFT: true, ZOHO: true } });
    const before = screen.getAllByRole('button', { name: /^Connect / }).map((b) => b.textContent);
    expect(before[0]).toBe('Connect Google');
    fireEvent.click(screen.getByRole('button', { name: 'stub hint zoho' }));
    const after = screen.getAllByRole('button', { name: /^Connect / }).map((b) => b.textContent);
    expect(after[0]).toBe('Connect Zoho Mail');
  });

  it('says above the password form that sending with a password does not work here yet', () => {
    renderCard();
    expect(screen.queryByTestId('smtp-hosting-notice')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set Up Mailbox' }));
    expect(screen.getByTestId('smtp-hosting-notice')).toHaveTextContent(
      'Sending with a password does not work on our servers yet'
    );
  });

  it('starts Google sign-in, remembers the provider for this state and redirects', async () => {
    api.oauthStart.mutateAsync.mockResolvedValue({
      url: 'https://accounts.google.example.invalid/auth?client_id=x&state=s123',
    });
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Connect Google' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
    expect(api.oauthStart.mutateAsync).toHaveBeenCalledWith({ provider: 'GMAIL', scope: 'USER' });
    expect(sessionStorage.getItem('email-oauth-provider:s123')).toBe('GMAIL');
    expect(assign).toHaveBeenCalledWith(
      'https://accounts.google.example.invalid/auth?client_id=x&state=s123'
    );
  });

  it('shows why a sign-in could not start', async () => {
    api.oauthStart.mutateAsync.mockRejectedValue(new Error('Google sign-in is not available.'));
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Connect Google' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Google sign-in is not available.');
    expect(assign).not.toHaveBeenCalled();
  });

  it('opens the SMTP form (loaded on demand) and closes it after saving', async () => {
    const { onChanged } = renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Set Up Mailbox' }));
    expect(await screen.findByTestId('smtp-form')).toHaveTextContent('form for USER');
    // The form's own first step is the only choice on screen.
    expect(screen.queryByRole('button', { name: 'Connect Google' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'stub save' }));
    expect(onChanged).toHaveBeenCalled();
    expect(screen.queryByTestId('smtp-form')).not.toBeInTheDocument();
  });

  it('shows a connected SMTP mailbox with its server', () => {
    renderCard({ mailbox: mailbox() });
    expect(screen.getByText('Connected')).toBeInTheDocument();
    expect(screen.getByText('me@mail.example.invalid')).toBeInTheDocument();
    expect(screen.getByText('SMTP · smtp.mail.example.invalid')).toBeInTheDocument();
    // The sync line is only for mailboxes whose replies are logged (#1177, MVP-001).
    expect(screen.queryByTestId('inbox-sync-status')).not.toBeInTheDocument();
  });

  it('tells a connected mailbox whose replies are logged what the sync logs and when it last ran', () => {
    renderCard({
      mailbox: mailbox({
        kind: 'MICROSOFT',
        smtpHost: null,
        accountAddress: 'me@outlook.example.invalid',
        fromAddress: 'me@outlook.example.invalid',
        inboxSyncedAt: null,
        replySync: 'ON',
      }),
    });
    expect(screen.getByTestId('inbox-sync-status')).toHaveTextContent(
      'Mail with your leads and contacts, received or sent from this mailbox, is logged here. Waiting for the first sync.'
    );
    expect(screen.queryByTestId('reply-sync-reconnect')).not.toBeInTheDocument();
  });

  it('shows the history import from the stored progress, and that a pause resumes by itself (register #58)', () => {
    renderCard({
      mailbox: mailbox({
        kind: 'GMAIL',
        smtpHost: null,
        accountAddress: 'me@work.example.invalid',
        fromAddress: 'me@work.example.invalid',
        replySync: 'ON',
        historyImport: { done: 40, total: 163, paused: true },
      }),
    });
    expect(screen.getByTestId('history-import-status')).toHaveTextContent(
      "Importing email history: 40 of 163 contacts. Paused by Gmail's limits, resumes automatically."
    );
  });

  it('shows no import line when nothing is importing', () => {
    renderCard({
      mailbox: mailbox({
        kind: 'GMAIL',
        smtpHost: null,
        accountAddress: 'me@work.example.invalid',
        fromAddress: 'me@work.example.invalid',
        replySync: 'ON',
        historyImport: null,
      }),
    });
    expect(screen.queryByTestId('history-import-status')).not.toBeInTheDocument();
  });

  it('offers to reconnect a Zoho mailbox connected before replies could be read (MVP-001)', async () => {
    api.oauthStart.mutateAsync.mockResolvedValue({
      url: 'https://accounts.zoho.example.invalid/oauth/v2/auth?state=r1',
    });
    renderCard({
      mailbox: mailbox({ kind: 'ZOHO', smtpHost: null, replySync: 'NEEDS_RECONNECT' }),
      providersAvailable: { GMAIL: true, MICROSOFT: true, ZOHO: true },
    });
    expect(screen.getByTestId('reply-sync-reconnect')).toHaveTextContent(
      'Replies from leads and contacts are not logged yet'
    );
    expect(screen.queryByTestId('inbox-sync-status')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect to log replies' }));
    await waitFor(() =>
      expect(api.oauthStart.mutateAsync).toHaveBeenCalledWith({ provider: 'ZOHO', scope: 'USER' })
    );
  });

  it('shows no reconnect button when that provider is not configured here', () => {
    renderCard({
      mailbox: mailbox({ kind: 'ZOHO', smtpHost: null, replySync: 'NEEDS_RECONNECT' }),
      providersAvailable: { GMAIL: true, MICROSOFT: true, ZOHO: false },
    });
    expect(screen.getByTestId('reply-sync-reconnect')).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Reconnect to log replies' })
    ).not.toBeInTheDocument();
  });

  it('hides the sync line while a Microsoft mailbox needs attention', () => {
    renderCard({
      mailbox: mailbox({
        kind: 'MICROSOFT',
        smtpHost: null,
        status: 'ERROR',
        lastErrorCode: 'TOKEN_REVOKED',
        inboxSyncedAt: '2026-11-15T10:00:00.000Z',
      }),
    });
    expect(screen.queryByTestId('inbox-sync-status')).not.toBeInTheDocument();
  });

  it('shows a connected Google mailbox by its verified address', () => {
    renderCard({
      mailbox: mailbox({
        kind: 'GMAIL',
        smtpHost: null,
        accountAddress: 'me@gmail.example.invalid',
        fromAddress: 'me@gmail.example.invalid',
      }),
    });
    expect(screen.getByText('Google')).toBeInTheDocument();
    expect(screen.getByText('me@gmail.example.invalid')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit SMTP Settings' })).not.toBeInTheDocument();
  });

  it('tests the connection, announces the result and refreshes the mailbox status', async () => {
    api.testConnection.mutateAsync.mockResolvedValue({ ok: true, code: null });
    const { announce, onChanged } = renderCard({ mailbox: mailbox() });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(await screen.findByText('Connection works.')).toBeInTheDocument();
    expect(api.testConnection.mutateAsync).toHaveBeenCalledWith({ scope: 'USER' });
    expect(announce).toHaveBeenCalledWith('Connection works.');
    // A passing test turns an ERROR mailbox ACTIVE on the server: show it.
    expect(onChanged).toHaveBeenCalled();
  });

  it('reports a failed test with a specific reason', async () => {
    api.testConnection.mutateAsync.mockResolvedValue({ ok: false, code: 'AUTH_FAILED' });
    const { onChanged } = renderCard({ mailbox: mailbox() });
    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    expect(await screen.findByText(/refused the sign-in/)).toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  });

  it('cannot test while the SMTP form is open', async () => {
    renderCard({ mailbox: mailbox() });
    fireEvent.click(screen.getByRole('button', { name: 'Edit SMTP Settings' }));
    await screen.findByTestId('smtp-form');
    expect(screen.getByRole('button', { name: 'Test Connection' })).toBeDisabled();
  });

  it('flags a broken mailbox with the reason and a way to reconnect', () => {
    renderCard({
      mailbox: mailbox({ kind: 'GMAIL', status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED' }),
    });
    expect(screen.getByText('Needs attention')).toBeInTheDocument();
    expect(screen.getByText(/Access to your mailbox was revoked/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Connect Google' })).toBeEnabled();
  });

  it('confirms a disconnect naming what happens next, then disconnects', async () => {
    api.disconnect.mutateAsync.mockResolvedValue({ disconnected: true });
    const { onChanged } = renderCard({
      mailbox: mailbox(),
      companyFallbackAddress: 'team@mail.example.invalid',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(
      'Your email will be sent from the company mailbox (team@mail.example.invalid) instead.'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect Mailbox' }));
    await waitFor(() => expect(api.disconnect.mutateAsync).toHaveBeenCalledWith({ scope: 'USER' }));
    expect(onChanged).toHaveBeenCalled();
  });

  it('says sending stops when there is no company fallback', async () => {
    renderCard({ mailbox: mailbox() });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(
      'You will not be able to send email until you connect a mailbox again.'
    );
  });

  it("tells only a Google mailbox where to remove Aurora's access at Google", async () => {
    const { unmount } = renderCard({ mailbox: mailbox({ kind: 'GMAIL' }) });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent(/security settings at Google/);
    unmount();

    renderCard({ mailbox: mailbox() });
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('alertdialog')).not.toHaveTextContent(/Google/);
  });

  it('has no axe violations when connected and when not', async () => {
    for (const m of [null, mailbox()]) {
      const { container, unmount } = renderCard({ mailbox: m });
      const results = await axe.run(container);
      expect(results.violations).toEqual([]);
      unmount();
    }
  });

  it('offers SMTP setup again after an SMTP mailbox was disconnected', () => {
    renderCard({ mailbox: mailbox({ kind: 'SMTP', status: 'DISCONNECTED' }) });
    expect(screen.getByRole('button', { name: 'Set Up Mailbox' })).toBeInTheDocument();
  });

  it('returns focus to "Set Up Mailbox" when the form is cancelled', async () => {
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: 'Set Up Mailbox' }));
    fireEvent.click(await screen.findByRole('button', { name: 'stub cancel' }));
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Set Up Mailbox' }))
    );
  });

  it('moves focus to the card heading after saving and after disconnecting', async () => {
    api.disconnect.mutateAsync.mockResolvedValue({ disconnected: true });
    renderCard({ mailbox: mailbox() });
    const heading = screen.getByRole('heading', { level: 2, name: 'My mailbox' });
    fireEvent.click(screen.getByRole('button', { name: 'Edit SMTP Settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'stub save' }));
    await waitFor(() => expect(document.activeElement).toBe(heading));

    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect Mailbox' }));
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });
});
