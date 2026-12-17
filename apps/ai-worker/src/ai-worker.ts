/**
 * AI Worker
 *
 * BullMQ-based worker for processing AI tasks.
 * Extends BaseWorker from worker-shared for standardized lifecycle management.
 *
 * Queues:
 * - ai:scoring - Lead scoring jobs
 * - ai:prediction - Prediction jobs (churn, NBA, qualification)
 *
 * @module ai-worker
 * @task IFC-168
 */

import { context as otelContext, propagation, trace as otelTrace } from '@opentelemetry/api';
import { Job, Queue, QueueEvents } from 'bullmq';
import express from 'express';
import type { Server } from 'node:http';
import { createBullBoard } from '@bull-board/api';
import { BullMQAdapter } from '@bull-board/api/bullMQAdapter';
import { ExpressAdapter } from '@bull-board/express';
import { BaseWorker } from '@intelliflow/worker-shared';
import type { ComponentHealth } from '@intelliflow/worker-shared';
import {
  AI_WORKER_QUEUES,
  SCORING_QUEUE,
  PREDICTION_QUEUE,
  INSIGHT_QUEUE,
  SCHEDULED_INSIGHT_JOB_NAME,
  SUMMARIZE_QUEUE,
  FEEDBACK_ANALYTICS_QUEUE,
  MEMORY_RETENTION_QUEUE,
  PORTAL_SWEEP_QUEUE,
  processScoringJob,
  processPredictionJob,
  processInsightJob,
  processSummarizeJob,
  processFeedbackAnalyticsJob,
  processMemoryRetentionJob,
  processPortalSweepJob,
  // IFC-312
  processEnrichmentJob,
  processEntityInsightJob,
  processReplyDraftJob,
  processEnquiryTriageJob,
  type EnquiryTriageJobData,
  processAccountScoringJob,
  processTagSuggestionJob,
  type EnrichmentJobData,
  type EntityInsightJobData,
  type ReplyDraftJobData,
  type AccountScoringJobData,
  type TagSuggestionJobData,
  DEFAULT_INSIGHT_JOB_OPTIONS,
  DEFAULT_SCORING_JOB_OPTIONS,
  DEFAULT_FEEDBACK_ANALYTICS_JOB_OPTIONS,
  DEFAULT_MEMORY_RETENTION_JOB_OPTIONS,
  DEFAULT_PORTAL_SWEEP_JOB_OPTIONS,
  FEEDBACK_ANALYTICS_CRON,
  MEMORY_RETENTION_CRON,
  PORTAL_SWEEP_CRON,
  type ScoringJobData,
  type ScoringJobResult,
  type PredictionJobData,
  type PredictionJobResult,
  type InsightJobData,
  type InsightJobResult,
  type SummarizeConversationJobData,
  type SummarizeConversationJobResult,
  type FeedbackAnalyticsJobData,
  type FeedbackAnalyticsJobResult,
  type MemoryRetentionJobData,
  type MemoryRetentionJobResult,
} from './jobs';
import { costTracker } from './utils/cost-tracker';
import {
  createTenantAiSpendRecorder,
  createPurposeSpendRecorder,
  createTenantAiActionsRecorder,
} from './utils/tenant-ai-spend';
import { setAiActionRecorder, setAiActionsAllowanceReader } from './lib/ai-actions-allowance';
import { insightJobQueryBudget } from './lib/insight-query-budget';
import { setPurposeSpendReader } from './lib/purpose-ceiling';
import { aiConfig, loadAIConfig } from './config/ai.config';
import { anthropicModelForTier } from './lib/anthropic-config';
import { setMonthlyBudgetStore, type MonthlyBudgetStore } from './lib/monthly-budget';
import { isExpectedJobFailure, toScoringJobFailure } from './jobs/scoring.job';
import {
  extractJobContext,
  markAgentActive,
  markAgentIdle,
  markAgentError,
  recordToolCall,
  type AgentStatusContext,
} from './services/agent-status';
import { hallucinationChecker, RedisMonitoringPublisher } from './monitoring';
import { EmbeddingModelPublisher } from './lib/embedding-model-publisher';
import type { MonitoringRedisLike } from './monitoring';
import { MonitoringFlushService } from './monitoring/monitoring-flush.service';
// IFC-117: imported from their own modules (not ./monitoring) so the boot tests' barrel mock stays small.
import { DriftDetectionScheduler } from './monitoring/drift-scheduler';
import { driftDetector } from './monitoring/drift-detector';
import { registerAiMetrics } from './monitoring/otel-ai-metrics';
import { setAuditLogAdapter } from './utils/audit-log';
import { tenantContextStore } from './tracing/tenant-context.js';
import { runWithLogContext } from '@intelliflow/observability';
import { requiredProdEnv, isProductionEnv } from '@intelliflow/validators/required-url';

// ============================================================================
// Constants
// ============================================================================

/** Dead-letter queue name for exhausted AI jobs (H8). */
const AI_DLQ_QUEUE = 'ai-dlq';

/**
 * Fallback max-attempts used when a job does not declare its own
 * `opts.attempts`. Per-queue DEFAULT_*_JOB_OPTIONS set 3; this only applies
 * if a job was enqueued without attempts set explicitly.
 */
const AI_JOB_DEFAULT_MAX_ATTEMPTS = 3;

// ============================================================================
// Types
// ============================================================================

/** Union type for all job data */
type AIJobData =
  | ScoringJobData
  | PredictionJobData
  | InsightJobData
  | SummarizeConversationJobData
  | FeedbackAnalyticsJobData
  | MemoryRetentionJobData;

/** Union type for all job results */
type AIJobResult =
  | ScoringJobResult
  | PredictionJobResult
  | InsightJobResult
  | SummarizeConversationJobResult
  | FeedbackAnalyticsJobResult
  | MemoryRetentionJobResult;

/**
 * The Redis connection for this worker's own queues. It follows the same variables as the API
 * producers' shared options, so jobs are consumed from the db they were added to.
 */
function redisConnectionOptions() {
  return {
    host: requiredProdEnv('REDIS_HOST', process.env.REDIS_HOST, 'localhost'),
    port: Number.parseInt(process.env.REDIS_PORT || '6379', 10),
    ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
    ...(process.env.REDIS_USERNAME ? { username: process.env.REDIS_USERNAME } : {}),
    ...(process.env.REDIS_DB ? { db: Number.parseInt(process.env.REDIS_DB, 10) } : {}),
    ...(process.env.REDIS_TLS === 'true' ? { tls: {} } : {}),
  };
}

/**
 * A job registered by registerScheduledJobs() (named `scheduled-*`) or a
 * fan-out sentinel ('__scheduled__' tenant). These dispatch per-tenant work
 * rather than doing agent work for a tenant of their own (#805).
 */
function isScheduledDispatchJob(job: Job<AIJobData>): boolean {
  const tenantId = (job.data as { tenantId?: unknown } | undefined)?.tenantId;
  return Boolean(job.name?.startsWith('scheduled-')) || tenantId === '__scheduled__';
}

// ============================================================================
// AI Worker
// ============================================================================

export class AIWorker extends BaseWorker<AIJobData, AIJobResult> {
  private configLoaded = false;
  private dashboardServer: Server | null = null;
  private monitoringFlushService?: MonitoringFlushService;
  // IFC-117: scheduled drift detection (first production caller of detectAllDrift).
  private driftScheduler?: DriftDetectionScheduler;
  // IFC-214: Redis-backed live snapshot publisher (paired with API-side store).
  private redisMonitoringPublisher?: RedisMonitoringPublisher;
  private embeddingModelPublisher?: EmbeddingModelPublisher;
  private prisma?: import('@intelliflow/db').PrismaClient;
  /** Unsubscribes the per-tenant AI-spend recorder from the cost tracker. */
  private stopTenantAiSpend?: () => void;
  // IFC-310: contact embedding worker for duplicate-detection runtime.
  private contactEmbedWorker?: import('./workers/contact-embed-worker.js').ContactEmbedWorker;
  // D5 / issue #259: ingestion queue consumers (text-extraction + ocr-processing).
  private ingestionWorkersHandle?: import('./workers/ingestion-workers.js').IngestionWorkersHandle;
  // #230: notification-email queue consumer (folded from apps/workers/notifications-worker).
  private notificationEmailWorkerHandle?: import('./workers/notification-email-worker.js').NotificationEmailWorkerHandle;
  private workspaceExportWorkerHandle?: import('./workers/workspace-export-worker.js').WorkspaceExportWorkerHandle;
  /** Passive dead-letter queue — no worker, just for inspection and replay. */
  private dlqQueue: Queue | null = null;
  /** QueueEvents instances for each AI queue (used for lifecycle listeners). */
  private queueEventListeners: QueueEvents[] = [];

