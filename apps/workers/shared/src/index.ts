/**
 * Worker Shared Infrastructure
 *
 * Exports all shared utilities for IntelliFlow workers.
 *
 * @module @intelliflow/worker-shared
 * @task IFC-163
 */

// Configuration
export {
  WorkerConfigSchema,
  RedisConfigSchema,
  QueueConfigSchema,
  TelemetryConfigSchema,
  CircuitBreakerConfigSchema,
  HealthCheckConfigSchema,
  loadWorkerConfig,
  validateConfig,
  createTestConfig,
  getRedisConfig,
} from './worker-config';

export type {
  WorkerConfig,
  RedisConfig,
  QueueConfig,
  TelemetryConfig,
  CircuitBreakerConfig,
  HealthCheckConfig,
} from './worker-config';

// Base Worker
export { BaseWorker } from './base-worker';

// Spans for polled work (outbox polls, maintenance ticks); BaseWorker opens the job spans (IFC-097).
export { runWorkSpan } from '@intelliflow/observability';
// Outbox consumer metrics (IFC-151).
export { createOutboxMetrics } from '@intelliflow/observability';
export type { OutboxMetrics, OutboxOutcome } from '@intelliflow/observability';
export type { BaseWorkerOptions } from './base-worker';

// Shared document text-extraction helpers
export {
  fetchDocument,
  extractTextFromBuffer,
  htmlToText,
  createChunks,
  createSupabaseDocumentStorage,
} from './text-extraction';
export type { DocumentStorage, FetchDocumentOptions } from './text-extraction';

// Queue Connector
export { QueueConnector } from './queue-connector';
export { isExpectedJobOutcome, markExpectedJobOutcome } from './job-outcome';
export type { QueueConnectionOptions, QueueStats, JobProcessor } from './queue-connector';

// Health Server
export { HealthServer, createDefaultHealthProvider } from './health-server';
export type { HealthProvider, HealthServerOptions } from './health-server';

// Graceful Shutdown
export { setupGracefulShutdown, createCompositeShutdown } from './graceful-shutdown';
export type { GracefulShutdownOptions, ShutdownHandler } from './graceful-shutdown';

// Types
export type {
  HealthStatus,
  ComponentHealth,
  HealthResponse,
  ReadinessResponse,
  LivenessResponse,
  DetailedHealthResponse,
  JobResult,
  JobContext,
  WorkerState,
  WorkerStatus,
  WorkerMetrics,
  WorkerEventType,
  WorkerEvent,
  QueueConnection,
  ConnectionHealth,
} from './types';
