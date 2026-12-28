/**
 * Dependency Injection Container
 *
 * Creates and wires up all services with their dependencies following
 * hexagonal architecture. Services depend on ports (interfaces), and
 * this container provides concrete adapter implementations.
 */

import { senderIdentityFromEnv } from './lib/sender-identity';
import { prisma as sharedPrisma, type PrismaClient } from '@intelliflow/db';
import {
  PrismaLeadRepository,
  PrismaContactRepository,
  PrismaAccountRepository,
  PrismaOpportunityRepository,
  PrismaSetupInstalmentRepository,
  PrismaStripeSubscriptionRepository,
  createHttpPortalDeliverySyncAdapter,
  PrismaTaskRepository,
  PrismaChainVersionRepository,
  PrismaChainVersionAuditRepository,
  PrismaActivityFeedRepository,
  PrismaTenantModuleRepository,
  PrismaTenantUsageAdapter,
  PrismaQuotaRepository,
  PrismaAnalyticsRepository,
  PrismaFeedbackSurveyRepository,
  PrismaPublicFeedbackRepository,
  PrismaCaseDocumentRepository,
  PrismaNotificationRepository,
  PrismaNotificationPreferenceRepository,
  PrismaNotificationAuditLogger,
  PrismaExperimentRepository,
  PrismaAppointmentRepository,
  PrismaConversationSearchRepository,
  PrismaDsarRepository,
  PrismaDsarTransferRepository,
  PrismaProcessingRestrictionRepository,
  PrismaSubjectDataRepository,
  PrismaStoredObjectRepository,
  InMemoryEventBus,
  PrismaTransactionManager,
  MockAIService,
  InMemoryCache,
  RedisCacheAdapter,
  type RedisLike,
  GuardrailsAIService,
  DurableAuditLogAdapter,
  FeatureFlagAdapter,
  SupabaseStorageAdapter,
  NoOpAVScanner,
  ClamAVScanner,
  MockNotificationServiceAdapter,
  RealNotificationServiceAdapter,
  createEmailServiceAdapter,
  IcsGenerationService,
  CalendarSyncServiceAdapter,
} from '@intelliflow/adapters';
// OllamaAIService / LiteLLMAIService are deliberately NOT exported from the
// adapters barrel — each statically pulls a heavy @langchain SDK that would load
// at cold start for every deployment. They are built as separate entry points and
// imported on demand in createAdapters() (see below). These TYPE-ONLY imports are
// erased at compile time (zero runtime cost) and keep the baseAIService union exact.
import type { OllamaAIService } from '@intelliflow/adapters/external/OllamaAIService';
import type { LiteLLMAIService } from '@intelliflow/adapters/external/LiteLLMAIService';
import { InMemoryFeatureFlagProvider } from '@intelliflow/platform/feature-flags';
import { createRequestScopedPrisma } from './security/request-scope';
import { TicketService } from './services/TicketService';
import { TicketRoutingService } from './services/TicketRoutingService';
import { LeadRoutingService } from './services/LeadRoutingService';
import {
  LeadService,
  ContactService,
  AccountService,
  OpportunityService,
  TaskService,
  ChainVersionService,
  ActivityFeedService,
  QuotaService,
  AnalyticsAggregationService,
  FeedbackSurveyAnalyticsService,
  InternalSignatureProvider,
  IngestionOrchestrator,
  AppointmentIcsEventHandler,
  ReminderSchedulerService,
  ConvertLeadToDealUseCase,
  CloseDealWonUseCase,
  CloseDealLostUseCase,
  ScheduleAppointmentUseCase,
  RescheduleAppointmentUseCase,
  CancelAppointmentUseCase,
  CompleteAppointmentUseCase,
  CheckConflictsUseCase,
  ExperimentService,
  NotificationService,
  ConversationSearchService,
  DataSubjectRequestService,
  DsarTransferService,
  ErasedFilesCleanupService,
} from '@intelliflow/application';
import {
  getAuditLogger,
  getRBACService,
  getEncryptionService,
  getKeyRotationService,
  getAuditEventHandler,
} from './security';
import { loadFeatureFlagsConfig } from './config/feature-flags.config';
import { CalendarWebhookService } from './modules/calendar/calendar-webhook.service';
import { AIMonitoringService } from './services/AIMonitoringService';
import { QueueAIService } from './services/queue';
import {
  RedisAIMonitoringStore,
  type RedisLike as MonitoringRedisLike,
} from './modules/ai-monitoring/ai-monitoring.redis-store';
import { createActiveEmbeddingModelReader } from './modules/agent/active-embedding-model';
import { HomeCacheService } from './modules/home/home.cache';
import { PublicFeedbackService } from './modules/public-feedback/public-feedback.service';
import { createDsarEmailNotifier } from './modules/privacy/dsar-email';
import { createDsarTokenPort } from './modules/privacy/dsar-token';
import type { CachePort } from '@intelliflow/application';
// IFC-310: Duplicate-detection runtime services
import {
  createContactDuplicateDetectionService,
  type ContactDuplicateDetectionService,
} from './modules/contact/contact-duplicate-detection.service';
import {
  createAccountDuplicateDetectionService,
  type AccountDuplicateDetectionService,
} from './modules/account/account-duplicate-detection.service';
import { requiredProdEnv } from '@intelliflow/validators/required-url';
import { createMailboxTransports } from './modules/email/mailbox-transport';
import { createActivityFeedTelemetry } from './modules/misc/activity-feed-telemetry';

