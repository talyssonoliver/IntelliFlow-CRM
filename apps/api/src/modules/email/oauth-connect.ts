/**
 * What differs per OAuth provider when a mailbox is connected, checked or disconnected
 * (PG-207; Zoho added for MVP-001). The router keeps the flow (state, PKCE, writes, audit);
 * this file knows each provider: Google and Microsoft through OAuthMailboxClient, Zoho through
 * ZohoMailboxClient, which also needs the account's data centre and Mail account id.
 */
import { createHash } from 'node:crypto';
import { MailboxTransportError } from '@intelliflow/adapters';
import type { OAuthMailboxProvider } from '@intelliflow/domain';
import { getOAuthAccess, type MailboxTransports, type TransportMailbox } from './mailbox-transport';

/** Scopes without which a connected mailbox could not do its job (send; Microsoft: bounces). */
const REQUIRED_SCOPES: Record<OAuthMailboxProvider, readonly string[]> = {
  GMAIL: ['gmail.send'],
  MICROSOFT: ['Mail.Send', 'Mail.Read'],
  ZOHO: ['ZohoMail.messages.CREATE', 'ZohoMail.accounts.READ'],
};

/**
 * Whether the user granted what the mailbox needs (Google lets users untick scopes).
 * Providers report scopes as bare names or full URIs, so a granted scope matches on its last
 * path segment. An empty list (scope not reported) cannot be checked and is accepted; a
 * missing scope then surfaces as a coded send or scan failure.
 */
export function hasRequiredScopes(provider: OAuthMailboxProvider, granted: string[]): boolean {
  if (granted.length === 0) return true;
  const names = new Set(granted.map((scope) => scope.split('/').pop()?.toLowerCase()));
  return REQUIRED_SCOPES[provider].every((scope) => names.has(scope.toLowerCase()));
}

/**
 * The provider's consent URL, or null when it is not configured on this server. Google is asked
 * for send and read (MVP-011); `sendOnly` asks for sending only, after the user's Workspace domain
 * refused the read permission (its admin does not trust Aurora yet); `readCheck` asks only for the
 * read permissions on top of what was granted, to re-test after the admin trusted Aurora, and names
 * the connected account (`loginHint`) for Google to offer first.
 */
export function connectStartUrl(
  transports: MailboxTransports,
  provider: OAuthMailboxProvider,
  args: {
    state: string;
    codeChallenge: string;
    sendOnly?: boolean;
    readCheck?: boolean;
    calendarOnly?: boolean;
    loginHint?: string | null;
  }
): string | null {
  const { sendOnly, readCheck, calendarOnly, loginHint, ...pkce } = args;
  if (provider === 'ZOHO') return transports.zoho?.authorizationUrl(pkce) ?? null;
  let consent: typeof pkce & {
    sendOnly?: true;
    readCheck?: true;
    calendarOnly?: true;
    loginHint?: string;
  } = pkce;
  if (provider === 'GMAIL' && calendarOnly) consent = { ...pkce, calendarOnly: true };
  else if (provider === 'GMAIL' && sendOnly) consent = { ...pkce, sendOnly: true };
  else if (provider === 'GMAIL' && readCheck) {
    consent = { ...pkce, readCheck: true, ...(loginHint ? { loginHint } : {}) };
  }
  return transports.oauth(provider)?.authorizationUrl(consent) ?? null;
}

/**
 * Every Gmail state says which flow started it: "Check again" (with the mailbox it started from) or
 * an ordinary connect. The state is stored as its hash, so the mark cannot be added or changed on
 * the way back. A random part is base64url and never holds a dot.
 */
export const READ_CHECK_STATE_PREFIX = 'rc.';
export const CONNECT_STATE_PREFIX = 'gm.';

/** False for a Gmail state issued without a mark: it may be a "Check again", so it starts over. */
export function isMarkedGmailState(state: string): boolean {
  return state.startsWith(READ_CHECK_STATE_PREFIX) || state.startsWith(CONNECT_STATE_PREFIX);
}

type CheckedMailbox = {
  id: string;
  kind: string;
  status: string;
  tokenVersion: number;
  accountAddress?: string | null;
  oauthAccountId?: string | null;
  refreshToken?: string | null;
};

/** The mailbox a "Check again" belongs to: it changes when the connection or its token does. */
export function readCheckBinding(mailbox: CheckedMailbox | null): string {
  if (!mailbox) return 'none';
  return createHash('sha256')
    .update(`${mailbox.id}:${mailbox.tokenVersion}`)
    .digest('hex')
    .slice(0, 16);
}

/**
 * The Google id of a mailbox saved without one, asked with its own stored credential. Read-only: a
 * failed lookup never marks the mailbox, and null leaves the account unproven.
 */
async function storedAccountId(
  mailbox: CheckedMailbox,
  transports: MailboxTransports,
  now: Date
): Promise<string | null> {
  const client = transports.oauth('GMAIL');
  if (!client || !mailbox.refreshToken) return null;
  try {
    const { accessToken } = await client.refresh(mailbox.refreshToken, now);
    return (await client.accountSubject?.(accessToken)) ?? null;
  } catch {
    return null;
  }
}

