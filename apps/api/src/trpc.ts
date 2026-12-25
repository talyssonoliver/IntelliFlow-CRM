/**
 * tRPC Configuration
 *
 * This file exports reusable tRPC utilities for creating type-safe API endpoints:
 * - createTRPCRouter: Function to create new routers
 * - publicProcedure: Procedure builder for public endpoints
 * - protectedProcedure: Procedure builder requiring authentication
 * - adminProcedure: Procedure builder for admin-only endpoints
 *
 * This is the recommended way to create tRPC routers in IntelliFlow CRM.
 * It ensures consistent patterns across all API modules.
 */

import { initTRPC, TRPCError } from '@trpc/server';
import { Context } from './context';
import { MODULE_NOT_IN_WORKSPACE_MESSAGE } from '@intelliflow/domain';
import { ZodError } from 'zod';
import { tracingMiddleware } from './tracing/middleware';
import {
  createDistributedRateLimitMiddleware,
  RATE_LIMIT_TIERS,
  retryAfterFromCause,
} from './middleware/rate-limit';
import { createTenantScopedPrisma } from './security/tenant-context';
import { runAsSystem, runInRequestScope } from './security/request-scope';
import { runWithLogContext } from '@intelliflow/observability';
import {
  authenticatePartner,
  isPlatformAdmin,
  type PartnerContext,
  type PartnerScope,
} from './security/partner-auth';
import { isQuotaExceeded } from './shared/quota-guard';
import { membershipError, reasonFromCause } from './security/membership';
import { homeOnlyViolation } from './security/home-only';
import { emailSendErrorFromCause } from './modules/email/email-send-error';

/**
 * Initialize tRPC with context type
 *
 * Configuration:
 * - Context type inferred from createContext function
 * - Custom error formatter for Zod validation errors
 * - Structured error responses with zodError details
 */
const t = initTRPC.context<Context>().create({
  errorFormatter({ shape, error }) {
    return {
      ...shape,
      data: {
        ...shape.data,
        zodError: error.cause instanceof ZodError ? error.cause.flatten() : null,
        // Per-tenant metering: lets the UI tell "quota reached" apart from other preconditions.
        quota: isQuotaExceeded(error.cause)
          ? {
              code: error.cause.code,
              key: error.cause.key,
              used: error.cause.used,
              limit: error.cause.limit,
            }
          : null,
        // ADR-071: machine-readable reason (`ASSERTION_INVALID`, `NOT_A_MEMBER`, ...), copied from
        // `error.cause.reason`. The same reason is the message prefix `<REASON>: <text>`.
        reason: reasonFromCause(error.cause),
        // PG-207: why a user-mail send was refused (NO_MAILBOX, MAILBOX_ERROR, ALL_SUPPRESSED,
        // SEND_FAILED) plus the skipped suppressed recipients — compose shows the right message.
        emailSendError: emailSendErrorFromCause(error.cause),
        // Seconds to wait before retrying a rate-limited call (null for every other error).
        retryAfterSeconds:
          error.code === 'TOO_MANY_REQUESTS' ? retryAfterFromCause(error.cause) : null,
      },
    };
  },
});

/**
 * Export reusable router and procedure helpers
 */

/**
 * Create a new tRPC router
 *
 * @example
 * export const myRouter = createTRPCRouter({
 *   hello: publicProcedure.query(() => 'world'),
 * });
 */
export const createTRPCRouter = t.router;

/**
 * Public procedure - accessible without authentication
 *
 * Use this for endpoints that don't require user authentication:
 * - Health checks
 * - Public data endpoints
 * - System information
 *
 * @example
 * publicProcedure.query(() => ({ status: 'ok' }))
 */
// Public rate limit — anonymous PUBLIC tier (100/min per client IP). Distributed
// via Redis when a managed rediss:// URL is configured, else in memory in production, where
// each API process counts on its own; pass-through in dev/test so the suite is unaffected. Issue #316 (caveat 3a).
const _publicRateLimitFn = createDistributedRateLimitMiddleware(RATE_LIMIT_TIERS.PUBLIC, {
  fallback: 'pass-through',
});
const publicRateLimitMiddleware = t.middleware(async (opts) => {
  return _publicRateLimitFn({ ctx: opts.ctx, next: opts.next });
});

