// IntelliFlow CRM - Database Package
// Re-exports Prisma client and types with pgvector support

export * from './client';

// Hosted-database boot guard: shared by every DB client creation site (ENG-OPS-002 row 65).
export * from './hosted-db-guard';

// ADR-071: inherited-membership predicates shared by the API and the quota adapter.
export * from './membership';

// PG-074: archived deals stay out of every list, count and AI input unless asked for.
export * from './opportunity-visibility';

// Register #64: THE visibility policy for email_records (personal mail is private).
export * from './email-visibility';
export * from './tenant-models.generated';

// ADR-053: request-scoped N+1 query-budget detector (infrastructure layer).
// Seeded by the API tRPC tracing middleware and ai-worker job entry; a no-op
// elsewhere. Domain/application layers MUST NOT import this.
export * from './query-budget';

// Egress audit 1126: rows and bytes returned per job, behind EGRESS_LOG=1.
export * from './egress-meter';

// Prisma 7 generated client splits exports across files.
// client.ts uses .js extensions in imports that webpack can't resolve,
// so we import enums from the self-contained enums.ts instead.
export * from '../generated/prisma/enums';

// Decimal export for currency/numeric precision
export { Decimal } from '@prisma/client/runtime/client';

// Type helpers for domain layer
export type {
  User,
  Lead,
  Contact,
  Account,
  Opportunity,
  Task,
  Ticket,
  AIScore,
  AIOutputReview,
  AuditLogEntry,
  AutoResponseDraft,
  ChainVersion,
  ChainVersionAudit,
  DomainEvent,
  Appointment,
  AppointmentAttendee,
  AppointmentCase,
  Calendar,
  SecurityEvent,
  Experiment,
  ExperimentAssignment,
  ExperimentResult,
  HelpArticle,
  ArticleSection,
  ArticleFeedback,
  ContactDuplicateRule,
  ContactRequiredField,
  ContactTag,
  ContactAutomationSetting,
  ContactType,
  ContactTypeDefaultTag,
  EmailMailbox,
  EmailOAuthState,
  TenantEmailSettings,
  EmailSignature,
  EmailSuppression,
  EmailBounceReceipt,
  ContactReplyDraft,
  AccountAIInsight,
  AccountHierarchyConfig,
  AccountIndustryOption,
  AccountCustomField,
  AccountDuplicateRule,
  AccountRequiredField,
  AccountTag,
  AccountAutomationSetting,
  AccountTierDefinition,
  AccountTierConfig,
  AccountTerritory, // PG-197
  AccountTerritoryRule,
  AccountTerritoryMember,
  ApprovalPolicy, // PG-198
  ApprovalPolicyAssignment,
  DealWinLossReason,
  DealScoringRule,
  DealDuplicateRule,
  DealRequiredField,
  DealTag,
  DealAutomationSetting,
  TicketDuplicateRule,
  TicketRequiredField,
  TicketTag,
  TicketAutomationSetting,
  DocumentGeneralConfig,
  DocumentDuplicateRule,
  DocumentRequiredField,
  DocumentTag,
  DocumentAutomationSetting,
  DocumentRetentionPolicy,
  ReportSettings,
  ReportTemplate,
  ReportSchedule, // PG-201
  ReportScheduleTag,
  TaskSettings,
  TaskAutomationSetting, // PG-208
  TaskAutomationRule,
  TaskAutomationRun,
  TaskAutomationTag,
  Case,
  CaseTask,
  CaseSettings,
  CaseDuplicateRule,
  CaseRequiredField,
  CaseTag,
  CaseAutomationSetting,
  CaseType,
  CaseTypeChecklistItem,
  AppointmentSettings,
  AvailabilityHour, // PG-202
  AvailabilityClosure,
  EventType, // PG-203
  BookingAttempt, // PG-203
  PublicFeedback,
  LeadCustomField,
} from '../generated/prisma/client';

// PG-208: field-encryption primitives (webhook signing secrets; tests round-trip them).
export { encryptField, decryptField, isEncrypted, deriveKey } from './field-encryption';

// Re-export performance tracking utilities
export {
  QueryPerformanceTracker,
  queryPerformanceTracker,
  executeRawWithTiming,
  checkDatabaseHealth,
  withTransaction,
  withTransactionOptions,
  disconnectPrisma,
  validateEmbedding,
  formatEmbeddingForPgVector,
  VECTOR_COLUMN_DIMENSIONS,
} from './client';

// Re-export types for pgvector operations
export type {
  QueryMetrics,
  VectorSearchResult,
  VectorEmbedding,
  TransactionClient,
} from './client';

// pgvector utilities for AI embeddings
export {
  EMBEDDING_DIMENSIONS,
  validateEmbedding as validatePgVectorEmbedding,
  formatEmbedding,
  parseEmbedding,
  cosineSimilarity,
  l2Distance,
  findSimilarLeads,
  findSimilarContacts,
  updateLeadEmbedding,
  updateContactEmbedding,
  checkPgVectorInstalled,
  getEmbeddingIndexStatus,
} from './pgvector';

export type { EmbeddingModel, DistanceMetric, SimilaritySearchOptions } from './pgvector';
