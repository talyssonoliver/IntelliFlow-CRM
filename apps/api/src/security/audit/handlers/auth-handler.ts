import type { AuditLogInput, SecurityEventInput } from '../types';
import { signInRecordId } from '../utils';

export interface AuthLogOptions {
  userId?: string;
  email: string;
  ipAddress?: string;
  userAgent?: string;
  mfaUsed?: boolean | 'unknown';
  failureReason?: string;
  /** Supabase session id. A successful login is then stored once per session; the id is not. */
  sessionId?: string;
  /** Whether the workspace was named by the person's request or link, or is their home one. */
  workspaceSource?: 'chosen' | 'default' | 'unknown';
  /** When the person authenticated, if the record is not written at that moment. */
  signedInAt?: Date | 'unknown';
  /** The record was written long after the sign-in; unknown when the time of the sign-in is. */
  recordedLate?: boolean | 'unknown';
}

function loginDetails(options: AuthLogOptions): Record<string, unknown> {
  const { mfaUsed, workspaceSource, signedInAt, recordedLate } = options;
  return {
    mfaUsed,
    workspaceSource,
    ...(signedInAt && {
      authenticatedAt: signedInAt === 'unknown' ? signedInAt : signedInAt.toISOString(),
    }),
    ...(recordedLate && { recordedLate }),
  };
}

function loginTime({ signedInAt }: AuthLogOptions): Date | undefined {
  return signedInAt === 'unknown' ? undefined : signedInAt;
}

/**
 * Create audit log input for successful login
 */
export function createLoginSuccessEntry(tenantId: string, options: AuthLogOptions): AuditLogInput {
  return {
    id: options.sessionId && signInRecordId('audit-entry', options.sessionId),
    occurredAt: loginTime(options),
    tenantId,
    eventType: 'UserLogin',
    action: 'LOGIN',
    actionResult: 'SUCCESS',
    resourceType: 'user',
    resourceId: options.userId || 'unknown',
    actorId: options.userId,
    actorEmail: options.email,
    ipAddress: options.ipAddress,
    userAgent: options.userAgent,
    metadata: loginDetails(options),
  };
}

/**
 * Create security event input for successful login
 */
export function createLoginSuccessSecurityEvent(
  tenantId: string,
  options: AuthLogOptions
): SecurityEventInput {
  return {
    id: options.sessionId && signInRecordId('security-event', options.sessionId),
    occurredAt: loginTime(options),
    eventType: 'LOGIN_SUCCESS',
    severity: 'INFO',
    tenantId,
    actorId: options.userId,
    actorEmail: options.email,
    actorIp: options.ipAddress,
    description: `Successful login for ${options.email}`,
    details: loginDetails(options),
  };
}

/**
 * Create audit log input for failed login
 */
export function createLoginFailureEntry(tenantId: string, options: AuthLogOptions): AuditLogInput {
  return {
    tenantId,
    eventType: 'UserLoginFailed',
    action: 'LOGIN_FAILED',
    actionResult: 'FAILURE',
    resourceType: 'user',
    resourceId: 'unknown',
    actorEmail: options.email,
    ipAddress: options.ipAddress,
    userAgent: options.userAgent,
    actionReason: options.failureReason,
    metadata: options.workspaceSource && { workspaceSource: options.workspaceSource },
  };
}

/**
 * Create security event input for failed login
 */
export function createLoginFailureSecurityEvent(
  tenantId: string,
  options: AuthLogOptions
): SecurityEventInput {
  return {
    eventType: 'LOGIN_FAILURE',
    severity: 'MEDIUM',
    tenantId,
    actorEmail: options.email,
    actorIp: options.ipAddress,
    description: `Failed login attempt for ${options.email}`,
    details: { reason: options.failureReason, workspaceSource: options.workspaceSource },
  };
}
