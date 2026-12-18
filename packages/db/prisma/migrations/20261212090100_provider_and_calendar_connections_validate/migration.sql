-- INT-01: validate the constraints added NOT VALID in 20261211100000_provider_and_calendar_connections.
--
-- Class A: VALIDATE CONSTRAINT scans the table under a SHARE UPDATE EXCLUSIVE lock only, so reads and
-- writes keep going. Every row passes: the previous migration gave each link a connection (or left it
-- with its mailbox, which the owner check accepts), and the foreign keys point at rows that exist.
-- Run in its own migration (own transaction) so the previous migration's locks are not held through the
-- scan (PG-207 pattern, see 20261020120310).
--
-- Recovery plan: forward-only; a failed validation leaves the constraint NOT VALID (still enforced for
-- new rows) and changes no data. If this file fails, `prisma migrate deploy` stops here and refuses later
-- deploys: fix the cause, then `prisma migrate resolve --rolled-back
-- 20261211100100_provider_and_calendar_connections_validate` and run `prisma migrate deploy` again.

-- VALIDATE only waits behind autovacuum or another VALIDATE; cap that wait.
SET lock_timeout = '30s';

ALTER TABLE "calendar_event_links" VALIDATE CONSTRAINT "calendar_event_links_tenantId_mailboxId_fkey";
ALTER TABLE "calendar_event_links" VALIDATE CONSTRAINT "calendar_event_links_tenantId_calendarConnectionId_fkey";
ALTER TABLE "calendar_event_links" VALIDATE CONSTRAINT "calendar_event_links_owner_check";

RESET lock_timeout;