  constructor() {
    super({
      name: 'ai-worker',
      queues: [...AI_WORKER_QUEUES],
      config: {
        queue: {
          // Ollama/LLM inference can take 30-120s — default 30s lockDuration
          // causes stale-job failures. Use 3 min lock + 90s stall check.
          lockDuration: 180_000,
          stalledInterval: 90_000,
          maxStalledCount: 3,
          concurrency: 2,
        },
        healthCheck: {
          port: Number.parseInt(process.env.HEALTH_PORT || '5000', 10),
          path: process.env.HEALTH_PATH || '/health',
          readyPath: process.env.HEALTH_READY_PATH || '/health/ready',
          livePath: process.env.HEALTH_LIVE_PATH || '/health/live',
          detailedPath: process.env.HEALTH_DETAILED_PATH || '/health/detailed',
          metricsPath: process.env.METRICS_PATH || '/metrics',
        },
      },
    });
  }

  /**
   * Initialize AI components on startup
   */
  protected async onStart(): Promise<void> {
    this.logger.info('Initializing AI components...');

    // Load AI configuration
    loadAIConfig();
    this.configLoaded = true;

    // IFC-117: AI metrics and drift detection start first and on their own, so a later boot
    // step that throws (Redis, Prisma, dashboard) can never leave them off. Neither needs the DB.
    this.startAiMonitoring();

    const model = this.getProviderModel();
    const endpoint = this.getProviderEndpoint();
    this.logger.info(
      {
        provider: aiConfig.provider,
        model,
        endpoint,
        costTrackingEnabled: aiConfig.costTracking.enabled,
        cacheEnabled: aiConfig.performance.cacheEnabled,
      },
      'AI configuration loaded'
    );

    // Initialize cost tracker
    this.logger.info('Cost tracker initialized');

    this.logger.info({ queues: AI_WORKER_QUEUES }, 'AI Worker ready to process jobs');

    // Register scheduled/repeatable jobs
    await this.registerScheduledJobs();

    // H8: Create DLQ and register lifecycle listeners on AI queues
    await this.setupDLQAndLifecycleListeners();

    // Start Bull Board dashboard
    await this.startDashboard();

    // IFC-297: Initialize Prisma and start monitoring data flush to DB
    await this.initPrismaAndMonitoring();

    // H4 + M3 + IFC-310: wire prisma-dependent services
    await this.initPrismaDependentServices();
  }

