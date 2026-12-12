-- INT-02 (ADR-090): Google's revoke withdraws the whole user-and-app grant, and the OAuth client is
-- shared by every tenant, so the same Google account connected in two tenants shares one grant. Row-level
-- security hides the other tenants' rows from the API, so the "does anyone else still hold this account"
-- check is a SECURITY DEFINER function that returns only true or false: no row data leaves it.
--
-- true when any tenant other than p_exclude_tenant has a Gmail mailbox or a Google provider connection,
-- not DISCONNECTED, for this account: the same account id, or the same lower-cased address when the id is
-- null on either side. true as well when neither an id nor an address is given (unsure: keep the grant).
--
-- Recovery plan: forward-only and reversible without data loss: DROP FUNCTION
-- google_grant_in_use_elsewhere(text, text, text); the API then keeps every grant it cannot check
-- (a failed call counts as "in use").
--
-- Merged, NOT applied: production applies only through the gated `prisma migrate deploy` workflow.

CREATE OR REPLACE FUNCTION google_grant_in_use_elsewhere(
  p_provider_account_id text,
  p_account_address text,
  p_exclude_tenant text
) RETURNS boolean
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN nullif(p_provider_account_id, '') IS NULL AND nullif(btrim(p_account_address), '') IS NULL
      THEN true
    ELSE EXISTS (
      SELECT 1 FROM "email_mailboxes" m
      WHERE m."tenantId" <> p_exclude_tenant
        AND m."kind" = 'GMAIL'
        AND m."status" <> 'DISCONNECTED'
        AND (
          (nullif(p_provider_account_id, '') IS NOT NULL AND m."oauthAccountId" = p_provider_account_id)
          OR (
            (nullif(p_provider_account_id, '') IS NULL OR m."oauthAccountId" IS NULL)
            AND nullif(btrim(p_account_address), '') IS NOT NULL
            AND lower(m."accountAddress") = lower(btrim(p_account_address))
          )
        )
    ) OR EXISTS (
      SELECT 1 FROM "provider_connections" c
      WHERE c."tenantId" <> p_exclude_tenant
        AND c."provider" = 'GOOGLE'
        AND c."status" <> 'DISCONNECTED'
        AND (
          (nullif(p_provider_account_id, '') IS NOT NULL AND c."providerAccountId" = p_provider_account_id)
          OR (
            (nullif(p_provider_account_id, '') IS NULL OR c."providerAccountId" IS NULL)
            AND nullif(btrim(p_account_address), '') IS NOT NULL
            AND lower(c."accountAddress") = lower(btrim(p_account_address))
          )
        )
    )
  END
$$;

-- Callable by the API's database role only. The Supabase default privileges hand new routines to the
-- API roles anon and authenticated, so they are revoked by name as well as from PUBLIC.
REVOKE ALL ON FUNCTION google_grant_in_use_elsewhere(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION google_grant_in_use_elsewhere(text, text, text) TO postgres, service_role;
