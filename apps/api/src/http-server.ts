import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import type { AnyRouter } from '@trpc/server';
import { createContext } from './context';
import { appRouter } from './router';
import { retryAfterFromCause } from './middleware/rate-limit';
import {
  createCorrelationHeaders,
  initializeRequestContext,
  runWithContext,
} from './tracing/correlation';
import {
  getDatabaseStats,
  getDetailedHealth,
  getLivenessHealth,
  getPingHealth,
  getReadinessHealth,
} from './modules/misc/health.service';
import { container, containerReady } from './container';
import { runAsSystem } from './security/request-scope';
import {
  API_BACKGROUND_JOBS_ENV,
  apiBackgroundJobsEnabled,
  startBackgroundJobs,
} from './background-jobs';
import { getHealthProbes } from './modules/misc/health-probes';
import { processStripeWebhook } from './webhooks/stripe-webhook';
import { handleEmailTracking } from './modules/email/email-tracking-http';
import { handlePmEventsRoute } from './modules/pm-events/handle-pm-events-route';
import {
  handleTaskAutomationWebhookRoute,
  matchTaskAutomationWebhookPath,
} from './modules/task/automation/task-automation-webhook';
import {
  createTaskAutomationRuntime,
  getTaskAutomationWebhookDeps,
} from './modules/task/automation/task-automation-runtime';
import {
  startTaskAutomationRunner,
  taskAutomationRunnerIntervalFromEnv,
} from './modules/task/automation/task-automation-runner';
import {
  lookAtOpenChanges,
  lookAtPurchases,
  openChangesIntervalFromEnv,
  startOpenChangesLook,
} from './modules/billing/open-changes-look';

export const API_PORT = Number(process.env.PORT ?? 4000);

type ApiContext = Awaited<ReturnType<typeof createContext>>;
type ApiContextFactory = (
  opts?: Parameters<typeof createContext>[0]
) => ApiContext | Promise<ApiContext>;

type ApiServerOptions = {
  port?: number;
  router?: AnyRouter;
  createContext?: ApiContextFactory;
};

function normalizePathname(pathname: string): string {
  if (pathname === '/') {
    return pathname;
  }

  return pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
}

function getOrigin(req: IncomingMessage): string {
  const host = req.headers.host ?? `localhost:${API_PORT}`;
  return `http://${host}`;
}

function createHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();

  for (const [name, value] of Object.entries(req.headers)) {
    if (!value) {
      continue;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
      continue;
    }

    headers.set(name, value);
  }

  return headers;
}

async function readRequestBody(req: IncomingMessage): Promise<Buffer | undefined> {
  const method = req.method?.toUpperCase() ?? 'GET';
  if (method === 'GET' || method === 'HEAD') {
    return undefined;
  }

  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

function createWebRequest(req: IncomingMessage, origin: string, body?: Buffer): Request {
  const url = new URL(req.url ?? '/', origin);
  const method = req.method?.toUpperCase() ?? 'GET';
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers: createHeaders(req),
  };

  if (body && body.length > 0 && method !== 'GET' && method !== 'HEAD') {
    init.body = body;
    init.duplex = 'half';
  }

  return new Request(url, init);
}

/**
 * Apply HTTP security headers to every API response.
 *
 * These headers protect against common web vulnerabilities:
 * - HSTS: enforce TLS for 2 years (reverts to http-only warning in dev)
 * - X-Frame-Options: prevent clickjacking — API should never be framed
 * - X-Content-Type-Options: prevent MIME sniffing
 * - X-XSS-Protection: disabled (0) — modern browsers use CSP instead
 * - Referrer-Policy: limit referrer leakage
 * - Cache-Control: prevent caching of sensitive API responses
 */
function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cache-Control', 'no-store');
}

function applyCorrelationHeaders(res: ServerResponse): void {
  applySecurityHeaders(res);
  const headers = createCorrelationHeaders();
  for (const [name, value] of Object.entries(headers)) {
    res.setHeader(name, value);
  }
}

