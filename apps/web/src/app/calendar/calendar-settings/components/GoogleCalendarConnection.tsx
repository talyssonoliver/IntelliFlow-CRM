'use client';

/**
 * INT-02: the user's own Google Calendar connection. Connect, Reconnect and Disconnect are separate
 * actions with a status line, and nothing here depends on the user's mailbox: a user whose mail is Zoho
 * or Outlook connects it the same way. The consent asks for identity and calendar events only. The
 * sign-in returns through the shared callback page (/email/oauth/callback), which sends the user back
 * here with a `calendar` result that this card turns into fixed text (the query is never rendered).
 */
import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Button } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { calendarSyncLine } from '@/app/email/email-settings/components/calendar-sync-status';

const SETTINGS_PATH = '/calendar/calendar-settings';

const RESULTS: Record<string, { kind: 'status' | 'alert'; message: string }> = {
  connected: { kind: 'status', message: 'Google Calendar connected.' },
  denied: {
    kind: 'alert',
    message: 'The sign-in was cancelled, so Google Calendar was not connected.',
  },
  'not-allowed': {
    kind: 'alert',
    message: 'This workspace only allows its own address to be connected. Nothing was connected.',
  },
  failed: {
    kind: 'alert',
    message:
      'Google Calendar could not be connected. Allow Aurora to use your calendar when Google asks, then try again.',
  },
};

export function GoogleCalendarConnection() {
  const params = useSearchParams();
  const router = useRouter();
  const overview = trpc.calendarConnection.getMine.useQuery();
  const utils = trpc.useUtils();
  const start = trpc.calendarConnection.oauthStart.useMutation();
  const disconnect = trpc.calendarConnection.disconnect.useMutation();
  const [result, setResult] = useState(() => {
    const key = params.get('calendar');
    return key && Object.hasOwn(RESULTS, key) ? RESULTS[key] : null;
  });
  const [failed, setFailed] = useState<string | null>(null);
  const arrived = useRef(result !== null);
  const noticeRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!arrived.current) return;
    // The query is read once, on arrival: a reload does not repeat the message.
    router.replace(SETTINGS_PATH, { scroll: false });
    noticeRef.current?.focus();
  }, [router]);

  const connect = async () => {
    setFailed(null);
    try {
      const { url } = await start.mutateAsync({ provider: 'GOOGLE' });
      window.location.assign(url);
    } catch {
      setFailed('The Google sign-in could not start. Try again in a moment.');
    }
  };

  const remove = async () => {
    setFailed(null);
    try {
      await disconnect.mutateAsync();
      setResult({ kind: 'status', message: 'Google Calendar disconnected.' });
      await utils.calendarConnection.getMine.invalidate();
    } catch {
      setFailed('Google Calendar could not be disconnected. Reload and try again.');
    }
  };

  const data = overview.data;
  // Until the status is known the card shows neither a state nor a Connect or Disconnect button.
  const known = data !== undefined;
  const state = data?.connection.state ?? 'NOT_CONNECTED';
  const canConnect = data?.googleAvailable === true;
  const busy = start.isPending || disconnect.isPending;
  const message = failed ? { kind: 'alert' as const, message: failed } : result;

  return (
    <section
      aria-labelledby="google-calendar-title"
      className="space-y-3 rounded-lg border border-border bg-muted/40 p-4 text-sm"
      data-testid="google-calendar-connection"
    >
      <div>
        <h4 id="google-calendar-title" className="font-medium text-foreground">
          Google Calendar
        </h4>
        <ConnectionStatus overview={overview} />
      </div>
      {message?.kind === 'alert' && (
        <div
          ref={(node) => {
            noticeRef.current = node;
          }}
          tabIndex={-1}
          role="alert"
          className="text-red-700 dark:text-red-300"
        >
          {message.message}
        </div>
      )}
      {message?.kind === 'status' && (
        <output
          ref={(node) => {
            noticeRef.current = node;
          }}
          tabIndex={-1}
          className="block text-foreground"
        >
          {message.message}
        </output>
      )}
      <div className="flex flex-wrap gap-2">
        {known && state === 'NOT_CONNECTED' && (
          <Button
            type="button"
            size="sm"
            disabled={busy || !canConnect}
            onClick={() => void connect()}
          >
            Connect Google Calendar
          </Button>
        )}
        {known && state === 'NEEDS_RECONNECT' && (
          <Button
            type="button"
            size="sm"
            disabled={busy || !canConnect}
            onClick={() => void connect()}
          >
            Reconnect Google Calendar
          </Button>
        )}
        {known && state !== 'NOT_CONNECTED' && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void remove()}
          >
            Disconnect
          </Button>
        )}
      </div>
      {!canConnect && overview.isSuccess && state !== 'ON' && (
        <p className="text-muted-foreground">Google sign-in is not set up on this server.</p>
      )}
      <p className="text-xs text-muted-foreground">
        Aurora asks only for your Google identity and your calendar events, never your mail. Your
        mailbox is separate: disconnecting one leaves the other connected. Disconnecting deletes the
        sign-in Aurora stored. To remove its access completely, use your Google account's security
        settings.
      </p>
    </section>
  );
}

/** The status line; before the status is known it says so, and after a failed load it offers a retry. */
function ConnectionStatus({
  overview,
}: Readonly<{
  overview: {
    data?: {
      connection: {
        state: 'ON' | 'NEEDS_RECONNECT' | 'NOT_CONNECTED';
        accountAddress: string | null;
        syncedAt: string | null;
      };
    };
    isError: boolean;
    refetch: () => unknown;
  };
}>) {
  const { data } = overview;
  if (data) {
    return (
      <p className="text-muted-foreground" data-testid="google-calendar-status">
        {statusLine(
          data.connection.state,
          data.connection.accountAddress,
          data.connection.syncedAt
        )}
      </p>
    );
  }
  if (overview.isError) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="google-calendar-status">
        <p role="alert" className="text-red-700 dark:text-red-300">
          The Google Calendar status could not be loaded.
        </p>
        <Button type="button" size="sm" variant="outline" onClick={() => void overview.refetch()}>
          Try again
        </Button>
      </div>
    );
  }
  return (
    <p className="text-muted-foreground" data-testid="google-calendar-status">
      Checking Google Calendar...
    </p>
  );
}

function statusLine(
  state: 'ON' | 'NEEDS_RECONNECT' | 'NOT_CONNECTED',
  address: string | null,
  syncedAt: string | null | undefined
): string {
  if (state === 'NOT_CONNECTED') return 'Not connected.';
  const who = address ? ` as ${address}` : '';
  if (state === 'NEEDS_RECONNECT') {
    return `Connected${who}, but Google no longer lets Aurora use your calendar, so nothing is syncing. Reconnect to carry on.`;
  }
  return `Connected${who}. ${calendarSyncLine(syncedAt)}`;
}
