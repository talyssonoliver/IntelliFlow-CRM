/**
 * Reads the password-recovery link Supabase sends people back with.
 *
 * The reset email links to Supabase, which checks the one-time code and redirects to
 * `/reset-password/callback`. It puts the outcome after a `#` (the fragment), which the
 * browser never sends to a server:
 *
 * - success: `#access_token=...&refresh_token=...&type=recovery&...`
 * - failure: `#error=access_denied&error_code=otp_expired&error_description=...`
 *
 * Older links carried `?access_token=...&type=recovery` in the query string, so that form is
 * still read. Only `type=recovery` counts: a sign-in or sign-up link opened here is not a reset.
 * Supabase's `error_description` is never shown, only a fixed message per outcome.
 */
import { RESET_PASSWORD_PATH } from './auth-paths';

export const RESET_CALLBACK_PATH = `${RESET_PASSWORD_PATH}/callback`;

export type RecoveryLink =
  | { kind: 'token'; accessToken: string }
  /** Supabase said the link expired or was already used. */
  | { kind: 'expired' }
  /** Supabase refused the link for another reason. */
  | { kind: 'refused' }
  /** No usable recovery link in the address. */
  | { kind: 'none' };

interface ParamsLike {
  get(name: string): string | null;
}

const SENSITIVE_PARAMS = ['access_token', 'refresh_token', 'token', 'error', 'error_code'];

function errorOutcome(params: ParamsLike): RecoveryLink | null {
  const code = params.get('error_code');
  if (!code && !params.get('error')) return null;
  return code === 'otp_expired' ? { kind: 'expired' } : { kind: 'refused' };
}

function tokenOutcome(params: ParamsLike): RecoveryLink | null {
  const accessToken = params.get('access_token');
  if (!accessToken) return null;
  return params.get('type') === 'recovery' ? { kind: 'token', accessToken } : { kind: 'none' };
}

/** What the recovery link in `hash` (fragment) and `query` says; the fragment wins. */
export function parseRecoveryLink(hash: string, query: ParamsLike | null): RecoveryLink {
  const fragment = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  for (const params of query ? [fragment, query] : [fragment]) {
    const outcome = errorOutcome(params) ?? tokenOutcome(params);
    if (outcome) return outcome;
  }
  return { kind: 'none' };
}

/** True when the address holds anything from the link that must not stay in it. */
export function addressHoldsRecoveryData(hash: string, query: ParamsLike | null): boolean {
  if (hash && hash !== '#') return true;
  return SENSITIVE_PARAMS.some((name) => Boolean(query?.get(name)));
}

/**
 * Read the link once, then take it out of the address bar and the history entry straight away,
 * so the token cannot leak through a bookmark, a shared screenshot or a later navigation.
 */
export function takeRecoveryLink(query: ParamsLike | null, win: Window = window): RecoveryLink {
  const hash = win.location.hash;
  const link = parseRecoveryLink(hash, query);
  if (addressHoldsRecoveryData(hash, query)) {
    win.history.replaceState({}, '', RESET_CALLBACK_PATH);
  }
  return link;
}
