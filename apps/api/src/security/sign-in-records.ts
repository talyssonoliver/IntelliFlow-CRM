/**
 * Sign-in records
 *
 * Writes one audit entry and one security event for each sign-in, to the workspace the person
 * signed in to. Nothing here throws: a record that cannot be written is logged, and the sign-in
 * goes on.
 *
 * Two kinds of sign-in reach the API:
 * - password and MFA sign-ins run in the auth router, which records them;
 * - provider, SSO and email-link sign-ins finish in the browser. The first request of the new
 *   session is the first the API knows of them, so it is recorded there.
 *
 * Both rows take their primary key from the session id (`signInRecordId`), so the database keeps
 * one of each per session, whichever request or API process writes first.
 */

import type { PrismaClient } from '@intelliflow/db';
import { getAuditLogger } from './audit-logger';
import { resolveActiveTenant, type ActiveTenantResolution, type SessionClaims } from './membership';

/** A session counts as new for this long after the person authenticated. */
export const NEW_SESSION_WINDOW_MS = 15 * 60_000;
const MAX_REMEMBERED_SESSIONS = 10_000;

/** Sessions this process has recorded. Only saves work: the database keeps the entry single. */
const seenSessions = new Set<string>();

/**
 * How the workspace of a sign-in was found: `chosen` when the request or the sign-in link named
 * it, `default` when nothing did and the home workspace was used.
 */
export type WorkspaceSource = 'chosen' | 'default';

interface SignInUser {
  userId: string;
  email: string;
}

interface SignInRecord extends SignInUser {
  tenantId: string;
  workspaceSource: WorkspaceSource;
  mfaUsed: boolean;
  /** Supabase session id. */
  sessionId: string | null;
}

/** Name and code only: a database message can repeat the values of the query. */
function describeRecordError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} (${code})` : error.name;
}

function rememberSession(sessionId: string): void {
  if (seenSessions.size >= MAX_REMEMBERED_SESSIONS) seenSessions.clear();
  seenSessions.add(sessionId);
}

/**
 * A failed write forgets the session, so it is tried again when the session is next resolved
 * from the database, as long as it still counts as new.
 */
async function recordSignIn(prisma: PrismaClient, record: SignInRecord): Promise<void> {
  const { tenantId, sessionId, ...options } = record;
  if (sessionId) {
    if (seenSessions.has(sessionId)) return;
    rememberSession(sessionId);
  }
  try {
    await getAuditLogger(prisma).logLoginSuccess(tenantId, {
      ...options,
      sessionId: sessionId ?? undefined,
    });
  } catch (error) {
    if (sessionId) seenSessions.delete(sessionId);
    console.error(`[SignInRecords] Sign-in not recorded: ${describeRecordError(error)}`);
  }
}

/**
 * Record a sign-in completed by the auth router. Such a session starts in the home workspace: the
 * web app drops an earlier workspace selection when the sign-in succeeds, so a selection still
 * sent with the sign-in request itself is not a choice for the new session.
 *
 * When the home workspace refuses the person, nothing is written there. The first request that a
 * workspace accepts is recorded instead.
 */
export async function recordCompletedSignIn(
  prisma: PrismaClient,
  user: SignInUser & { tenantId: string; role: string },
  claims: SessionClaims,
  mfaUsed: boolean
): Promise<void> {
  let resolution: ActiveTenantResolution;
  try {
    resolution = await resolveActiveTenant(prisma, {
      userId: user.userId,
      homeTenantId: user.tenantId,
      homeRole: user.role,
      claims,
      requestedTenantId: null,
    });
  } catch (error) {
    console.error(`[SignInRecords] Sign-in not recorded: ${describeRecordError(error)}`);
    return;
  }
  if (resolution.pinPending) return;

  await recordSignIn(prisma, {
    userId: user.userId,
    email: user.email,
    tenantId: resolution.activeTenantId,
    workspaceSource: resolution.pinned ? 'chosen' : 'default',
    mfaUsed,
    sessionId: claims.sessionId,
  });
}

/**
 * Record a refused sign-in in the home workspace of the account. An address with no account
 * belongs to no workspace, so it is only logged.
 *
 * Callers do not wait for it: the time to answer must be the same with and without an account.
 */
export async function recordFailedSignIn(
  prisma: PrismaClient,
  attempt: { email: string; reason: string }
): Promise<void> {
  try {
    const account = await prisma.user.findUnique({
      where: { email: attempt.email },
      select: { tenantId: true },
    });
    await getAuditLogger(prisma).logLoginFailure(account?.tenantId ?? 'system', {
      email: attempt.email,
      failureReason: attempt.reason,
      workspaceSource: 'default',
    });
  } catch (error) {
    console.error(`[SignInRecords] Refused sign-in not recorded: ${describeRecordError(error)}`);
  }
}

/**
 * Record the sign-in behind a session on a request that a workspace has accepted. Requests after
 * the first change nothing, also when they act in another workspace.
 *
 * Only for a session whose person authenticated in the last `NEW_SESSION_WINDOW_MS`, so sessions
 * from before a restart are not recorded as new sign-ins.
 */
export async function recordFirstRequestOfSession(
  prisma: PrismaClient,
  user: SignInUser,
  claims: SessionClaims,
  workspace: { resolution: ActiveTenantResolution; requestedTenantId: string | null }
): Promise<void> {
  const { sessionId, amr } = claims;
  if (!sessionId || amr.length === 0) return;

  const authenticatedAt = Math.min(...amr.map((entry) => entry.timestamp)) * 1000;
  if (Date.now() - authenticatedAt > NEW_SESSION_WINDOW_MS) return;

  const { resolution, requestedTenantId } = workspace;
  const chosen = resolution.pinned || requestedTenantId !== null;
  await recordSignIn(prisma, {
    userId: user.userId,
    email: user.email,
    tenantId: resolution.activeTenantId,
    workspaceSource: chosen ? 'chosen' : 'default',
    mfaUsed: amr.some((entry) => entry.method === 'totp' || entry.method.startsWith('mfa/')),
    sessionId,
  });
}

/** Forget the sessions seen so far (tests). */
export function resetSeenSessions(): void {
  seenSessions.clear();
}