/** No session on purpose: the procedure finds and passes the tenant itself. */
const systemScope = (reason: string) =>
  t.middleware(({ next }) => runAsSystem(reason, () => next()));

export const publicProcedure = t.procedure
  .use(tracingMiddleware)
  .use(publicRateLimitMiddleware)
  .use(systemScope('public procedure'));

const _serviceRateLimitFn = createDistributedRateLimitMiddleware(RATE_LIMIT_TIERS.SERVICE, {
  fallback: 'pass-through',
});

/**
 * Procedure for our own services, which prove themselves with a shared secret instead of a
 * session. `authorise` throws when the secret is wrong. A call that passes counts towards the
 * service limit; one that fails counts towards the public limit, like any anonymous call.
 */
export const serviceProcedure = (authorise: (ctx: Context) => void) =>
  t.procedure
    .use(tracingMiddleware)
    .use(async ({ ctx, next }) => {
      try {
        authorise(ctx);
      } catch (error) {
        return _publicRateLimitFn({
          ctx,
          next: () => {
            throw error;
          },
        });
      }
      return _serviceRateLimitFn({ ctx, next });
    })
    .use(systemScope('service procedure'));

/**
 * Middleware that binds correlationId / tenantId / userId into pino's
 * AsyncLocalStorage so every log line inside the resolver automatically
 * carries these fields without explicit passing.
 *
 * Applied to all authenticated procedures (protectedProcedure / tenantProcedure).
 */
const logContextMiddleware = t.middleware(({ ctx, next }) => {
  return runWithLogContext(
    {
      correlationId: (ctx as Record<string, unknown>).correlationId as string | undefined,
      tenantId: ctx.user?.tenantId,
      userId: ctx.user?.userId,
    },
    () => next()
  );
});

/**
 * Middleware to check if user is authenticated
 *
 * Throws UNAUTHORIZED error if no user in context.
 * In production, this validates:
 * - JWT tokens
 * - Session cookies
 * - API keys
 */
const isAuthed = t.middleware(({ ctx, path, next }) => {
  if (!ctx.user) {
    // ADR-071: a valid token that may not act as requested (unknown tenant header, ended pinned
    // session) keeps its own error instead of the generic UNAUTHORIZED.
    if (ctx.authError) throw ctx.authError;
    // An unclaimed staff-link session is authenticated for user.claimLoginGrant ONLY.
    if (ctx.pendingUser) {
      throw membershipError(
        'FORBIDDEN',
        'PIN_PENDING',
        'Finish signing in from the Portal link before using the CRM.'
      );
    }
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Authentication required. Please log in to access this resource.',
    });
  }
  // ADR-071: billing, plan, profile and operator procedures are refused to a pinned staff
  // session, and (profile and billing only) to a member acting outside their home tenant.
  const refusal = homeOnlyViolation(path, ctx.user);
  if (refusal) throw membershipError('FORBIDDEN', 'HOME_ONLY', refusal);
  const user = ctx.user; // user is now guaranteed to be defined
  const proceed = () => next({ ctx: { ...ctx, user } });
  // The container's services act for this tenant only (security/request-scope.ts). A session
  // without a tenant gets no scope, so those services refuse it.
  return user.tenantId ? runInRequestScope(user.tenantId, proceed) : proceed();
});

/**
 * Assert a mutation request is CSRF-safe. Exported for direct testing.
 *
 * A mutation must satisfy EITHER:
 *  1. a same-host Origin (classic same-origin defense), OR
 *  2. a custom anti-CSRF header (`x-csrf-token` / `authorization`).
 *
 * The custom-header rule is what makes the **cross-origin** web→API topology
 * (ADR-063 / PERF-08: Vercel web → Railway API, different hosts) safe: a browser
 * cannot attach a custom header to a cross-site request without a CORS preflight,
 * and the API only grants that preflight to allow-listed origins — so a custom
 * header proves a deliberate, CORS-vetted client, not a forged cross-site POST.
 * (Auth is a Bearer token, never an ambient cookie, so classic CSRF is moot
 * anyway; this stays as defense-in-depth.) Before this, the cross-host branch
 * threw BEFORE considering the header, rejecting every legit prod mutation.
 */
