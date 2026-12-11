'use client';

/**
 * INT-02: the Google calendar is its own connection, set up under Calendar settings, so this card in
 * Email Settings only points there. It is shown under a connected Google mailbox, whatever the
 * calendar's state: connecting, reconnecting and disconnecting the calendar never change the mailbox.
 */
import Link from 'next/link';

export const CALENDAR_SETTINGS_PATH = '/calendar/calendar-settings';

export function GoogleCalendarAccess({ idPrefix }: Readonly<{ idPrefix: string }>) {
  const titleId = `${idPrefix}-calendar-access-title`;
  return (
    <section
      aria-labelledby={titleId}
      className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm"
      data-testid="google-calendar-access"
    >
      <h3 id={titleId} className="font-medium text-foreground">
        Google Calendar
      </h3>
      <p className="text-muted-foreground">
        Your calendar is connected separately from your mailbox, and works with any email provider.
        Connect, reconnect or disconnect it in Calendar settings; your mailbox stays as it is.
      </p>
      <Link
        href={CALENDAR_SETTINGS_PATH}
        className="inline-block font-medium text-primary underline underline-offset-4"
      >
        Open Calendar settings
      </Link>
    </section>
  );
}