/**
 * Whether a "Check again" signed in the account of the mailbox it started from. The mailbox is
 * matched first; then only Google's immutable id proves the account (an address can be reassigned).
 */
export async function isCheckedAccount(
  state: string,
  stored: CheckedMailbox | null,
  account: Pick<ConnectedAccount, 'oauthAccountId'>,
  transports: MailboxTransports,
  now: Date
): Promise<boolean> {
  if (!stored || stored.kind !== 'GMAIL' || stored.status === 'DISCONNECTED') return false;
  if (!state.startsWith(`${READ_CHECK_STATE_PREFIX}${readCheckBinding(stored)}.`)) return false;
  if (!account.oauthAccountId) return false;
  const storedId = stored.oauthAccountId ?? (await storedAccountId(stored, transports, now));
  return storedId === account.oauthAccountId;
}

/** MVP-011: the Google client id a Workspace admin trusts, or null when Google is not set up. */
export function googleClientId(transports: MailboxTransports): string | null {
  return transports.oauth('GMAIL')?.clientId ?? null;
}

export interface ConnectedAccount {
  refreshToken: string;
  scopes: string[];
  /** The provider-verified address: the only From this mailbox may use. */
  address: string;
  /** Zoho only: where the account lives; null columns for the others. */
  oauthAccountId: string | null;
  oauthApiDomain: string | null;
  /**
   * Called when the sign-in is not stored after all. Zoho revokes that one refresh token. Google's
   * revoke would end the account's whole grant to Aurora, in every tenant and for a mailbox being
   * saved right now, so its unused token is only dropped.
   */
  giveBack: () => Promise<void>;
}

/** Exchanges the code and proves the account. Throws MailboxTransportError codes. */
export async function connectAccount(
  transports: MailboxTransports,
  provider: OAuthMailboxProvider,
  input: { code: string; verifier: string; accountsServer: string | null },
  now: Date
): Promise<ConnectedAccount> {
  if (provider === 'ZOHO') {
    const zoho = transports.zoho;
    if (!zoho) throw new MailboxTransportError('CONNECT_FAILED');
    const tokens = await zoho.exchangeCode(input.code, input.verifier, now, input.accountsServer);
    const giveBack = () => zoho.revoke(tokens.refreshToken, tokens.mailHost);
    const identity = await zoho.identity(tokens.accessToken, tokens.mailHost).catch(async (e) => {
      await giveBack().catch(() => undefined);
      throw e;
    });
    return {
      refreshToken: tokens.refreshToken,
      scopes: tokens.scopes,
      address: identity.address,
      oauthAccountId: identity.accountId,
      oauthApiDomain: tokens.mailHost,
      giveBack,
    };
  }
  const client = transports.oauth(provider);
  if (!client) throw new MailboxTransportError('CONNECT_FAILED');
  const tokens = await client.exchangeCode(input.code, input.verifier, now);
  const address = await client.accountAddress(tokens.accessToken);
  // Google's stable account id rides in the column Zoho uses for its account id. Best effort: without
  // it the calendar sync falls back to the address as the account's identity.
  const subject = client.accountSubject
    ? await client.accountSubject(tokens.accessToken).catch(() => null)
    : null;
  return {
    refreshToken: tokens.refreshToken,
    scopes: tokens.scopes,
    address,
    oauthAccountId: subject,
    oauthApiDomain: null,
    giveBack: async () => undefined,
  };
}

/**
 * Proves a connected OAuth mailbox still works: a fresh access token, then the account read.
 * Returns the credential version tested (a refresh may rotate it on).
 */
export async function checkOAuthMailbox(
  prisma: Parameters<typeof getOAuthAccess>[0],
  row: TransportMailbox,
  transports: MailboxTransports,
  now: Date
): Promise<number> {
  if (row.kind === 'ZOHO') {
    if (!transports.zoho) throw new MailboxTransportError('CONNECT_FAILED');
    const access = await getOAuthAccess(prisma, row, transports, now);
    await transports.zoho.identity(access.accessToken, row.oauthApiDomain ?? '');
    return access.tokenVersion;
  }
  const client = transports.oauth(row.kind as OAuthMailboxProvider);
  if (!client) throw new MailboxTransportError('CONNECT_FAILED');
  const access = await getOAuthAccess(prisma, row, transports, now);
  await client.accountAddress(access.accessToken);
  return access.tokenVersion;
}

/** Best effort: revokes a disconnected mailbox's grant at its provider. */
export async function revokeGrant(
  transports: MailboxTransports,
  row: Pick<TransportMailbox, 'kind' | 'refreshToken' | 'oauthApiDomain'>
): Promise<void> {
  if (row.kind === 'SMTP' || !row.refreshToken) return;
  const revoking =
    row.kind === 'ZOHO'
      ? transports.zoho?.revoke(row.refreshToken, row.oauthApiDomain ?? '')
      : transports.oauth(row.kind as OAuthMailboxProvider)?.revoke(row.refreshToken);
  await revoking?.catch(() => undefined);
}
