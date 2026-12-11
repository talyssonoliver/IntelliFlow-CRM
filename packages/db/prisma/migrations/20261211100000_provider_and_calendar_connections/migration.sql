-- INT-01 (ADR-090): provider connections and calendar connections, with a backfill of the Google
-- calendar users that exist today (MVP-013 kept the calendar on the user's Gmail mailbox row).
--
-- Class A (ADR-069 / docs/operations/agent-autonomy-policy.md) in effect, with the steps beyond pure
-- additive flagged for the SQL reviewer:
--   * THREE NEW tables, each with its own constraints, indexes and row-level security policy:
--     "provider_connections" (one credential at a provider), "calendar_connections" (a user's calendar
--     and the sync's state for it) and "calendar_oauth_states" (single-use connect state).
--   * "calendar_event_links": ONE nullable column added ("calendarConnectionId"), "mailboxId" made
--     nullable (DROP NOT NULL is metadata only), the composite FK to email_mailboxes replaced by the same
--     FK with ON DELETE SET NULL ("mailboxId") instead of CASCADE (deleting a mailbox must not delete the
--     calendar's links), and two unique indexes added (built over a small table).
--   * NOTHING is dropped or rewritten in "email_mailboxes": its calendar columns stay, unread after
--     INT-03, for one release (rollback). INT-13 removes them.
--   * Backfill (below): for every USER mailbox that is, or was, a Google calendar (a Gmail mailbox with
--     the calendar permission, or any mailbox that has links), one provider connection and one calendar
--     connection are created WITH THE ID OF THE MAILBOX. The same id keeps every link pointing at it
--     (calendarConnectionId = mailboxId) and keeps the Google event ids Aurora created (derived from
--     it) unchanged, so nothing is created twice in Google. The sync cursor, its time stamps and the
--     failure count are copied; the lease is not. The statement is idempotent: running it again changes
--     nothing (ON CONFLICT DO NOTHING; the link update only touches links without a connection).
--   * Credentials: the encrypted refresh token is copied as stored. The field encryption is AES-256-GCM
--     with one key and no table or column in its additional data (packages/db/src/field-encryption.ts),
--     so the copied text decrypts exactly as the source did, and a row still stored as plain text (from
--     before the encryption existed) stays as it was and is encrypted on its next write, as before.
--     Only a Gmail mailbox that is connected has its token copied; a mailbox row that was reused for
--     another provider or disconnected has none (its token is not Google's), and its calendar is
--     DISCONNECTED until the user connects it.
--
-- Recovery plan: forward-only. Operational rollback = GOOGLE_CALENDAR_SYNC=off and the previous API
-- release, which still reads the untouched email_mailboxes columns. A down-migration (DROP TABLE x3,
-- DROP COLUMN, restoring NOT NULL and the CASCADE FK) is Class C - human-only, never autonomous.
--
-- Production applies only through the gated `prisma migrate deploy` workflow, BEFORE the API that reads
-- these tables is promoted. The FK additions on the existing table are NOT VALID here and validated in
-- 20261211100100_provider_and_calendar_connections_validate.

SET lock_timeout = '30s';

-- ── provider_connections ──────────────────────────────────────────────────
CREATE TABLE "provider_connections" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "scope" VARCHAR(10) NOT NULL DEFAULT 'USER',
    "userId" TEXT,
    "provider" VARCHAR(16) NOT NULL,
    "authType" VARCHAR(10) NOT NULL DEFAULT 'OAUTH2',
    "accountAddress" VARCHAR(320),
    "providerAccountId" VARCHAR(255),
    "apiHost" VARCHAR(253),
    "refreshToken" TEXT,
    "grantedScopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "lastErrorCode" VARCHAR(32),
    "tokenVersion" INTEGER NOT NULL DEFAULT 0,
    "broker" VARCHAR(16) NOT NULL DEFAULT 'SELF',
    "brokerRef" VARCHAR(255),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "provider_connections_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "provider_connections_scope_check" CHECK ("scope" IN ('USER', 'TENANT')),
    -- A USER connection belongs to a user; a TENANT one to nobody in particular (same rule as mailboxes).
    CONSTRAINT "provider_connections_scope_user_check" CHECK (("scope" = 'USER') = ("userId" IS NOT NULL)),
    CONSTRAINT "provider_connections_provider_check" CHECK (
        "provider" IN ('GOOGLE', 'MICROSOFT', 'ZOHO', 'IMAP_SMTP', 'CALDAV', 'ICS', 'RESEND')
    ),
    CONSTRAINT "provider_connections_authType_check" CHECK (
        "authType" IN ('OAUTH2', 'BASIC', 'URL', 'API_KEY')
    ),
    CONSTRAINT "provider_connections_status_check" CHECK (
        "status" IN ('ACTIVE', 'NEEDS_RECONNECT', 'DISCONNECTED')
    ),
    CONSTRAINT "provider_connections_broker_check" CHECK ("broker" IN ('SELF')),
    CONSTRAINT "provider_connections_tokenVersion_check" CHECK ("tokenVersion" >= 0),
    -- An active connection holds a credential; a disconnected one holds none.
    CONSTRAINT "provider_connections_active_credential_check" CHECK (
        "status" <> 'ACTIVE' OR "authType" <> 'OAUTH2' OR "refreshToken" IS NOT NULL
    ),
    CONSTRAINT "provider_connections_disconnected_credential_check" CHECK (
        "status" <> 'DISCONNECTED' OR "refreshToken" IS NULL
    )
);

CREATE UNIQUE INDEX "provider_connections_tenantId_id_key" ON "provider_connections"("tenantId", "id");
CREATE INDEX "provider_connections_tenantId_userId_idx" ON "provider_connections"("tenantId", "userId");
-- One connection per owner, provider and account (SQL-only: Prisma cannot express a partial index).
CREATE UNIQUE INDEX "provider_connections_owner_provider_account_key"
    ON "provider_connections"("tenantId", "userId", "provider", "providerAccountId")
    WHERE "providerAccountId" IS NOT NULL;

ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- users has no ("tenantId","id") unique, so this is a plain FK; the API sets "userId" only from the
-- authenticated user of the same tenant (as for email_mailboxes).
ALTER TABLE "provider_connections" ADD CONSTRAINT "provider_connections_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── calendar_connections ──────────────────────────────────────────────────
CREATE TABLE "calendar_connections" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "externalCalendarId" VARCHAR(255) NOT NULL DEFAULT 'primary',
    "mode" VARCHAR(10) NOT NULL DEFAULT 'TWO_WAY',
    "status" VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
    "syncToken" TEXT,
    "syncedAt" TIMESTAMP(3),
    "nextSyncAt" TIMESTAMP(3),
    "lockedUntil" TIMESTAMP(3),
    "failureCount" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "calendar_connections_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "calendar_connections_mode_check" CHECK ("mode" IN ('TWO_WAY', 'BUSY_ONLY')),
    CONSTRAINT "calendar_connections_status_check" CHECK (
        "status" IN ('ACTIVE', 'NEEDS_RECONNECT', 'DISCONNECTED')
    ),
    CONSTRAINT "calendar_connections_failureCount_check" CHECK ("failureCount" >= 0)
);

CREATE UNIQUE INDEX "calendar_connections_tenantId_id_key" ON "calendar_connections"("tenantId", "id");
CREATE UNIQUE INDEX "calendar_connections_tenantId_connectionId_externalCalendar_key"
    ON "calendar_connections"("tenantId", "connectionId", "externalCalendarId");
CREATE INDEX "calendar_connections_tenantId_userId_idx" ON "calendar_connections"("tenantId", "userId");
CREATE INDEX "calendar_connections_status_nextSyncAt_idx" ON "calendar_connections"("status", "nextSyncAt");
-- One two-way write target per user (SQL-only).
CREATE UNIQUE INDEX "calendar_connections_one_two_way_per_user_key"
    ON "calendar_connections"("tenantId", "userId") WHERE "mode" = 'TWO_WAY';

ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
-- Composite, so a calendar can only use a connection of its own tenant.
ALTER TABLE "calendar_connections" ADD CONSTRAINT "calendar_connections_tenantId_connectionId_fkey"
    FOREIGN KEY ("tenantId", "connectionId") REFERENCES "provider_connections"("tenantId", "id")
    ON DELETE CASCADE ON UPDATE CASCADE;

-- ── calendar_oauth_states ─────────────────────────────────────────────────
CREATE TABLE "calendar_oauth_states" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "provider" VARCHAR(16) NOT NULL,
    "stateHash" VARCHAR(64) NOT NULL,
    "codeVerifier" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "calendar_oauth_states_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "calendar_oauth_states_provider_check" CHECK ("provider" IN ('GOOGLE')),
    CONSTRAINT "calendar_oauth_states_stateHash_check" CHECK ("stateHash" ~ '^[0-9a-f]{64}$')
);

CREATE UNIQUE INDEX "calendar_oauth_states_stateHash_key" ON "calendar_oauth_states"("stateHash");
CREATE INDEX "calendar_oauth_states_tenantId_userId_idx" ON "calendar_oauth_states"("tenantId", "userId");
CREATE INDEX "calendar_oauth_states_expiresAt_idx" ON "calendar_oauth_states"("expiresAt");

ALTER TABLE "calendar_oauth_states" ADD CONSTRAINT "calendar_oauth_states_tenantId_fkey"
    FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ── calendar_event_links: the new column, before the backfill that fills it ──
ALTER TABLE "calendar_event_links" ADD COLUMN "calendarConnectionId" TEXT;
ALTER TABLE "calendar_event_links" ALTER COLUMN "mailboxId" DROP NOT NULL;

-- ── Backfill: provider and calendar connections from Google calendar mailboxes ──
-- Which mailboxes: a user's own mailbox that is a Gmail mailbox with the calendar permission, or that has
-- links (a row reused for another provider keeps the links of the Google calendar it once had; they need
-- a connection to live under). The calendar permission is read as the code does (hasGoogleCalendar): the
-- last path segment of a granted scope is "calendar.events" or "calendar".
-- BACKFILL-BEGIN (the real-database test runs exactly this block, twice)
INSERT INTO "provider_connections" (
    "id", "tenantId", "scope", "userId", "provider", "authType", "accountAddress", "providerAccountId",
    "refreshToken", "grantedScopes", "status", "lastErrorCode", "createdAt", "updatedAt"
)
SELECT
    m."id", m."tenantId", 'USER', m."userId", 'GOOGLE', 'OAUTH2',
    CASE WHEN m."kind" = 'GMAIL' THEN m."accountAddress" END,
    CASE WHEN m."kind" = 'GMAIL' THEN m."oauthAccountId" END,
    CASE WHEN m."kind" = 'GMAIL' AND m."status" <> 'DISCONNECTED' THEN m."refreshToken" END,
    CASE WHEN m."kind" = 'GMAIL' AND m."status" <> 'DISCONNECTED' THEN m."grantedScopes" ELSE ARRAY[]::TEXT[] END,
    CASE
        WHEN m."kind" <> 'GMAIL' OR m."status" = 'DISCONNECTED' OR m."refreshToken" IS NULL THEN 'DISCONNECTED'
        WHEN m."status" = 'ERROR' THEN 'NEEDS_RECONNECT'
        ELSE 'ACTIVE'
    END,
    CASE WHEN m."kind" = 'GMAIL' AND m."status" = 'ERROR' THEN m."lastErrorCode" END,
    m."createdAt", CURRENT_TIMESTAMP
FROM "email_mailboxes" m
WHERE m."scope" = 'USER' AND m."userId" IS NOT NULL
  AND (
    (m."kind" = 'GMAIL' AND EXISTS (
        SELECT 1 FROM unnest(m."grantedScopes") AS s
        WHERE lower(regexp_replace(s, '/$', '')) ~ '(^|/)calendar(\.events)?$'
    ))
    OR EXISTS (SELECT 1 FROM "calendar_event_links" l WHERE l."mailboxId" = m."id")
  )
ON CONFLICT DO NOTHING;

INSERT INTO "calendar_connections" (
    "id", "tenantId", "userId", "connectionId", "externalCalendarId", "mode", "status",
    "syncToken", "syncedAt", "nextSyncAt", "lockedUntil", "failureCount", "createdAt", "updatedAt"
)
SELECT
    m."id", m."tenantId", m."userId", m."id", 'primary', 'TWO_WAY',
    CASE
        WHEN p."status" = 'DISCONNECTED' THEN 'DISCONNECTED'
        ELSE m."calendarStatus"
    END,
    m."calendarSyncToken", m."calendarSyncedAt", m."calendarNextSyncAt", NULL, m."calendarFailureCount",
    m."createdAt", CURRENT_TIMESTAMP
FROM "email_mailboxes" m
JOIN "provider_connections" p ON p."id" = m."id" AND p."tenantId" = m."tenantId"
ON CONFLICT DO NOTHING;

-- Every existing link moves to the connection that has its mailbox's id.
UPDATE "calendar_event_links" l
SET "calendarConnectionId" = l."mailboxId"
WHERE l."calendarConnectionId" IS NULL
  AND l."mailboxId" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "calendar_connections" c WHERE c."id" = l."mailboxId" AND c."tenantId" = l."tenantId"
  );

