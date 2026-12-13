/**
 * @vitest-environment jsdom
 *
 * INT-02: the Google calendar is its own connection, set up in Calendar settings. A connected Google
 * mailbox shows one card that points there, whatever the calendar's state; it never starts a sign-in
 * or changes the mailbox. The card is not shown for a broken mailbox or another provider.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import axe from 'axe-core';
import { NO_SMTP_ENDPOINT, smtpAccountSummary, type MailboxDto } from '@intelliflow/validators';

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
vi.mock('../SendFromHint', () => ({ SendFromHint: () => null }));

import { MyMailboxCard } from '../MyMailboxCard';
import { GoogleCalendarAccess } from '../GoogleCalendarAccess';

const gmailMailbox = (over: Partial<MailboxDto> = {}): MailboxDto =>
  ({
    id: 'mb1',
    scope: 'USER',
    kind: 'GMAIL',
    status: 'ACTIVE',
    lastErrorCode: null,
    fromAddress: 'owner@studio.example.invalid',
    fromName: null,
    ...NO_SMTP_ENDPOINT,
    ...smtpAccountSummary(null, false),
    imapHost: null,
    imapPort: null,
    imapUsername: null,
    hasImapPassword: false,
    bounceReadingEnabled: false,
    accountAddress: 'owner@studio.example.invalid',
    inboxSyncedAt: null,
    replySync: 'ON',
    updatedAt: '2026-11-19T00:00:00.000Z',
    ...over,
  }) as MailboxDto;

function renderCard(props: Partial<Parameters<typeof MyMailboxCard>[0]> = {}) {
  return render(
    <MyMailboxCard
      mailbox={gmailMailbox()}
      providersAvailable={{ GMAIL: true, MICROSOFT: false, ZOHO: false }}
      companyFallbackAddress={null}
      onChanged={vi.fn()}
      announce={vi.fn()}
      googleClientId={null}
      {...props}
    />
  );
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
  api.oauthStart.mutateAsync.mockResolvedValue({
    url: 'https://accounts.google.example.invalid/auth?state=g1',
  });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('the Google Calendar card under a Google mailbox (INT-02)', () => {
  it('points to Calendar settings, and says the mailbox stays as it is', () => {
    renderCard();
    const card = screen.getByTestId('google-calendar-access');
    expect(card).toHaveTextContent('works with any email provider');
    expect(card).toHaveTextContent('your mailbox stays as it is');
    expect(screen.getByRole('link', { name: 'Open Calendar settings' })).toHaveAttribute(
      'href',
      '/calendar/calendar-settings'
    );
  });

  it('never starts a sign-in itself', () => {
    renderCard();
    expect(screen.queryByRole('button', { name: /Google Calendar/ })).not.toBeInTheDocument();
    expect(api.oauthStart.mutateAsync).not.toHaveBeenCalled();
  });

  it('is not shown for another provider', () => {
    renderCard({ mailbox: gmailMailbox({ kind: 'ZOHO' }) });
    expect(screen.queryByTestId('google-calendar-access')).not.toBeInTheDocument();
  });

  it('is not shown on a broken mailbox, which asks to be reconnected first', () => {
    renderCard({ mailbox: gmailMailbox({ status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED' }) });
    expect(screen.queryByTestId('google-calendar-access')).not.toBeInTheDocument();
  });

  it('has no axe violations', async () => {
    const { container } = renderCard();
    expect((await axe.run(container)).violations).toEqual([]);
  });
});

describe('personal Gmail and a stopped calendar still reach the calendar connection (MVP-013, #1643)', () => {
  const pointsToCalendarSettings = () =>
    expect(screen.getByRole('link', { name: 'Open Calendar settings' })).toHaveAttribute(
      'href',
      '/calendar/calendar-settings'
    );

  it('offers the calendar to personal Gmail, which has no admin-trust card to cover it', () => {
    renderCard({ mailbox: gmailMailbox({ replySync: 'UNAVAILABLE_PERSONAL' }) });
    expect(screen.getByTestId('personal-gmail-notice')).toBeInTheDocument();
    expect(screen.getByTestId('google-calendar-access')).toBeInTheDocument();
    pointsToCalendarSettings();
    expect(api.oauthStart.mutateAsync).not.toHaveBeenCalled();
  });

  it('keeps the way to reconnect for personal Gmail whose calendar Google has stopped', () => {
    renderCard({
      mailbox: gmailMailbox({
        replySync: 'UNAVAILABLE_PERSONAL',
        calendarAccess: 'GRANTED',
        calendarSync: 'NEEDS_RECONNECT',
      } as Partial<MailboxDto>),
    });
    expect(screen.getByTestId('personal-gmail-notice')).toBeInTheDocument();
    pointsToCalendarSettings();
    expect(screen.queryByRole('button', { name: /Google Calendar/ })).not.toBeInTheDocument();
  });

  it('points to Calendar settings next to the admin-trust card, since the calendar no longer depends on the mailbox', () => {
    renderCard({ mailbox: gmailMailbox({ replySync: 'NEEDS_ADMIN_TRUST' }) });
    expect(screen.getByTestId('google-calendar-access')).toBeInTheDocument();
    pointsToCalendarSettings();
  });

  it('is not shown for personal Gmail whose mailbox is broken', () => {
    renderCard({
      mailbox: gmailMailbox({
        replySync: 'UNAVAILABLE_PERSONAL',
        status: 'ERROR',
        lastErrorCode: 'TOKEN_REVOKED',
      }),
    });
    expect(screen.queryByTestId('google-calendar-access')).not.toBeInTheDocument();
  });

  it('has no axe violations for personal Gmail', async () => {
    const { container } = renderCard({
      mailbox: gmailMailbox({ replySync: 'UNAVAILABLE_PERSONAL' }),
    });
    expect((await axe.run(container)).violations).toEqual([]);
  });
});

describe('GoogleCalendarAccess on its own', () => {
  it('is a plain link card', () => {
    render(<GoogleCalendarAccess idPrefix="x" />);
    expect(screen.getByTestId('google-calendar-access')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