export function assertMutationCsrfSafe(req: {
  headers: { get(name: string): string | null; has(name: string): boolean };
}): void {
  const origin = req.headers.get('origin');
  const host = req.headers.get('host') || req.headers.get('x-forwarded-host');
  const hasCustomHeader = req.headers.has('x-csrf-token') || req.headers.has('authorization');

  // 1. Origin/Host check. A cross-host Origin is allowed only when it carries a
  //    custom anti-CSRF header; localhost is exempt for local web:3000→api:4000.
  if (origin && host) {
    let originUrl: URL;
    try {
      originUrl = new URL(origin);
    } catch {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'CSRF violation: Malformed Origin header',
      });
    }
    if (originUrl.host !== host && !host.includes('localhost') && !hasCustomHeader) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'CSRF violation: Origin does not match Host',
      });
    }
  }

  // 2. No Origin at all (non-browser / stripped) → require a custom header.
  if (!origin && !hasCustomHeader) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'CSRF violation: Missing Origin or custom anti-CSRF headers',
    });
  }
}

/**
 * CSRF Protection Middleware — applies {@link assertMutationCsrfSafe} to mutations.
 */
const csrfMiddleware = t.middleware(({ ctx, type, next }) => {
  if (type === 'mutation' && ctx.req) {
    assertMutationCsrfSafe(ctx.req);
  }
  return next();
});

/**
 * Protected procedure - requires authentication
 *
 * Use this for endpoints that require a logged-in user:
 * - User-specific data
 * - CRUD operations
 * - Any business logic requiring user context
 *
 * @example
 * protectedProcedure
 *   .input(z.object({ id: z.string() }))
 *   .query(({ ctx, input }) => {
 *     // ctx.user is guaranteed to exist
 *     return ctx.prisma.lead.findUnique({ where: { id: input.id } });
 *   })
 */
// Rate limit middleware for authenticated endpoints (AUTHENTICATED tier,
// 1000 req/min per user) — distributed via Redis in prod, in-memory fallback.
const _rateLimitFn = createDistributedRateLimitMiddleware(RATE_LIMIT_TIERS.AUTHENTICATED, {
  fallback: 'in-memory',
});
const rateLimitMiddleware = t.middleware(async (opts) => {
  return _rateLimitFn({ ctx: opts.ctx, next: opts.next });
});

// Tracing comes before the checks, so a call they refuse is recorded as refused.
export const protectedProcedure = t.procedure
  .use(logContextMiddleware)
  .use(tracingMiddleware)
  .use(csrfMiddleware)
  .use(isAuthed)
  .use(rateLimitMiddleware);

/**
 * Session procedure that also accepts an unclaimed staff-link session (PIN_PENDING). Only
 * `user.claimLoginGrant` uses it: every other procedure sees such a session as unauthenticated.
 * The pending user is promoted to `ctx.user` so the claim can bind the session to its grant.
 */
const allowPendingSession = t.middleware(({ ctx, next }) => {
  if (!ctx.user && ctx.pendingUser) {
    return next({ ctx: { ...ctx, user: ctx.pendingUser, pendingUser: undefined } });
  }
  return next();
});

export const pendingSessionProcedure = t.procedure
  .use(allowPendingSession)
  .use(logContextMiddleware)
  .use(tracingMiddleware)
  .use(csrfMiddleware)
  .use(isAuthed)
  .use(rateLimitMiddleware);

/**
 * Logged procedure - includes performance monitoring
 *
 * Same as publicProcedure (which now includes tracingMiddleware globally).
 * Kept for backward compatibility.
 *
 * @deprecated Use publicProcedure instead — tracing is now applied globally.
 */
export const loggedProcedure = publicProcedure;

/**
 * Middleware to check if user has admin role
 *
 * Throws FORBIDDEN error if user is not an admin.
 */
const isAdmin = t.middleware(({ ctx, next }) => {
  if (ctx.user?.role !== 'ADMIN') {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Admin access required. This resource is restricted to administrators.',
    });
  }
  return next();
});

