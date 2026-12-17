/**
 * Sentry Error Tracking Integration
 *
 * Provides error monitoring and performance tracking for IntelliFlow CRM API.
 *
 * Features:
 * - Automatic error capture and reporting
 * - Performance monitoring (transactions, spans)
 * - Release tracking and source maps
 * - User context and custom tags
 * - Environment-based configuration
 *
 * KPI: 100% error capture rate
 *
 * Environment Variables:
 * - SENTRY_DSN: Sentry project DSN (required for production)
 * - SENTRY_ENABLED: Enable/disable Sentry (default: true in production)
 * - SENTRY_ENVIRONMENT: Environment name (default: NODE_ENV)
 * - SENTRY_TRACES_SAMPLE_RATE: Traces sampling rate (default: 0.1 = 10%)
 * - npm_package_version: Package version for release tracking
 *
 * @see https://docs.sentry.io/platforms/node/
 */

import { isNodeSdkStarted } from './otel-state';

type SentryNodeModule = typeof import('@sentry/node');
type SentrySeverityLevel = 'fatal' | 'error' | 'warning' | 'log' | 'info' | 'debug';
type SentryUser = { id: string; email?: string; username?: string } | null;
type SentryErrorContext = {
  user?: { id: string; email?: string };
  tags?: Record<string, string>;
  extra?: Record<string, unknown>;
};

interface SentryFacade {
  captureException(error: Error, context?: SentryErrorContext): string;
  captureMessage(message: string, level?: SentrySeverityLevel): string | undefined;
  startSpan(name: string, operation: string): unknown;
  setUser(user: SentryUser): void;
  setTag(key: string, value: string): void;
  setContext(key: string, value: Record<string, unknown>): void;
  flush(timeout: number): Promise<boolean>;
  close(timeout: number): Promise<void>;
}

const noopSentryFacade: SentryFacade = {
  captureException: () => '',
  captureMessage: () => undefined,
  startSpan: () => undefined,
  setUser: () => {},
  setTag: () => {},
  setContext: () => {},
  flush: async () => true,
  close: async () => {},
};

let sentryFacade: SentryFacade = noopSentryFacade;
let sentryModulePromise: Promise<SentryNodeModule> | null = null;

/**
 * Sentry configuration
 */
interface SentryConfig {
  enabled: boolean;
  dsn: string | undefined;
  environment: string;
  release: string;
  tracesSampleRate: number;
  debug: boolean;
}

function envString(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  if (!trimmed) return fallback;
  return trimmed;
}

function envNumber(value: string | undefined, fallback: number): number {
  const parsed = Number.parseFloat(value ?? '');
  return Number.isFinite(parsed) ? parsed : fallback;
}

function loadSentryNode(): Promise<SentryNodeModule> {
  // Keep Sentry out of the Next.js route bundle; load it only in the Node API runtime.
  sentryModulePromise ??= import(/* webpackIgnore: true */ '@sentry/node');
  return sentryModulePromise;
}

function bindSentryFacade(Sentry: SentryNodeModule): void {
  sentryFacade = {
    captureException: (error, context) =>
      Sentry.captureException(error, {
        user: context?.user,
        tags: context?.tags,
        extra: context?.extra,
      }),
    captureMessage: (message, level = 'info') => Sentry.captureMessage(message, level),
    startSpan: (name, operation) =>
      Sentry.startSpan(
        {
          name,
          op: operation,
        },
        () => {
          // Span implementation
        }
      ),
    setUser: (user) => Sentry.setUser(user),
    setTag: (key, value) => Sentry.setTag(key, value),
    setContext: (key, value) => Sentry.setContext(key, value),
    flush: (timeout) => Sentry.flush(timeout),
    close: async (timeout) => {
      await Sentry.close(timeout);
    },
  };
}

/**
 * Get Sentry configuration from environment
 */
function getSentryConfig(): SentryConfig {
  const environment = envString(process.env.NODE_ENV, 'development');
  const isDevelopment = environment === 'development';
  const releaseVersion = envString(process.env.npm_package_version, '0.1.0');

  return {
    enabled: process.env.SENTRY_ENABLED !== 'false' && !isDevelopment,
    dsn: process.env.SENTRY_DSN,
    environment: envString(process.env.SENTRY_ENVIRONMENT, environment),
    release: `intelliflow-api@${releaseVersion}`,
    tracesSampleRate: envNumber(process.env.SENTRY_TRACES_SAMPLE_RATE, 0.1),
    debug: isDevelopment,
  };
}

