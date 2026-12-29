/**
 * Container (Dependency Injection) Tests
 *
 * Tests for apps/api/src/container.ts
 *
 * Validates:
 * - Prisma client lazy initialization
 * - Service creation and wiring
 * - Container `get()` method for dynamic service lookup
 * - Security services initialization
 */

import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import type { Container } from '../container.js';

// PG-203: constructor arguments, to prove the real restriction adapter reaches LeadService
// and the DSAR service gets its adapters (a missing port would fail open).
const wiring = vi.hoisted(() => ({
  leadServiceArgs: [] as unknown[],
  contactServiceArgs: [] as unknown[],
  dsarServiceDeps: null as Record<string, unknown> | null,
  dsarTransferDeps: null as Record<string, unknown> | null,
  auditAdapterClient: null as unknown,
  scopedClient: null as unknown,
  realNotificationArgs: null as unknown[] | null,
}));

// The real email sender is built when EMAIL_PROVIDER is resend and a key is present; the key is
// a placeholder assembled here and only ever reaches the mocked adapter.
const emailEnv = vi.hoisted(() => {
  const names = ['EMAIL_PROVIDER', 'RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'EMAIL_FROM_NAME'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  process.env.EMAIL_PROVIDER = 'resend';
  process.env.RESEND_API_KEY = ['local', 'placeholder'].join('-');
  process.env.RESEND_FROM_EMAIL = 'Aurora Bookings <bookings@example.invalid>';
  delete process.env.EMAIL_FROM_NAME;
  return { saved };
});

// Mock PrismaClient as a class constructor
const mockPrismaInstance = {
  $connect: vi.fn(),
  $disconnect: vi.fn(),
  auditLog: { create: vi.fn(), findMany: vi.fn() },
  auditLogEntry: { create: vi.fn() },
  securityEvent: { create: vi.fn() },
  permission: { findUnique: vi.fn() },
  userPermission: { findUnique: vi.fn(), findMany: vi.fn() },
  userRoleAssignment: { findMany: vi.fn() },
  rBACRole: { findUnique: vi.fn() },
  tenant: { findUnique: vi.fn() },
};

// These tests check the wiring; the scope itself has its own tests.
vi.mock('../security/request-scope', () => ({
  // A separate object, so a test can tell the scoped client from the base one.
  createRequestScopedPrisma: (client: object) => {
    wiring.scopedClient = Object.create(client);
    return wiring.scopedClient;
  },
}));

vi.mock('@intelliflow/db', () => {
  return {
    PrismaClient: class MockPrismaClient {
      constructor() {
        return mockPrismaInstance;
      }
    },
    prisma: mockPrismaInstance,
  };
});

// All adapter/service mocks must be constructable (source uses `new X(...)`)
vi.mock('@intelliflow/adapters', () => ({
  PrismaDsarRepository: class {
    constructor() {
      return { name: 'dsarRepo', adminEmails: async () => [] };
    }
  },
  PrismaDsarTransferRepository: class {
    constructor() {
      return { name: 'dsarTransferRepo' };
    }
  },
  PrismaProcessingRestrictionRepository: class {
    constructor() {
      return { name: 'processingRestrictionRepo' };
    }
  },
  PrismaSubjectDataRepository: class {
    constructor() {
      return { name: 'subjectDataRepo' };
    }
  },
  PrismaStoredObjectRepository: class {
    constructor() {
      return { name: 'storedObjectRepo' };
    }
  },
  PrismaLeadRepository: class {
    constructor() {
      return { name: 'leadRepo' };
    }
  },
  PrismaContactRepository: class {
    constructor() {
      return { name: 'contactRepo' };
    }
  },
  PrismaAccountRepository: class {
    constructor() {
      return { name: 'accountRepo' };
    }
  },
  PrismaOpportunityRepository: class {
    constructor() {
      return { name: 'opportunityRepo' };
    }
  },
  PrismaSetupInstalmentRepository: class {
    constructor() {
      return { name: 'setupInstalmentRepo' };
    }
  },
  PrismaStripeSubscriptionRepository: class {
    constructor() {
      return { name: 'stripeSubscriptionRepo' };
    }
  },
  PrismaTaskRepository: class {
    constructor() {
      return { name: 'taskRepo' };
    }
  },
  PrismaChainVersionRepository: class {
    constructor() {
      return { name: 'chainVersionRepo' };
    }
  },
  PrismaChainVersionAuditRepository: class {
    constructor() {
      return { name: 'chainVersionAuditRepo' };
    }
  },
  PrismaActivityFeedRepository: class {
    constructor() {
      return { name: 'activityFeedRepo' };
    }
  },
  PrismaAnalyticsRepository: class {
    constructor() {
      return { name: 'analyticsRepo' };
    }
  },
  PrismaTransactionManager: class {
    // Mirrors the real TransactionPort: run the work with an opaque tx handle.
    async run(work: (tx: unknown) => Promise<unknown>) {
      return work({});
    }
  },
  InMemoryEventBus: class {
    constructor() {
      return { name: 'eventBus' };
    }
  },
  MockAIService: class {
    constructor() {
      return { name: 'aiService' };
    }
  },
  OllamaAIService: class {
    constructor() {
      return { name: 'ollamaAIService' };
    }
  },
  LiteLLMAIService: class {
    constructor() {
      return { name: 'litellmAIService' };
    }
  },
  GuardrailsAIService: class {
    constructor() {
      return { name: 'guardrailsAIService' };
    }
  },
  DurableAuditLogAdapter: class {
    constructor(client: unknown) {
      wiring.auditAdapterClient = client;
      return { name: 'durableAuditLogAdapter' };
    }
  },
  InMemoryCache: class {
    constructor() {
      return { name: 'cache' };
    }
  },
  FeatureFlagAdapter: class {
    constructor() {
      return {
        name: 'featureFlagAdapter',
        isEnabled: vi.fn(),
        getVariant: vi.fn(),
        getRolloutPercent: vi.fn(),
      };
    }
  },
  PrismaCaseDocumentRepository: class {
    constructor() {
      return { name: 'caseDocumentRepo' };
    }
  },
  SupabaseStorageAdapter: class {
    constructor() {
      return { name: 'storageService' };
    }
  },
  NoOpAVScanner: class {
    constructor() {
      return { name: 'avScanner' };
    }
  },
  // PG-207 mailbox transports (mailbox-transport.ts builds them at container init)
  SmtpMailboxTransport: class {
    constructor() {
      return { name: 'smtpTransport' };
    }
  },
  ImapBounceReader: class {
    constructor() {
      return { name: 'imapReader' };
    }
  },
  OAuthMailboxClient: class {
    constructor() {
      return { name: 'oauthClient' };
    }
  },
  MockNotificationServiceAdapter: class {
    constructor() {
      return {
        name: 'notificationService',
        sendEmail: vi.fn(),
        schedule: vi.fn(),
        cancelScheduled: vi.fn(),
      };
    }
  },
  IcsGenerationService: class {
    constructor() {
      return {
        name: 'icsGenerationService',
        generateInvitation: vi.fn(),
        generateUpdate: vi.fn(),
        generateCancellation: vi.fn(),
      };
    }
  },
  PrismaFeedbackSurveyRepository: class {
    constructor() {
      return { name: 'feedbackSurveyRepo' };
    }
  },
  PrismaTenantModuleRepository: class {
    constructor() {
      return { name: 'tenantModuleRepo' };
    }
  },
  PrismaTenantUsageAdapter: class {
    constructor() {
      return { name: 'tenantUsageAdapter' };
    }
  },
  PrismaQuotaRepository: class {
    constructor() {
      return { name: 'quotaRepo' };
    }
  },
  PrismaNotificationRepository: class {
    constructor() {
      return { name: 'notificationRepo' };
    }
  },
  PrismaNotificationPreferenceRepository: class {
    constructor() {
      return { name: 'notificationPreferenceRepo' };
    }
  },
  PrismaNotificationAuditLogger: class {
    constructor() {
      return { name: 'notificationAuditLogger' };
    }
  },
  PrismaExperimentRepository: class {
    constructor() {
      return {
        name: 'experimentRepo',
        assignments: { name: 'experimentAssignmentsRepo' },
        results: { name: 'experimentResultsRepo' },
      };
    }
  },
  CalendarSyncServiceAdapter: class {
    constructor() {
      return { name: 'calendarSyncService' };
    }
  },
  ClamAVScanner: class {
    constructor() {
      return { name: 'clamAvScanner' };
    }
  },
  RealNotificationServiceAdapter: class {
    constructor(...args: unknown[]) {
      wiring.realNotificationArgs = args;
      return {
        name: 'realNotificationService',
        sendEmail: vi.fn(),
        schedule: vi.fn(),
        cancelScheduled: vi.fn(),
      };
    }
  },
  createEmailServiceAdapter: vi.fn().mockReturnValue({ name: 'emailServiceAdapter' }),
  PrismaAppointmentRepository: class {
    forTenant() {
      return {};
    }
    save = vi.fn();
    saveAll = vi.fn();
    batchUpdateStatus = vi.fn();
  },
  PrismaConversationSearchRepository: class {
    constructor() {
      return { name: 'conversationSearchRepo' };
    }
  },
  PrismaPublicFeedbackRepository: class {
    constructor() {
      return { name: 'publicFeedbackRepo' };
    }
  },
}));

vi.mock('../modules/calendar/calendar-webhook.service', () => ({
  CalendarWebhookService: class {
    constructor() {
      return { name: 'calendarWebhookService' };
    }
  },
}));

vi.mock('@intelliflow/platform/feature-flags', () => ({
  InMemoryFeatureFlagProvider: {
    fromConfig: vi.fn().mockReturnValue({
      isEnabled: vi.fn().mockReturnValue(true),
      getDecision: vi.fn().mockReturnValue({ key: 'test', enabled: true, reason: 'default' }),
    }),
  },
}));

vi.mock('@intelliflow/application', () => ({
  LeadService: class {
    constructor(...args: unknown[]) {
      wiring.leadServiceArgs = args;
      return { name: 'leadService' };
    }
  },
  ErasedFilesCleanupService: class {
    constructor(
      public outbox: unknown,
      public storage: unknown
    ) {}
  },
  DataSubjectRequestService: class {
    constructor(deps: Record<string, unknown>) {
      wiring.dsarServiceDeps = deps;
      return { name: 'dataSubjectRequestService' };
    }
  },
  DsarTransferService: class {
    constructor(deps: Record<string, unknown>) {
      wiring.dsarTransferDeps = deps;
      return { name: 'dsarTransferService' };
    }
  },
  ContactService: class {
    constructor(...args: unknown[]) {
      wiring.contactServiceArgs = args;
      return { name: 'contactService' };
    }
  },
  AccountService: class {
    constructor() {
      return { name: 'accountService' };
    }
  },
  OpportunityService: class {
    constructor() {
      return { name: 'opportunityService' };
    }
  },
  TaskService: class {
    constructor() {
      return { name: 'taskService' };
    }
  },
  ChainVersionService: class {
    constructor() {
      return { name: 'chainVersionService' };
    }
  },
  ActivityFeedService: class {
    constructor() {
      return { name: 'activityFeedService' };
    }
  },
  QuotaService: class {
    constructor() {
      return { name: 'quotaService' };
    }
  },
  AnalyticsAggregationService: class {
    constructor() {
      return { name: 'analyticsService' };
    }
  },
  InternalSignatureProvider: class {
    constructor() {
      return { name: 'signatureProvider', computeSignatureHash: vi.fn() };
    }
  },
  IngestionOrchestrator: class {
    constructor() {
      return { name: 'ingestionOrchestrator', ingestFile: vi.fn() };
    }
  },
  AppointmentIcsEventHandler: class {
    constructor() {
      return {
        name: 'appointmentIcsHandler',
        handleAppointmentCreated: vi.fn(),
        handleAppointmentRescheduled: vi.fn(),
        handleAppointmentCancelled: vi.fn(),
      };
    }
  },
  ReminderSchedulerService: class {
    constructor() {
      return {
        name: 'reminderScheduler',
        handleAppointmentCreated: vi.fn(),
        handleAppointmentRescheduled: vi.fn(),
        handleAppointmentCancelled: vi.fn(),
      };
    }
  },
  FeedbackSurveyAnalyticsService: class {
    constructor() {
      return { name: 'feedbackSurveyService' };
    }
  },
  ConvertLeadToDealUseCase: class {
    constructor() {
      return { name: 'convertLeadToDealUseCase' };
    }
  },
  CloseDealWonUseCase: class {
    constructor() {
      return { name: 'closeDealWonUseCase' };
    }
  },
  CloseDealLostUseCase: class {
    constructor() {
      return { name: 'closeDealLostUseCase' };
    }
  },
  ExperimentService: class {
    constructor() {
      return { name: 'experimentService' };
    }
  },
  NotificationService: class {
    constructor() {
      return { name: 'notificationOrchestrator' };
    }
  },
  ConversationSearchService: class {
    constructor() {
      return { name: 'conversationSearchService' };
    }
  },
  ScheduleAppointmentUseCase: class {
    constructor() {
      return { name: 'scheduleAppointmentUseCase', execute: vi.fn() };
    }
  },
  RescheduleAppointmentUseCase: class {
    constructor() {
      return { name: 'rescheduleAppointmentUseCase', execute: vi.fn() };
    }
  },
  CancelAppointmentUseCase: class {
    constructor() {
      return { name: 'cancelAppointmentUseCase', execute: vi.fn() };
    }
  },
  CompleteAppointmentUseCase: class {
    constructor() {
      return { name: 'completeAppointmentUseCase', execute: vi.fn() };
    }
  },
  CheckConflictsUseCase: class {
    constructor() {
      return {
        name: 'checkConflictsUseCase',
        checkConflicts: vi.fn(),
        checkAvailability: vi.fn(),
        findNextSlot: vi.fn(),
      };
    }
  },
}));

vi.mock('../services/TicketService', () => ({
  TicketService: class {
    constructor() {
      return { name: 'ticketService' };
    }
  },
}));

vi.mock('../services/LeadRoutingService', () => ({
  LeadRoutingService: class {
    constructor() {
      return { name: 'leadRoutingService' };
    }
  },
}));

vi.mock('../services/TicketRoutingService', () => ({
  TicketRoutingService: class {
    constructor() {
      return { name: 'ticketRoutingService' };
    }
  },
}));

// AnalyticsService removed — now uses AnalyticsAggregationService from @intelliflow/application (IFC-200)

vi.mock('../config/feature-flags.config', () => ({
  loadFeatureFlagsConfig: vi.fn().mockReturnValue({
    version: 1,
    flags: [{ key: 'test_flag', enabled: true }],
  }),
}));

vi.mock('../security', () => ({
  getAuditLogger: vi.fn().mockReturnValue({ name: 'auditLogger' }),
  getRBACService: vi.fn().mockReturnValue({ name: 'rbacService' }),
  getEncryptionService: vi.fn().mockReturnValue({ name: 'encryptionService' }),
  getKeyRotationService: vi.fn().mockReturnValue({ name: 'keyRotationService' }),
  getAuditEventHandler: vi.fn().mockReturnValue({ name: 'auditEventHandler' }),
}));

describe('Container', () => {
  // The container is now async-initialized (createServices is async due to
  // dynamic AI provider imports). `containerReady` is the module-level promise
  // that resolves once _resolved is populated. All tests must await it before
  // accessing the Proxy (perf/container-lazy-wiring).
  let container: Container;
  let containerReady: Promise<void>;

  beforeAll(async () => {
    const mod = await import('../container.js');
    containerReady = mod.containerReady;
    container = mod.container;
    await containerReady;
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterAll(() => {
    for (const [name, value] of Object.entries(emailEnv.saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('gives the real email sender the name and address read from the sender setting', () => {
    expect(wiring.realNotificationArgs).not.toBeNull();
    expect(wiring.realNotificationArgs![1]).toEqual({
      fromAddress: 'bookings@example.invalid',
      fromName: 'Aurora Bookings',
    });
  });

  it('should export container with required services', () => {
    expect(container).toBeDefined();
    expect(container.leadService).toBeDefined();
    expect(container.contactService).toBeDefined();
    expect(container.accountService).toBeDefined();
    expect(container.opportunityService).toBeDefined();
    expect(container.taskService).toBeDefined();
    expect(container.ticketService).toBeDefined();
    expect(container.analyticsService).toBeDefined();
  });

  it('should export container with security services', () => {
    expect(container.security).toBeDefined();
    expect(container.security.auditLogger).toBeDefined();
    expect(container.security.rbacService).toBeDefined();
    expect(container.security.encryptionService).toBeDefined();
    expect(container.security.keyRotationService).toBeDefined();
    expect(container.security.auditEventHandler).toBeDefined();
  });

  it('should export container with adapters', () => {
    expect(container.adapters).toBeDefined();
    expect(container.adapters.leadRepository).toBeDefined();
    expect(container.adapters.contactRepository).toBeDefined();
    expect(container.adapters.accountRepository).toBeDefined();
    expect(container.adapters.opportunityRepository).toBeDefined();
    expect(container.adapters.taskRepository).toBeDefined();
    expect(container.adapters.eventBus).toBeDefined();
    expect(container.adapters.aiService).toBeDefined();
    expect(container.adapters.cache).toBeDefined();
    expect(container.adapters.featureFlagProvider).toBeDefined();
    expect(container.adapters.featureFlagAdapter).toBeDefined();
  });

  it('should export container with IFC-094 document services', () => {
    expect(container.signatureProvider).toBeDefined();
    expect(container.ingestionOrchestrator).toBeDefined();
  });

  it('should export container with IFC-158 appointment scheduling services', () => {
    expect(container.appointmentIcsHandler).toBeDefined();
    expect(container.reminderScheduler).toBeDefined();
    expect(container.adapters.notificationService).toBeDefined();
    expect(container.adapters.icsGenerationService).toBeDefined();
  });

  it('should expose caseDocumentRepository via adapters', () => {
    expect(container.adapters.caseDocumentRepository).toBeDefined();
    expect(container.adapters.storageService).toBeDefined();
    expect(container.adapters.avScanner).toBeDefined();
  });

  it('should wire the PG-207 mailbox transports (SMTP, IMAP, OAuth) into adapters', () => {
    const transports = container.adapters.mailboxTransports;
    expect(transports.smtp).toEqual({ name: 'smtpTransport' });
    expect(transports.imap).toEqual({ name: 'imapReader' });
    expect(typeof transports.oauth).toBe('function');
    expect(transports.oauthConfigured).toEqual({
      GMAIL: Boolean(
        process.env.EMAIL_OAUTH_GOOGLE_CLIENT_ID &&
        process.env.EMAIL_OAUTH_GOOGLE_CLIENT_SECRET &&
        process.env.EMAIL_OAUTH_REDIRECT_URI
      ),
      MICROSOFT: Boolean(
        process.env.EMAIL_OAUTH_MICROSOFT_CLIENT_ID &&
        process.env.EMAIL_OAUTH_MICROSOFT_CLIENT_SECRET &&
        process.env.EMAIL_OAUTH_REDIRECT_URI
      ),
      ZOHO: Boolean(
        process.env.EMAIL_OAUTH_ZOHO_CLIENT_ID &&
        process.env.EMAIL_OAUTH_ZOHO_CLIENT_SECRET &&
        process.env.EMAIL_OAUTH_REDIRECT_URI
      ),
    });
  });

  describe('container.get()', () => {
    it('should return a service by name', () => {
      const leadService = container.get('leadService');
      expect(leadService).toBeDefined();
      expect(leadService).toBe(container.leadService);
    });

    it('should return security services by name', () => {
      const security = container.get('security');
      expect(security).toBeDefined();
      expect(security).toBe(container.security);
    });

    it('should return adapters by name', () => {
      const adapters = container.get('adapters');
      expect(adapters).toBeDefined();
      expect(adapters).toBe(container.adapters);
    });

    it('should throw an error for non-existent service', () => {
      expect(() => container.get('nonExistentService')).toThrow(
        "Service 'nonExistentService' not found in container"
      );
    });

    it('should include available services in error message', () => {
      try {
        container.get('missing');
        expect.fail('Should have thrown');
      } catch (error: any) {
        expect(error.message).toContain('Available services:');
        expect(error.message).toContain('leadService');
        expect(error.message).toContain('security');
      }
    });

    it('should support generic type parameter', () => {
      const service = container.get<{ name: string }>('leadService');
      expect(service).toBeDefined();
    });

    // A router that asks for a service by a name the container does not have fails on every
    // request, and a unit test with a hand-made container mock never notices (document upload
    // asked for 'IngestionOrchestrator' and 'CaseDocumentRepository', neither of which exists).
    it('resolves every service name a router asks for by string', async () => {
      const { readdirSync, readFileSync, statSync } = await import('node:fs');
      const { join } = await import('node:path');
      const root = join(__dirname, '..');
      const names = new Map<string, string>();
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir)) {
          const path = join(dir, entry);
          if (entry === '__tests__' || entry === 'node_modules') continue;
          if (statSync(path).isDirectory()) walk(path);
          else if (/\.ts$/.test(entry) && !/\.test\.ts$/.test(entry)) {
            const source = readFileSync(path, 'utf8');
            for (const m of source.matchAll(/container!?\??\.get(?:<[^>]*>)?\(\s*'([A-Za-z]+)'/g)) {
              names.set(m[1]!, path);
            }
          }
        }
      };
      walk(root);
      expect(names.size).toBeGreaterThan(0);
      const missing = [...names].filter(([name]) => {
        try {
          container.get(name);
          return false;
        } catch {
          return true;
        }
      });
      expect(missing).toEqual([]);
    });
  });

  describe('getApiPrisma()', () => {
    it('should return a Prisma client instance', async () => {
      const { getApiPrisma } = await import('../container.js');

      const prisma = getApiPrisma();
      expect(prisma).toBeDefined();
    });

    it('should return the same instance on subsequent calls (singleton)', async () => {
      const { getApiPrisma } = await import('../container.js');

      const prisma1 = getApiPrisma();
      const prisma2 = getApiPrisma();
      expect(prisma1).toBe(prisma2);
    });
  });

  describe('apiPrisma export', () => {
    it('should be a Prisma client instance', async () => {
      const { apiPrisma } = await import('../container.js');

      expect(apiPrisma).toBeDefined();
    });
  });

  describe('containerReady export', () => {
    it('should export containerReady as a Promise', async () => {
      const { containerReady: ready } = await import('../container.js');
      expect(ready).toBeInstanceOf(Promise);
    });

    it('should resolve without error (container already initialized)', async () => {
      // By the time this runs, beforeAll has awaited containerReady, so this
      // is a no-op re-await of an already-resolved Promise — it must not throw.
      await expect(containerReady).resolves.toBeUndefined();
    });
  });

  describe('runtime wiring — every container key resolves to a defined value', () => {
    // This is the mandatory wiring check called out in apps/api/CLAUDE.md:
    // "a service not wired is silently dead". We enumerate every key on the
    // resolved container and assert it is neither null nor undefined.
    // Catches the class of bug found in IFC-086 (4 services never instantiated).
    const EXPECTED_TOP_LEVEL_KEYS = [
      'leadService',
      'dataSubjectRequestService',
      'contactService',
      'accountService',
      'opportunityService',
      'taskService',
      'ticketService',
      'ticketRoutingService',
      'leadRoutingService',
      'analyticsService',
      'feedbackSurveyService',
      'publicFeedbackService',
      'chainVersionService',
      'activityFeedService',
      'appointmentIcsHandler',
      'reminderScheduler',
      'scheduleAppointmentUseCase',
      'rescheduleAppointmentUseCase',
      'cancelAppointmentUseCase',
      'completeAppointmentUseCase',
      'checkConflictsUseCase',
      'convertLeadToDealUseCase',
      'closeDealWonUseCase',
      'closeDealLostUseCase',
      'calendarSyncService',
      'calendarWebhookService',
      'signatureProvider',
      'ingestionOrchestrator',
      'experimentService',
      'notificationOrchestrator',
      'moduleAccess',
      'tenantUsage',
      'quotaService',
      'security',
      'adapters',
      'aiMonitoringService',
      'aiMonitoringStore',
      'conversationSearchService',
      'homeCacheService',
      'contactDuplicateDetectionService',
      'accountDuplicateDetectionService',
    ] as const;

    it('should have every expected top-level key defined (not null/undefined)', () => {
      for (const key of EXPECTED_TOP_LEVEL_KEYS) {
        expect(
          container[key as keyof typeof container],
          `container.${key} must be defined — service not wired`
        ).toBeDefined();
      }
    });

    it('should have all core adapter repositories defined', () => {
      const { adapters } = container;
      const expectedAdapters = [
        'leadRepository',
        'contactRepository',
        'accountRepository',
        'opportunityRepository',
        'taskRepository',
        'chainVersionRepository',
        'activityFeedRepository',
        'analyticsRepository',
        'feedbackSurveyRepository',
        'caseDocumentRepository',
        'notificationRepository',
        'notificationPreferenceRepository',
        'experimentRepository',
        'appointmentRepository',
        'dsarRepository',
        'dsarTransferRepository',
        'processingRestrictionRepository',
        'subjectDataRepository',
        'quotaRepository',
        'eventBus',
        'aiService',
        'cache',
        'featureFlagProvider',
        'featureFlagAdapter',
        'storageService',
        'avScanner',
        'notificationService',
        'icsGenerationService',
      ] as const;
      for (const key of expectedAdapters) {
        expect(
          adapters[key as keyof typeof adapters],
          `container.adapters.${key} must be defined`
        ).toBeDefined();
      }
    });

    it('injects the real processing-restriction adapter into LeadService (PG-203)', () => {
      // A LeadService built without it would never refuse to score a restricted person.
      expect(wiring.leadServiceArgs[6]).toEqual({ name: 'processingRestrictionRepo' });
      // ...and into ContactService, so a restriction follows an email change.
      expect(wiring.contactServiceArgs[4]).toEqual({ name: 'processingRestrictionRepo' });
    });

    it('gives the AI audit adapter the base client, like the other audit writers', () => {
      // Its entries name their own workspace, and it looks the actor up by id alone.
      expect(wiring.scopedClient).not.toBeNull();
      expect(wiring.auditAdapterClient).toBe(mockPrismaInstance);
      expect(wiring.auditAdapterClient).not.toBe(wiring.scopedClient);
    });

    it('wires the DSAR service to its adapters, token port and email notifier (PG-203)', () => {
      const deps = wiring.dsarServiceDeps!;
      expect(deps.repo).toEqual(expect.objectContaining({ name: 'dsarRepo' }));
      expect(deps.subjectData).toEqual({ name: 'subjectDataRepo' });
      expect(deps.restrictions).toEqual({ name: 'processingRestrictionRepo' });
      expect(typeof (deps.notifications as { send: unknown }).send).toBe('function');
      expect(typeof (deps.tokens as { issue: unknown }).issue).toBe('function');
      expect((deps.appUrl as () => string)()).toMatch(/^https?:\/\//);
    });

    it('wires the Art 20(2) transfer service to the same notifier, tokens and app URL (IFC-317)', () => {
      const deps = wiring.dsarTransferDeps!;
      const dsar = wiring.dsarServiceDeps!;
      expect(deps.requests).toEqual(expect.objectContaining({ name: 'dsarRepo' }));
      expect(deps.transfers).toEqual({ name: 'dsarTransferRepo' });
      // The same notifier and token port as the request service: one email path, one key.
      expect(deps.notifications).toBe(dsar.notifications);
      expect(deps.tokens).toBe(dsar.tokens);
      expect(deps.appUrl).toBe(dsar.appUrl);
      // Exports come from the request service, so a transfer sends exactly the person's file.
      expect(deps.exports).toEqual({ name: 'dataSubjectRequestService' });
    });

    it('wires the stored-file cleanup to its queue and to storage (IFC-316)', () => {
      const cleanup = wiring.dsarServiceDeps!.erasedFiles as { outbox: unknown; storage: unknown };
      expect(cleanup.outbox).toEqual({ name: 'storedObjectRepo' });
      expect(cleanup.storage).toBeDefined();
    });

    it('should have all security services defined', () => {
      const { security } = container;
      expect(security.auditLogger).toBeDefined();
      expect(security.rbacService).toBeDefined();
      expect(security.encryptionService).toBeDefined();
      expect(security.keyRotationService).toBeDefined();
      expect(security.auditEventHandler).toBeDefined();
    });
  });
});
