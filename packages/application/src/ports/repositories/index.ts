/**
 * Repository Ports
 * These interfaces define contracts that adapters must implement
 */

export * from './LeadRepositoryPort';
export * from './ContactRepositoryPort';
export * from './AccountRepositoryPort';
export * from './OpportunityRepositoryPort';
export * from './TaskRepositoryPort';
export * from './CaseDocumentRepositoryPort';
export * from './AnalyticsRepositoryPort';
export * from './TicketRepositoryPort';
export * from './LeadConversionAuditRepositoryPort';
export * from './ConversionUndoPort'; // MVP-003
export * from './AIOutputReviewRepositoryPort';

// Help Article Analytics Repository Port (IFC-304 PR A)
export * from './HelpArticleAnalyticsRepositoryPort';
export * from './ActivityFeedRepositoryPort';
export * from './BillingRepositoryPort';
export * from './ModuleAccessPort';
export * from './QuotaRepositoryPort';
export * from './PurposeSpendPort'; // PG-199
export * from './DsarRepositoryPort'; // PG-203 DSAR
export * from './DsarTransferRepositoryPort'; // IFC-317 Art 20(2)
export * from './SubjectDataPort'; // PG-203 DSAR
export * from './StoredObjectOutboxPort'; // IFC-316
export * from './ProcessingRestrictionPort'; // PG-203 DSAR

// Feedback Survey Repository Port (IFC-068)
export * from './FeedbackSurveyRepositoryPort';

// Public Feedback Repository Port (PG-126)
export * from './PublicFeedbackRepositoryPort';

// Setup Instalment Repository Port (IFC-314)
export * from './SetupInstalmentRepositoryPort';

// Stripe Subscription Repository Port (IFC-314)
export * from './StripeSubscriptionRepositoryPort';
