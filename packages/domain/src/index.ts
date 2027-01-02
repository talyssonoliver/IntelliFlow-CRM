// IntelliFlow CRM - Domain Layer
// Pure business logic - NO infrastructure dependencies

// Shared building blocks
export * from './shared/Entity';
export * from './shared/ValueObject';
export * from './shared/AggregateRoot';
export * from './shared/DomainEvent';
export * from './shared/Result';

// Common Value Objects
export * from './shared/Money';
export * from './shared/PhoneNumber';
export * from './shared/uk-phone';
export * from './shared/WebsiteUrl';
export * from './shared/DateRange';
export * from './shared/Percentage';
export * from './shared/RepositoryTransaction';

// CRM Domain - Leads
export * from './crm/lead/Lead';
export * from './crm/lead/LeadId';
export * from './crm/lead/LeadScore';
export * from './crm/lead/Email';
export * from './crm/lead/LeadEvents';
export * from './crm/lead/LeadRepository';
export * from './crm/lead/LeadConversionAudit';
export * from './crm/lead/LeadActivityConstants';
export * from './crm/lead/LeadContactName';
export * from './crm/lead/attribution';

// CRM Domain - Contacts
export * from './crm/contact/Contact';
export * from './crm/contact/ContactId';
export * from './crm/contact/ContactEvents';
export * from './crm/contact/ContactRepository';
export * from './crm/contact/CrossTenantOrNotFoundError';
export * from './crm/contact/contact-type-defaults';
export * from './crm/contact/reply-drafting';
export * from './email/unfilled-placeholders';

// CRM Domain - Inbound email triage (IFC-333)
export * from './crm/email/enquiry-triage';

// CRM Domain - Accounts
export * from './crm/account/Account';
export * from './crm/account/AccountTierConfig';
export * from './crm/account/AccountId';
export * from './crm/account/AccountEvents';
export * from './crm/account/AccountRepository';
export * from './crm/account/territory/territory-constants';
export * from './crm/account/territory/territory-matching';

// CRM Domain - Opportunities
export * from './crm/opportunity/Opportunity';
export * from './crm/opportunity/OpportunityId';
export * from './crm/opportunity/OpportunityEvents';
export * from './crm/opportunity/OpportunityRepository';
export * from './crm/opportunity/ForecastAccuracy';

// CRM Domain - Tasks
export * from './crm/task/Task';
export * from './crm/task/TaskId';
export * from './crm/task/TaskEvents';
export * from './crm/task/TaskRepository';
export * from './crm/task/TaskReminder';
export * from './crm/task/automation';

// Legal Domain - Cases/Matters
export * from './legal/cases/Case';
export * from './legal/cases/case-document';
export * from './legal/cases/DocumentIngestionEvents';
export * from './legal/cases/CaseId';
export * from './legal/cases/CaseTaskId';
export * from './legal/cases/CaseTask';
export * from './legal/cases/CaseEvents';
export * from './legal/cases/CaseRepository';
export * from './legal/cases/case-type-defaults';

// Workflow Events (extends CaseEvents with workflow-specific events)
export * from './events/case-events';

// Legal Domain - Appointments
export * from './legal/appointments/Appointment';
export * from './legal/appointments/AppointmentId';
export * from './legal/appointments/AppointmentEvents';
export * from './legal/appointments/AppointmentRepository';
export * from './legal/appointments/TimeSlot';
export * from './legal/appointments/Recurrence';
export * from './legal/appointments/Buffer';
export * from './legal/appointments/ConflictDetector';
export * from './legal/appointments/AvailabilityPolicy'; // PG-202
export * from './legal/appointments/availability-roles'; // PG-202
export * from './legal/appointments/event-types'; // PG-203
export * from './legal/appointments/listOpenSlots'; // PG-203
export * from './legal/privacy/dsar'; // PG-203 DSAR
export * from './legal/privacy/dsar-transfer'; // IFC-317 Art 20(2) direct transfer
export * from './legal/privacy/stored-object'; // IFC-316 erased person's stored files
export * from './legal/privacy/errors'; // PG-203 DSAR

// Legal Domain - Terms Acceptance (IFC-309)
export * from './legal/TermsAcceptance';

// Legal Domain - Deadlines
export * from './legal/deadlines/DeadlineId';
export * from './legal/deadlines/DeadlineRule';
export * from './legal/deadlines/Deadline';
export * from './legal/deadlines/DeadlineEvents';
export * from './legal/deadlines/HolidayCalendar';
export * from './legal/deadlines/deadline-engine';

// Support Domain - Tickets
export * from './support/TicketConstants';
// Support Domain - Help Article analytics (IFC-304)
export * from './support/help-article-analytics';

// Notifications Domain
export * from './notifications';

// AI Domain - Constants
export * from './ai/AIConstants';
export * from './ai/next-step';

// AI Domain - Feedback Events
export * from './ai/FeedbackEvents';

// AI Domain - Chain Version Events (IFC-086)
export * from './ai/ChainVersionEvents';

// AI Domain - Output Review (IFC-128)
export * from './ai/review';

// AI Domain - Conversation Records (IFC-148)
export * from './ai/conversation-record';

// AI Domain - Approval Policies (PG-198)
export * from './ai/approval-policy';

// AI Domain - Model Config (PG-199)
export * from './ai/model-config';

// Auth Domain - Constants
export * from './auth/AuthConstants';

// Config Domain - Constants
export * from './config/ConfigConstants';

// Timeline Domain - Constants
export * from './timeline/TimelineConstants';

// Platform Domain - IDP Constants (IFC-078)
export * from './platform';

// Auto-Response Domain (IFC-029)
export * from './autoresponse';

// Intelligence Domain (IFC-095)
export * from './intelligence';

// Security Domain - AI Security Event Types (IFC-125)
export * from './security/AISecurityEventTypes';

// Security Domain - Prompt/PII Sanitizer (IFC-125, consolidated QUAL-015)
export * from './security/prompt-sanitizer';

// Activity Feed Domain (IFC-069)
export * from './activity-feed';

// CRM Domain - Feedback Surveys (IFC-068)
// Not to be confused with AI FeedbackType in ai/AIConstants.ts
export * from './crm/feedback';

// CRM Domain - Activity Type Registry (IFC-193)
export * from './crm/activity';

// CRM Domain - Billing (IFC-198)
export * from './crm/billing';

// CRM Domain - Tickets
export * from './crm/ticket';

// Automation Domain - Routing (PG-132)
export * from './automation/RoutingConstants';

// Automation Domain - Workflow Node Catalog (IFC-031)
// Single source of truth for workflow node types, per-variant zod schemas,
// and display metadata. Consumed by both the tRPC workflow router (for
// server-side steps[].config validation) and the React workflow builder
// (for palette entries + per-type config forms).
export * from './workflow/node-catalog';

// PG-207 (ADR-085): user mailbox sending, bounce rules and signature defaults.
export * from './email';

// IFC-320: WhatsApp channel vocabulary, E.164 normalisation, status rules.
export * from './communication/whatsapp';