// ---------------------------------------------------------------------------
// CORS (PERF-08/09 made the web a *cross-origin* tRPC client)
//
// Since ADR-063 Option 3, the browser calls this API directly at
// `${NEXT_PUBLIC_API_URL}/api/trpc` instead of a same-origin Next.js route.
// Every authenticated request carries an `Authorization` header, which makes
// the browser send a CORS **preflight** (`OPTIONS`) first. Without an explicit
// allow-list + preflight responder, that OPTIONS fell through to a 404 and the
// browser blocked the real request — surfacing as a phantom "not authenticated"
// redirect loop. The `CORS_ALLOWED_ORIGINS` / `API_CORS_ORIGIN` env vars were
// defined for exactly this but had never been wired up.
// ---------------------------------------------------------------------------

const CORS_ALLOWED_METHODS = 'GET, POST, OPTIONS, HEAD';
const CORS_ALLOWED_HEADERS =
  'authorization, content-type, x-trpc-source, x-request-id, x-correlation-id, x-active-tenant';

/**
 * Build the allowed-origin set from env (comma-separated `CORS_ALLOWED_ORIGINS`
 * and/or `API_CORS_ORIGIN`) merged with safe defaults: localhost dev origins and
 * the canonical Vercel production web origin. A literal `*` entry opts into
 * reflect-any-origin (echoed back, never the wildcard, so credentials still work).
 */
function buildAllowedOrigins(): Set<string> {
  const fromEnv = [process.env.CORS_ALLOWED_ORIGINS, process.env.API_CORS_ORIGIN]
    .filter((v): v is string => Boolean(v))
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);

  const defaults = [
    'http://localhost:3000',
    'http://localhost:3002',
    'https://intelli-flow-crm-web.vercel.app',
    'https://intelli-flow-crm-web-talyssons-projects.vercel.app',
  ];

  return new Set([...defaults, ...fromEnv]);
}

// Resolve the allow-list from env, memoised by the env values so prod (env set
// once at boot) parses only once, while tests that mutate CORS_ALLOWED_ORIGINS /
// API_CORS_ORIGIN see the change take effect (the set is NOT frozen at import).
let cachedEnvKey: string | null = null;
let cachedOrigins = new Set<string>();
let cachedReflectAny = false;
function getAllowedOrigins(): { set: Set<string>; reflectAny: boolean } {
  const key = `${process.env.CORS_ALLOWED_ORIGINS ?? ''}|${process.env.API_CORS_ORIGIN ?? ''}`;
  if (key !== cachedEnvKey) {
    cachedEnvKey = key;
    cachedOrigins = buildAllowedOrigins();
    cachedReflectAny = cachedOrigins.has('*');
  }
  return { set: cachedOrigins, reflectAny: cachedReflectAny };
}

/** Resolve the echo-back origin for this request, or null when not allowed. */
function resolveAllowedOrigin(req: IncomingMessage): string | null {
  const origin = req.headers.origin;
  if (!origin) return null;
  const { set, reflectAny } = getAllowedOrigins();
  if (reflectAny) return origin;
  return set.has(origin) ? origin : null;
}

function applyCorsHeaders(res: ServerResponse, allowedOrigin: string): void {
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', CORS_ALLOWED_METHODS);
  res.setHeader('Access-Control-Allow-Headers', CORS_ALLOWED_HEADERS);
  // The cross-origin web client reads this to wait the right time after a 429.
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After');
  // NOTE: deliberately NO `Access-Control-Allow-Credentials`. The web client
  // authenticates with a Bearer token (from localStorage), never cookies, so
  // cross-origin requests are not credentialed. Omitting it keeps a permissive
  // `CORS_ALLOWED_ORIGINS=*` (used for local/test) from becoming a footgun —
  // reflect-any + credentials would let any site read authenticated responses.
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  payload: unknown,
  headOnly: boolean
): void {
  applyCorrelationHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');

  if (headOnly) {
    res.end();
    return;
  }

  res.end(JSON.stringify(payload));
}

