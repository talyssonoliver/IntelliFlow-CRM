# ADR-090: Provider connections: one credential per account, one capability per connection

**Status:** Accepted for Phase 1 (2026-12-11, INT-01 to INT-03). The later
phases of the same model (Outlook, CalDAV, ICS calendars; splitting mail into
senders and syncs) are proposed here and need their own rows.

**Date:** 2026-12-11

**Deciders:** Talysson Oliveira (owner rulings 27/11/2026: "the user must be
able to connect whichever provider he has", each integration separate and never
tied to the sending mailbox; 11/12/2026: rows serve any customer, never a named
one). Plan: `ops/work/aurora/integrations-design-1127.md`, sections 3 and 5.

**Technical Story:** INT-01, INT-02, INT-03 (closes MVP-013)

## Context and problem statement

MVP-013 built the Google Calendar sync on top of the user's Gmail mailbox
(`email_mailboxes`): the calendar's cursor, lease and failure count are columns
of the mailbox row, the sync claims only `kind = 'GMAIL' AND scope = 'USER'`,
and `calendar_event_links` hangs off the mailbox. Consequences (design doc,
section 1):

- a user whose mail is on Zoho, or SMTP, has no calendar at all;
- connecting Google for a calendar would overwrite the mailbox (`kind`, SMTP and
  IMAP state are cleared on connect);
- disconnecting mail revokes the Google grant and takes the calendar with it;
- the Google consent for mail and for calendar cannot be granted apart.

The owner ruled that mail, calendar, sign-in and any later tool are separate
connections, each with any supported provider.

## Decision drivers

- A calendar must never depend on, or change, the user's mailbox.
- No data loss: existing Google calendar users keep every link and sync cursor,
  and Aurora does not create their events a second time in Google.
- Additive migration, applied before the code that uses it; old columns stay for
  one release so the release can be rolled back.
- Secrets encrypted at rest, never returned, never logged; tenant isolation on
  every new key.
- Reuse the OAuth helpers already built (PKCE, token refresh, revoke), do not
  fork them.
- Leave room for Outlook, CalDAV and ICS calendars and for mail, without another
  data migration.

## Considered options

1. **Keep the calendar on the mailbox and add a second mailbox.** Rejected: the
   mailbox is one per user by a unique index (C1), and the calendar would still
   change when mail changes.
2. **One `calendar_connections` table holding credential and sync state.**
   Smallest change, but mail would later need its own credential table, and a
   Google account used for both would hold two copies with no common owner.
3. **Two tables: `provider_connections` (the credential) and
   `calendar_connections` (the calendar and its sync state)**, as the design
   doc's section 3. Chosen.
4. **Buy a connector platform (Nylas, Nango, Composio).** Not chosen (design doc
   section 4: no vendor fee until a trigger; a `broker` column keeps the seam).

## Decision outcome

Chosen: option 3.

- **Identity is never a connection.** Sign-in stays in Supabase.
- `provider_connections`: tenant, scope (`USER`, later `TENANT`), user, provider
  (`GOOGLE`, `MICROSOFT`, `ZOHO`, `IMAP_SMTP`, `CALDAV`, `ICS`, `RESEND`; Phase
  1 writes `GOOGLE`), auth type, the account's address and stable id, API host,
  encrypted refresh token, granted scopes, status (`ACTIVE`, `NEEDS_RECONNECT`,
  `DISCONNECTED`), token version, and `broker` (`SELF`) with a broker reference.
  Unique per owner, provider and account. Field encryption covers `refreshToken`
  (`ENCRYPTED_FIELDS`).
- `calendar_connections`: tenant, user, the provider connection (composite key,
  so it cannot cross tenants), external calendar id (`primary`), mode
  (`TWO_WAY`, `BUSY_ONLY`), status, the sync token, last sync, next sync, lease
  and failure count. At most one `TWO_WAY` connection per user (partial unique
  index), so there is one write target.
- `calendar_oauth_states`: single-use PKCE state of a calendar connect, separate
  from the mailbox connect's states, so the two flows never consume each other's
  rows.
- `calendar_event_links` gets a nullable `calendarConnectionId`; `mailboxId`
  becomes nullable and its foreign key becomes
  `ON DELETE SET NULL ("mailboxId")`: deleting a mailbox no longer deletes the
  calendar's links. Unique keys on
  `(calendarConnectionId, googleAccount, googleEventId)` and
  `(calendarConnectionId, appointmentId)` keep the sync idempotent.
- All three new tables have row-level security
  (`tenantId = current_setting('app.current_tenant_id', true)`), the repo's
  existing pattern.
- **One grant, several capabilities.** A Google grant that mail and calendar
  both use is revoked only when nothing else uses it: disconnecting mail leaves
  the calendar working, and disconnecting the calendar leaves mail working.
- **Phase 1 allows one Google calendar connection per user** (the `TWO_WAY`
  index). Connecting a different Google account replaces the user's calendar
  account, as reconnecting a mailbox to another account did; the sync keys its
  state by Google's immutable account id, so the earlier account's links are
  kept and used again if it returns. Several calendars per user is a later
  widening (drop the index, choose the write target) and needs no migration of
  data.

### Migration with no data loss

Expand, backfill, switch, contract in a later release.

1. Migration `20261212090000_provider_and_calendar_connections` adds the tables
   and columns. Nothing is dropped.
2. It backfills in SQL: for each user's mailbox that is, or was, a Google
   calendar (a Gmail mailbox with the calendar permission, or any mailbox that
   has links) it creates one provider connection and one calendar connection
   **with the mailbox's id**. The same id keeps every link pointing at it
   (`calendarConnectionId = mailboxId`) and keeps the Google event ids Aurora
   created (they are derived from it) unchanged. Cursor, time stamps and failure
   count are copied, the lease is not. The block is idempotent.
3. Credentials are copied as stored. The field encryption is AES-256-GCM with
   one key and no table or column in its additional data, so the copied
   ciphertext decrypts exactly as the source does. Only a connected Gmail
   mailbox has its token copied; a row reused for another provider has none.
4. The calendar sync (claim, pull, push, DTO, reconnect card) reads only the new
   tables in the same release. The old columns stay unread for one release.
5. A trigger fills `calendarConnectionId` for a link the previous release
   inserts under a mailbox that has a connection, so a rolling deploy cannot
   create an event twice.
6. INT-13 (a later release) drops the old mailbox calendar columns, `mailboxId`
   on links, and the trigger, after: row counts match, no link without a
   calendar connection.

Mail moves to the same connections later (INT-07), reusing the ids as the design
doc says; nothing in this ADR changes mail.

### Positive consequences

- A user with a Zoho or SMTP mailbox can connect Google Calendar, and the
  mailbox row is not touched.
- A calendar can fail, be revoked or be disconnected without mail noticing.
- Adding Outlook or CalDAV calendars is a new adapter and new rows, not a schema
  change.

### Negative consequences and risks

- Two places hold the same Google grant while mail still uses its own copy: a
  user who revokes Aurora in their Google account loses both, and reconnects
  each. Mail's own reconnect flow is unchanged.
- A new Google mail connect that granted the calendar permission also records a
  calendar connection from that grant (when the user has none), so people who
  connect Gmail still get their calendar without a second step. Disconnecting
  the calendar afterwards is respected: it is not recreated by a later mail
  connect.
- Users whose Gmail was connected between the migration and the new release have
  no calendar connection and connect it once in Calendar settings.

## Related

- ADR-024 (two-way sync with webhooks and reconciliation), ADR-085 (user mailbox
  sending: unchanged, still one mailbox per user for mail).
- `docs/operations/google-calendar-sync.md`.
