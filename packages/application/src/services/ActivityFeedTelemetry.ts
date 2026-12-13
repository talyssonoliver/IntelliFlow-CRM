/**
 * Activity Feed Telemetry
 * IFC-204: Activity feed performance observability
 *
 * Lets the application and adapter layers report how long feed queries take without
 * knowing about the logger. Events carry the tenant id and measurements only: never
 * search text, entity ids, actor names, e-mail addresses or any other personal data.
 */

/** The feed operation a measurement belongs to. */
export type ActivityFeedOperation = 'unified' | 'entity' | 'search' | 'stats';

/** One source query (a table, or the grouped stats UNION) inside a repository call. */
export interface ActivityFeedSourceQueryEvent {
  event: 'activity_feed.source_query';
  tenantId: string;
  operation: ActivityFeedOperation;
  /** An ActivityFeedSource, or `GROUPED` for the single stats UNION ALL query. */
  source: string;
  durationMs: number;
  /** Rows the query returned (feed/search); stats queries report 0. */
  rowCount: number;
  ok: boolean;
}

/** A whole repository call: every source query it ran, measured end to end. */
export interface ActivityFeedRepositoryQueryEvent {
  event: 'activity_feed.query';
  tenantId: string;
  operation: ActivityFeedOperation;
  durationMs: number;
  sourceCount: number;
  itemCount: number;
  ok: boolean;
}

/** The service's cache-aside outcome for a feed page or stats. */
export interface ActivityFeedCacheEvent {
  event: 'activity_feed.cache';
  tenantId: string;
  operation: ActivityFeedOperation;
  /** bypass: the query is not cache-eligible (filters, a later page, entity feed, search). */
  cache: 'hit' | 'miss' | 'bypass';
}

export type ActivityFeedTelemetryEvent =
  | ActivityFeedSourceQueryEvent
  | ActivityFeedRepositoryQueryEvent
  | ActivityFeedCacheEvent;

export interface ActivityFeedTelemetryPort {
  /** Record one event. Must never throw: telemetry cannot change a feed response. */
  record(event: ActivityFeedTelemetryEvent): void;
}

/** The sink used when none is given: measurements are dropped. */
export const NOOP_ACTIVITY_FEED_TELEMETRY: ActivityFeedTelemetryPort = {
  record: () => undefined,
};