async function writeFetchResponse(
  res: ServerResponse,
  response: Response,
  headOnly: boolean
): Promise<void> {
  applyCorrelationHeaders(res);
  res.statusCode = response.status;

  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });

  if (headOnly) {
    res.end();
    return;
  }

  const buffer = Buffer.from(await response.arrayBuffer());
  res.end(buffer);
}

function sendMethodNotAllowed(res: ServerResponse, headOnly: boolean): void {
  applyCorrelationHeaders(res);
  res.statusCode = 405;
  res.setHeader('Allow', 'GET, HEAD');
  res.setHeader('Content-Type', 'application/json');

  if (headOnly) {
    res.end();
    return;
  }

  res.end(JSON.stringify({ error: 'Method Not Allowed' }));
}

function sendNotFound(res: ServerResponse, headOnly: boolean): void {
  applyCorrelationHeaders(res);
  res.statusCode = 404;
  res.setHeader('Content-Type', 'application/json');

  if (headOnly) {
    res.end();
    return;
  }

  res.end(JSON.stringify({ error: 'Not Found' }));
}

function sendInternalError(res: ServerResponse, error: unknown, headOnly: boolean): void {
  applyCorrelationHeaders(res);
  res.statusCode = 500;
  res.setHeader('Content-Type', 'application/json');

  if (headOnly) {
    res.end();
    return;
  }

  res.end(
    JSON.stringify({
      error: 'Internal Server Error',
      message: error instanceof Error ? error.message : 'Unknown error',
    })
  );
}

function toDatabaseStatsStatusCode(status: 'ok' | 'unsupported' | 'error'): number {
  return status === 'error' ? 503 : 200;
}

/** Exact pathnames served by {@link handleHealthRoute} (both bare and /api-prefixed). */
const HEALTH_PATHS = new Set<string>([
  '/health',
  '/api/health',
  '/health/live',
  '/api/health/live',
  '/health/ready',
  '/api/health/ready',
  '/health/detailed',
  '/api/health/detailed',
  '/health/db',
  '/api/health/db',
]);

async function handleHealthRoute(
  pathname: string,
  createContextFn: ApiContextFactory,
  webRequest: Request,
  res: ServerResponse,
  headOnly: boolean
): Promise<boolean> {
  // Only health *paths* are GET/HEAD-only. The method guard must NOT run for
  // unrelated pathnames — doing so 405s every non-GET request (Stripe webhook
  // POSTs, tRPC mutations) before their own handlers, downstream, can see them.
  if (!HEALTH_PATHS.has(pathname)) {
    return false;
  }

  const method = webRequest.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    sendMethodNotAllowed(res, headOnly);
    return true;
  }

  switch (pathname) {
    case '/health':
    case '/api/health':
      sendJson(res, 200, getPingHealth(), headOnly);
      return true;
    case '/health/live':
    case '/api/health/live':
      sendJson(res, 200, getLivenessHealth(), headOnly);
      return true;
    case '/health/ready':
    case '/api/health/ready': {
      const ctx = await Promise.resolve(createContextFn({ req: webRequest }));
      const readiness = await getReadinessHealth(ctx, getHealthProbes());
      sendJson(res, readiness.ready ? 200 : 503, readiness, headOnly);
      return true;
    }
    case '/health/detailed':
    case '/api/health/detailed': {
      const ctx = await Promise.resolve(createContextFn({ req: webRequest }));
      const health = await getDetailedHealth(
        ctx,
        { includeDatabaseStats: true },
        getHealthProbes()
      );
      // /health/detailed always returns 200; degradation is carried in the JSON
      // body. This matches the worker health convention (degraded = "still
      // operational, just degraded") and the documented contract. Only
      // /health/ready and /health/db return 503 (not-ready / DB error) so
      // load balancers don't pull a merely-degraded API out of rotation.
      sendJson(res, 200, health, headOnly);
      return true;
    }
    case '/health/db':
    case '/api/health/db': {
      const ctx = await Promise.resolve(createContextFn({ req: webRequest }));
      const dbStats = await getDatabaseStats(ctx);
      sendJson(res, toDatabaseStatsStatusCode(dbStats.status), dbStats, headOnly);
      return true;
    }
    default:
      return false;
  }
}