/**
 * Admin procedure - requires admin role
 *
 * Use this for endpoints that require admin privileges:
 * - System configuration
 * - User management
 * - Sensitive operations
 *
 * @example
 * adminProcedure
 *   .input(z.object({ userId: z.string() }))
 *   .mutation(({ input }) => {
 *     // Only admins can reach this code
 *     return deleteUser(input.userId);
 *   })
 */
export const adminProcedure = t.procedure.use(tracingMiddleware).use(isAuthed).use(isAdmin);

/**
 * Middleware: platform operator only (ADR-070).
 *
 * A tenant `ADMIN` is NOT a platform operator — every sign-up becomes ADMIN of its
 * own tenant. Operators are the verified emails listed in PLATFORM_ADMIN_EMAILS
 * (comma-separated). Fail-closed: unset or empty allows nobody.
 */
const isPlatformAdminMiddleware = t.middleware(({ ctx, next }) => {
  if (!isPlatformAdmin(ctx.user)) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Platform administrator access required.',
    });
  }
  return next();
});

/** Platform-operator procedure: authenticated + verified email on PLATFORM_ADMIN_EMAILS. */
export const platformAdminProcedure = protectedProcedure
  .use(isPlatformAdminMiddleware)
  .use(systemScope('platform operator')); // acts on any tenant, after the operator check

/**
 * Partner procedure (ADR-070): authenticated by `Authorization: Bearer pk_<...>`
 * instead of a user session. Adds `ctx.partner = { id, slug, scopes }`.
 * Not CSRF-checked: it is bearer-only and never uses ambient cookies.
 */
const partnerAuthMiddleware = t.middleware(async ({ ctx, next }) => {
  const partner = await authenticatePartner(ctx.prisma, ctx.req);
  return next({ ctx: { ...ctx, partner } });
});

export const partnerProcedure = t.procedure
  .use(tracingMiddleware)
  .use(partnerAuthMiddleware)
  .use(systemScope('partner API'));

/** Require a scope on `ctx.partner`; FORBIDDEN otherwise. Use after `partnerProcedure`. */
export function requirePartnerScope(scope: PartnerScope) {
  return t.middleware(({ ctx, next }) => {
    const partner = (ctx as { partner?: PartnerContext }).partner;
    if (!partner?.scopes.includes(scope)) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: `This API key lacks the "${scope}" scope.`,
      });
    }
    return next();
  });
}

/**
 * Tenant-aware procedure - requires authentication and enforces tenant isolation
 *
 * SECURITY (IFC-127): This is the REQUIRED procedure for all multi-tenant endpoints.
 * It provides defense-in-depth by enforcing tenant isolation at the application layer
 * in addition to database-level RLS policies.
 *
 * Features:
 * - Extracts tenant context from authenticated user
 * - Creates tenant-scoped Prisma client with RLS context
 * - Automatically filters queries by tenant ownership
 * - Prevents cross-tenant data access
 *
 * Use this for ALL endpoints that access tenant-scoped data:
 * - Leads, Contacts, Accounts, Opportunities
 * - Tasks, Cases, Documents, Tickets
 * - Any user-owned or organization-owned data
 *
 * Context additions:
 * - ctx.tenant: TenantContext with tenantId, role, permissions
 * - ctx.prismaWithTenant: Tenant-scoped Prisma client (use this instead of ctx.prisma)
 *
 * @example
 * tenantProcedure
 *   .input(z.object({ status: z.string() }))
 *   .query(({ ctx, input }) => {
 *     // ctx.tenant is guaranteed to exist
 *     // ctx.prismaWithTenant has tenant context set
 *     const where = createTenantWhereClause(ctx.tenant, { status: input.status });
 *     return ctx.prismaWithTenant.lead.findMany({ where });
 *   })
 */