-- BACKFILL-END

-- ── calendar_event_links: indexes and keys ───────────────────────────────
CREATE UNIQUE INDEX "calendar_event_links_calendarConnectionId_googleAccount_goo_key"
    ON "calendar_event_links"("calendarConnectionId", "googleAccount", "googleEventId");
CREATE UNIQUE INDEX "calendar_event_links_calendarConnectionId_appointmentId_key"
    ON "calendar_event_links"("calendarConnectionId", "appointmentId");

-- Deleting a mailbox clears the link's mailbox only ("mailboxId": the PostgreSQL 15+ column-list form, so
-- the NOT NULL "tenantId" is never nulled). The calendar's links belong to the calendar connection.
ALTER TABLE "calendar_event_links" DROP CONSTRAINT "calendar_event_links_tenantId_mailboxId_fkey";
ALTER TABLE "calendar_event_links" ADD CONSTRAINT "calendar_event_links_tenantId_mailboxId_fkey"
    FOREIGN KEY ("tenantId", "mailboxId") REFERENCES "email_mailboxes"("tenantId", "id")
    ON DELETE SET NULL ("mailboxId") ON UPDATE CASCADE NOT VALID;
-- Composite, so a link can only point at a calendar connection of its own tenant. CASCADE: deleting a user
-- deletes their calendar connection and its links, as it deleted their mailbox and its links.
ALTER TABLE "calendar_event_links" ADD CONSTRAINT "calendar_event_links_tenantId_calendarConnectionId_fkey"
    FOREIGN KEY ("tenantId", "calendarConnectionId") REFERENCES "calendar_connections"("tenantId", "id")
    ON DELETE CASCADE ON UPDATE CASCADE NOT VALID;