async function handleTrpcRoute(
  pathname: string,
  router: AnyRouter,
  createContextFn: ApiContextFactory,
  webRequest: Request,
  res: ServerResponse,
  headOnly: boolean
): Promise<boolean> {
  let endpoint: string | null = null;

  if (pathname === '/trpc' || pathname.startsWith('/trpc/')) {
    endpoint = '/trpc';
  } else if (pathname === '/api/trpc' || pathname.startsWith('/api/trpc/')) {
    endpoint = '/api/trpc';
  }

  if (!endpoint) {
    return false;
  }

  const response = await fetchRequestHandler({
    endpoint,
    req: webRequest,
    router,
    createContext: () => Promise.resolve(createContextFn({ req: webRequest })),
    // A rate-limited call says when to come back (the longest wait of the batch).
    responseMeta: ({ errors }) => {
      const waits = errors
        .filter((error) => error.code === 'TOO_MANY_REQUESTS')
        .map((error) => retryAfterFromCause(error.cause) ?? 0);
      const wait = Math.max(0, ...waits);
      return wait > 0 ? { headers: { 'Retry-After': String(wait) } } : {};
    },
  });

  await writeFetchResponse(res, response, headOnly);
  return true;
}

/**
 * IFC-314 (step 3): verified raw-body Stripe webhook route. Lives on the same
 * service as tRPC; the raw bytes (needed for signature verification) are still
 * intact here, before tRPC would JSON-parse them. Fails closed when the secret
 * is unset. POST only.
 */
