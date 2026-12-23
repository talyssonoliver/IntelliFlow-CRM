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
 *
 * A session of any age that has no record gets one, dated at the time the person authenticated.
 * What a later request cannot know about the sign-in is stored as `unknown`.
 */

import { TRPCError } from '@trpc/server';
import type { PrismaClient } from '@intelliflow/db';
import { getAuditLogger } from './audit-logger';
import { signInRecordId } from './audit/utils';
import {
  resolveActiveTenant,
  type ActiveTenantResolution,
  type AmrEntry,
  type SessionClaims,
} from './membership';

/** A record written later than this after the person authenticated is marked as late. */
export const NEW_SESSION_WINDOW_MS = 15 * 60_000;
/** Longest a late record holds up the one after it. */
export const LATE_RECORD_LIMIT_MS = 30_000;
const MAX_REMEMBERED_SESSIONS = 10_000;

/** Sessions this process has dealt with. Only saves work: the database keeps the entry single. */
const seenSessions = new Set<string>();

/** Late records wait for the one before them: after a release many sessions can need one. */
let lateRecords: Promise<void> = Promise.resolve();

/**
 * How the workspace of a sign-in was found: `chosen` when the request or the sign-in link named
 * it, `default` when nothing did and the home workspace was used, `unknown` when the record is
 * late: the workspace it is stored in may not be the one the person signed in to.
 */
export type WorkspaceSource = 'chosen' | 'default' | 'unknown';

interface SignInUser {
  userId: string;
  email: string;
}

/** The person, with the home workspace and the role there. */
type HomeUser = SignInUser & { tenantId: string; role: string };

interface SignInRecord extends SignInUser {
  tenantId: string;
  workspaceSource: WorkspaceSource;
  mfaUsed: boolean | 'unknown';
  /** Supabase session id. */
  sessionId: string | null;
  /** When the person authenticated, for a record that a request of the session writes. */
  signedInAt?: Date | 'unknown';
  recordedLate?: boolean | 'unknown';
}

/** Name and code only: a database message can repeat the values of the query. */
function describeRecordError(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown error';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${error.name} (${code})` : error.name;
}

/** Also ends the calls that nothing waits for, so that a rejected one is never left unhandled. */
export function logUnwrittenRecord(error: unknown): void {
  console.error(`[SignInRecords] Sign-in not recorded: ${describeRecordError(error)}`);
}

function rememberSession(sessionId: string): void {
  if (seenSessions.size >= MAX_REMEMBERED_SESSIONS) {
    const [oldest] = seenSessions;
    seenSessions.delete(oldest);
  }
  seenSessions.add(sessionId);
}

async function writeRecord(prisma: PrismaClient, record: SignInRecord): Promise<void> {
  const { tenantId, sessionId, ...options } = record;
  await getAuditLogger(prisma).logLoginSuccess(tenantId, {
    ...options,
    sessionId: sessionId ?? undefined,
  });
}

/**
 * A failed write forgets the session, so it is tried again when the session is next resolved from
 * the database.
 */