-- A link belongs to a calendar connection, or (until INT-13) to a mailbox of the older release.
ALTER TABLE "calendar_event_links" ADD CONSTRAINT "calendar_event_links_owner_check"
    CHECK ("calendarConnectionId" IS NOT NULL OR "mailboxId" IS NOT NULL) NOT VALID;

-- While the previous API release may still run beside the new one (a rolling deploy), a link it writes
-- under a mailbox that has a connection is given that connection too, so the new sync sees it and the
-- unique keys above stop either release creating the same event twice. INT-13 drops it with "mailboxId".
CREATE OR REPLACE FUNCTION calendar_event_links_default_connection() RETURNS TRIGGER
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
BEGIN
  IF NEW."calendarConnectionId" IS NULL AND NEW."mailboxId" IS NOT NULL
     AND EXISTS (
       SELECT 1 FROM "calendar_connections" c
       WHERE c."id" = NEW."mailboxId" AND c."tenantId" = NEW."tenantId"
     ) THEN
    NEW."calendarConnectionId" := NEW."mailboxId";
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER calendar_event_links_default_connection
  BEFORE INSERT ON "calendar_event_links"
  FOR EACH ROW EXECUTE FUNCTION calendar_event_links_default_connection();

-- ── Row-level security (defence in depth; shape of 20261020120000_email_mailboxes) ──
ALTER TABLE "provider_connections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "calendar_connections" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "calendar_oauth_states" ENABLE ROW LEVEL SECURITY;

DO $$ BEGIN
  CREATE POLICY "provider_connections_tenant_isolation" ON "provider_connections"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "calendar_connections_tenant_isolation" ON "calendar_connections"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE POLICY "calendar_oauth_states_tenant_isolation" ON "calendar_oauth_states"
    USING ("tenantId" = current_setting('app.current_tenant_id', true))
    WITH CHECK ("tenantId" = current_setting('app.current_tenant_id', true));
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

RESET lock_timeout;
