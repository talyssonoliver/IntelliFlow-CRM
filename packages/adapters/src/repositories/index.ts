/**
 * Repository Implementations
 * Concrete implementations of repository ports
 */

// Prisma implementations (production)
export * from './PrismaLeadRepository';
export * from './PrismaContactRepository';
export * from './PrismaAccountRepository';
export * from './PrismaOpportunityRepository';
export * from './PrismaTaskRepository';
export * from './PrismaAppointmentRepository';
export * from './PrismaCaseRepository';
export * from './PrismaCaseDocumentRepository';
export * from './PrismaNotificationRepository';
export * from './PrismaNotificationPreferenceRepository';
export * from './PrismaAutoResponseDraftRepository';

// AI Output Review Repository (IFC-179)
export { PrismaAIOutputReviewRepository } from './PrismaAIOutputReviewRepository';
// Note: OptimisticLockError is exported from PrismaAutoResponseDraftRepository

// Chain Version Repositories (IFC-086)
export * from './PrismaChainVersionRepository';
export * from './PrismaChainVersionAuditRepository';

// Help Article Analytics (IFC-304)
export * from './PrismaHelpArticleAnalyticsRepository';
export * from './InMemoryHelpArticleAnalyticsRepository';

// Activity Feed Repository (IFC-069)
export * from './PrismaActivityFeedRepository';

// Tenant Module Repository (IFC-209)
export * from './PrismaTenantModuleRepository';
export * from './PrismaTenantUsageAdapter';
export * from './PrismaQuotaRepository';
export * from './PrismaPurposeSpendRepository'; // PG-199

// Outbox pattern (domain events)
export * from './PrismaOutboxRepository';

// Analytics Repository (IFC-200)
export * from './PrismaAnalyticsRepository';

// Feedback Survey Repository (IFC-068)
export * from './PrismaFeedbackSurveyRepository';

// Experiment Repository (IFC-025)
export * from './PrismaExperimentRepository';

// Notification Audit Logger (IFC-157)
export * from './PrismaNotificationAuditLogger';

// Lead Conversion Repository (IFC-*)
export * from './PrismaLeadConversionRepository';
export * from './PrismaConversionUndoAdapter'; // MVP-003

// Ticket Repositories
export * from './PrismaTicketRepository';

// Conversation Search Repository (IFC-148)
export * from './PrismaConversationSearchRepository';

// Setup Instalment Repository (IFC-314)
export * from './PrismaSetupInstalmentRepository';

// Stripe Subscription Repository (IFC-314)
export * from './PrismaStripeSubscriptionRepository';

// Data subject requests and processing restrictions (PG-203)
export * from './PrismaDsarRepository';
export * from './PrismaDsarTransferRepository'; // IFC-317 Art 20(2)
export * from './PrismaProcessingRestrictionRepository';
export * from './PrismaSubjectDataRepository';
export * from './PrismaStoredObjectRepository'; // IFC-316

// In-memory implementations (testing)
export * from './InMemorySetupInstalmentRepository';
export * from './InMemoryStripeSubscriptionRepository';
export * from './InMemoryLeadRepository';
export * from './InMemoryContactRepository';
export * from './InMemoryAccountRepository';
export * from './InMemoryOpportunityRepository';
export * from './InMemoryTaskRepository';
export * from './InMemoryAppointmentRepository';
export * from './InMemoryCaseDocumentRepository';
export * from './InMemoryNotificationRepository';
export * from './InMemoryNotificationPreferenceRepository';
export * from './InMemoryAnalyticsRepository';
export * from './InMemoryTicketRepository';