// Secrets that can appear in a URL: the PG-208 task-automation webhook token (a
// path segment) and an `apikey` query parameter. One list, applied to every
// URL-bearing field of events and breadcrumbs.
const SENSITIVE_URL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(\/webhooks\/task-automation\/)[^/?#\s]+/g, '$1***'],
  [/(apikey=)[^&#\s]+/gi, '$1***'],
];

/** Replace secrets in a URL (or a `METHOD /path` string) with `***`. */
export function scrubSensitiveUrl(value: string): string {
  const scrubbed = SENSITIVE_URL_PATTERNS.reduce(
    (out, [pattern, replacement]) => out.replaceAll(pattern, replacement),
    value
  );
  return isSurveyCall(scrubbed) ? scrubSurveyInput(scrubbed) : scrubbed;
}

/** MVP-012: a public survey call (alone or in a tRPC batch) carries the link token in its input. */
function isSurveyCall(value: string | undefined): boolean {
  return !!value && value.includes('publicSurvey.');
}

function scrubSurveyInput(value: string): string {
  return value.replaceAll(/(\binput=)[^&#\s]+/g, '$1***');
}

/** Same rule as @intelliflow/observability `isSecretBearingPath`: these requests are not traced. */
export function isSecretBearingPath(urlPath: string): boolean {
  return urlPath.includes('/webhooks/task-automation/');
}

type SpanData = Record<string, unknown>;

interface ScrubbableEvent {
  request?: {
    url?: string;
    headers?: Record<string, string>;
    query_string?: unknown;
    data?: unknown;
  };
  transaction?: string;
  spans?: Array<{ description?: string; data?: SpanData }>;
  contexts?: { trace?: { data?: SpanData } };
}

/** Span attributes such as `url.full`, `url.path`, `http.target`. */
function scrubStringValues(data: SpanData | undefined): void {
  if (!data) return;
  for (const [key, value] of Object.entries(data)) {
    if (typeof value === 'string') data[key] = scrubSensitiveUrl(value);
  }
}

/** Span and trace attributes the SDK fills from the HTTP request's query string. */
const QUERY_ATTRIBUTES = ['http.query', 'url.query', 'http.request.query', 'query_string'];

function isSurveyEvent(event: ScrubbableEvent): boolean {
  const urlFields = (data: SpanData | undefined) =>
    ['url.full', 'url.path', 'http.url', 'http.target'].map((key) => data?.[key]);
  return [
    event.request?.url,
    event.transaction,
    ...(event.spans ?? []).flatMap((span) => [span.description, ...urlFields(span.data)]),
    ...urlFields(event.contexts?.trace?.data),
  ].some((value) => typeof value === 'string' && isSurveyCall(value));
}

/** A survey event keeps no request input anywhere: query strings, body and span attributes. */
function redactSurveyRequestInput(event: ScrubbableEvent): void {
  if (event.request) {
    delete event.request.query_string;
    delete event.request.data;
  }
  const blank = (data: SpanData | undefined) => {
    if (!data) return;
    for (const key of QUERY_ATTRIBUTES) if (typeof data[key] === 'string') data[key] = '***';
  };
  for (const span of event.spans ?? []) blank(span.data);
  blank(event.contexts?.trace?.data);
}

/** Error AND transaction events: every URL-bearing field, span attributes included. */
export function scrubSensitiveEventUrls(event: ScrubbableEvent): void {
  // Recognised from the request URL, the transaction name, any span or the root trace, so a
  // transaction whose request URL is already clean is still caught.
  if (isSurveyEvent(event)) redactSurveyRequestInput(event);
  if (event.request?.url) event.request.url = scrubSensitiveUrl(event.request.url);
  if (event.transaction) event.transaction = scrubSensitiveUrl(event.transaction);
  for (const span of event.spans ?? []) {
    if (span.description) span.description = scrubSensitiveUrl(span.description);
    scrubStringValues(span.data);
  }
  scrubStringValues(event.contexts?.trace?.data);
}

/** Request headers never sent to Sentry (credentials, and the replayable webhook signature). */
const SENSITIVE_HEADERS = [
  'authorization',
  'cookie',
  'x-api-key',
  'x-intelliflow-signature',
  'idempotency-key',
];

export function scrubSensitiveHeaders(event: ScrubbableEvent): void {
  const headers = event.request?.headers;
  if (!headers) return;
  for (const name of Object.keys(headers)) {
    if (SENSITIVE_HEADERS.includes(name.toLowerCase())) delete headers[name];
  }
}

export function scrubSensitiveBreadcrumbUrls(breadcrumb: { data?: Record<string, unknown> }): void {
  const data = breadcrumb.data;
  if (!data) return;
  for (const key of ['url', 'to', 'from']) {
    const value = data[key];
    if (typeof value === 'string') data[key] = scrubSensitiveUrl(value);
  }
}

/**
 * Initialize Sentry error tracking
 *
 * Sets up:
 * - Error capture with stack traces
 * - Performance monitoring (transactions)
 * - Breadcrumbs for debugging
 * - Environment and release tags
 *
 * Safe to call multiple times (only initializes once).
 */
export async function initializeSentry(): Promise<void> {
  const config = getSentryConfig();

  // Skip initialization in development or if disabled
  if (!config.enabled) {
    console.log('[Sentry] Error tracking disabled (development mode or SENTRY_ENABLED=false)');
    return;
  }

  // Require DSN in production
  if (!config.dsn) {
    console.warn('[Sentry] SENTRY_DSN not configured - error tracking disabled');
    return;
  }

  try {
    const Sentry = await loadSentryNode();
    bindSentryFacade(Sentry);

    Sentry.init({
      dsn: config.dsn,
      environment: config.environment,
      release: config.release,

      // Performance Monitoring
      tracesSampleRate: config.tracesSampleRate, // Sample 10% of transactions

      // Integrations (using modern API).
      // #1098: when our NodeSDK (src/instrument.ts) is running it already traces
      // every request with a semconv HTTP server span. With spans on, Sentry
      // registered a second HttpInstrumentation whose server span went to our
      // exporter and marked 4xx as an error, so scanner 404s burned the
      // availability SLO. `spans: false` keeps Sentry's request isolation and
      // breadcrumbs without that second span. When the NodeSDK is off
      // (OTEL_ENABLED=false, or production without an OTLP endpoint), Sentry is
      // the only HTTP tracer and keeps its spans.
      integrations: [
        Sentry.httpIntegration({
          spans: !isNodeSdkStarted(),
          // A webhook URL whose path is its credential gets no transaction at all.
          ignoreIncomingRequests: (urlPath) => isSecretBearingPath(urlPath),
        }),
        Sentry.nativeNodeFetchIntegration(),
      ],

      // Debug mode (verbose logging)
      debug: config.debug,

      // Before sending to Sentry, scrub sensitive data
      beforeSend(event) {
        scrubSensitiveEventUrls(event);
        scrubSensitiveHeaders(event);

        // Remove sensitive data from context
        if (event.contexts?.user) {
          // Keep user ID but remove email/name in production
          if (config.environment === 'production') {
            delete event.contexts.user.email;
            delete event.contexts.user.username;
          }
        }

        return event;
      },

      // Transactions skip beforeSend: scrub their URLs and span attributes too.
      beforeSendTransaction(event) {
        scrubSensitiveEventUrls(event);
        scrubSensitiveHeaders(event);
        return event;
      },

      // Before sending breadcrumbs
      beforeBreadcrumb(breadcrumb) {
        // Filter out noisy breadcrumbs
        if (breadcrumb.category === 'console' && breadcrumb.level === 'debug') {
          return null;
        }

        // Scrub sensitive URLs
        scrubSensitiveBreadcrumbUrls(breadcrumb);

        return breadcrumb;
      },
    });

    console.log(`[Sentry] Initialized error tracking for ${config.environment}`);
    console.log(`[Sentry] Release: ${config.release}`);
    console.log(`[Sentry] Traces sample rate: ${config.tracesSampleRate * 100}%`);
  } catch (error) {
    console.error('[Sentry] Failed to initialize:', error);
  }
}

/**
 * Capture an exception to Sentry
 *
 * @param error - Error to capture
 * @param context - Additional context (user, tags, etc.)
 */
export function captureException(error: Error, context?: SentryErrorContext): string {
  return sentryFacade.captureException(error, context);
}

/**
 * Capture a message to Sentry
 *
 * @param message - Message to capture
 * @param level - Severity level
 */
export function captureMessage(
  message: string,
  level: SentrySeverityLevel = 'info'
): string | undefined {
  return sentryFacade.captureMessage(message, level);
}

/**
 * Start a Sentry span for performance tracking
 *
 * @param name - Span name
 * @param operation - Operation type (http.request, db.query, etc.)
 */
export function startSpan(name: string, operation: string) {
  return sentryFacade.startSpan(name, operation);
}

/**
 * Set user context for error tracking
 *
 * @param user - User information
 */
export function setUser(user: SentryUser): void {
  sentryFacade.setUser(user);
}

/**
 * Set custom tag for error grouping
 *
 * @param key - Tag key
 * @param value - Tag value
 */
export function setTag(key: string, value: string): void {
  sentryFacade.setTag(key, value);
}

/**
 * Set custom context data
 *
 * @param key - Context key
 * @param value - Context value
 */
export function setContext(key: string, value: Record<string, unknown>): void {
  sentryFacade.setContext(key, value);
}

/**
 * Flush pending events to Sentry
 *
 * Useful before process termination to ensure all errors are sent.
 *
 * @param timeout - Timeout in milliseconds (default: 2000)
 * @returns Promise that resolves when all events are sent
 */
export async function flushSentry(timeout = 2000): Promise<boolean> {
  try {
    const result = await sentryFacade.flush(timeout);
    console.log('[Sentry] Flushed pending events');
    return result;
  } catch (error) {
    console.error('[Sentry] Error flushing events:', error);
    return false;
  }
}

/**
 * Close Sentry client gracefully
 *
 * Call this on process termination.
 */
export async function closeSentry(): Promise<void> {
  try {
    await sentryFacade.close(2000);
    console.log('[Sentry] Closed gracefully');
  } catch (error) {
    console.error('[Sentry] Error during shutdown:', error);
  }
}

// Express middleware helpers are available directly from Sentry
// For modern usage, integrate Sentry directly in your error handling
