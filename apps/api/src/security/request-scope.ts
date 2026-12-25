/**
 * Request scope for the container's services.
 *
 * The container builds its services and repositories once, on one Prisma client made by
 * `createRequestScopedPrisma`. That client asks this module, on every model operation, on whose
 * behalf the work runs. There are three answers:
 *
 *  - a tenant: every signed-in tRPC call (set by the sign-in middleware in trpc.ts). The tenant
 *    filter of `ctx.prismaWithTenant` (./tenant-filter.ts) is applied.
 *  - the system: work that has no session on purpose and passes the tenant itself (timers,
 *    webhooks, public, partner and platform-operator routes). It is marked with
 *    `runAsSystem(reason, fn)` at its entry point, and runs unfiltered.
 *  - nothing: the entry point was never marked, or the context was lost. An operation on a
 *    tenant-owned model is refused and logged, so a gap shows as an error, not as open data.
 *
 * A service added to the container later is covered without any code of its own.
 *
 * The limits of the filter are described in ./tenant-filter.ts.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { PrismaClient } from '@intelliflow/db';
import { scopeTenantArgs, tenantModelInfo } from './tenant-filter';

export type RequestScope =
  | { readonly kind: 'tenant'; readonly tenantId: string }
  | { readonly kind: 'system'; readonly reason: string };

const storage = new AsyncLocalStorage<RequestScope>();

/** Thrown when a service touches tenant data and nobody said on whose behalf. */
export class MissingRequestScopeError extends Error {
  constructor(model: string, operation: string) {
    super(`${model}.${operation} ran without a request scope`);
    this.name = 'MissingRequestScopeError';
  }
}

/** Run `fn`, and everything it awaits or starts, on behalf of one tenant. */
export function runInRequestScope<T>(tenantId: string, fn: () => T): T {
  if (!tenantId) throw new Error('runInRequestScope: tenantId is required');
  return storage.run({ kind: 'tenant', tenantId }, fn);
}

/**
 * Run `fn`, and everything it awaits or starts, as system work: no tenant filter is added, so the
 * code inside must pass the tenant itself. Never use it to make a signed-in call work.
 */
export function runAsSystem<T>(reason: string, fn: () => T): T {
  return storage.run({ kind: 'system', reason }, fn);
}

/** On whose behalf the current work runs, or undefined when nobody said. */
export function getRequestScope(): RequestScope | undefined {
  return storage.getStore();
}

/** The `args` of one operation under the current scope; throws when tenant data has no scope. */
export function applyRequestScope(
  model: string | undefined,
  operation: string,
  args: unknown
): unknown {
  const scope = storage.getStore();
  if (scope?.kind === 'system') return args;
  if (scope) return scopeTenantArgs(model, operation, args, scope.tenantId);
  if (!tenantModelInfo(model)) return args;
  const error = new MissingRequestScopeError(String(model), operation);
  console.error('[request-scope] refused:', error.stack ?? error.message);
  throw error;
}

/**
 * A client that applies the current scope to every model operation.
 *
 * The scope of a query is the one in force when the query is awaited, not when it is built: a
 * Prisma query is lazy and runs on its first `await` or `then`. So a callback given to
 * `runInRequestScope` or `runAsSystem` must await its queries (an `async` callback does), not
 * return an unawaited one.
 */
export function createRequestScopedPrisma(prisma: PrismaClient): PrismaClient {
  const scoped = prisma.$extends({
    name: 'request-scope',
    query: {
      $allModels: {
        // async, so a refusal is a rejected promise like any other failed query.
        async $allOperations({ model, operation, args, query }) {
          return query(applyRequestScope(model, operation, args) as typeof args);
        },
      },
    },
  });
  return scoped as unknown as PrismaClient;
}