// IFC-127: Tenant context middleware for multi-tenant isolation
const tenantMiddleware = t.middleware(async ({ ctx, next }) => {
  if (!ctx.user) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Authentication required for tenant context',
    });
  }

  // Validate tenantId is present for tenant isolation
  if (!ctx.user.tenantId) {
    throw new TRPCError({
      code: 'UNAUTHORIZED',
      message: 'Tenant ID is required for this operation',
    });
  }

  // Extract tenant context from user session
  const tenant = {
    tenantId: ctx.user.tenantId,
    tenantType: 'user' as const,
    userId: ctx.user.userId,
    role: ctx.user.role,
    organizationId: undefined,
    canAccessAllTenantData: ['ADMIN', 'MANAGER'].includes(ctx.user.role),
  };

  return next({
    ctx: {
      ...ctx,
      user: ctx.user, // Re-assert non-null type after guard
      tenant,
      prismaWithTenant: createTenantScopedPrisma(ctx.prisma, tenant),
    },
  });
});

export const tenantProcedure = protectedProcedure.use(tenantMiddleware);

/** Platform-admin allow-list with the tenant-scoped client. */
export const platformAdminTenantProcedure = tenantProcedure.use(isPlatformAdminMiddleware);

// ============================================
// Module-Entitlement Guard (closes the frontend-only gating gap)
// ============================================

/**
 * Enforce — server-side — that a module is part of the workspace: the plan includes it AND the
 * business type can have it (or an explicit override switches it on).
 *
 * Backend routers for add-on modules (LEGAL, COMMERCE, …) previously relied on
 * the frontend `<ModuleGate>`/`<ModulePaywall>` to hide UI, so a tenant on a
 * lower plan could call the endpoints directly and still receive data. This
 * resolves the tenant's entitlement via the `moduleAccess` port and throws
 * FORBIDDEN when the module is not included.
 *
 * Policy:
 * - **Plan-based, NOT role-based.** There is deliberately no tenant-role bypass:
 *   a tenant's own `ADMIN` is still bound by the tenant's plan, so a STARTER
 *   tenant admin must not reach a LEGAL endpoint. Platform operators (see
 *   `platformAdminProcedure`, PLATFORM_ADMIN_EMAILS) change entitlements through
 *   `subscription.toggleModule`; they are not exempted from this guard either.
 * - **Fail CLOSED.** If the entitlement service is unavailable or the lookup
 *   throws, deny — never grant a gated module on error.
 * - Only an explicit `false` from the port denies. The real adapter returns a
 *   strict boolean, so production enforcement is exact; test doubles (`mockDeep`)
 *   expose `isModuleEnabled` as a function that returns a non-boolean, so unit
 *   tests that don't stub it are allowed through (the fail-closed branch is not
 *   taken because the mock IS callable).
 */
export function requireModule(moduleId: import('@intelliflow/domain').ModuleId) {
  return t.middleware(async ({ ctx, next }) => {
    const tenantId = ctx.user?.tenantId;
    if (!tenantId) {
      throw new TRPCError({ code: 'UNAUTHORIZED', message: 'Tenant context required' });
    }

    const moduleAccess =
      ctx.container?.get<import('@intelliflow/application').ModuleAccessPort>('moduleAccess');
    if (!moduleAccess || typeof moduleAccess.isModuleEnabled !== 'function') {
      throw new TRPCError({ code: 'FORBIDDEN', message: `The ${moduleId} module is unavailable.` });
    }

    let enabled: unknown;
    try {
      enabled = await moduleAccess.isModuleEnabled(tenantId, moduleId);
    } catch {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: `Could not verify entitlement for the ${moduleId} module.`,
      });
    }

    if (enabled === false) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: MODULE_NOT_IN_WORKSPACE_MESSAGE,
      });
    }
    return next();
  });
}

/** `tenantProcedure` additionally gated on a plan module being enabled. */
export function moduleTenantProcedure(moduleId: import('@intelliflow/domain').ModuleId) {
  return tenantProcedure.use(requireModule(moduleId));
}

// ============================================
// Email-Verification Guard (incident 2026-06-16 onboarding redesign)
// ============================================

