-- INT-02 (round 10): cross-tenant answers about pending Google grant revocations.
--
-- Class A (ADR-069), additive: three functions, no table touched. The OAuth client is shared by every
-- tenant, so a revoke queued by one tenant concerns every tenant holding the same Google account, but
-- row-level security hides another tenant's markers. As google_grant_in_use_elsewhere does, these
-- SECURITY DEFINER functions answer without exposing a row or a token: a boolean, or a delete that only
-- clears markers for the account being connected again.
--
-- Recovery plan: forward-only; DROP FUNCTION x3 is Class C (human only).

SET lock_timeout = '10s';

CREATE OR REPLACE FUNCTION google_grant_revocation_blocks(
  p_provider_account_id text,
  p_account_address text,
  p_started_after timestamp
) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM "google_grant_revocations" r
    WHERE r."status" = 'REVOKING'
      AND r."startedAt" > p_started_after
      AND (
        (nullif(p_provider_account_id, '') IS NOT NULL AND r."providerAccountId" = p_provider_account_id)
        OR (nullif(btrim(p_account_address), '') IS NOT NULL
            AND r."accountAddress" = lower(btrim(p_account_address)))
      )
  )
$$;

CREATE OR REPLACE FUNCTION google_grant_revocation_pending(
  p_provider_account_id text,
  p_account_address text
) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT EXISTS (
    SELECT 1 FROM "google_grant_revocations" r
    WHERE (nullif(p_provider_account_id, '') IS NOT NULL AND r."providerAccountId" = p_provider_account_id)
       OR (nullif(btrim(p_account_address), '') IS NOT NULL
           AND r."accountAddress" = lower(btrim(p_account_address)))
  )
$$;

CREATE OR REPLACE FUNCTION google_grant_revocation_cancel(
  p_provider_account_id text,
  p_account_address text
) RETURNS void
  LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  DELETE FROM "google_grant_revocations" r
  WHERE (nullif(p_provider_account_id, '') IS NOT NULL AND r."providerAccountId" = p_provider_account_id)
     OR (nullif(btrim(p_account_address), '') IS NOT NULL
         AND r."accountAddress" = lower(btrim(p_account_address)))
$$;

REVOKE ALL ON FUNCTION google_grant_revocation_blocks(text, text, timestamp) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION google_grant_revocation_pending(text, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION google_grant_revocation_cancel(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION google_grant_revocation_blocks(text, text, timestamp) TO postgres, service_role;
GRANT EXECUTE ON FUNCTION google_grant_revocation_pending(text, text) TO postgres, service_role;
GRANT EXECUTE ON FUNCTION google_grant_revocation_cancel(text, text) TO postgres, service_role;

RESET lock_timeout;