  /** IFC-117: register the OTel AI metrics and start the drift detection scheduler. */
  private startAiMonitoring(): void {
    try {
      registerAiMetrics();
      this.driftScheduler = new DriftDetectionScheduler(driftDetector);
      this.driftScheduler.start();
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'AI monitoring (OTel metrics / drift scheduler) failed to start'
      );
    }
  }

  /** IFC-297: Boot Prisma client and start the monitoring flush service. */
  private async initPrismaAndMonitoring(): Promise<void> {
    try {
      const { prisma } = await import('@intelliflow/db');
      // M4 encryption is ACTIVE — prisma from @intelliflow/db is the
      // $extends(fieldEncryptionExtension()) client (AES-256-GCM, bespoke).
      // The `as unknown as` cast aligns the extended type with the field here.
      this.prisma = prisma as unknown as typeof this.prisma;
      this.monitoringFlushService = new MonitoringFlushService(this.prisma as never);
      this.monitoringFlushService.start();
      this.logger.info('MonitoringFlushService started — flushing metrics to DB every 60s');

      // IFC-214: start Redis-backed snapshot publisher alongside the DB flush service.
      // Lazy `require` (matches apps/api/src/container.ts:188 pattern) avoids
      // bundling ioredis statically — a transitive dep via BullMQ.
      try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const IORedis = require('ioredis') as { default?: unknown } & Record<string, unknown>;
        const RedisCtor = (IORedis.default ?? IORedis) as new (
          opts: Record<string, unknown>
        ) => MonitoringRedisLike;
        const client = new RedisCtor({
          // The worker's own connection settings (host, port, password, username, db, TLS):
          // this client also holds the monthly AI budget, which must reach the same server.
          ...redisConnectionOptions(),
          lazyConnect: true,
          // During container rollouts the TCP stream briefly drops. With
          // enableOfflineQueue:false ioredis throws "Stream isn't writeable and
          // enableOfflineQueue options is false" and the snapshot tick is lost.
          // Enable the offline queue so commands buffer until the reconnect
          // completes instead of being dropped. This is metrics-publish traffic
          // (small, idempotent, TTL'd), so short-lived buffering is safe.
          // TRADE-OFF: during a PROLONGED outage this queue is unbounded (each 5s
          // tick re-enqueues redundant snapshots). Low blast radius (small + TTL'd
          // payloads), but a bounded approach (skip the tick when not `ready`) is
          // tracked in #334.
          enableOfflineQueue: true,
          // Allow a few reconnect-backed retries per command rather than failing
          // on the first transient blip; cap so a hard outage still surfaces.
          maxRetriesPerRequest: 3,
          // Bounded exponential reconnect backoff (50ms..2s) for the publisher.
          retryStrategy: (times: number) => Math.min(times * 50, 2000),
        });
        // The monthly AI budget's running total, shared by every worker (monthly-budget.ts).
        // Without it, calls on the paid provider are refused: the spend cannot be checked.
        setMonthlyBudgetStore(client as unknown as MonthlyBudgetStore);
        this.redisMonitoringPublisher = new RedisMonitoringPublisher(client, this.prisma as never);
        this.redisMonitoringPublisher.start();
        this.logger.info('RedisMonitoringPublisher started — publishing snapshots every 5s');
        // PG-199 (owner Q10): the Model Configuration page shows the embedding model this
        // worker runs; only the worker's environment says which one it is.
        this.embeddingModelPublisher = new EmbeddingModelPublisher(client);
        this.embeddingModelPublisher.start();
      } catch (innerErr) {
        this.logger.warn(
          { err: innerErr instanceof Error ? innerErr.message : String(innerErr) },
          'RedisMonitoringPublisher init failed — API will fall through to DB tier'
        );
      }
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to initialize MonitoringFlushService — monitoring data will remain in-memory only'
      );
    }
  }

  /** H4 + M3 + IFC-310: Wire services that depend on Prisma being available. */
  private async initPrismaDependentServices(): Promise<void> {
    if (!this.prisma) {
      this.logger.warn(
        'Prisma unavailable — skipping AuditLogPort, RetrievalService, and ContactEmbedWorker wiring'
      );
      return;
    }
    await this.wireAuditLogAdapter();
    await this.wireChainVersionLoader();
    await this.wireTenantAiSpend();
    await this.wireRetrievalService();
    await this.bootContactEmbedWorker();
    await this.bootIngestionWorkers();
    await this.bootNotificationEmailWorker();
    await this.bootWorkspaceExportWorker();
  }

  /**
   * Saved chain versions take effect: the shared version loader reads each tenant's active
   * version from the database. If this fails, chains keep their built-in prompts.
   */
  private async wireChainVersionLoader(): Promise<void> {
    try {
      const { configureVersionLoaderFromPrisma } =
        await import('./versioning/chain-version-loader.js');
      await configureVersionLoaderFromPrisma(this.prisma);
      // AI Chains usage: each run of a versioned chain is recorded in chain_runs.
      const { setChainRunWriter, chainRunWriterFromPrisma } =
        await import('./monitoring/chain-run-recorder.js');
      setChainRunWriter(chainRunWriterFromPrisma(this.prisma as never));
      this.logger.info("Chain version loader wired: tenants' active chain versions are in use");
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Chain version loader not wired; chains use their built-in prompts'
      );
    }
  }

  /**
   * Attribute each completed model call to the job's tenant: its estimated cost (internal
   * metric, aiSpendCentsPerMonth) and one AI action (the customer allowance,
   * aiActionsPerMonth, enforced here before each call and in the API where AI work starts).
   */
  private async wireTenantAiSpend(): Promise<void> {
    try {
      const { PrismaQuotaRepository, PrismaTenantModuleRepository, PrismaPurposeSpendRepository } =
        await import('@intelliflow/adapters');
      const { QuotaService } = await import('@intelliflow/application');
      const quota = new QuotaService(
        new PrismaQuotaRepository(this.prisma as never),
        new PrismaTenantModuleRepository(this.prisma as never)
      );
      const getTenantId = () => tenantContextStore.getStore()?.tenantId;
      const record = createTenantAiSpendRecorder({ quota, getTenantId, logger: this.logger });
      const recordAction = createTenantAiActionsRecorder({
        quota,
        getTenantId,
        logger: this.logger,
      });
      setAiActionsAllowanceReader(quota);
      setAiActionRecorder(() => recordAction());
      // PG-199: per-purpose spend feeds the purpose cost ceilings, and the same repository
      // is the spend reader of the pre-call ceiling check.
      const purposeSpend = new PrismaPurposeSpendRepository(this.prisma as never);
      setPurposeSpendReader(purposeSpend);
      const recordPurpose = createPurposeSpendRecorder({
        spend: purposeSpend,
        getTenantId,
        logger: this.logger,
      });
      this.stopTenantAiSpend = costTracker.addListener((usage) => {
        record(usage).catch((error: unknown) => {
          this.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'Tenant AI spend recorder failed unexpectedly — this usage was not attributed'
          );
        });
        recordPurpose(usage).catch((error: unknown) => {
          this.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'Per-purpose AI spend recorder failed unexpectedly — this usage was not attributed'
          );
        });
      });
      this.logger.info(
        'Tenant AI spend recorder wired — model cost counts toward aiSpendCentsPerMonth and the per-purpose ceilings; each chat call counts toward aiActionsPerMonth (tracing wrapper)'
      );
    } catch (error) {
      this.logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to wire the tenant AI spend recorder — AI spend quotas will not advance'
      );
    }
  }

  /** H4: Wire AuditLogPort so logAIAgentAction() writes to DB in addition to pino. */
  private async wireAuditLogAdapter(): Promise<void> {
    try {
      const { DurableAuditLogAdapter } = await import('@intelliflow/adapters');
      const signingKey = Buffer.from(
        process.env.AUDIT_SIGNING_KEY || 'insecure-dev-key-replace-in-production',
        'utf8'
      );
      const auditAdapter = new DurableAuditLogAdapter(this.prisma as any, signingKey);
      setAuditLogAdapter(auditAdapter);
      this.logger.info('AuditLogPort wired — audit trail will write to DB');
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Failed to wire AuditLogPort — falling back to pino-only audit trail'
      );
    }
  }

  /**
   * M3: Wire RetrievalService into the global ragContextChain singleton so that
   * NextBestActionAgent (and any other consumer of the singleton) can perform
   * real pgvector-backed RAG retrieval instead of throwing at invocation time.
   */
  private async wireRetrievalService(): Promise<void> {
    try {
      const { ragContextChain } = await import('./chains/rag-context.chain.js');
      const { RetrievalService } = await import('./services/retrieval-service.js');
      const retrievalService = new RetrievalService(this.prisma!);
      ragContextChain.setRetrievalService(retrievalService);
      this.logger.info('RetrievalService wired into ragContextChain — RAG retrieval enabled');
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to wire RetrievalService into ragContextChain — RAG calls will throw until resolved'
      );
    }
  }

  /**
   * IFC-310: Boot the ContactEmbedWorker.
   * Consumes intelliflow-contact-embed jobs dispatched by
   * ContactDuplicateDetectionService post-commit.
   */
  private async bootContactEmbedWorker(): Promise<void> {
    try {
      const { ContactEmbedWorker } = await import('./workers/contact-embed-worker.js');
      const { getEmbeddingChain } = await import('./chains/embedding.chain.js');
      const { formatEmbeddingForPgVector, validateEmbedding, VECTOR_COLUMN_DIMENSIONS } =
        await import('@intelliflow/db');
      const { embeddingDimensions } = await import('./lib/embedding-dimensions.js');
      // Every vector of another size would be refused on write, so do not consume the queue at all.
      const dimensions = embeddingDimensions();
      if (dimensions !== VECTOR_COLUMN_DIMENSIONS) {
        this.logger.error(
          { dimensions, column: VECTOR_COLUMN_DIMENSIONS },
          'ContactEmbedWorker not started — the embedding provider returns vectors that do not fit the embedding column'
        );
        return;
      }
      const redisConnection = redisConnectionOptions();
      this.contactEmbedWorker = new ContactEmbedWorker(
        this.prisma!,
        redisConnection,
        {
          generateEmbedding: async (text: string) => {
            const result = await getEmbeddingChain().generateEmbedding({ text });
            return result?.vector ?? null;
          },
        },
        // PG-203: written through the transaction the worker passes (it holds the contact row
        // lock taken after the data-request re-check), scoped to the tenant.
        async (db, contactId, tenantId, embedding) => {
          if (!validateEmbedding(embedding)) {
            throw new Error('Invalid embedding: unexpected dimensions');
          }
          await db.$executeRaw`
            UPDATE contacts SET embedding = ${formatEmbeddingForPgVector(embedding)}::vector
            WHERE id = ${contactId} AND "tenantId" = ${tenantId}`;
        }
      );
      await this.contactEmbedWorker.start();
      this.logger.info('ContactEmbedWorker started — intelliflow-contact-embed queue consumed');
      // Re-embed contacts left without an embedding (the vector(2048) migration clears them all).
      // Not awaited: the sweep pages through contacts and must not hold up boot.
      this.contactEmbedWorker
        .enqueueMissingEmbeddings()
        .then((queued) => this.logger.info({ queued }, 'Contact embedding backfill queued'))
        .catch((error: unknown) =>
          this.logger.warn(
            { error: error instanceof Error ? error.message : String(error) },
            'Contact embedding backfill not queued'
          )
        );
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to boot ContactEmbedWorker — contact embeddings will not be populated'
      );
    }
  }

  /**
   * D5 / issue #259: Boot consumers for the document-ingestion queues.
   *
   * intelliflow-text-extraction and intelliflow-ocr-processing were previously
   * registered read-only on the Bull Board dashboard while the ingestion-worker
   * (the intended consumer) was not deployed.  This method wires genuine BullMQ
   * workers so the queues drain instead of backlogging.
   *
   * Depends on getEmbeddingChain() being available; must run after Prisma init.
   * Mirrors the shape of bootContactEmbedWorker().
   */
  private async bootIngestionWorkers(): Promise<void> {
    try {
      const { bootIngestionWorkers } = await import('./workers/ingestion-workers.js');
      const { getEmbeddingChain } = await import('./chains/embedding.chain.js');
      const redisConnection = redisConnectionOptions();
      this.ingestionWorkersHandle = await bootIngestionWorkers(
        redisConnection,
        async (text: string) => {
          const result = await getEmbeddingChain().generateEmbedding({ text });
          return result?.vector ?? null;
        },
        this.logger
      );
      this.logger.info(
        'Ingestion workers started — intelliflow-text-extraction and ' +
          'intelliflow-ocr-processing queues now consumed'
      );
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to boot ingestion workers — document processing jobs will remain queued'
      );
    }
  }

  /**
   * #230: Boot the consumer for the notification-email queue.
   *
   * `intelliflow-notifications-email` has been produced by
   * apps/api/.../ticket.router.ts since that router shipped, but its only
   * intended consumer — apps/workers/notifications-worker, which WAS built,
   * deployed and promoted — could not consume it (its job schema never
   * matched the real payload, #230), so jobs have backlogged in Redis. Its
   * Railway service is kept but must be scaled to 0 BEFORE this ai-worker is
   * promoted (see docs/operations/runbooks/workers-runbook.md), otherwise the
   * old worker would claim jobs and fail them. This wires a real BullMQ
   * consumer inside the already-deployed ai-worker process instead.
   *
   * Email delivery reuses the same adapter apps/api wires in container.ts for
   * production email (createEmailServiceAdapter → Resend/SendGrid, degrading
   * to a mock in dev when no provider key is configured) rather than
   * duplicating notifications-worker's own SMTP channel.
   */
  private async bootNotificationEmailWorker(): Promise<void> {
    try {
      const { bootNotificationEmailWorker, createPrismaUserEmailLookup } =
        await import('./workers/notification-email-worker.js');
      const {
        createEmailServiceAdapter,
        RealNotificationServiceAdapter,
        MockNotificationServiceAdapter,
      } = await import('@intelliflow/adapters');

      const emailProvider = process.env.EMAIL_PROVIDER || 'mock';
      let notificationService;
      if (emailProvider === 'resend') {
        // codex-review finding mock-delivery-drains-real-queue: a missing
        // RESEND_API_KEY used to fall through to the Mock adapter below,
        // which reports every send as delivered — so a resend
        // misconfiguration would silently drain the real backlog as
        // "successful" without ever sending an email. Refuse to boot the
        // consumer instead; jobs stay queued (not lost) until fixed.
        if (!process.env.RESEND_API_KEY) {
          this.logger.error(
            { emailProvider },
            'EMAIL_PROVIDER=resend but RESEND_API_KEY is not set — refusing to boot the ' +
              'notification email worker (mis-delivery risk). Jobs remain queued.'
          );
          return;
        }
        notificationService = new RealNotificationServiceAdapter(
          createEmailServiceAdapter({ resendApiKey: process.env.RESEND_API_KEY }),
          {
            fromAddress:
              process.env.RESEND_FROM_EMAIL ||
              process.env.EMAIL_FROM_ADDRESS ||
              'crm@leangency.com',
            fromName: process.env.EMAIL_FROM_NAME,
          }
        );
      } else if (emailProvider === 'sendgrid') {
        if (!process.env.SENDGRID_API_KEY) {
          this.logger.error(
            { emailProvider },
            'EMAIL_PROVIDER=sendgrid but SENDGRID_API_KEY is not set — refusing to boot the ' +
              'notification email worker (mis-delivery risk). Jobs remain queued.'
          );
          return;
        }
        notificationService = new RealNotificationServiceAdapter(
          createEmailServiceAdapter({ sendgridApiKey: process.env.SENDGRID_API_KEY }),
          {
            fromAddress: process.env.EMAIL_FROM_ADDRESS || 'noreply@intelliflow.com',
            fromName: process.env.EMAIL_FROM_NAME,
          }
        );
      } else {
        // codex-review finding mock-sender-drains-production-queue: an
        // unset/unrecognized EMAIL_PROVIDER in production used to fall
        // through to the Mock adapter too (same mis-delivery risk as the
        // resend/sendgrid branches above — it reports every send as
        // delivered). Mock is only safe in dev/test; require it to be
        // explicit there and refuse to boot it at all in production.
        if (isProductionEnv()) {
          this.logger.error(
            { emailProvider },
            'EMAIL_PROVIDER is unset or not a supported real provider in production — ' +
              'refusing to boot the notification email worker with the Mock adapter ' +
              '(mis-delivery risk). Set EMAIL_PROVIDER=resend|sendgrid with its API key. ' +
              'Jobs remain queued.'
          );
          return;
        }
        notificationService = new MockNotificationServiceAdapter();
      }

      const redisConnection = redisConnectionOptions();

      this.notificationEmailWorkerHandle = await bootNotificationEmailWorker(
        redisConnection,
        {
          users: createPrismaUserEmailLookup(this.prisma as never),
          notificationService,
        },
        this.logger
      );
      this.logger.info(
        'Notification email worker started — intelliflow-notifications-email queue now consumed'
      );
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to boot notification email worker — ticket-assignment emails will remain queued'
      );
    }
  }

  /**
   * Whole-workspace data export (agreement clause 5). Consumes `intelliflow-workspace-export`,
   * writes one ZIP per tenant to the private `workspace-exports` bucket and emails a 14-day
   * signed link through the notification-email queue. Needs Supabase Storage (service role);
   * without it the worker does not boot and requests stay QUEUED (they are not lost: the
   * sweep picks them up once storage is configured).
   */
  private async bootWorkspaceExportWorker(): Promise<void> {
    try {
      const supabaseUrl = process.env.SUPABASE_URL;
      const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!supabaseUrl || !serviceKey) {
        this.logger.warn(
          'SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set — workspace export worker not started. ' +
            'Export requests stay queued.'
        );
        return;
      }
      const { bootWorkspaceExportWorker } = await import('./workers/workspace-export-worker.js');
      const { SupabaseExportStorage } = await import('@intelliflow/adapters');
      const storage = new SupabaseExportStorage(supabaseUrl, serviceKey);
      const emailBucket = process.env.EMAIL_ATTACHMENTS_BUCKET || 'email-attachments';
      this.workspaceExportWorkerHandle = await bootWorkspaceExportWorker(
        redisConnectionOptions(),
        {
          prisma: this.prisma as never,
          archiveStorage: storage,
          fileStorage: storage,
          buckets: [emailBucket, 'case-documents'],
          emailAttachmentsBucket: emailBucket,
        },
        this.logger
      );
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to boot workspace export worker — export requests will remain queued'
      );
    }
  }

  /**
   * Register repeatable (cron) jobs for periodic AI processing.
   *
   * - ai-insights: Refresh insights every 6 hours for all active tenants
   * - ai-scoring: Re-score unscored/stale leads every 4 hours
   *
   * Uses a configurable SYSTEM_TENANT_ID (defaults to seed tenant) so that
   * agent-status tracking can record job activity on the Active Agents dashboard.
   *
   * Jobs are added with a repeatJobKey so BullMQ deduplicates across restarts.
   */
  /**
   * H8: Create the passive AI DLQ and register QueueEvents lifecycle listeners
   * for each AI processing queue.
   *
   * - completed → info log (tracing)
   * - stalled   → warn log
   * - failed    → error log; enqueue to ai-dlq when job is exhausted
   */
  private async setupDLQAndLifecycleListeners(): Promise<void> {
    const connection = redisConnectionOptions();

    // Create the passive DLQ — no worker, only used for storage and inspection.
    this.dlqQueue = new Queue(AI_DLQ_QUEUE, {
      connection,
      defaultJobOptions: {
        // DLQ jobs never auto-expire — on-call decides when to replay or discard.
        removeOnFail: false,
        removeOnComplete: false,
      },
    });

    this.logger.info({ queue: AI_DLQ_QUEUE }, 'Dead-letter queue created');

    // Register lifecycle event listeners for every AI processing queue.
    const aiQueues = [
      SCORING_QUEUE,
      PREDICTION_QUEUE,
      INSIGHT_QUEUE,
      SUMMARIZE_QUEUE,
      FEEDBACK_ANALYTICS_QUEUE,
      MEMORY_RETENTION_QUEUE,
    ] as const;

    for (const queueName of aiQueues) {
      const queueEvents = new QueueEvents(queueName, { connection });
      this.queueEventListeners.push(queueEvents);

      // completed — optional info log for distributed tracing
      queueEvents.on('completed', ({ jobId }) => {
        this.logger.info({ jobId, queue: queueName }, 'Job completed');
      });

      // stalled — warn level; indicates the worker lock expired mid-job
      queueEvents.on('stalled', ({ jobId }) => {
        this.logger.warn(
          { jobId, queue: queueName },
          'Job stalled — lock expired before completion'
        );
      });

      // failed — enqueue to DLQ when attempts are exhausted
      queueEvents.on('failed', ({ jobId, failedReason }) => {
        // An expected outcome (the model answered without a usable score) is not a fault: a
        // warning, no dead-letter entry. It fails once (toScoringJobFailure), never retried.
        if (isExpectedJobFailure(failedReason)) {
          this.logger.warn(
            { jobId, queue: queueName, failedReason },
            'Job ended without a result (expected outcome)'
          );
          return;
        }
        this.logger.error({ jobId, queue: queueName, failedReason }, 'Job failed');

        // We need the full job to read attemptsMade + data; use the queue API.
        this.getQueue(queueName)
          .getJob(jobId)
          .then((job) => {
            if (!job) return;

            const attemptsMade = job.attemptsMade ?? 0;
            // H8 — respect per-job opts.attempts; fall back to global default if unset.
            const maxAttempts = job.opts?.attempts ?? AI_JOB_DEFAULT_MAX_ATTEMPTS;
            if (attemptsMade < maxAttempts) {
              // Still has retries remaining — BullMQ will re-enqueue automatically.
              return;
            }

            // Exhausted — forward to DLQ.
            const tenantId = (job.data as Record<string, unknown>)?.tenantId as string | undefined;
            const dlqPayload = {
              jobName: job.name,
              originalJobId: jobId,
              originalQueue: queueName,
              failureReason: failedReason,
              tenantId,
              lastAttemptAt: new Date().toISOString(),
              originalData: job.data,
            };

            this.dlqQueue!.add(`dlq-${job.name}`, dlqPayload, {
              removeOnFail: false,
              removeOnComplete: false,
            })
              .then(() => {
                this.logger.error(
                  { jobId, queue: queueName, dlqQueue: AI_DLQ_QUEUE },
                  'Exhausted job forwarded to DLQ'
                );
              })
              .catch((dlqErr: unknown) => {
                // Extreme edge case — never crash the worker.
                this.logger.error(
                  {
                    jobId,
                    queue: queueName,
                    error: dlqErr instanceof Error ? dlqErr.message : String(dlqErr),
                  },
                  'Failed to enqueue exhausted job to DLQ — job data may be lost'
                );
              });
          })
          .catch((err: unknown) => {
            this.logger.error(
              {
                jobId,
                queue: queueName,
                error: err instanceof Error ? err.message : String(err),
              },
              'Could not retrieve job data for DLQ forwarding'
            );
          });
      });
    }

    this.logger.info(
      { queues: aiQueues, dlqQueue: AI_DLQ_QUEUE },
      'Lifecycle event listeners registered for AI queues'
    );
  }

  private async registerScheduledJobs(): Promise<void> {
    const insightsCron = process.env.AI_INSIGHTS_CRON || '0 */6 * * *'; // every 6 hours
    const scoringCron = process.env.AI_SCORING_CRON || '0 */4 * * *'; // every 4 hours

    // #805: these jobs only dispatch. _processJobImpl skips agent bookkeeping for
    // `scheduled-*` jobs, and the scoring and insight handlers fan out per
    // tenant, so nothing is written under this tenant.
    const systemTenantId = process.env.SYSTEM_TENANT_ID || '00000000-0000-4000-8000-000000000001';
    const systemUserId = process.env.SYSTEM_USER_ID || '00000000-0000-4000-8000-000000000101';

    try {
      const insightQueue = this.getQueue(INSIGHT_QUEUE);
      await insightQueue.upsertJobScheduler(
        SCHEDULED_INSIGHT_JOB_NAME,
        { pattern: insightsCron },
        {
          name: SCHEDULED_INSIGHT_JOB_NAME,
          data: {
            tenantId: systemTenantId,
            userId: systemUserId,
            dealsAtRisk: [],
            hotLeads: [],
            overdueTasksCount: 0,
            staleContacts: [],
            correlationId: `scheduled-insights-${Date.now()}`,
          },
          opts: DEFAULT_INSIGHT_JOB_OPTIONS,
        }
      );
      this.logger.info({ cron: insightsCron }, 'Scheduled insight refresh job registered');

      const scoringQueue = this.getQueue(SCORING_QUEUE);
      await scoringQueue.upsertJobScheduler(
        'scheduled-lead-scoring',
        { pattern: scoringCron },
        {
          name: 'scheduled-lead-scoring',
          data: {
            leadId: '00000000-0000-0000-0000-000000000000',
            tenantId: systemTenantId,
            userId: systemUserId,
            lead: {
              email: 'scheduled@system.internal',
              source: 'cron',
            },
            correlationId: `scheduled-scoring-${Date.now()}`,
          },
          opts: DEFAULT_SCORING_JOB_OPTIONS,
        }
      );
      this.logger.info({ cron: scoringCron }, 'Scheduled lead scoring job registered');

      // Feedback analytics — daily at 02:00 UTC
      const feedbackAnalyticsCron =
        process.env.AI_FEEDBACK_ANALYTICS_CRON || FEEDBACK_ANALYTICS_CRON;
      const feedbackAnalyticsQueue = this.getQueue(FEEDBACK_ANALYTICS_QUEUE);
      await feedbackAnalyticsQueue.upsertJobScheduler(
        'scheduled-feedback-analytics',
        { pattern: feedbackAnalyticsCron },
        {
          name: 'scheduled-feedback-analytics',
          data: {
            periodDays: 30,
            save: false,
            correlationId: `scheduled-feedback-analytics-${Date.now()}`,
          },
          opts: DEFAULT_FEEDBACK_ANALYTICS_JOB_OPTIONS,
        }
      );
      this.logger.info(
        { cron: feedbackAnalyticsCron },
        'Scheduled feedback analytics job registered'
      );

      // Memory retention — daily at 03:00 UTC (offset from feedback analytics)
      const memoryRetentionCron = process.env.AI_MEMORY_RETENTION_CRON || MEMORY_RETENTION_CRON;
      const memoryRetentionQueue = this.getQueue(MEMORY_RETENTION_QUEUE);
      await memoryRetentionQueue.upsertJobScheduler(
        'scheduled-memory-retention',
        { pattern: memoryRetentionCron },
        {
          name: 'scheduled-memory-retention',
          data: {
            dryRun: false,
            correlationId: `scheduled-memory-retention-${Date.now()}`,
          },
          opts: DEFAULT_MEMORY_RETENTION_JOB_OPTIONS,
        }
      );
      this.logger.info({ cron: memoryRetentionCron }, 'Scheduled memory retention job registered');

      // IFC-312 audit fix F4: nightly cron for contact/account entity-insight
      // refresh. The job handler's sentinel branch fans out real per-tenant
      // per-entity jobs. Distinct from the lead-only scheduled-insight-refresh
      // — that writes to INSIGHT_QUEUE, this writes to ai-entity-insight.
      const entityInsightCron = process.env.AI_ENTITY_INSIGHT_CRON || '0 2 * * *';
      const entityInsightQueue = this.getQueue('ai-entity-insight');
      await entityInsightQueue.upsertJobScheduler(
        'scheduled-entity-insight-refresh',
        { pattern: entityInsightCron },
        {
          name: 'scheduled-entity-insight-refresh',
          data: {
            entityType: 'contact',
            entityId: '__scheduled__',
            tenantId: '__scheduled__',
            _otelCarrier: {},
          },
          opts: { removeOnComplete: 100, removeOnFail: 500 },
        }
      );
      this.logger.info(
        { cron: entityInsightCron },
        'Scheduled entity-insight refresh job registered'
      );

      // IFC-312 audit fix F4: nightly account scoring fan-out.
      const accountScoringCron = process.env.AI_ACCOUNT_SCORING_CRON || '0 3 * * *';
      const accountScoringQueue = this.getQueue('ai-account-scoring');
      await accountScoringQueue.upsertJobScheduler(
        'scheduled-account-scoring',
        { pattern: accountScoringCron },
        {
          name: 'scheduled-account-scoring',
          data: {
            accountId: '__scheduled__',
            tenantId: '__scheduled__',
            _otelCarrier: {},
          },
          opts: { removeOnComplete: 100, removeOnFail: 500 },
        }
      );
      this.logger.info({ cron: accountScoringCron }, 'Scheduled account-scoring job registered');

      // IFC-314: portal delivery sweep — daily heartbeat that drives the portal's
      // time-based transitions (auto-pause stalled onboardings). The portal owns
      // the logic; this is just the tick. 05:00 UTC, 1h before the portal's own
      // Vercel-Cron backup, so the CRM job wins and the sweep is never doubled
      // harmfully (it is idempotent regardless).
      const portalSweepCron = process.env.PORTAL_SWEEP_CRON || PORTAL_SWEEP_CRON;
      const portalSweepQueue = this.getQueue(PORTAL_SWEEP_QUEUE);
      await portalSweepQueue.upsertJobScheduler(
        'scheduled-portal-delivery-sweep',
        { pattern: portalSweepCron },
        {
          name: 'scheduled-portal-delivery-sweep',
          data: { correlationId: `scheduled-portal-sweep-${Date.now()}` },
          opts: DEFAULT_PORTAL_SWEEP_JOB_OPTIONS,
        }
      );
      this.logger.info({ cron: portalSweepCron }, 'Scheduled portal delivery sweep job registered');
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to register scheduled jobs — will rely on on-demand triggers'
      );
    }
  }

  private async startDashboard(): Promise<void> {
    const port = Number.parseInt(process.env.BULL_BOARD_PORT || '3003', 10);
    const serverAdapter = new ExpressAdapter();
    serverAdapter.setBasePath('/queues');

    // Register AI worker queues (read-write)
    const queues = AI_WORKER_QUEUES.map((name) => new BullMQAdapter(this.getQueue(name)));

    // Register DLQ in dashboard (read-only inspection)
    if (this.dlqQueue) {
      queues.push(new BullMQAdapter(this.dlqQueue));
    }

    // Register other queues for dashboard visibility.
    // intelliflow-text-extraction and intelliflow-ocr-processing are now consumed
    // by bootIngestionWorkers() above — they are no longer "external/read-only".
    // We still register Queue instances here so Bull Board can display job depth
    // and history; the actual consumption is owned by the Workers in
    // ingestion-workers.ts.
    const { Queue } = await import('bullmq');
    const connection = redisConnectionOptions();
    // intelliflow-document-reindex and intelliflow-embedding-generation remain
    // external (consumed by other services or future workers).
    // intelliflow-text-extraction and intelliflow-ocr-processing are listed here
    // so operators can monitor queue depth alongside the ai-worker-consumed queues.
    const dashboardOnlyQueueNames = [
      'intelliflow-document-reindex',
      'intelliflow-text-extraction',
      'intelliflow-ocr-processing',
      'intelliflow-embedding-generation',
    ];
    for (const name of dashboardOnlyQueueNames) {
      queues.push(new BullMQAdapter(new Queue(name, { connection })));
    }

    createBullBoard({ queues, serverAdapter });

    const app = express();
    app.disable('x-powered-by');
    app.use('/queues', serverAdapter.getRouter());
    app.get('/', (_req, res) => {
      res.redirect('/queues');
    });

    this.dashboardServer = app.listen(port, () => {
      this.logger.info({ url: `http://localhost:${port}/queues` }, 'Bull Board dashboard started');
    });
  }

  /** Try to stop a stoppable service, logging any error without re-throwing. */
  private async tryStop(
    service: { stop(): Promise<void> } | null | undefined,
    label: string
  ): Promise<void> {
    if (!service) return;
    try {
      await service.stop();
    } catch (err) {
      this.logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        `${label} stop failed`
      );
    }
  }

  /** Close all queued event listeners and the DLQ queue gracefully. */
  private async closeQueueResources(): Promise<void> {
    for (const queueEvents of this.queueEventListeners) {
      await queueEvents.close().catch((err: unknown) => {
        this.logger.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'Error closing QueueEvents listener'
        );
      });
    }
    this.queueEventListeners = [];

    if (this.dlqQueue) {
      await this.dlqQueue.close().catch((err: unknown) => {
        this.logger.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'Error closing DLQ queue'
        );
      });
      this.dlqQueue = null;
    }
  }

  /**
   * Cleanup on shutdown
   */
  protected async onStop(): Promise<void> {
    this.logger.info('Shutting down AI Worker...');

    this.stopTenantAiSpend?.();
    setAiActionRecorder(null);

    // IFC-117: stop drift detection before the flush, so the final flush holds the last results
    this.driftScheduler?.stop();

    // IFC-297: Drain monitoring data before shutdown
    if (this.monitoringFlushService) {
      await this.monitoringFlushService.stop();
    }

    // IFC-214: Stop Redis snapshot publisher cleanly (final tick + redis.quit).
    await this.tryStop(this.redisMonitoringPublisher, 'RedisMonitoringPublisher');
    await this.tryStop(this.embeddingModelPublisher, 'EmbeddingModelPublisher');

    // IFC-310: Stop the contact embedding worker cleanly.
    await this.tryStop(this.contactEmbedWorker, 'ContactEmbedWorker');
    if (this.contactEmbedWorker) {
      this.logger.info('ContactEmbedWorker stopped');
    }

    // D5 / issue #259: Stop ingestion queue workers cleanly.
    await this.tryStop(this.ingestionWorkersHandle, 'IngestionWorkers');
    if (this.ingestionWorkersHandle) {
      this.logger.info('IngestionWorkers stopped');
    }

    // #230: Stop the notification-email worker cleanly.
    await this.tryStop(this.notificationEmailWorkerHandle, 'NotificationEmailWorker');
    if (this.notificationEmailWorkerHandle) {
      this.logger.info('NotificationEmailWorker stopped');
    }

    await this.tryStop(this.workspaceExportWorkerHandle, 'WorkspaceExportWorker');

    // H8: Close DLQ queue and lifecycle event listeners
    await this.closeQueueResources();

    // Close dashboard server
    if (this.dashboardServer) {
      this.dashboardServer.close();
      this.dashboardServer = null;
    }

    // Generate final cost report
    const report = costTracker.generateReport();
    this.logger.info('\n' + report);

    this.logger.info('AI Worker shutdown complete');
  }

  /**
   * Route jobs to appropriate handler based on queue.
   * Wraps each job with agent status tracking so the Active Agents
   * dashboard (/agent-approvals/agents) shows live data.
   *
   * Also records each chain execution as a ToolCallRecord so the
   * Agent Logs page (/agent-approvals/logs) shows real tool invocations.
   */
  protected async processJob(job: Job<AIJobData>): Promise<AIJobResult> {
    // --- OTel trace context restore ---
    // BaseWorker.handleJob already runs this inside the job's CONSUMER span,
    // which it parented on the enqueue-side carrier (IFC-097): keep that span as
    // the parent so llm.invoke and the queries nest under it. Only a direct call
    // with no active span extracts the W3C carrier here.
    const parentContext = otelTrace.getSpan(otelContext.active())
      ? otelContext.active()
      : propagation.extract(
          otelContext.active(),
          (job.data as { _otelCarrier?: Record<string, string> })._otelCarrier ?? {}
        );

    // Extract tenantId for AsyncLocalStorage so wrapModelWithTracing can stamp spans.
    const tenantIdForStore = (job.data as { tenantId?: string }).tenantId ?? 'unknown';

    // L1 — Pino MDC: populate correlationId + tenantId for every log line
    // emitted during job processing. Per-job runWithLogContext calls inside
    // specific handlers may re-enter this ALS with a more specific context
    // (e.g. validated correlationId); those nested calls override cleanly.
    const correlationId =
      (job.data as { correlationId?: string }).correlationId ?? job.id ?? undefined;

    // ADR-053: seed the query-budget context as 'background' so the Prisma
    // extension counts this job's queries and reports over-budget N+1s
    // (warn-only — background context NEVER throws). Lazy import mirrors the
    // deferred @intelliflow/db init used elsewhere in this file.
    const { runWithQueryBudget, resolveBackgroundBudget } = await import('@intelliflow/db');

    return otelContext.with(parentContext, async () =>
      tenantContextStore.run({ tenantId: tenantIdForStore }, async () =>
        runWithLogContext({ correlationId, tenantId: tenantIdForStore, userId: undefined }, () =>
          runWithQueryBudget(
            {
              context: 'background',
              route: job.queueName ?? job.name ?? 'background-job',
              requestId: correlationId,
              budget: insightJobQueryBudget(
                job.queueName,
                INSIGHT_QUEUE,
                resolveBackgroundBudget()
              ),
            },
            () => this._processJobImpl(job)
          )
        )
      )
    );
  }

  private async _processJobImpl(job: Job<AIJobData>): Promise<AIJobResult> {
    // #805: a scheduled dispatch job only fans out per-tenant work, which is
    // tracked under its real tenant. Tracking the dispatch itself wrote agent
    // rows for the seed system tenant (or '__scheduled__'), which production
    // does not have, so every run failed the tenant foreign key.
    const ctx = isScheduledDispatchJob(job) ? null : extractJobContext(job.queueName, job.data);
    const startMs = Date.now();

    if (ctx) {
      await markAgentActive(ctx);
    }

    try {
      let result: AIJobResult;

      // Map queue → chain tool name for ToolCallRecord
      const chainToolName =
        {
          [SCORING_QUEUE]: 'lead_scoring_chain',
          [PREDICTION_QUEUE]: 'prediction_chain',
          [INSIGHT_QUEUE]: 'insight_generation_chain',
          [SUMMARIZE_QUEUE]: 'conversation_summarization_chain',
          [FEEDBACK_ANALYTICS_QUEUE]: 'feedback_analytics_chain',
          [MEMORY_RETENTION_QUEUE]: 'memory_retention_chain',
        }[job.queueName] ?? job.queueName;

      switch (job.queueName) {
        case SCORING_QUEUE:
          result = await processScoringJob(job as Job<ScoringJobData>); // NOSONAR
          break;
        case PREDICTION_QUEUE:
          result = await processPredictionJob(job as Job<PredictionJobData>); // NOSONAR
          break;
        case INSIGHT_QUEUE:
          result = await processInsightJob(job as Job<InsightJobData>); // NOSONAR
          break;
        case SUMMARIZE_QUEUE:
          result = await processSummarizeJob(job as Job<SummarizeConversationJobData>); // NOSONAR
          break;
        case FEEDBACK_ANALYTICS_QUEUE:
          result = await processFeedbackAnalyticsJob(job as Job<FeedbackAnalyticsJobData>); // NOSONAR
          break;
        case MEMORY_RETENTION_QUEUE:
          result = await processMemoryRetentionJob(job as Job<MemoryRetentionJobData>); // NOSONAR
          break;
        // IFC-314 — portal delivery sweep (outside the legacy AIJobData union).
        case PORTAL_SWEEP_QUEUE:
          result = (await processPortalSweepJob(
            job as unknown as Job<import('./jobs').PortalSweepJobData>
          )) as unknown as AIJobResult;
          break;
        // IFC-312 — contact/account AI chain queues. Cast through `unknown`
        // because these payloads are outside the legacy `AIJobData` union.
        case 'ai-enrichment':
          result = (await processEnrichmentJob(
            job as unknown as Job<EnrichmentJobData>
          )) as unknown as AIJobResult;
          break;
        case 'ai-entity-insight':
          result = (await processEntityInsightJob(
            job as unknown as Job<EntityInsightJobData>
          )) as unknown as AIJobResult;
          break;
        case 'ai-reply-draft':
          result = (await processReplyDraftJob(
            job as unknown as Job<ReplyDraftJobData>
          )) as unknown as AIJobResult;
          break;
        case 'ai-enquiry-triage':
          result = (await processEnquiryTriageJob(
            job as unknown as Job<EnquiryTriageJobData>
          )) as unknown as AIJobResult;
          break;
        case 'ai-account-scoring':
          result = (await processAccountScoringJob(
            job as unknown as Job<AccountScoringJobData>
          )) as unknown as AIJobResult;
          break;
        case 'ai-tag-suggestion':
          result = (await processTagSuggestionJob(
            job as unknown as Job<TagSuggestionJobData>
          )) as unknown as AIJobResult;
          break;
        default:
          throw new Error(`Unknown queue: ${job.queueName}`);
      }

      const durationMs = Date.now() - startMs;

      if (ctx) {
        // Record the chain execution as a tool call
        await recordToolCall(
          ctx,
          chainToolName,
          { jobId: job.id, jobName: job.name, queue: job.queueName },
          this.summarizeResult(result),
          'SUCCESS',
          durationMs
        );

        await markAgentIdle(ctx, undefined, { durationMs, result });

        // Run hallucination check on AI output (heuristic, non-blocking)
        this.runHallucinationCheck(ctx, job, result).catch((err) => {
          this.logger.warn({ error: String(err) }, 'Hallucination check failed');
        });
      }

      return result;
    } catch (error) {
      if (ctx) {
        const message = error instanceof Error ? error.message : String(error);
        const durationMs = Date.now() - startMs;

        // Record the failed chain execution as a tool call
        const chainToolName =
          {
            [SCORING_QUEUE]: 'lead_scoring_chain',
            [PREDICTION_QUEUE]: 'prediction_chain',
            [INSIGHT_QUEUE]: 'insight_generation_chain',
            [SUMMARIZE_QUEUE]: 'conversation_summarization_chain',
            [FEEDBACK_ANALYTICS_QUEUE]: 'feedback_analytics_chain',
            [MEMORY_RETENTION_QUEUE]: 'memory_retention_chain',
          }[job.queueName] ?? job.queueName;

        await recordToolCall(
          ctx,
          chainToolName,
          { jobId: job.id, jobName: job.name, queue: job.queueName },
          { error: message },
          'FAILED',
          durationMs
        );

        await markAgentError(ctx, message, durationMs);
      }
      // An inconclusive scoring fails once: no retries, no dead-letter queue.
      throw job.queueName === SCORING_QUEUE ? toScoringJobFailure(error) : error;
    }
  }

  /**
   * Extract key metrics from a job result for the tool call output record.
   */
  private summarizeResult(result: AIJobResult): Record<string, unknown> {
    const r = result as Record<string, unknown>;
    const summary: Record<string, unknown> = {};

    // Scoring result
    if ('score' in r) summary.score = r.score;
    if ('tier' in r) summary.tier = r.tier;
    if ('confidence' in r) summary.confidence = r.confidence;

    // Insight result
    if ('insightsCreated' in r) summary.insightsCreated = r.insightsCreated;

    // Prediction result
    if ('prediction' in r) summary.prediction = r.prediction;

    // Memory retention result
    if ('tenantsProcessed' in r) summary.tenantsProcessed = r.tenantsProcessed;
    if ('tenantsSkipped' in r) summary.tenantsSkipped = r.tenantsSkipped;

    if ('processingTimeMs' in r) summary.processingTimeMs = r.processingTimeMs;

    return Object.keys(summary).length > 0 ? summary : { completed: true };
  }

  /**
   * Run hallucination check on a completed job result.
   * Tracks its own agent status as the "hallucination" agent type.
   */
  private async runHallucinationCheck(
    parentCtx: AgentStatusContext,
    job: Job<AIJobData>,
    result: AIJobResult
  ): Promise<void> {
    const hCtx: AgentStatusContext = {
      tenantId: parentCtx.tenantId,
      userId: parentCtx.userId,
      agentType: 'hallucination',
      taskDescription: `Checking ${parentCtx.agentType} output for hallucinations`,
    };
    await markAgentActive(hCtx);
    const startMs = Date.now();

    try {
      const outputStr = JSON.stringify(result);
      const inputStr = JSON.stringify(job.data).slice(0, 2000);
      const checkResult = await hallucinationChecker.checkOutput({
        id: job.id ?? `job-${Date.now()}`,
        model: this.getProviderModel(),
        inputContext: inputStr,
        output: outputStr,
      });

      const durationMs = Date.now() - startMs;
      const summary = checkResult.hallucinated
        ? `Hallucination detected (score: ${checkResult.score.toFixed(2)}, types: ${checkResult.hallucinationTypes.join(', ')})`
        : `Clean output (score: ${checkResult.score.toFixed(2)})`;
      await markAgentIdle(hCtx, summary, {
        durationMs,
        result: {
          hallucinated: checkResult.hallucinated,
          score: checkResult.score,
          types: checkResult.hallucinationTypes,
        },
      });
    } catch (error) {
      const durationMs = Date.now() - startMs;
      await markAgentError(
        hCtx,
        error instanceof Error ? error.message : String(error),
        durationMs
      );
    }
  }

  private getProviderModel(): string {
    if (aiConfig.provider === 'litellm') return 'litellm-proxy';
    if (aiConfig.provider === 'openai') return aiConfig.openai.model;
    if (aiConfig.provider === 'ollama') return aiConfig.ollama.model;
    if (aiConfig.provider === 'anthropic') return anthropicModelForTier('free');
    return 'mock';
  }

  private getProviderEndpoint(): string {
    if (aiConfig.provider === 'litellm')
      return requiredProdEnv(
        'LITELLM_BASE_URL',
        process.env['LITELLM_BASE_URL'],
        'http://localhost:4000/v1'
      );
    if (aiConfig.provider === 'openai') return aiConfig.openai.baseUrl || 'https://api.openai.com';
    if (aiConfig.provider === 'ollama') return aiConfig.ollama.baseUrl;
    if (aiConfig.provider === 'anthropic') return 'https://api.anthropic.com';
    return 'mock';
  }

  private getMockProviderHealth(lastCheck: string): ComponentHealth {
    const inProduction = process.env.NODE_ENV === 'production';
    if (inProduction) {
      return {
        status: 'error',
        latency: 0,
        lastCheck,
        message: 'Mock provider must not run in production',
      };
    }
    return {
      status: 'ok',
      latency: 0,
      lastCheck,
      message: 'Mock provider enabled for non-production environment',
    };
  }

  private getOpenAIProviderHealth(lastCheck: string): ComponentHealth {
    const hasCompatibleEndpoint = Boolean(aiConfig.openai.baseUrl);
    const hasApiKey = Boolean(aiConfig.openai.apiKey);
    const isConfigured = hasApiKey || hasCompatibleEndpoint;
    const endpointLabel = hasCompatibleEndpoint
      ? `openai-compatible (${aiConfig.openai.baseUrl})`
      : 'openai';

    return {
      status: isConfigured ? 'ok' : 'error',
      latency: 0,
      lastCheck,
      message: isConfigured
        ? `provider=${endpointLabel}, model=${aiConfig.openai.model}`
        : 'OPENAI_API_KEY is missing and no OPENAI_BASE_URL is configured',
    };
  }

  /**
   * OpenRouter is configured through env vars read by llm-factory.ts
   * (OPENROUTER_API_KEY, OPENROUTER_BASE_URL defaulting to openrouter.ai), not
   * through aiConfig. Configuration check only, no network call. OpenRouter
   * always authenticates with an API key, so a base URL alone is not enough.
   */
  private getOpenRouterProviderHealth(lastCheck: string): ComponentHealth {
    const baseUrl = process.env['OPENROUTER_BASE_URL'];
    const hasApiKey = Boolean(process.env['OPENROUTER_API_KEY']);

    return {
      status: hasApiKey ? 'ok' : 'error',
      latency: 0,
      lastCheck,
      message: hasApiKey
        ? `provider=openrouter (${baseUrl || 'https://openrouter.ai/api/v1'})`
        : 'OPENROUTER_API_KEY is missing',
    };
  }

  /**
   * Claude (AI_PROVIDER=anthropic) is configured through env vars read by llm-factory.ts
   * (ANTHROPIC_API_KEY, ANTHROPIC_MODEL*). Configuration check only: no API call, so a health
   * probe never spends.
   */
  private getAnthropicProviderHealth(lastCheck: string): ComponentHealth {
    const hasApiKey = Boolean(process.env['ANTHROPIC_API_KEY']);
    return {
      status: hasApiKey ? 'ok' : 'error',
      latency: 0,
      lastCheck,
      message: hasApiKey
        ? `provider=anthropic, model=${anthropicModelForTier('free')}`
        : 'ANTHROPIC_API_KEY is missing',
    };
  }

  private getConfiguredProviderHealth(
    lastCheck: string
  ): Promise<ComponentHealth> | ComponentHealth {
    if (aiConfig.provider === 'mock') return this.getMockProviderHealth(lastCheck);
    if (aiConfig.provider === 'anthropic') return this.getAnthropicProviderHealth(lastCheck);
    if (aiConfig.provider === 'litellm') return this.getOpenAIProviderHealth(lastCheck); // LiteLLM uses same OpenAI-compat check
    if (aiConfig.provider === 'openai') return this.getOpenAIProviderHealth(lastCheck);
    if (aiConfig.provider === 'openrouter') return this.getOpenRouterProviderHealth(lastCheck);
    if (aiConfig.provider === 'ollama') return this.checkOllamaHealth(lastCheck);
    return {
      status: 'error',
      latency: 0,
      lastCheck,
      message: `Unsupported provider: ${aiConfig.provider}`,
    };
  }

  private async getProviderHealth(lastCheck: string): Promise<ComponentHealth> {
    if (!this.configLoaded) {
      return { status: 'error', latency: 0, lastCheck, message: 'AI configuration not loaded' };
    }
    return this.getConfiguredProviderHealth(lastCheck);
  }

  private async checkOllamaHealth(lastCheck: string): Promise<ComponentHealth> {
    const startedAt = Date.now();
    const fetchFn = globalThis.fetch;

    if (!fetchFn) {
      return {
        status: 'error',
        latency: 0,
        lastCheck,
        message: 'Global fetch is unavailable for Ollama health checks',
      };
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2500);

    try {
      const url = new URL('/api/tags', aiConfig.ollama.baseUrl).toString();
      const response = await fetchFn(url, { method: 'GET', signal: controller.signal });
      const latency = Date.now() - startedAt;

      if (!response.ok) {
        return {
          status: 'error',
          latency,
          lastCheck,
          message: `Ollama health check failed (${response.status})`,
        };
      }

      return {
        status: 'ok',
        latency,
        lastCheck,
        message: `provider=ollama, model=${aiConfig.ollama.model}, endpoint=${aiConfig.ollama.baseUrl}`,
      };
    } catch (error) {
      const latency = Date.now() - startedAt;
      return {
        status: 'error',
        latency,
        lastCheck,
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  private errorHealth(error: unknown): ComponentHealth {
    return {
      status: 'error',
      latency: 0,
      lastCheck: new Date().toISOString(),
      message: error instanceof Error ? error.message : String(error),
    };
  }

  /**
   * Check AI-specific dependencies
   */
  protected async getDependencyHealth(): Promise<Record<string, ComponentHealth>> {
    const health: Record<string, ComponentHealth> = {};

    try {
      const lastCheck = new Date().toISOString();
      health.ai_config = { status: this.configLoaded ? 'ok' : 'error', latency: 0, lastCheck };
      health.ai_provider = await this.getProviderHealth(lastCheck);
      const stats = costTracker.getStatistics();
      health.cost_tracker = {
        status: 'ok',
        latency: 0,
        lastCheck,
        message: `ops=${stats.totalOperations}, cost=$${stats.totalCost.toFixed(2)}`,
      };
    } catch (error) {
      health.ai_provider = this.errorHealth(error);
    }

    return health;
  }
}

// ============================================================================
// Factory Function
// ============================================================================

/**
 * Create and start the AI Worker
 */
export async function createAIWorker(): Promise<AIWorker> {
  const worker = new AIWorker();
  await worker.start();
  return worker;
}
