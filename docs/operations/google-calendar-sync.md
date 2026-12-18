# Google Calendar sync (MVP-013, INT-01 to INT-03)

How a user's Google calendar and Aurora's appointments stay in step, who owns a
calendar, what wins when both change, and what the sync costs. The code is in
`apps/api/src/modules/calendar/google-calendar-*.ts`; the connection flow is
`calendar-connection.router.ts`; the Google client is
`packages/adapters/src/calendar/google/client.ts`. The model (one credential,
one calendar per connection) is ADR-090.

## Who owns a calendar

A calendar belongs to a person, so **calendar sync is per user, under that
user's own calendar connection**. It does not depend on their mail.

- The calendar is two rows (ADR-090): a `provider_connections` row (the Google
  credential: encrypted refresh token, granted scopes, Google's account id,
  status) and a `calendar_connections` row (the calendar: sync token, last
  round, lease, failure count, status). A user with a Zoho or Outlook mailbox,
  or none, connects Google Calendar the same way as a Gmail user. The sync never
  reads or writes `email_mailboxes`.
- A user connects it in **Calendar settings, Calendar Integration, Google
  Calendar** (Connect, Reconnect, Disconnect, with a status line). The consent
  asks for identity and `calendar.events` only, never mail.
- Connecting or disconnecting mail does not change the calendar, and the other
  way round. The Google grant is revoked only when neither mail (an active Gmail
  mailbox with the same Google account id) nor the calendar still uses it. Email
  Settings shows a Google Calendar card under a connected Gmail mailbox that
  links to Calendar settings.
- A Gmail connect that grants the calendar permission also records a calendar
  connection from that grant, but only when the user has none at all (not even a
  disconnected one), so people who connect Gmail still get their calendar.
- Phase 1 keeps one two-way Google calendar per user, as a mailbox did:
  connecting a different Google account moves the connection (and its links)
  onto the new credential, retires the old one and starts that account's sync
  over; links under the old account are kept.
- The company mailbox (`TENANT` scope) never has a calendar.
- The sync's identity for a calendar is Google's immutable account id (`sub`,
  stored as `providerAccountId`), never the address, so a renamed address keeps
  its links and a different account starts a clean sync.
- Every query carries the connection's `tenantId`, `userId` and id. Only the
  user's own appointments (`organizerId = userId`) go to Google; events read
  from Google become appointments of that user in that tenant. Private and
  confidential Google events are not copied into Aurora, which is shared with
  the user's team.
- The owner-tenant address allowlist (`mailbox-connect-policy.ts`) applies to
  the connected Google account at connect time, as it does for a mailbox.

## Connect, and re-consent

- "Connect Google Calendar" uses the same OAuth client and redirect address as
  mail (`EMAIL_OAUTH_GOOGLE_*`, `EMAIL_OAUTH_REDIRECT_URI`), with its own
  `oauthStart` and `oauthComplete` (`calendarConnection` router) and its own
  state table (`calendar_oauth_states`, hashed, single use, PKCE). Its state
  starts with `cal_`, so the shared callback page (`/email/oauth/callback`)
  completes the calendar flow and returns to Calendar settings; no new redirect
  address is needed in the Google console.
- A grant without the calendar permission, or without Google's account id, is
  refused and given back at once (nothing is stored).
- Tokens are the mail token store's helper (`getOAuthAccess`) pointed at the
  credential row (`providerConnection`) instead of a mailbox: the encrypted
  refresh token, access tokens refreshed in memory. Calendar sync adds no second
  token mechanism.

## Revoked access

If Google answers that the calendar permission is gone (the user withdrew it in
their Google account), the round marks the connection `status = NEEDS_RECONNECT`
and the sync stops for it. Calendar settings shows the status line with a
**Reconnect Google Calendar** button. Mail is unaffected. A reconnect resets the
status and the sync starts again. A credential with no stored Google account id
is also shown as needing a reconnect until a connect captures one.

