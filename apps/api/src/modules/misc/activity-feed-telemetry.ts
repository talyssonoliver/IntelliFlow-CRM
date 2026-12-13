/**
 * Activity feed telemetry (IFC-204)
 *
 * One place that turns feed timing measurements into structured JSON log records, through the
 * api's observability logger (`apiLog`, a pino logger exported over OTLP to Loki) and never
 * through console. Every record carries the tenant id and numbers only. Fields are copied by
 * name, so nothing a caller adds (search text, entity ids, actor names, e-mail addresses, item
 * content) can reach a log line.
 *
 * Records:
 * - `activity_feed.procedure`    one per successful router call (the p95 alert reads this)
 * - `activity_feed.query`        one per repository call (duration, source count, item count)
 * - `activity_feed.source_query` one per source table query inside a repository call
 * - `activity_feed.cache`        hit, miss or bypass for the service's cache-aside lookup
 */

import type {
  ActivityFeedTelemetryEvent,
  ActivityFeedTelemetryPort,
} from '@intelliflow/application';
import { apiLog } from '../../tracing/logger';

/** Latency budget for a feed call (IFC-069 KPI, IFC-204 alert threshold: p95 above 500 ms). */
export const ACTIVITY_FEED_SLOW_MS = 500;

/** getStats has its own, tighter budget (IFC-202). */
const STATS_SLOW_MS = 200;

export type ActivityFeedProcedure = 'getUnifiedFeed' | 'getEntityFeed' | 'getStats' | 'search';

const SLOW_MS: Record<ActivityFeedProcedure, number> = {
  getUnifiedFeed: ACTIVITY_FEED_SLOW_MS,
  getEntityFeed: ACTIVITY_FEED_SLOW_MS,
  getStats: STATS_SLOW_MS,
  search: ACTIVITY_FEED_SLOW_MS,
};

/** Round to two decimals so the response and the log say the same number. */
export function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

/** Logging must never change a response: a throwing logger is swallowed. */
function log(level: 'info' | 'warn', record: Record<string, unknown>, message: string): void {
  try {
    apiLog(level, record, message);
  } catch {
    // The logger reports its own failures once; the feed keeps answering.
  }
}

export interface ProcedureTiming {
  procedure: ActivityFeedProcedure;
  tenantId: string;
  /** Milliseconds the service call took, as returned to the client. */
  queryDurationMs: number;
  /** Items in the page, when the procedure returns a page. */
  itemCount?: number;
}

/** Log the outcome of one router call. Warn level when it is over its budget. */
export function recordProcedureTiming(timing: ProcedureTiming): void {
  const slow = timing.queryDurationMs > SLOW_MS[timing.procedure];
  log(
    slow ? 'warn' : 'info',
    {
      event: 'activity_feed.procedure',
      procedure: timing.procedure,
      tenantId: timing.tenantId,
      queryDurationMs: timing.queryDurationMs,
      ...(timing.itemCount === undefined ? {} : { itemCount: timing.itemCount }),
      slow,
    },
    'activity feed procedure completed'
  );
}

/** The sink the container hands to the repository and the service. */
export function createActivityFeedTelemetry(): ActivityFeedTelemetryPort {
  return {
    record(event: ActivityFeedTelemetryEvent): void {
      switch (event.event) {
        case 'activity_feed.source_query':
          log(
            event.ok ? 'info' : 'warn',
            {
              event: event.event,
              tenantId: event.tenantId,
              operation: event.operation,
              source: event.source,
              durationMs: roundMs(event.durationMs),
              rowCount: event.rowCount,
              ok: event.ok,
            },
            'activity feed source query'
          );
          return;
        case 'activity_feed.query':
          log(
            event.ok ? 'info' : 'warn',
            {
              event: event.event,
              tenantId: event.tenantId,
              operation: event.operation,
              durationMs: roundMs(event.durationMs),
              sourceCount: event.sourceCount,
              itemCount: event.itemCount,
              ok: event.ok,
            },
            'activity feed repository query'
          );
          return;
        case 'activity_feed.cache':
          log(
            'info',
            {
              event: event.event,
              tenantId: event.tenantId,
              operation: event.operation,
              cache: event.cache,
            },
            'activity feed cache lookup'
          );
          return;
      }
    },
  };
}