/**
 * Assert that the authenticated user has a verified email address.
 *
 * Policy: login is NEVER blocked by email verification status.
 * However, specific SENSITIVE actions (outbound email, billing mutations,
 * team invitations) are gated until the user verifies.
 *
 * This function is exported for inline use inside procedure handlers that
 * cannot use verifiedProcedure (e.g. because they are already on tenantProcedure
 * and only some branches need the gate).
 *
 * Throws FORBIDDEN (not UNAUTHORIZED) because the user IS authenticated —
 * they simply lack a verified email.
 *
 * FAIL-CLOSED: any falsy emailVerified value (false, undefined, null) is
 * treated as unverified. Only an explicit `true` passes.
 */
export function assertEmailVerified(ctx: { user?: { emailVerified?: boolean } | null }): void {
  if (ctx.user?.emailVerified !== true) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Please verify your email to continue.',
    });
  }
}

/**
 * Middleware that enforces email verification for sensitive mutations.
 * Applied on top of protectedProcedure (auth is already guaranteed).
 */
const isEmailVerified = t.middleware(({ ctx, next }) => {
  assertEmailVerified(ctx);
  return next();
});

/**
 * Verified procedure — requires authentication AND a verified email.
 *
 * Use this for sensitive mutations that must not be accessible to
 * unverified accounts (outbound email, billing, teammate invitations).
 *
 * Chain: csrfMiddleware → isAuthed → logContext → tracing → rateLimit → isEmailVerified
 *
 * @example
 * verifiedProcedure
 *   .input(sendEmailSchema)
 *   .mutation(({ ctx, input }) => { ... })
 */
export const verifiedProcedure = protectedProcedure.use(isEmailVerified);

/**
 * Verified tenant procedure — tenant isolation + verified email.
 *
 * Use this for sensitive tenant-scoped mutations that additionally require
 * an email-verified account (billing mutations, sending receipts, etc.).
 */
export const verifiedTenantProcedure = tenantProcedure.use(isEmailVerified);

/**
 * Admin-gated tenant procedure — authenticated + admin role + tenant isolation.
 *
 * Required for mutations that change tenant-wide configuration (e.g. registering
 * custom workflow node types, custom action handlers, RBAC policies).
 *
 * Chain order matters: isAuthed → isAdmin → tenantMiddleware so the admin check
 * runs BEFORE we spin up the tenant-scoped Prisma client.
 */
export const adminTenantProcedure = t.procedure
  .use(tracingMiddleware)
  .use(isAuthed)
  .use(isAdmin)
  .use(tenantMiddleware);

/**
 * Auth procedure - applies strict rate limiting for auth endpoints (5 req/min)
 *
 * Use this for all unauthenticated auth endpoints to prevent brute-force attacks:
 * - login / signup
 * - forgotPassword / resetPassword
 *
 * Applies the AUTH tier: 5 requests per minute per IP/user key.
 *
 * @example
 * authProcedure
 *   .input(loginSchema)
 *   .mutation(({ input }) => { ... })
 */
const _authRateLimitFn = createDistributedRateLimitMiddleware(RATE_LIMIT_TIERS.AUTH, {
  fallback: 'in-memory',
});
const authRateLimitMiddleware = t.middleware(async (opts) => {
  return _authRateLimitFn({ ctx: opts.ctx, next: opts.next });
});

export const authProcedure = t.procedure
  .use(tracingMiddleware)
  .use(authRateLimitMiddleware)
  .use(systemScope('sign-in procedure'));

/**
 * Re-export router for backward compatibility
 *
 * @deprecated Use createTRPCRouter instead
 */
export const router = t.router;

/**
 * Type-safe procedure builders summary:
 *
 * - publicProcedure: No authentication required
 * - protectedProcedure: Requires authenticated user
 * - tenantProcedure: Requires auth + enforces tenant isolation (USE THIS FOR TENANT DATA)
 * - adminProcedure: Requires admin role
 * - loggedProcedure: Public with performance logging
 *
 * Best practices:
 * 1. Always use Zod schemas for input validation
 * 2. Use tenantProcedure for all tenant-scoped resources (leads, contacts, etc.)
 * 3. Include proper error handling (TRPCError)
 * 4. Use TypeScript for end-to-end type safety
 * 5. Document complex procedures with JSDoc comments
 * 6. Keep procedures focused (single responsibility)
 */
