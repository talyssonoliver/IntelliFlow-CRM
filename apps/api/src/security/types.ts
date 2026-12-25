/**
 * Security Types
 *
 * Type definitions for RBAC/ABAC and audit logging.
 *
 * IMPLEMENTS: IFC-098 (RBAC/ABAC & Audit Trail)
 */

/**
 * Actor types for audit logging
 */
export type ActorType = 'USER' | 'SYSTEM' | 'AI_AGENT' | 'API_KEY' | 'WEBHOOK';

/**
 * Standard audit actions
 */
export type AuditAction =
  // Standard CRUD
  | 'CREATE'
  | 'READ'
  | 'UPDATE'
  | 'DELETE'
  // Authentication/Authorization
  | 'LOGIN'
  | 'LOGOUT'
  | 'LOGIN_FAILED'
  | 'PASSWORD_RESET'
  | 'MFA_ENABLED'
  | 'MFA_DISABLED'
  | 'PERMISSION_DENIED'
  // CRM-specific
  | 'QUALIFY'
  | 'CONVERT'
  | 'ASSIGN'
  | 'TRANSFER'
  | 'SCORE'
  // AI actions
  | 'AI_SCORE'
  | 'AI_PREDICT'
  | 'AI_GENERATE'
  // Bulk operations
  | 'BULK_UPDATE'
  | 'BULK_DELETE'
  | 'IMPORT'
  | 'EXPORT'
  // System
  | 'ARCHIVE'
  | 'RESTORE'
  | 'CONFIGURE';

/**
 * Action result types
 */
export type ActionResult = 'SUCCESS' | 'FAILURE' | 'DENIED' | 'PARTIAL';

/**
 * Data classification levels
 */
export type DataClassification = 'PUBLIC' | 'INTERNAL' | 'CONFIDENTIAL' | 'PRIVILEGED';

/**
 * Security event types
 */
export type SecurityEventType =
  | 'LOGIN_ATTEMPT'
  | 'LOGIN_SUCCESS'
  | 'LOGIN_FAILURE'
  | 'LOGOUT'
  | 'PASSWORD_CHANGE'
  | 'MFA_CHALLENGE'
  | 'MFA_SUCCESS'
  | 'MFA_FAILURE'
  | 'PERMISSION_DENIED'
  | 'RATE_LIMIT_EXCEEDED'
  | 'SUSPICIOUS_ACTIVITY'
  | 'BRUTE_FORCE_DETECTED'
  | 'SESSION_HIJACK_ATTEMPT'
  | 'API_KEY_CREATED'
  | 'API_KEY_REVOKED'
  | 'DATA_EXPORT'
  | 'ADMIN_ACTION';

/**
 * Security severity levels
 */
export type SecuritySeverity = 'INFO' | 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

/**
 * CRM Resource types
 */
export type ResourceType =
  | 'lead'
  | 'contact'
  | 'account'
  | 'opportunity'
  | 'task'
  | 'user'
  | 'ai_score'
  | 'appointment'
  | 'session'
  | 'system'
  | 'pipeline_config'
  | 'goal'
  | 'report_schedule' // PG-201 audit trail
  | 'contact_type' // PG-205 audit trail
  | 'event_type' // PG-203 audit trail (event types + booking link)
  | 'dsar_request' // PG-203 audit trail (data subject requests; adminTenantProcedure gates them)
  // PG-207 audit trail (ids, field names and counts only — never addresses or secrets)
  | 'email_mailbox'
  | 'calendar_connection' // INT-02 audit trail (ids only)
  | 'email_settings'
  | 'email_signature'
  | 'email_suppression'
  | 'email_message' // IFC-315: a marketing email withheld from people who objected
  | 'model_config'; // PG-199 audit trail

/**
 * Permission actions
 */
export type PermissionAction = 'read' | 'write' | 'delete' | 'export' | 'manage' | 'admin';

/**
 * Permission identifier format: "resource:action"
 * Examples: "leads:read", "contacts:write", "admin:users"
 */
export type PermissionId = `${ResourceType}:${PermissionAction}` | `admin:${string}`;

/**
 * Standard roles
 */
export type RoleName = 'ADMIN' | 'MANAGER' | 'SALES_REP' | 'USER' | 'VIEWER';

/**
 * Role hierarchy levels (higher = more privileges)
 */
export const ROLE_LEVELS: Record<RoleName, number> = {
  VIEWER: 0,
  USER: 10,
  SALES_REP: 20,
  MANAGER: 30,
  ADMIN: 100,
};

/**
 * Audit log entry for creating new audit records
 */
export interface AuditLogInput {
  /** Primary key, for an entry that must exist once. A second write of it changes nothing. */
  id?: string;
  /** When it happened, for an entry written later. The time of the write when left out. */
  occurredAt?: Date;

  // Multi-tenancy
  tenantId: string;

  // Event metadata
  eventType: string;
  eventVersion?: string;
  eventId?: string;

  // Actor information
  actorType?: ActorType;
  actorId?: string;
  actorEmail?: string;
  actorRole?: string;

  // Resource information
  resourceType: ResourceType;
  resourceId: string;
  resourceName?: string;

  // Action details
  action: AuditAction;
  actionResult?: ActionResult;
  actionReason?: string;

  // Data changes
  beforeState?: Record<string, unknown>;
  afterState?: Record<string, unknown>;
  changedFields?: string[];

  // Request context
  ipAddress?: string;
  userAgent?: string;
  requestId?: string;
  traceId?: string;
  sessionId?: string;

  // Compliance
  dataClassification?: DataClassification;
  retentionExpiresAt?: Date;

  // Permission context
  requiredPermission?: string;
  permissionGranted?: boolean;
  permissionDeniedReason?: string;

  // Additional metadata
  metadata?: Record<string, unknown>;
}

/**
 * Security event input for creating security events
 */
export interface SecurityEventInput {
  /** Primary key, for an event that must exist once. A second write of it changes nothing. */
  id?: string;
  /** When it happened, for an event written later. The time of the write when left out. */
  occurredAt?: Date;
  eventType: SecurityEventType;
  severity?: SecuritySeverity;
  tenantId: string;
  actorId?: string;
  actorEmail?: string;
  actorIp?: string;
  description: string;
  details?: Record<string, unknown>;
  detected?: boolean;
  detectedBy?: string;
  blocked?: boolean;
  alertSent?: boolean;
}

/**
 * Permission check context
 */
export interface PermissionContext {
  userId: string;
  userRole: RoleName;
  resourceType: ResourceType;
  action: PermissionAction;
  resourceId?: string;
  resourceOwnerId?: string;
}

/**
 * Permission check result
 */
export interface PermissionCheckResult {
  granted: boolean;
  reason?: string;
  checkedPermissions: string[];
  roleLevel: number;
}

/**
 * ABAC attribute condition
 */
export interface AttributeCondition {
  field: string;
  operator: 'eq' | 'neq' | 'in' | 'contains' | 'startsWith';
  value: string | string[];
}

/**
 * Request context for middleware
 */
export interface RequestContext {
  requestId?: string;
  traceId?: string;
  sessionId?: string;
  ipAddress?: string;
  userAgent?: string;
}