async function attempt(sessionId: string | null, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    if (sessionId) seenSessions.delete(sessionId);
    logUnwrittenRecord(error);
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
  user: HomeUser,
  claims: SessionClaims,
  mfaUsed: boolean
): Promise<void> {
  const { sessionId } = claims;
  // Before the first wait: the caller answers next, and a request of the session can follow.
  if (sessionId) rememberSession(sessionId);

  await attempt(sessionId, async () => {
    const resolution = await resolveActiveTenant(prisma, {
      userId: user.userId,
      homeTenantId: user.tenantId,
      homeRole: user.role,
      claims,
      requestedTenantId: null,
    });
    if (resolution.pinPending) {
      if (sessionId) seenSessions.delete(sessionId);
      return;
    }
    await writeRecord(prisma, {
      userId: user.userId,
      email: user.email,
      tenantId: resolution.activeTenantId,
      workspaceSource: resolution.pinned ? 'chosen' : 'default',
      mfaUsed,
      sessionId,
    });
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
 * The earliest time in the token's list of sign-in methods. Supabase sets that time when a method
 * is used, and a refresh of the token leaves it alone.
 */
function authenticationTime(amr: AmrEntry[]): Date | 'unknown' {
  const times = amr.map((entry) => entry.timestamp).filter((seconds) => seconds > 0);
  if (times.length === 0) return 'unknown';
  return new Date(Math.min(Math.min(...times) * 1000, Date.now()));
}

/** The auth router checks the second factor of a password session; the token does not say so. */
function secondFactor(amr: AmrEntry[]): boolean | 'unknown' {
  const methods = amr.map((entry) => entry.method);
  if (methods.some((method) => method === 'totp' || method.startsWith('mfa/'))) return true;
  return methods.length === 0 || methods.includes('password') ? 'unknown' : false;
}

/**
 * The workspace of a late record: the home one, or the one of the request when the home one no
 * longer accepts the person. Throws when neither does.
 */
async function findLateWorkspace(
  prisma: PrismaClient,
  user: HomeUser,
  claims: SessionClaims,
  requestedTenantId: string | null
): Promise<Pick<SignInRecord, 'tenantId' | 'workspaceSource'>> {
  const resolve = (requested: string | null) =>
    resolveActiveTenant(prisma, {
      userId: user.userId,
      homeTenantId: user.tenantId,
      homeRole: user.role,
      claims,
      requestedTenantId: requested,
    });
  const { activeTenantId, pinned } = await resolve(null).catch((error: unknown) => {
    if (!(error instanceof TRPCError) || requestedTenantId === null) throw error;
    return resolve(requestedTenantId);
  });
  return { tenantId: activeTenantId, workspaceSource: pinned ? 'chosen' : 'unknown' };
}

/** Rejects when a write takes too long, so that it can delay the next one but never hold it. */
async function writeInTime(write: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    const error = Object.assign(new Error('No answer in time'), { name: 'TimeoutError' });
    timer = setTimeout(() => reject(error), LATE_RECORD_LIMIT_MS);
    timer.unref();
  });
  try {
    await Promise.race([write(), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Record the sign-in behind a session on a request that a workspace has accepted. Requests after
 * the first change nothing, also when they act in another workspace.
 *
 * After a restart this costs one read for each session, not one for each request.
 */
export async function recordFirstRequestOfSession(
  prisma: PrismaClient,
  user: HomeUser,
  claims: SessionClaims,
  workspace: { resolution: ActiveTenantResolution; requestedTenantId: string | null }
): Promise<void> {
  const { sessionId, amr } = claims;
  const { resolution, requestedTenantId } = workspace;
  if (!sessionId || seenSessions.has(sessionId)) return;
  rememberSession(sessionId);

  const signedInAt = authenticationTime(amr);
  const timeKnown = signedInAt !== 'unknown';
  const isNew = timeKnown && Date.now() - signedInAt.getTime() <= NEW_SESSION_WINDOW_MS;

  const write = async () => {
    // The event is written after the entry, so one read of the event answers for both.
    const stored = await prisma.securityEvent.findUnique({
      where: { id: signInRecordId('security-event', sessionId) },
      select: { id: true },
    });
    if (stored) return;
    const chosen = resolution.pinned || requestedTenantId !== null;
    const place = isNew
      ? ({
          tenantId: resolution.activeTenantId,
          workspaceSource: chosen ? 'chosen' : 'default',
        } as const)
      : await findLateWorkspace(prisma, user, claims, requestedTenantId);
    await writeRecord(prisma, {
      userId: user.userId,
      email: user.email,
      ...place,
      mfaUsed: secondFactor(amr),
      sessionId,
      signedInAt,
      recordedLate: timeKnown ? !isNew : 'unknown',
    });
  };

  if (isNew) {
    await attempt(sessionId, write);
    return;
  }
  lateRecords = lateRecords.then(() => attempt(sessionId, () => writeInTime(write)));
  await lateRecords;
}

/** Forget the sessions seen so far (tests). */
export function resetSeenSessions(): void {
  seenSessions.clear();
}
