import type { AuditLogInput, SecurityEventInput } from '../types';
import { signInRecordId } from '../utils';

export interface AuthLogOptions {
  userId?: string;
  email: string;
  ipAddress?: string;
  userAgent?: string;
  mfaUsed?: boolean;
  failureReason?: string;
  /** Supabase session id. A successful login is then stored once per session; the id is not. */
  sessionId?: string;
  /** Whether the workspace was named by the person's request or link, or is their home one. */
  workspaceSource?: 'chosen' | 'default';
}

/**
 * Create audit log input for successful login
 */
export function createLoginSuccessEntry(tenantId: string, options: AuthLogOptions): AuditLogInput {
  return {
    id: options.sessionId && signInRecordId('audit-entry', options.sessionId),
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
    metadata: { mfaUsed: options.mfaUsed, workspaceSource: options.workspaceSource },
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
    eventType: 'LOGIN_SUCCESS',
    severity: 'INFO',
    tenantId,
    actorId: options.userId,
    actorEmail: options.email,
    actorIp: options.ipAddress,
    description: `Successful login for ${options.email}`,
    details: { mfaUsed: options.mfaUsed, workspaceSource: options.workspaceSource },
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
