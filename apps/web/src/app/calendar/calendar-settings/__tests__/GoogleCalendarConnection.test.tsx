/**
 * @vitest-environment jsdom
 *
 * INT-02: Connect, Reconnect and Disconnect are separate actions with a status line, independent of
 * the user's mailbox. The sign-in result comes back as a fixed message and the query is cleared.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import axe from 'axe-core';

const nav = vi.hoisted(() => ({ params: new URLSearchParams(), replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
  useRouter: () => ({ replace: nav.replace }),
}));
const api = vi.hoisted(() => ({
  overview: { data: undefined as any, isSuccess: true, isError: false, refetch: vi.fn() },
  start: { mutateAsync: vi.fn(), isPending: false },
  disconnect: { mutateAsync: vi.fn(), isPending: false },
  invalidate: vi.fn(),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ calendarConnection: { getMine: { invalidate: api.invalidate } } }),
    calendarConnection: {
      getMine: { useQuery: () => api.overview },
      oauthStart: { useMutation: () => api.start },
      disconnect: { useMutation: () => api.disconnect },
    },
  },
}));

import { GoogleCalendarConnection } from '../components/GoogleCalendarConnection';

const overview = (
  state: 'ON' | 'NEEDS_RECONNECT' | 'NOT_CONNECTED',
  over: Record<string, unknown> = {}
) => ({
  connection: {
    state,
    provider: state === 'NOT_CONNECTED' ? null : 'GOOGLE',
    accountAddress: state === 'NOT_CONNECTED' ? null : 'owner@studio.example.invalid',
    syncedAt: state === 'ON' ? '2026-11-20T10:30:00.000Z' : null,
  },
  googleAvailable: true,
  ...over,
});

const assign = vi.fn();
const originalLocation = window.location;

function show(state: 'ON' | 'NEEDS_RECONNECT' | 'NOT_CONNECTED', query = '', over = {}) {
  nav.params = new URLSearchParams(query);
  api.overview.data = overview(state, over);
  return render(<GoogleCalendarConnection />);
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, assign },
  });
  api.start.mutateAsync.mockResolvedValue({ url: 'https://accounts.example.invalid/auth' });
  api.disconnect.mutateAsync.mockResolvedValue({ disconnected: true });
});

afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
});

describe('the status line and the actions', () => {
  it('offers only Connect when nothing is connected', () => {
    show('NOT_CONNECTED');
    expect(screen.getByTestId('google-calendar-status')).toHaveTextContent('Not connected.');
    expect(screen.getByRole('button', { name: 'Connect Google Calendar' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Disconnect' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reconnect/ })).not.toBeInTheDocument();
  });

  it('says what syncs and when, with Disconnect only, when it is on', () => {
    show('ON');
    const line = screen.getByTestId('google-calendar-status');
    expect(line).toHaveTextContent('Connected as owner@studio.example.invalid.');
    expect(line).toHaveTextContent('Last synced');
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
    expect(
      screen.queryByRole('button', { name: /Connect Google Calendar/ })
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reconnect/ })).not.toBeInTheDocument();
  });

  it('says why nothing syncs and offers Reconnect and Disconnect', () => {
    show('NEEDS_RECONNECT');
    expect(screen.getByTestId('google-calendar-status')).toHaveTextContent(
      'no longer lets Aurora use your calendar'
    );
    expect(screen.getByRole('button', { name: 'Reconnect Google Calendar' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeEnabled();
  });

  it('states what it asks for, and that mail is separate', () => {
    show('NOT_CONNECTED');
    const card = screen.getByTestId('google-calendar-connection');
    expect(card).toHaveTextContent(
      'asks only for your Google identity and your calendar events, never your mail'
    );
    expect(card).toHaveTextContent('disconnecting one leaves the other connected');
  });

  it('says that access is ended in the Google account, since Aurora never revokes the grant', () => {
    show('ON');
    expect(screen.getByTestId('google-calendar-connection')).toHaveTextContent(
      "use your Google account's security settings"
    );
  });

  it('cannot connect when Google is not set up on this server, and says so', () => {
    show('NOT_CONNECTED', '', { googleAvailable: false });
    expect(screen.getByRole('button', { name: 'Connect Google Calendar' })).toBeDisabled();
    expect(screen.getByText('Google sign-in is not set up on this server.')).toBeInTheDocument();
  });

  it('does not say "Not connected" while the status is still loading, and offers no action', () => {
    nav.params = new URLSearchParams();
    api.overview.data = undefined;
    api.overview.isSuccess = false;
    render(<GoogleCalendarConnection />);

    expect(screen.getByTestId('google-calendar-status')).toHaveTextContent('Checking');
    expect(screen.queryByText('Not connected.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    api.overview.isSuccess = true;
  });

  it('says the status could not be loaded, and retries', () => {
    nav.params = new URLSearchParams();
    api.overview.data = undefined;
    api.overview.isSuccess = false;
    api.overview.isError = true;
    render(<GoogleCalendarConnection />);

    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(screen.queryByText('Not connected.')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Connect Google Calendar/ })
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(api.overview.refetch).toHaveBeenCalledTimes(1);
    api.overview.isSuccess = true;
    api.overview.isError = false;
  });

  it('has no axe violations', async () => {
    const { container } = show('NEEDS_RECONNECT');
    expect((await axe.run(container)).violations).toEqual([]);
  });
});

describe('connect, reconnect and disconnect', () => {
  it('Connect starts the calendar sign-in and goes to Google', async () => {
    show('NOT_CONNECTED');
    fireEvent.click(screen.getByRole('button', { name: 'Connect Google Calendar' }));
    await waitFor(() =>
      expect(assign).toHaveBeenCalledWith('https://accounts.example.invalid/auth')
    );
    expect(api.start.mutateAsync).toHaveBeenCalledWith({ provider: 'GOOGLE' });
  });

  it('Reconnect starts the same sign-in', async () => {
    show('NEEDS_RECONNECT');
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect Google Calendar' }));
    await waitFor(() => expect(assign).toHaveBeenCalled());
  });

  it('says so when the sign-in cannot start', async () => {
    api.start.mutateAsync.mockRejectedValueOnce(new Error('no'));
    show('NOT_CONNECTED');
    fireEvent.click(screen.getByRole('button', { name: 'Connect Google Calendar' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not start');
    expect(assign).not.toHaveBeenCalled();
  });

  it('Disconnect asks the server, refreshes the status and says it is done', async () => {
    show('ON');
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(api.invalidate).toHaveBeenCalled());
    expect(api.disconnect.mutateAsync).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Google Calendar disconnected.');
  });

  it('says so when Disconnect fails', async () => {
    api.disconnect.mutateAsync.mockRejectedValueOnce(new Error('no'));
    show('ON');
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be disconnected');
  });

  it('disables the buttons while a request is running', () => {
    api.start.isPending = true;
    show('NEEDS_RECONNECT');
    expect(screen.getByRole('button', { name: 'Reconnect Google Calendar' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeDisabled();
    api.start.isPending = false;
  });
});

describe('coming back from Google', () => {
  it.each([
    ['connected', 'status', 'Google Calendar connected.'],
    ['denied', 'alert', 'was cancelled'],
    ['not-allowed', 'alert', 'only allows its own address'],
    ['failed', 'alert', 'could not be connected'],
  ])('shows the fixed message for ?calendar=%s and clears the query', (key, role, text) => {
    show('NOT_CONNECTED', `calendar=${key}`);
    expect(screen.getByRole(role)).toHaveTextContent(text);
    expect(nav.replace).toHaveBeenCalledWith('/calendar/calendar-settings', { scroll: false });
  });

  it('never renders what the query says, and does not clear a query it did not read', () => {
    show('NOT_CONNECTED', 'calendar=%3Cscript%3E');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(nav.replace).not.toHaveBeenCalled();
  });
});
