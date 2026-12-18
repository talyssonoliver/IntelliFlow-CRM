// IntelliFlow CRM - Validation Schemas
// Centralized Zod schemas for type-safe validation

// Common schemas (includes Value Object transformers)
export * from './common';

// Environment validation (2025 best practice: validate at startup)
export * from './config';

// Base composable schemas (DRY principle)
export * from './base-schemas';

// Activity text without machine ids (register row 42)
export * from './activity-text';

// Entity Schemas
export * from './lead';

// Auth Schemas
export * from './auth';
export * from './contact';
export * from './account';
export * from './opportunity';
export * from './forecast-adjustment';
export * from './task';
export * from './task-settings';
export * from './ticket';
export * from './case';
export * from './appointment';

// Public Forms
export * from './contact-form';

// AI Output Schemas (agent outputs with confidence scores)
export * from './ai';

// Feedback Schemas (IFC-024: Human-in-the-Loop)
export * from './feedback';

// Experiment Schemas (IFC-025: A/B Testing Framework)
export * from './experiment';

// Chain Version Schemas (IFC-086: Model Versioning with Zep)
export * from './chain-version';

// Timeline Schemas
export * from './timeline';

// Bulk Operation Schemas
export * from './bulk-operations';

// Billing Schemas (PG-025: Billing Portal)
export * from './billing';

// Platform Metrics Schemas (IFC-078: Platform Engineering Foundation)
export * from './platform-metrics';

// Auto-Response Schemas (IFC-029: Auto-Response with Approval Gate)
export * from './auto-response';

// Event Schemas (IFC-150: Domain Events Infrastructure)
export * from './events';

// Home Page Schemas (IFC-182: Home Page Router)
export * from './home';

// Notifications Schemas (IFC-183: Notifications Router)
export * from './notifications';

// AI Output Review Schemas (IFC-176)
export * from './ai-review';

// Activity Feed Schemas (IFC-069)
export * from './activity-feed';

// Module & Plan Tier Schemas (IFC-208)
export * from './module';

// Routing Schemas (PG-132)
export * from './routing';

// Email Schemas (read state, unread counts)
export * from './email';

// SLA Policy Schemas (PG-173)
export * from './sla-policy';

// Ticket Category Schemas (PG-173)
export * from './ticket-category';

// Feedback Survey Schemas (IFC-068: Feedback Analytics Dashboard)
export * from './feedback-survey';

// Ticket Routing Schemas (IFC-067: Automatic Ticket Routing Engine)
export * from './ticket-routing';
export * from './ticket-automation-rule';

// User Schemas (IFC-191: User Timezone Support)
export * from './user';

// Calendar Schemas (custom calendar management)
export * from './calendar';

// Lead Settings Schemas (PG-178)
export * from './lead-settings';

// Contact Settings Schemas (PG-182)
export * from './contact-settings';
export * from './contact-types';

// Account Settings Schemas (PG-183)
export * from './account-settings';
export * from './account-tiers';
export * from './account-territories';
export * from './approval-policies';
export * from './model-config'; // PG-199
export * from './ai-provider-key'; // PG-199 BYOK

// Deal Settings Schemas (PG-184)
export * from './deal-settings';

// Ticket Settings Schemas (PG-185)
export * from './ticket-settings';

// Document Settings Schemas (PG-186)
export * from './document-settings';

// Report Settings Schemas (PG-187)
export * from './report-settings';

// Case Settings Schemas (PG-190)
export * from './case-settings';
export * from './case-types';

// Appointment Settings Schemas (PG-189 — wired alongside PG-190 to unblock typecheck)
export * from './appointment-settings';
export * from './availability'; // PG-202
export * from './event-types'; // PG-203
export * from './dsar'; // PG-203 DSAR

// Help Article Schemas (IFC-299)
export * from './help-article';

// Public Onboarding / Tour / Feedback Schemas (PG-126)
export * from './public-onboarding';

// Production-safe URL/host resolution — fail-fast instead of localhost (#228)
export * from './required-url';

// Report Template Schemas (PG-200)
export * from './report-templates';
// Scheduled Report Schemas (PG-201)
export * from './scheduled-reports';
// Terms Acceptance Schemas (IFC-309)
export * from './terms-acceptance';
// Task Automation Schemas (PG-208)
export * from './task-automation';

// PG-207 (ADR-085): user mailboxes, email settings, suppression, signatures
export * from './email-mailbox';
export * from './calendar-connection';
export * from './smtp-endpoint'; // #1103: the SMTP endpoint and account halves
export * from './smtp-account';
export * from './email-settings';
export * from './email-signatures';
export * from './deal-release';