## Sync design

One tick in the API process on Railway (the shared background tick, once a
minute; never a Vercel cron) claims the due calendar connections one at a time
with a lease (`FOR UPDATE SKIP LOCKED`), so two replicas never sync one calendar
twice. The claim joins `calendar_connections` to its `provider_connections`
credential, picks one connection in a materialised CTE and updates only that
row. The shorter
`UPDATE ... WHERE id IN (SELECT ... LIMIT 1 FOR UPDATE SKIP LOCKED)` form is run
by Postgres as a join on some plans and then locks every due connection while
the caller syncs only the first, leaving the rest locked for the lease (found by
the real-database test; the Outlook inbox sync and the bounce scan still use
that form).

- Only `ACTIVE` two-way connections whose Google credential is `ACTIVE` and has
  the calendar permission are due. There is no mailbox condition at all. Idle
  accounts cost nothing.
- A connection is due **four minutes** after its last round began. With the
  one-minute tick a round starts 4 to 5 minutes after the last, so a change on
  either side lands inside the five minutes promised.
- **Google to Aurora:** Google's incremental `syncToken`. Only changed events
  come back; the token is kept on the connection
  (`calendar_connections.syncToken`). When Google expires a token (410) the
  round runs a full sync of the next 365 days, and one is run every 30 days so
  events that come into view are read.
- **Aurora to Google:** appointments are written on the next round (at most four
  to five minutes after the edit). The round reads **ids only** of the links
  edited since they were last synced (a database comparison of
  `appointments.updatedAt` against `calendar_event_links.localSyncedAt`), then
  loads and writes just those. It does not re-read every appointment each round.
- Create, patch and delete, at most 50 writes per round; a backlog carries on
  next round.

### Egress per connected calendar per month

Estimates, steady state with no edits (the common case): per round the database
sends the claim row, the connection and credential rows (encrypted token,
scopes, state, about 2 to 3 KB), the release row (about the same) and empty
answers for the link scans, roughly 6 to 8 KB. At one round every 4 to 5 minutes
that is about 9,000 to 10,800 rounds a month, so **about 0.1 GB per connected
calendar per month**. Edits add about 2 KB per edited appointment. Google's side
is not Supabase egress.

Before the ids-only query, the patch step loaded every linked appointment each
round: about 0.6 MB for a calendar of 300 events, about 6 GB a month for one
calendar. That was the one thing that would have broken the 5.5 GB budget.

## Idempotency

- **Event id:** an Aurora appointment is created in Google under an id derived
  from the calendar connection and the appointment (`eventIdFor`, sha-256). The
  migration gave each existing calendar connection its mailbox's id, so the
  event ids of already-synced appointments are unchanged and nothing is created
  twice in Google. Creating again after a lost answer gets Google's 409 and
  finds the same event.
- **Link table:** `calendar_event_links` has
  `UNIQUE (calendarConnectionId, googleAccount, googleEventId)` and
  `UNIQUE (calendarConnectionId, appointmentId)`. (`mailboxId` stays, nullable,
  until the old columns are dropped; new links carry the connection id.) The
  link is written first, `pending`, then settled; an appointment and its link
  are always made in one transaction.
- **Extended properties:** every event Aurora creates carries private extended
  properties `auroraAppointmentId` and `auroraIdempotencyKey` (visible to Aurora
  only, never to guests). If a link is lost, the next read links the event to
  its appointment again instead of importing a second one. An appointment that
  already has a link is not taken: the event is then a copy the user made in
  Google and imports on its own.
- **Echo suppression:** the etag and times kept on a link tell an echo of our
  own write from a real change, so nothing bounces between the two sides.
- No guests are ever written, so Google never emails anyone on the user's
  behalf.

## Conflict rule: last writer wins, by updated time

When an appointment and its event were both changed since the last sync, the
side with the later updated time wins (`appointments.updatedAt` against Google's
`updated`):