async function handleStripeWebhookRoute(
  pathname: string,
  req: IncomingMessage,
  body: Buffer | undefined,
  res: ServerResponse,
  headOnly: boolean
): Promise<boolean> {
  if (pathname !== '/api/webhooks/stripe' && pathname !== '/webhooks/stripe') {
    return false;
  }
  if ((req.method?.toUpperCase() ?? 'GET') !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' }, headOnly);
    return true;
  }

  // This is a direct route that does NOT pass through createContext, so it must
  // await the lazily/async-initialised container itself — otherwise a cold Stripe
  // webhook could touch the container Proxy (adapters/moduleAccess below) before
  // `_resolved` is populated and 500 mid-init. Instant once resolved.
  await containerReady;

  const rawBody = body?.toString('utf8') ?? '';
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') headers[key] = value;
    else if (Array.isArray(value)) headers[key] = value[0] ?? '';
  }

  const adapters = container.get<{
    stripeSubscriptionRepository: import('@intelliflow/domain').StripeSubscriptionRepository;
    portalDeliverySync: Parameters<typeof processStripeWebhook>[2]['portalSync'];
    setupInstalmentRepository: Parameters<typeof processStripeWebhook>[2]['setupInstalments'];
  }>('adapters');
  const moduleAccess = ((): Parameters<typeof processStripeWebhook>[2]['moduleAccess'] => {
    try {
      return container.get('moduleAccess');
    } catch {
      return null;
    }
  })();

  // Agreement clause 5: a subscription that ends starts the customer's data export at once.
  const { prisma } = await import('@intelliflow/db');
  const {
    currentStripeSubscription,
    followOpenPlanChange,
    settleCardOrLater,
    workspacePlansInStripe,
  } = await import('./modules/billing/billing.router.js');
  const { settleAttemptOf, reportPaidWithoutWorkspace, reportOtherWorkspace } =
    await import('./modules/billing/one-subscription.js');
  const { createEndedSubscriptionExportHook } =
    await import('./modules/workspace-export/ended-subscription-export.js');

  // Signed by Stripe, no session: the event names the customer it is about.
  const webhookDeps: Parameters<typeof processStripeWebhook>[2] = {
    currentSubscription: currentStripeSubscription,
    plansOfWorkspace: (tenantId) =>
      workspacePlansInStripe(prisma as unknown as import('@intelliflow/db').PrismaClient, tenantId),
    settleAttempt: (tenantId, made) =>
      settleAttemptOf(prisma as unknown as import('@intelliflow/db').PrismaClient, tenantId, made),
    workspaceIsGone: reportPaidWithoutWorkspace,
    workspaceIsChanged: reportOtherWorkspace,
    settleCard: (id) =>
      settleCardOrLater(prisma as unknown as import('@intelliflow/db').PrismaClient, id),
    followPlanChange: (tenantId) =>
      followOpenPlanChange(
        prisma as unknown as import('@intelliflow/db').PrismaClient,
        tenantId,
        container
      ),
    workspaceExists: async (id) => (await prisma.tenant.count({ where: { id } })) > 0,
    onSubscriptionEnded: createEndedSubscriptionExportHook(
      prisma as unknown as import('@intelliflow/db').PrismaClient,
      console
    ),
    subscriptionRepository: adapters.stripeSubscriptionRepository,
    portalSync: adapters.portalDeliverySync,
    setupInstalments: adapters.setupInstalmentRepository,
    moduleAccess,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    logger: console,
  };
  const result = await runAsSystem('stripe webhook', () =>
    processStripeWebhook(rawBody, headers, webhookDeps)
  );

  sendJson(
    res,
    result.statusCode,
    { success: result.success, message: result.message, eventId: result.eventId },
    headOnly
  );
  return true;
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  router: AnyRouter,
  createContextFn: ApiContextFactory
): Promise<void> {
  const origin = getOrigin(req);
  const pathname = normalizePathname(new URL(req.url ?? '/', origin).pathname);
  const method = req.method?.toUpperCase() ?? 'GET';
  const headOnly = method === 'HEAD';

  // PG-208: signed task-automation webhook. Matched before CORS (server-to-server,
  // no browser access) and before the global body read (its own 64 KB bounded read).
  const webhookToken = matchTaskAutomationWebhookPath(pathname);
  if (webhookToken !== null) {
    applyCorrelationHeaders(res);
    await runAsSystem('task automation webhook', async () =>
      handleTaskAutomationWebhookRoute(req, res, webhookToken, await getTaskAutomationWebhookDeps())
    );
    return;
  }

  // Row 41: the open pixel and click redirect a mail reader calls (public, signature-checked).
  if (await handleEmailTracking(req, res, pathname, origin)) return;

  // CORS: echo an allowed origin onto every response, and short-circuit the
  // preflight here — OPTIONS must never reach the health/tRPC routers (they'd
  // 404/405 it and the browser would block the real request). Disallowed
  // origins simply get no Allow-Origin header (the browser blocks them).
  const allowedOrigin = resolveAllowedOrigin(req);
  if (allowedOrigin) {
    applyCorsHeaders(res, allowedOrigin);
  }
  if (method === 'OPTIONS') {
    applyCorrelationHeaders(res);
    res.statusCode = 204;
    res.end();
    return;
  }

  const body = await readRequestBody(req);
  const webRequest = createWebRequest(req, origin, body);

  if (await handleHealthRoute(pathname, createContextFn, webRequest, res, headOnly)) {
    return;
  }

  if (await handleStripeWebhookRoute(pathname, req, body, res, headOnly)) {
    return;
  }

  // CRM-PR-A: PM-event receiver for the leangency-portal outbox drain (ADR-022).
  // Plain-JSON POST verified by the shared PORTAL_INTERNAL_SECRET bearer + a
  // deterministic Idempotency-Key; ingestion-only (idempotent ledger, no workflow).
  const pmEventsResult = await handlePmEventsRoute(
    pathname,
    req.method,
    req.headers,
    body?.toString('utf8') ?? ''
  );
  if (pmEventsResult) {
    sendJson(res, pmEventsResult.statusCode, pmEventsResult.body, headOnly);
    return;
  }

  if (await handleTrpcRoute(pathname, router, createContextFn, webRequest, res, headOnly)) {
    return;
  }

  sendNotFound(res, headOnly);
}

