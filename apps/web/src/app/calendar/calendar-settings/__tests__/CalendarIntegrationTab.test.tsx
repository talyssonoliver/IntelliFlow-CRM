import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('@intelliflow/ui', () => ({
  Card: ({ children, className }: any) => <div className={className}>{children}</div>,
  Label: ({ children, htmlFor }: any) => <label htmlFor={htmlFor}>{children}</label>,
  Switch: ({ checked, onCheckedChange, id }: any) => (
    <button
      role="switch"
      id={id}
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      data-testid={`switch-${id}`}
    >
      {checked ? 'On' : 'Off'}
    </button>
  ),
  Select: ({ children, value, onValueChange }: any) => (
    <select value={value ?? ''} onChange={(e) => onValueChange(e.target.value || null)}>
      {children}
    </select>
  ),
  SelectContent: ({ children }: any) => <>{children}</>,
  SelectItem: ({ children, value }: any) => <option value={value}>{children}</option>,
  SelectTrigger: ({ children, id }: any) => <div id={id}>{children}</div>,
  SelectValue: ({ placeholder }: any) => <span>{placeholder}</span>,
}));

vi.mock('../components/GoogleCalendarConnection', () => ({
  GoogleCalendarConnection: () => <div data-testid="google-calendar-connection" />,
}));

import { CalendarIntegrationTab } from '../components/CalendarIntegrationTab';
import type { CalendarIntegrationSettings } from '../components/CalendarIntegrationTab';

const mockCalendars = [
  { id: 'cal_1', name: 'Work Calendar' },
  { id: 'cal_2', name: 'Personal' },
];

const defaultSettings: CalendarIntegrationSettings = {
  primaryCalendarId: null,
  syncExternalCalendars: false,
};

describe('CalendarIntegrationTab', () => {
  let onSettingsChange: any;

  beforeEach(() => {
    vi.clearAllMocks();
    onSettingsChange = vi.fn();
  });

  it('renders Calendar Integration heading', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByText('Calendar Integration')).toBeInTheDocument();
  });

  it('renders sync external calendars toggle', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByRole('switch')).toBeInTheDocument();
  });

  it('sync toggle reflects syncExternalCalendars=false', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
  });

  it('sync toggle reflects syncExternalCalendars=true', () => {
    render(
      <CalendarIntegrationTab
        settings={{ ...defaultSettings, syncExternalCalendars: true }}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });

  it('renders available calendars in selector', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByText('Work Calendar')).toBeInTheDocument();
    expect(screen.getByText('Personal')).toBeInTheDocument();
  });

  it('renders empty state when no calendars available', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={[]}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByText(/no calendars/i)).toBeInTheDocument();
  });

  it('shows the firm timezone as text, not as an editable field (PG-202)', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    expect(screen.getByText(/Firm timezone: Europe\/London/)).toBeInTheDocument();
    expect(screen.queryByText('Default Timezone')).not.toBeInTheDocument();
  });

  it('toggling sync calls onSettingsChange', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="Europe/London"
      />
    );
    fireEvent.click(screen.getByRole('switch'));
    expect(onSettingsChange).toHaveBeenCalledOnce();
    expect(onSettingsChange.mock.calls[0][0].syncExternalCalendars).toBe(true);
  });

  // ── Timezone moved to Availability (PG-202, owner Q2) ────

  it('links to Availability for working hours, buffers and timezone', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={[]}
        firmTimezone={null}
      />
    );
    const link = screen.getByRole('link', {
      name: 'Manage working hours, buffers and timezone in Availability',
    });
    expect(link).toHaveAttribute('href', '/calendar/availability');
    // Only the primary-calendar select could render a combobox, and with no calendars there is none.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByText(/Firm timezone:/)).not.toBeInTheDocument();
  });

  it('keeps exactly one switch (sync) on the tab', () => {
    render(
      <CalendarIntegrationTab
        settings={defaultSettings}
        onSettingsChange={onSettingsChange}
        availableCalendars={mockCalendars}
        firmTimezone="UTC"
      />
    );
    expect(screen.getAllByRole('switch')).toHaveLength(1);
  });
});