/**
 * IFC-310: Generate an embedding for the check-time query contact.
 *
 * Calls LiteLLM proxy (preferred) or OpenAI directly via plain fetch so the
 * apps/api process can synthesize the query-side embedding without importing
 * the ai-worker package (cross-app dep) or LangChain (heavy bundle bloat).
 *
 * Returns null when no provider is configured OR when the HTTP call fails —
 * the detection service gracefully degrades to deterministic-only per AC-008.
 */
async function generateContactQueryEmbedding(text: string): Promise<number[] | null> {
  if (!text || text.length === 0) return null;

  const litellmBase = process.env.LITELLM_BASE_URL;
  const litellmKey = process.env.LITELLM_MASTER_KEY;
  const openAIKey = process.env.OPENAI_API_KEY;
  const model = process.env.EMBEDDING_MODEL_API || 'text-embedding-ada-002';

  let endpoint: string;
  let authHeader: string;

  if (litellmBase && litellmKey) {
    endpoint = `${litellmBase.replace(/\/$/, '')}/embeddings`;
    authHeader = `Bearer ${litellmKey}`;
  } else if (openAIKey) {
    endpoint = 'https://api.openai.com/v1/embeddings';
    authHeader = `Bearer ${openAIKey}`;
  } else {
    return null;
  }

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: JSON.stringify({ model, input: text }),
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ embedding?: number[] }> };
    const vec = body.data?.[0]?.embedding;
    return Array.isArray(vec) && vec.length > 0 ? vec : null;
  } catch {
    return null;
  }
}

/**
 * Get the API Prisma client.
 *
 * Uses the shared singleton from @intelliflow/db so all API modules reuse a single
 * PrismaClient instance (avoids connection exhaustion in Next.js dev/HMR).
 */
// M4 encryption is ACTIVE — sharedPrisma from @intelliflow/db is the
// $extends(fieldEncryptionExtension()) client (AES-256-GCM, bespoke).
// The `as unknown as` cast aligns the extended type with PrismaClient for callers.
export const getApiPrisma = (): PrismaClient => sharedPrisma as unknown as PrismaClient;

/**
 * Direct export for backward compatibility
 * Note: This triggers lazy initialization on first import
 */
export const apiPrisma = getApiPrisma();

/**
 * IFC-196: Create the cache adapter used across the API.
 *
 * Prefers RedisCacheAdapter when Redis is available; falls back to InMemoryCache
 * in test/dev environments where Redis isn't running. RedisCacheAdapter methods
 * swallow connection errors internally, so a misconfigured URL just degrades
 * cache hit rate without breaking the API.
 */
function createCacheAdapter(): CachePort {
  if (process.env.DISABLE_HOME_CACHE === '1') {
    return new InMemoryCache();
  }
  if (process.env.NODE_ENV === 'test' && !process.env.REDIS_HOST) {
    return new InMemoryCache();
  }
  try {
    // Lazy require so environments without ioredis don't fail at import.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const IORedis = require('ioredis');
    const RedisCtor = IORedis.default ?? IORedis;
    const client = new RedisCtor({
      host: requiredProdEnv('REDIS_HOST', process.env.REDIS_HOST, 'localhost'),
      port: Number.parseInt(process.env.REDIS_PORT || '6379', 10),
      password: process.env.REDIS_PASSWORD || undefined,
      db: Number.parseInt(process.env.REDIS_DB || '0', 10),
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    }) as RedisLike;
    return new RedisCacheAdapter(client, {
      keyPrefix: 'ifc:',
      onError: (op, key, err) => {
        console.warn('[cache] redis', op, key, err instanceof Error ? err.message : err);
      },
    });
  } catch (err) {
    console.warn(
      '[cache] ioredis unavailable — falling back to InMemoryCache',
      err instanceof Error ? err.message : err
    );
    return new InMemoryCache();
  }
}

/**
 * IFC-214: Build a minimal Redis client for the AI monitoring snapshot store.
 *
 * Returns null when ioredis is unavailable or REDIS_HOST is unset in test —
 * the store falls through to the DB-backed AIMonitoringService, so missing
 * Redis just means slightly slower (DB-tier) reads, never a 500.
 */