export function createApiServer(options: ApiServerOptions = {}): http.Server {
  const router = options.router ?? appRouter;
  const createContextFn = options.createContext ?? createContext;

  return http.createServer((req, res) => {
    const requestContext = initializeRequestContext(req.headers);

    runWithContext(requestContext, async () => {
      try {
        await handleRequest(req, res, router, createContextFn);
      } catch (error) {
        console.error('[API] HTTP request failed:', error);
        sendInternalError(res, error, (req.method?.toUpperCase() ?? 'GET') === 'HEAD');
      }
    }).catch((error: unknown) => {
      // The 500 responder itself threw (e.g. headers already sent): nothing more can be
      // written to the client, so surface it in the server log rather than crash the process.
      console.error('[API] HTTP error responder failed:', error);
    });
  });
}

/** What was left open in any workspace: nobody asks for it, so it is the system. */
async function followOpenChanges(): Promise<void> {
  const { prisma } = await import('@intelliflow/db');
  const { followOpenPlanChange, settleCardOf } =
    await import('./modules/billing/billing.router.js');
  const db = prisma as unknown as import('@intelliflow/db').PrismaClient;
  await lookAtOpenChanges(db, (tenantId) => followOpenPlanChange(db, tenantId, container));
  await lookAtPurchases(db, (subscriptionId) => settleCardOf(db, subscriptionId));
}

export function startApiServer(options: ApiServerOptions = {}): http.Server {
  const port = options.port ?? API_PORT;
  const server = createApiServer(options);

  // Every handler awaits `containerReady` itself before touching the lazily-initialised
  // container, so listening immediately is safe: a mid-init request waits in its handler.
  server.listen(port, () => {
    console.log(`[API] HTTP server listening on http://localhost:${port}`);
  });

  // PG-198 / PG-207 / PG-203: approval sweep, bounce scanner and DSAR deadline alerts —
  // long-lived server process only. API_BACKGROUND_JOBS=off keeps an idle api free of
  // outbound traffic so Railway can sleep it; the combined worker runs them instead.
  if (apiBackgroundJobsEnabled(process.env)) {
    startBackgroundJobs({ ready: () => containerReady });
  } else {
    console.warn(
      `[API] WARN background jobs disabled (${API_BACKGROUND_JOBS_ENV}=off): the approval sweep, ` +
        'email bounce scan and DSAR deadline alerts run only if the combined worker has COMBINED_BACKGROUND_JOBS=on. ' +
        'If neither is set nothing runs them; /health/detailed reports degraded after 3x the interval.'
    );
  }

  // PG-208: task automation runner — long-lived server process only; the event intake is
  // registered only when the runner runs. Not behind API_BACKGROUND_JOBS: the intake listens
  // on the in-memory event bus, so the combined worker could not run it.
  // TASK_AUTOMATION_INTERVAL_MS=0 turns it off.
  const automationIntervalMs = taskAutomationRunnerIntervalFromEnv(process.env);
  if (automationIntervalMs > 0) {
    containerReady
      .then(() => createTaskAutomationRuntime())
      .then((runtime) =>
        startTaskAutomationRunner({
          intervalMs: automationIntervalMs,
          run: () => runAsSystem('task automation runner', () => runtime.tick()),
        })
      )
      .catch((error: unknown) => {
        console.error(
          '[task-automation] runtime failed to start:',
          error instanceof Error ? error.message : error
        );
      });
  }

  // Not behind API_BACKGROUND_JOBS: the worker has no Stripe key. Off without one here, too.
  const stopLooking = startOpenChangesLook({
    intervalMs: openChangesIntervalFromEnv(process.env),
    run: () => runAsSystem('open plan changes', followOpenChanges),
  });
  server.once('close', stopLooking);

  return server;
}
