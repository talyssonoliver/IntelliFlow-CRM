/**
 * @vitest-environment jsdom
 *
 * INT-02: back from the Google sign-in the user must land on the calendar tab, where the result is
 * shown. The tabs here unmount an inactive panel, as the real ones do, so a result message in a tab
 * that is not open is never rendered.
 */
import { createContext, useContext, useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

const nav = vi.hoisted(() => ({ params: new URLSearchParams() as URLSearchParams | null }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/lib/auth/AuthContext', () => ({
  useRequireAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));
vi.mock('@/providers/TimezoneProvider', () => ({
  useTimezoneContext: () => ({ timezone: 'UTC' }),
}));
vi.mock('@/components/shared/page-header', () => ({ Breadcrumbs: () => null }));
// One stable result object: the page copies the query data into state, so a new object each render loops.
const settings = vi.hoisted(() => ({
  data: {
    defaultDurationMinutes: 30,
    minDurationMinutes: 5,
    maxDurationMinutes: 480,
    defaultBufferBeforeMinutes: 0,
    defaultBufferAfterMinutes: 0,
    defaultReminderMinutes: 15,
    primaryCalendarId: null,
    syncExternalCalendars: false,
    defaultTimezone: 'UTC',
    updatedAt: new Date(0),
  },
  none: { mutateAsync: vi.fn(), isPending: false },
  calendars: { data: [] },
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    appointmentSettings: {
      get: { useQuery: () => settings },
      update: { useMutation: () => settings.none },
      resetToDefaults: { useMutation: () => settings.none },
    },
    calendar: { list: { useQuery: () => settings.calendars } },
    useUtils: () => ({ appointmentSettings: { get: { invalidate: vi.fn() } } }),
  },
}));
vi.mock('../components/DurationDefaultsTab', () => ({
  DurationDefaultsTab: () => <div data-testid="duration-panel" />,
}));
vi.mock('../components/BufferRemindersTab', () => ({
  BufferRemindersTab: () => <div data-testid="reminders-panel" />,
}));
vi.mock('../components/CalendarIntegrationTab', () => ({
  CalendarIntegrationTab: () => <div data-testid="calendar-panel" />,
}));

const TabsState = createContext<string>('');
vi.mock('@intelliflow/ui', () => ({
  toast: vi.fn(),
  Card: ({ children }: any) => <div>{children}</div>,
  Button: ({ children, ...props }: any) => <button {...props}>{children}</button>,
  ConfirmationDialog: () => null,
  Tabs: ({ defaultValue, children }: any) => {
    const [value] = useState<string>(defaultValue);
    return <TabsState.Provider value={value}>{children}</TabsState.Provider>;
  },
  TabsList: ({ children }: any) => <div role="tablist">{children}</div>,
  TabsTrigger: ({ children }: any) => <button role="tab">{children}</button>,
  TabsContent: function TabsContent({ value, children }: any) {
    return useContext(TabsState) === value ? <div>{children}</div> : null;
  },
}));

import CalendarSettingsContent from '../CalendarSettingsContent';

beforeEach(() => {
  nav.params = new URLSearchParams();
});

describe('opening the calendar settings', () => {
  it('starts on the first tab', () => {
    render(<CalendarSettingsContent />);

    expect(screen.getByTestId('duration-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('calendar-panel')).not.toBeInTheDocument();
  });

  it('starts on the first tab when the query is not available', () => {
    nav.params = null;

    render(<CalendarSettingsContent />);

    expect(screen.getByTestId('duration-panel')).toBeInTheDocument();
  });

  it.each(['connected', 'denied', 'not-allowed', 'failed'])(
    'opens the calendar tab when the Google sign-in comes back with %s',
    (result) => {
      nav.params = new URLSearchParams({ calendar: result });

      render(<CalendarSettingsContent />);

      expect(screen.getByTestId('calendar-panel')).toBeInTheDocument();
      expect(screen.queryByTestId('duration-panel')).not.toBeInTheDocument();
    }
  );
});