function createMonitoringRedisClient(): MonitoringRedisLike | null {
  if (process.env.AI_MONITORING_REDIS_DISABLED === '1') return null;
  if (process.env.NODE_ENV === 'test' && !process.env.REDIS_HOST) return null;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const IORedis = require('ioredis');
    const RedisCtor = IORedis.default ?? IORedis;
    const client = new RedisCtor({
      host: requiredProdEnv('REDIS_HOST', process.env.REDIS_HOST, 'localhost'),
      port: Number.parseInt(process.env.REDIS_PORT || '6379', 10),
      password: process.env.REDIS_PASSWORD || undefined,
      db: Number.parseInt(process.env.REDIS_DB || '0', 10),
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    return client as MonitoringRedisLike;
  } catch (err) {
    console.warn(
      '[ai-monitoring.redis] ioredis unavailable — store falls through to DB',
      err instanceof Error ? err.message : err
    );
    return null;
  }
}

/**
 * IFC-158/IFC-223: Create the notification service adapter based on EMAIL_PROVIDER env var.
 */
function createNotificationServiceAdapter():
  | MockNotificationServiceAdapter
  | RealNotificationServiceAdapter {
  const emailProvider = process.env.EMAIL_PROVIDER || 'mock';
  // Resend is the IntelliFlow stack's provider (#360). Degrade to mock if the key is
  // missing — never throw at container/module init (that crash-loops the app; see the
  // module-init fail-fast incident).
  if (emailProvider === 'resend' && process.env.RESEND_API_KEY) {
    const emailAdapter = createEmailServiceAdapter({ resendApiKey: process.env.RESEND_API_KEY });
    // RESEND_FROM_EMAIL may be a bare address or "Name <address>" (sender-identity).
    return new RealNotificationServiceAdapter(emailAdapter, senderIdentityFromEnv(process.env));
  }
  if (emailProvider === 'sendgrid') {
    const sendgridApiKey = process.env.SENDGRID_API_KEY;
    if (!sendgridApiKey) {
      throw new Error('SENDGRID_API_KEY required when EMAIL_PROVIDER=sendgrid');
    }
    const emailAdapter = createEmailServiceAdapter({ sendgridApiKey });
    return new RealNotificationServiceAdapter(emailAdapter, {
      fromAddress: process.env.EMAIL_FROM_ADDRESS || 'noreply@intelliflow.com',
      fromName: process.env.EMAIL_FROM_NAME,
    });
  }
  return new MockNotificationServiceAdapter();
}

/**
 * Create singleton instances of adapters
 *
 * Async because the AI provider branch (ollama/litellm) uses dynamic import to
 * avoid loading @langchain/ollama or @langchain/openai on cold-start for
 * deployments that never use those providers (perf/container-lazy-wiring).
 *
 * @param prismaClient - Prisma client instance to use for repositories
 * @param auditPrisma - Client for the audit adapter, whose entries name their own tenant
 */
const createAdapters = async (prismaClient: PrismaClient, auditPrisma: PrismaClient) => {
  // Repositories (Prisma implementations)
  const leadRepository = new PrismaLeadRepository(prismaClient);
  const contactRepository = new PrismaContactRepository(prismaClient);
  const accountRepository = new PrismaAccountRepository(prismaClient);
  const opportunityRepository = new PrismaOpportunityRepository(prismaClient);
  const setupInstalmentRepository = new PrismaSetupInstalmentRepository(prismaClient);
  const stripeSubscriptionRepository = new PrismaStripeSubscriptionRepository(prismaClient);
  // IFC-314: portal delivery sync client — null unless the portal env is set
  // (LEANGENCY_PORTAL_INTERNAL_URL + PORTAL_INTERNAL_SECRET). Used to reflect
  // engine-subscription status on the portal from the billing webhook.
  const portalDeliverySync = ((): ReturnType<typeof createHttpPortalDeliverySyncAdapter> | null => {
    try {
      return createHttpPortalDeliverySyncAdapter();
    } catch {
      return null;
    }
  })();
  const taskRepository = new PrismaTaskRepository(prismaClient);
  const chainVersionRepository = new PrismaChainVersionRepository(prismaClient);
  const chainVersionAuditRepository = new PrismaChainVersionAuditRepository(prismaClient);
  const activityFeedRepository = new PrismaActivityFeedRepository(
    prismaClient,
    createActivityFeedTelemetry()
  );
  const analyticsRepository = new PrismaAnalyticsRepository(prismaClient);
  const feedbackSurveyRepository = new PrismaFeedbackSurveyRepository(prismaClient);
  const publicFeedbackRepository = new PrismaPublicFeedbackRepository(prismaClient);
  const caseDocumentRepository = new PrismaCaseDocumentRepository(prismaClient);
  const tenantModuleRepository = new PrismaTenantModuleRepository(prismaClient);
  // ADR-070: partner usage read-model (contacts, seats, emails vs plan)
  const quotaRepository = new PrismaQuotaRepository(prismaClient);
  // Built from the enforcing QuotaService so partner-visible limits/usage equal enforcement.
  const tenantUsageAdapter = new PrismaTenantUsageAdapter(
    tenantModuleRepository,
    new QuotaService(quotaRepository, tenantModuleRepository)
  );
  const notificationRepository = new PrismaNotificationRepository(prismaClient);
  const notificationPreferenceRepository = new PrismaNotificationPreferenceRepository(prismaClient);
  const notificationAuditLogger = new PrismaNotificationAuditLogger(prismaClient);
  const experimentRepository = new PrismaExperimentRepository(prismaClient);
  const appointmentRepository = new PrismaAppointmentRepository(prismaClient);
  // PG-203 DSAR: requests, processing restrictions, and one person's CRM data.
  const dsarRepository = new PrismaDsarRepository(prismaClient);
  const dsarTransferRepository = new PrismaDsarTransferRepository(prismaClient);
  const processingRestrictionRepository = new PrismaProcessingRestrictionRepository(prismaClient);
  const subjectDataRepository = new PrismaSubjectDataRepository(prismaClient);
  // IFC-316: the queue of an erased person's stored files.
  const storedObjectRepository = new PrismaStoredObjectRepository(prismaClient);

  // Storage & AV (IFC-094)
  const storageService = new SupabaseStorageAdapter(
    requiredProdEnv('SUPABASE_URL', process.env.SUPABASE_URL, 'http://localhost:54321'),
    // Fail-fast: a real service-role key is required in production; the
    // 'dev-service-key' placeholder must never be used against a live project.
    requiredProdEnv(
      'SUPABASE_SERVICE_ROLE_KEY',
      process.env.SUPABASE_SERVICE_ROLE_KEY,
      'dev-service-key'
    )
  );

  // AV Scanner (addressing audit finding)
  const clamAvHost = process.env.CLAMAV_HOST;
  const clamAvPort = process.env.CLAMAV_PORT ? parseInt(process.env.CLAMAV_PORT, 10) : 3310;
  const avScanner = clamAvHost
    ? new ClamAVScanner({ host: clamAvHost, port: clamAvPort })
    : new NoOpAVScanner();

  // PG-207 (ADR-085): user-mail transports (SMTP, IMAP bounce reader, OAuth
  // Gmail/Graph). Used by email.sendEmail/forward, the mailbox router and the
  // bounce scanner; attachments use storageService (email-attachments bucket).
  const mailboxTransports = createMailboxTransports(process.env);

  // Feature flags
  const featureFlagsConfig = loadFeatureFlagsConfig();
  const featureFlagProvider = InMemoryFeatureFlagProvider.fromConfig(featureFlagsConfig);
  const featureFlagAdapter = new FeatureFlagAdapter(featureFlagProvider, featureFlagsConfig);

  // External services.
  // record:false — this bus is a process-lifetime singleton; buffering every
  // published domain event (test-inspection feature) would leak memory unbounded
  // under production traffic. Handlers still fire; only the inspection buffer is off.
  const eventBus = new InMemoryEventBus({ record: false });

  // Unit-of-Work boundary (ENG-OPS-002 DDD-001/002): lets use cases commit
  // multiple aggregate saves (+ the event outbox) in one real DB transaction.
  const transactionManager = new PrismaTransactionManager(prismaClient);

  // AI provider selection (IFC-212):
  //   AI_PROVIDER=ollama                       → OllamaAIService (offline / local dev escape hatch)
  //   AI_PROVIDER=mock (or unset in test env)  → MockAIService (deterministic, no network)
  //   AI_PROVIDER=litellm                      → LiteLLMAIService (legacy in-process LLM call)
  //   AI_PROVIDER unset (non-test) [DEFAULT]   → QueueAIService (BullMQ ai-scoring queue,
  //                                              consumed by apps/ai-worker.processScoringJob).
  //
  // The default flips from LiteLLMAIService to QueueAIService per IFC-212 — synchronous
  // in-process LLM calls move to the worker process behind the queue. The
  // GuardrailsAIService decorator (line ~365) wraps whichever base service is selected.
  const aiProvider = process.env.AI_PROVIDER;
  let baseAIService: MockAIService | OllamaAIService | LiteLLMAIService | QueueAIService;
  if (aiProvider === 'ollama') {
    // Dynamic import: defers loading @langchain/ollama (~300ms+ module eval) to first
    // use of the ollama provider. Deployments that never set AI_PROVIDER=ollama pay zero
    // module-load cost for this provider (perf/container-lazy-wiring).
    const { OllamaAIService: OllamaAIServiceCtor } = await import(
      /* webpackIgnore: true */ '@intelliflow/adapters/external/OllamaAIService'
    ).then((m) => ({ OllamaAIService: m.OllamaAIService }));
    baseAIService = new OllamaAIServiceCtor({
      baseUrl: () =>
        requiredProdEnv('OLLAMA_BASE_URL', process.env.OLLAMA_BASE_URL, 'http://localhost:11434'),
      model: process.env.OLLAMA_MODEL || 'mistral',
      temperature: process.env.OLLAMA_TEMPERATURE
        ? Number.parseFloat(process.env.OLLAMA_TEMPERATURE)
        : 0.1,
      timeout: process.env.OLLAMA_TIMEOUT
        ? Number.parseInt(process.env.OLLAMA_TIMEOUT, 10)
        : 60_000,
    });
  } else if (aiProvider === 'mock' || (!aiProvider && process.env.NODE_ENV === 'test')) {
    baseAIService = new MockAIService();
  } else if (aiProvider === 'litellm') {
    // Dynamic import: defers loading @langchain/openai (~500ms+ module eval) to first
    // use of the litellm provider. Only loaded when AI_PROVIDER=litellm is explicitly
    // set (perf/container-lazy-wiring).
    const { LiteLLMAIService: LiteLLMAIServiceCtor } = await import(
      /* webpackIgnore: true */ '@intelliflow/adapters/external/LiteLLMAIService'
    ).then((m) => ({ LiteLLMAIService: m.LiteLLMAIService }));
    // Explicit opt-in for the legacy in-process LLM path (LiteLLM proxy).
    baseAIService = new LiteLLMAIServiceCtor({
      baseUrl: () =>
        requiredProdEnv(
          'LITELLM_BASE_URL',
          process.env.LITELLM_BASE_URL,
          'http://localhost:4000/v1'
        ),
      masterKey: process.env.LITELLM_MASTER_KEY || 'dev-master-key',
      timeout: process.env.LITELLM_TIMEOUT
        ? Number.parseInt(process.env.LITELLM_TIMEOUT, 10)
        : 120_000,
    });
  } else {
    // IFC-212 default — queue-backed AI scoring via BullMQ ai-scoring queue.
    baseAIService = new QueueAIService({
      defaultTenantId: process.env.DEFAULT_TENANT_ID || 'default',
      eagerInit: true,
    });
  }
  // IFC-196: Prefer Redis-backed cache, fall back to InMemoryCache.
  const cache: CachePort = createCacheAdapter();

  const notificationService = createNotificationServiceAdapter();
  const icsGenerationService = new IcsGenerationService();

  // IFC-125: Wrap AI service with guardrails + audit logging
  // Security: In production, AI_AUDIT_SIGNING_KEY must be explicitly set.
  // In dev/test, a safe local-only fallback is used.
  const _rawSigningKey = process.env.AI_AUDIT_SIGNING_KEY;
  const _resolvedSigningKey =
    _rawSigningKey ||
    (process.env.NODE_ENV === 'production'
      ? (() => {
          throw new Error('AI_AUDIT_SIGNING_KEY is required in production');
        })()
      : 'dev-only-signing-key-not-for-production');
  const auditSigningKey = Buffer.from(_resolvedSigningKey, 'utf-8');
  const auditLogAdapter = new DurableAuditLogAdapter(auditPrisma as any, auditSigningKey, {
    encryptPII: !!process.env.AI_AUDIT_ENCRYPTION_KEY,
  });
  const aiService = new GuardrailsAIService(baseAIService, auditLogAdapter, {
    userId: 'system',
    tenantId: process.env.DEFAULT_TENANT_ID || 'default',
    enableBiasDetection: true,
    enableLogging: true,
    // Per tenant: every API call runs as the system actor, so a bulk score or an
    // import shares this bucket. Unset or invalid falls back to the 120/min default.
    rateLimit: Number(process.env.AI_GUARDRAILS_RATE_LIMIT_PER_MIN),
  });

  return {
    leadRepository,
    contactRepository,
    accountRepository,
    opportunityRepository,
    setupInstalmentRepository,
    stripeSubscriptionRepository,
    portalDeliverySync,
    taskRepository,
    chainVersionRepository,
    chainVersionAuditRepository,
    activityFeedRepository,
    analyticsRepository,
    feedbackSurveyRepository,
    publicFeedbackRepository,
    caseDocumentRepository,
    tenantModuleRepository,
    tenantUsageAdapter,
    quotaRepository,
    notificationRepository,
    notificationPreferenceRepository,
    notificationAuditLogger,
    experimentRepository,
    appointmentRepository,
    dsarRepository,
    dsarTransferRepository,
    processingRestrictionRepository,
    subjectDataRepository,
    storedObjectRepository,
    eventBus,
    transactionManager,
    aiService,
    cache,
    featureFlagProvider,
    featureFlagAdapter,
    storageService,
    avScanner,
    mailboxTransports,
    notificationService,
    icsGenerationService,
  };
};

/**
 * Create singleton instances of security services
 * IFC-098: RBAC/ABAC & Audit Trail
 * IFC-113: Secrets Management & Encryption
 * IFC-127: Tenant Isolation
 * @param prismaClient - Prisma client instance to use for security services
 */
const createSecurityServices = (prismaClient: PrismaClient) => {
  // IFC-098: Audit logger and RBAC
  const auditLogger = getAuditLogger(prismaClient);
  const rbacService = getRBACService(prismaClient);

  // IFC-113: Encryption and key rotation
  const encryptionService = getEncryptionService();
  const keyRotationService = getKeyRotationService();

  // IFC-098: Audit event handler (connects domain events to audit logs)
  const auditEventHandler = getAuditEventHandler(prismaClient);

  return {
    auditLogger,
    rbacService,
    encryptionService,
    keyRotationService,
    auditEventHandler,
  };
};

/**
 * Create application services with injected dependencies
 *
 * Async because createAdapters() is async (dynamic AI provider imports).
 *
 * @param basePrisma - Prisma client instance to build all services on
 */
const createServices = async (basePrisma: PrismaClient) => {
  // Every service and repository below acts for the current request's tenant, or for marked
  // system work; anything else is refused (security/request-scope.ts).
  const prismaClient = createRequestScopedPrisma(basePrisma);
  // Audit entries name their own tenant and must never be refused, so they use the base client.
  const adapters = await createAdapters(prismaClient, basePrisma);
  const security = createSecurityServices(basePrisma);

  const leadService = new LeadService(
    adapters.leadRepository,
    adapters.contactRepository,
    adapters.accountRepository,
    adapters.aiService,
    adapters.eventBus,
    adapters.transactionManager,
    // PG-203 (owner Q18): a processing restriction stops AI scoring.
    adapters.processingRestrictionRepository
  );

  // PG-203 DSAR: the firm is the controller; links carry the token in the URL fragment only.
  const dsarNotifications = createDsarEmailNotifier({
    sender: adapters.notificationService,
    adminEmails: (tenantId) => adapters.dsarRepository.adminEmails(tenantId),
  });
  const dsarTokens = createDsarTokenPort();
  const dsarAppUrl = () => requiredProdEnv('APP_URL', process.env.APP_URL, 'http://localhost:3000');
  const dataSubjectRequestService = new DataSubjectRequestService({
    repo: adapters.dsarRepository,
    subjectData: adapters.subjectDataRepository,
    // IFC-316: after an erasure commits, its stored files are deleted from storage.
    erasedFiles: new ErasedFilesCleanupService(
      adapters.storedObjectRepository,
      adapters.storageService
    ),
    restrictions: adapters.processingRestrictionRepository,
    notifications: dsarNotifications,
    tokens: dsarTokens,
    appUrl: dsarAppUrl,
  });
  // IFC-317 (Art 20(2)): admin-approved transfer of a portability export to another controller.
  const dsarTransferService = new DsarTransferService({
    requests: adapters.dsarRepository,
    transfers: adapters.dsarTransferRepository,
    exports: dataSubjectRequestService,
    notifications: dsarNotifications,
    tokens: dsarTokens,
    appUrl: dsarAppUrl,
  });

  const contactService = new ContactService(
    adapters.contactRepository,
    adapters.accountRepository,
    adapters.leadRepository,
    adapters.eventBus,
    // PG-203: a processing restriction follows the contact to a new email.
    adapters.processingRestrictionRepository
  );

  const accountService = new AccountService(
    adapters.accountRepository,
    adapters.contactRepository,
    adapters.opportunityRepository,
    adapters.eventBus
  );

  const opportunityService = new OpportunityService(
    adapters.opportunityRepository,
    adapters.accountRepository,
    adapters.contactRepository,
    adapters.eventBus
  );

  const taskService = new TaskService(
    adapters.taskRepository,
    adapters.leadRepository,
    adapters.contactRepository,
    adapters.opportunityRepository,
    adapters.eventBus
  );

  const ticketService = new TicketService(prismaClient);

  // IFC-067: Ticket Routing Service
  const ticketRoutingService = new TicketRoutingService(prismaClient);

  // IFC-030: Lead Routing Service
  const leadRoutingService = new LeadRoutingService(prismaClient);

  const analyticsService = new AnalyticsAggregationService(adapters.analyticsRepository);

  // IFC-068: Feedback Survey Analytics
  const feedbackSurveyService = new FeedbackSurveyAnalyticsService(
    adapters.feedbackSurveyRepository
  );

  // PG-126: Anonymous Public Feedback Widget
  const publicFeedbackService = new PublicFeedbackService(adapters.publicFeedbackRepository);

  const chainVersionService = new ChainVersionService(
    adapters.chainVersionRepository,
    adapters.chainVersionAuditRepository,
    adapters.featureFlagAdapter,
    adapters.eventBus
  );

  // IFC-069: Activity Feed Service
  const activityFeedService = new ActivityFeedService(
    adapters.activityFeedRepository,
    adapters.cache,
    createActivityFeedTelemetry()
  );

  // IFC-157: Notification Orchestrator (unified notification service with preferences + audit)
  const notificationOrchestrator = new NotificationService(
    adapters.notificationRepository,
    adapters.notificationPreferenceRepository,
    adapters.notificationService,
    adapters.eventBus,
    adapters.notificationAuditLogger
  );

  // IFC-158: Appointment ICS + Reminder services
  const appointmentIcsHandler = new AppointmentIcsEventHandler(
    adapters.icsGenerationService,
    adapters.notificationService
  );
  const reminderScheduler = new ReminderSchedulerService(adapters.notificationService);

  // IFC-155: Appointment scheduling use cases (hexagonal orchestration over
  // AppointmentRepository). Router currently talks to AppointmentDomainService +
  // direct Prisma; these use cases are the canonical path for new callers and
  // will replace the direct-Prisma mutations in a follow-up refactor.
  const scheduleAppointmentUseCase = new ScheduleAppointmentUseCase(adapters.appointmentRepository);
  const rescheduleAppointmentUseCase = new RescheduleAppointmentUseCase(
    adapters.appointmentRepository
  );
  const cancelAppointmentUseCase = new CancelAppointmentUseCase(adapters.appointmentRepository);
  const completeAppointmentUseCase = new CompleteAppointmentUseCase(adapters.appointmentRepository);
  const checkConflictsUseCase = new CheckConflictsUseCase(adapters.appointmentRepository);

  // IFC-062: Lead to Deal Conversion
  const convertLeadToDealUseCase = new ConvertLeadToDealUseCase(
    adapters.leadRepository,
    adapters.contactRepository,
    adapters.accountRepository,
    adapters.opportunityRepository,
    adapters.eventBus,
    adapters.transactionManager
  );

  // IFC-065: Deal Won Closure Workflow
  const closeDealWonUseCase = new CloseDealWonUseCase(
    opportunityService,
    adapters.eventBus,
    adapters.notificationService,
    adapters.setupInstalmentRepository
  );

  // IFC-066: Deal Lost Closure Workflow
  const closeDealLostUseCase = new CloseDealLostUseCase(
    opportunityService,
    adapters.eventBus,
    adapters.notificationService
  );

  // IFC-025: Experiment Service (A/B testing)
  const experimentService = new ExperimentService(
    adapters.experimentRepository,
    adapters.experimentRepository.assignments,
    adapters.experimentRepository.results,
    adapters.eventBus
  );

  // IFC-224: Calendar Webhook Service + Sync Adapter (stub)
  const calendarSyncService = new CalendarSyncServiceAdapter();
  const calendarWebhookService = new CalendarWebhookService(calendarSyncService);

  // IFC-094: Signature Provider + Ingestion Orchestrator
  const signatureProvider = new InternalSignatureProvider();
  const ingestionOrchestrator = new IngestionOrchestrator(
    adapters.caseDocumentRepository,
    adapters.eventBus,
    adapters.storageService,
    adapters.avScanner
  );

  // Per-tenant metering: plan quotas + usage counters (cost control for free tiers)
  const quotaService = new QuotaService(adapters.quotaRepository, adapters.tenantModuleRepository);

  // IFC-297: AI Monitoring persistence service
  const aiMonitoringService = new AIMonitoringService(prismaClient);

  // IFC-214: Redis-backed live snapshot store in front of aiMonitoringService.
  // Reads from Redis (populated by ai-worker's RedisMonitoringPublisher) and
  // falls through to AIMonitoringService.* on cache miss / outage / poison.
  // See ADR-052.
  const monitoringRedis = createMonitoringRedisClient();
  const aiMonitoringStore = new RedisAIMonitoringStore({
    redis: monitoringRedis,
    service: aiMonitoringService,
  });
  // PG-199 (owner Q10): the embedding model the ai-worker publishes to the same Redis.
  const activeEmbeddingModel = createActiveEmbeddingModelReader(monitoringRedis);

  // IFC-148: Conversation Search Service — wired with real Prisma repository
  const conversationSearchRepository = new PrismaConversationSearchRepository(prismaClient);
  const conversationSearchService = new ConversationSearchService(conversationSearchRepository);

  // IFC-196: Home Page Response Caching
  const homeCacheService = new HomeCacheService(adapters.cache, adapters.eventBus);
  homeCacheService.registerInvalidationHandlers().catch((err) => {
    console.warn('[home.cache] failed to register invalidation handlers', err);
  });

  // IFC-310: Duplicate-detection runtime services
  // Stateless singletons — accept per-request HasTenantContext.
  //
  // Wiring:
  //  - mergeContacts:        delegates to the hardened ContactService.mergeContacts
  //                          (atomic $transaction + child re-parenting + event publish).
  //  - findSimilarContacts:  bridges packages/db/src/pgvector#findSimilarContacts
  //                          with a tenant-scope filter applied in the caller after
  //                          the vector search returns candidates (candidate rows are
  //                          re-fetched tenant-scoped inside runAiBranch).
  //  - enqueueEmbeddingJob:  fire-and-forget BullMQ producer for intelliflow-contact-embed.
  //                          Consumed by ContactEmbedWorker (apps/ai-worker).
  //  - generateEmbedding:    HTTP-based LiteLLM/OpenAI call so AC-007 fires at
  //                          check-time. Returns null when no provider is
  //                          configured — detection service degrades to
  //                          deterministic-only per AC-008.
  const contactDuplicateDetectionService: ContactDuplicateDetectionService =
    createContactDuplicateDetectionService({
      mergeContacts: async (_ctx, primaryId, secondaryId, mergedBy) => {
        const result = await contactService.mergeContacts(primaryId, secondaryId, mergedBy);
        if (result.isFailure) {
          throw result.error;
        }
        return result.value;
      },
      findSimilarContacts: async (_prismaIgnored, tenantId, embedding, opts) => {
        const { findSimilarContacts } = await import('@intelliflow/db');
        const results = await findSimilarContacts(embedding, {
          tenantId,
          limit: opts?.limit ?? 5,
          threshold: 1 - (opts?.threshold ?? 0.3),
        });
        return results.map((r) => ({ id: r.item.id, similarity: r.similarity }));
      },
      generateEmbedding: generateContactQueryEmbedding,
      restrictions: adapters.processingRestrictionRepository,
      enqueueEmbeddingJob: async (payload) => {
        try {
          const { Queue } = await import(/* webpackIgnore: true */ 'bullmq');
          const { getBullMQConnectionOptions } =
            await import('@intelliflow/platform/queues/connection');
          const queue = new Queue('intelliflow-contact-embed', {
            connection: getBullMQConnectionOptions(),
          });
          await queue.add('embed', payload, {
            attempts: 3,
            backoff: { type: 'exponential', delay: 5000 },
            removeOnComplete: { age: 86400, count: 200 },
            removeOnFail: { age: 604800, count: 1000 },
          });
          await queue.close();
        } catch (error) {
          console.warn(
            '[container] intelliflow-contact-embed enqueue failed (fire-and-forget):',
            error
          );
        }
      },
    });
  const accountDuplicateDetectionService: AccountDuplicateDetectionService =
    createAccountDuplicateDetectionService({
      linkContactsByEmailDomain: async (accountId, domain, tenantId, maxBatch) => {
        const result = await accountService.linkContactsByEmailDomain(
          accountId,
          domain,
          tenantId,
          maxBatch
        );
        if (result.isFailure) {
          throw result.error;
        }
        return result.value;
      },
    });

  return {
    leadService,
    // PG-203: data subject requests
    dataSubjectRequestService,
    dsarTransferService,
    contactService,
    accountService,
    opportunityService,
    taskService,
    ticketService,
    ticketRoutingService,
    leadRoutingService,
    analyticsService,
    feedbackSurveyService,
    publicFeedbackService,
    chainVersionService,
    activityFeedService,
    // IFC-158: Appointment scheduling services
    appointmentIcsHandler,
    reminderScheduler,
    // IFC-155: Appointment scheduling use cases
    scheduleAppointmentUseCase,
    rescheduleAppointmentUseCase,
    cancelAppointmentUseCase,
    completeAppointmentUseCase,
    checkConflictsUseCase,
    // IFC-062: Lead to Deal conversion
    convertLeadToDealUseCase,
    // IFC-065: Deal Won Closure
    closeDealWonUseCase,
    // IFC-066: Deal Lost Closure
    closeDealLostUseCase,
    // IFC-224: Calendar webhook processing
    calendarSyncService,
    calendarWebhookService,
    // IFC-094: Document services
    signatureProvider,
    ingestionOrchestrator,
    // IFC-025: Experiment Service
    experimentService,
    // IFC-157: Notification Orchestrator (unified service with preferences + audit)
    notificationOrchestrator,
    // IFC-209: Module Access Service
    moduleAccess: adapters.tenantModuleRepository,
    // ADR-070: Partner API usage read-model
    tenantUsage: adapters.tenantUsageAdapter,
    // Security services (IFC-098, IFC-113, IFC-127)
    security,
    // Also expose adapters for direct access when needed
    adapters,
    // Per-tenant metering
    quotaService,
    // IFC-297: AI Monitoring persistence service
    aiMonitoringService,
    // IFC-214: Redis-backed live snapshot store
    aiMonitoringStore,
    // PG-199: embedding model the ai-worker publishes (null = unavailable)
    activeEmbeddingModel,
    // IFC-148: Conversation Search Service
    conversationSearchService,
    // IFC-196: Home Page Response Caching
    homeCacheService,
    // IFC-310: Duplicate-detection runtime services
    contactDuplicateDetectionService,
    accountDuplicateDetectionService,
  };
};

// ============================================================================
// Lazy-init container (perf/container-lazy-wiring)
//
// Problem: createServices() is now async (dynamic import of heavy AI providers)
// and must not run synchronously at module-load time. But callers access
// `container.leadService` synchronously in context.ts / routers.
//
// Solution: A Proxy that transparently forwards property access to the resolved
// instance. The async init runs as a module-level fire-and-forget; by the time
// any request is processed the server startup has awaited _initPromise, so
// _resolved is always populated before the Proxy is actually accessed in prod.
//
// In tests: vi.mock() replaces all heavy deps with sync stubs, so the dynamic
// import in createAdapters() resolves in the same microtask tick, and
// `await import('../container.js')` in each test awaits the module settling —
// meaning _resolved is populated before any test assertion runs.
// ============================================================================

type ResolvedContainer = Awaited<ReturnType<typeof createServices>> & {
  get<T = any>(serviceName: string): T;
};

let _resolved: ResolvedContainer | null = null;

/**
 * Promise that resolves once the container has been fully initialized.
 *
 * Await this in server startup (apps/api/src/main.ts) before accepting
 * connections. This ensures the cold-start dynamic imports complete before
 * the first request arrives — avoiding "container not yet initialized" errors.
 */
export const containerReady: Promise<void> = createServices(apiPrisma).then((services) => {
  const base = services;

  _resolved = {
    ...base,
    /**
     * Get a service by name (for services not yet in the container)
     * @param serviceName - Name of the service to retrieve
     * @returns The service instance or throws if not found
     */
    get<T = any>(serviceName: string): T {
      const service = (base as Record<string, unknown>)[serviceName];
      if (service !== undefined) {
        return service as T;
      }
      throw new Error(
        `Service '${serviceName}' not found in container. ` +
          `Available services: ${Object.keys(base).join(', ')}`
      );
    },
  } satisfies ResolvedContainer;
});

/**
 * Dependency-injection container.
 *
 * Property access is synchronous (Proxy forwards to the resolved instance).
 * The instance is populated by the module-level async init above; all
 * runtime callers (context.ts, routers) only access `container` after the
 * server has awaited `containerReady`, so `_resolved` is always set.
 *
 * In tests, `await import('../container.js')` waits for the module to settle
 * (including the containerReady promise chain), ensuring _resolved is populated
 * before any test assertion.
 */
export const container = new Proxy({} as ResolvedContainer, {
  get(_target, prop: string | symbol) {
    if (_resolved === null) {
      throw new Error(
        `[container] Property '${String(prop)}' accessed before container initialization completed. ` +
          `Ensure server startup awaits 'containerReady' before accepting requests.`
      );
    }
    const value = (_resolved as Record<string | symbol, unknown>)[prop];
    if (typeof value === 'function') {
      return (value as (...args: unknown[]) => unknown).bind(_resolved);
    }
    return value;
  },
  has(_target, prop: string | symbol) {
    if (_resolved === null) return false;
    return prop in (_resolved as object);
  },
  ownKeys(_target) {
    if (_resolved === null) return [];
    return Reflect.ownKeys(_resolved as object);
  },
  getOwnPropertyDescriptor(_target, prop: string | symbol) {
    if (_resolved === null) return undefined;
    return Object.getOwnPropertyDescriptor(_resolved as object, prop);
  },
});

/**
 * Type for the container
 */
export type Container = ResolvedContainer;
