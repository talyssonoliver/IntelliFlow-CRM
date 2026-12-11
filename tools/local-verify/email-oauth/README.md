# Email end-to-end run (MVP-001)

Proves connect, send, receive and disconnect for Google, Microsoft and Zoho on a
local production build, against a fake identity provider and fake mail APIs. No
real account, no deployed URL, no production database. Not part of CI.

## What it does

1. Checks the built web bundle calls only this run's API (no deployed host),
   before any browser opens.
2. Creates a throwaway database on the local test server
   (`scripts/test-db.mjs up`) and a stand-in `auth.sessions` table, and made-up
   users in a local Supabase.
3. Starts the fake provider, the API (`apps/api/dist/main.js`,
   NODE_ENV=production) and the web app (`next start`).
4. Starts the API with only Google configured and checks the "isn't available
   yet" copy, then restarts it with all three configured and checks the copy is
   gone.
5. Per provider, in the browser: Connect, send to a made-up customer, the fake
   replies, the inbox sync stores the reply (the sync wait is shortened for the
   run), the thread shows both messages, Disconnect. Failed requests are counted
   throughout.
6. A second workspace (same customer address) checks nothing crosses between
   workspaces.
7. Writes `.specify/sprints/sprint-26/attestations/MVP-001/attestation.json` and
   the screenshots at 390 px and 1440 px, then stops what it started by PID and
   drops the database.

## Run it

Run from the repository root. Needs: the local test Postgres (port 5433) and
Redis (6380) from `docker compose`, a local Supabase (`supabase start`) whose
`supabase status -o env` output is saved in a file, and Node 22 or later.

    E2E_SUPABASE_ENV_FILE=<file> pnpm e2e:email-oauth

The run takes one test slot for its whole length (the slot queue deletes
`apps/*/.next` when an exclusive hold ends), so it builds the API and the web
app first (about ten minutes) and then runs. `--build` builds only.

Optional: `E2E_PORT_FAKE` (4799), `E2E_PORT_API` (4711), `E2E_PORT_WEB` (3711),
`E2E_WORK_DIR`, `E2E_DATABASE_URL` (a database you made yourself on 5433; it is
not dropped), `E2E_MAILBOX_INTERVAL_MS` (15000) and `E2E_TICK_INTERVAL_MS`
(2000).

The sync wait is shortened with `EMAIL_INBOX_SYNC_MAILBOX_INTERVAL_MS`; the
product default stays five minutes (docs/operations/runbooks/user-mailboxes.md).

## Files

- `fake-provider.ts`: the fake provider (OAuth and the three mail APIs); its own
  tests are in `__tests__`.
- `mime-parse.ts`: reads the mail Aurora sends.
- `config.ts`, `stack.ts`, `infra.ts`, `build.ts`: settings, hidden processes,
  database, bundle check, builds.
- `seed.ts`, `flows.ts`, `run.ts`: made-up users, the browser flows, the
  orchestrator and the attestation.