- Google newer: its title, description, location and times are written into the
  appointment.
- Aurora newer: the next push sends the appointment over the event.
- A Google change made less than a minute after the appointment's edit does not
  count as the user's (it is the commit of our own write still in flight):
  Aurora keeps it.
- Patches go with `If-Match: <etag>`. If Google answers 412 (the event changed
  since the pull) the round reads the event, applies the same rule and sends
  again over the fresh etag, once. Google's edit is never overwritten blindly.
- A deletion in Google cancels the appointment ("Cancelled in Google Calendar").
  Cancelling or deleting an Aurora appointment deletes the event Aurora made; it
  never deletes an event that came from Google.
- Recurring appointments are not pushed (one row cannot express the series);
  recurring Google events arrive as their expanded instances.

## Retry and backoff

- A failing item (Google refused one event) is counted, remembered on its link
  (`pushAttempts`, `nextPushAt`), and waits 5 minutes after the first failure,
  twice as long each time, up to a day. It is never given up on, and an edit to
  the appointment lets it through straight away.
- A failing round (network, 5xx) backs the whole connection off by 4 minutes
  doubled per failure, capped at 6 hours. A rate limit waits at least as long as
  Google asked. A withdrawn permission is not retried: it becomes the reconnect
  card.
- The adapter retries transient errors inside a call with its own backoff.

## Switches and settings

| what                       | where                                                                                        |
| -------------------------- | -------------------------------------------------------------------------------------------- |
| Google client              | `EMAIL_OAUTH_GOOGLE_CLIENT_ID` and `EMAIL_OAUTH_GOOGLE_CLIENT_SECRET` (already set for mail) |
| redirect address           | `EMAIL_OAUTH_REDIRECT_URI` (shared with mail; the calendar flow is told apart by its state)  |
| token encryption           | `PRISMA_FIELD_ENCRYPTION_KEY` (the credential and the state verifier are encrypted fields)   |
| turn the calendar sync off | `GOOGLE_CALENDAR_SYNC=off` on the API process (mail sync keeps running)                      |
| tick interval              | `EMAIL_INBOX_SYNC_INTERVAL_MS` (default 60000; `0` also stops the calendar sync)             |
| status                     | Calendar settings, Calendar Integration: the Google Calendar status line                     |

The Google Cloud project needs the Calendar API enabled (it is) and
`calendar.events` on the consent screen. The consent screen may stay unverified
for our own accounts.

## Migration and deploy notes (INT-01)

- `20261212090000_provider_and_calendar_connections` is additive. It creates the
  three tables (with row-level security), backfills one credential and one
  calendar connection for every user's own mailbox that was granted the Google
  calendar permission or has event links (a mailbox that is no longer Gmail or
  is disconnected gets a disconnected one, so its links survive), keeping the
  mailbox's id, sync cursor, timestamps, failure count and links, and adds
  `calendar_event_links.calendarConnectionId`. A re-run changes nothing
  (`ON CONFLICT DO NOTHING`). The old `email_mailboxes.calendar*` columns and
  `calendar_event_links.mailboxId` stay for now (their removal is a later
  change, INT-13). A trigger fills `calendarConnectionId` for a link inserted by
  an older API instance during a rolling deploy.
- `20261212090100_provider_and_calendar_connections_validate` validates the
  constraints added `NOT VALID`.
- Apply the migrations before promoting the API. During the overlap an old
  instance may still sync from `email_mailboxes`; set `GOOGLE_CALENDAR_SYNC=off`
  on it, or accept a few minutes of double reads (both directions are
  idempotent, event ids are stable).
- A user whose Gmail was connected between the migration and the new release has
  no calendar connection and connects it once in Calendar settings.
- Real-database proof: `tests/integration/calendar-connections-backfill.test.ts`
  (links and cursors kept, re-run changes nothing) and
  `tests/integration/google-calendar-sync.test.ts` (the sync on the new tables,
  including a user whose mail is Zoho).
