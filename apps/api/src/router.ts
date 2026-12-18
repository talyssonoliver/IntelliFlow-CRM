/**
 * App Router
 *
 * This is the main tRPC router that combines all module routers.
 * It provides the complete API surface for IntelliFlow CRM.
 */

import { createTRPCRouter } from './trpc';
import { leadRouter } from './modules/lead/lead.router';
import { conversionUndoRouter } from './modules/lead/conversion-undo.router';
import { replyDraftRouter } from './modules/contact/reply-draft.router';
import { leadSettingsRouter } from './modules/lead/lead-settings.router';
import { contactRouter } from './modules/contact/contact.router';
import { contactSettingsRouter } from './modules/contact/contact-settings.router';
import { contactTypesRouter } from './modules/contact/contact-types.router';
import { accountRouter } from './modules/account/account.router';
import { accountSettingsRouter } from './modules/account/account-settings.router';
import { accountTiersRouter } from './modules/account/account-tiers.router';
import { accountTerritoriesRouter } from './modules/account/account-territories.router';
import { opportunityRouter } from './modules/opportunity/opportunity.router';
import { dealReleaseRouter } from './modules/deal-release/deal-release.router';
import { pipelineConfigRouter } from './modules/opportunity/pipeline-config.router';
import { dealSettingsRouter } from './modules/opportunity/deal-settings.router';
import { taskRouter } from './modules/task/task.router';
import { taskSettingsRouter } from './modules/task/task-settings.router';
import { taskAutomationRouter } from './modules/task/task-automation.router';
import { ticketRouter } from './modules/ticket/ticket.router';
import { ticketRoutingRouter } from './modules/ticket/ticket-routing.router';
import { ticketConfigRouter } from './modules/ticket/ticket-config.router';
import { ticketSettingsRouter } from './modules/ticket/ticket-settings.router';
import { analyticsRouter } from './modules/analytics/analytics.router';
import { healthRouter } from './modules/misc/health.router';
import { systemRouter } from './modules/misc/system.router';
import { timelineRouter } from './modules/misc/timeline.router';
import subscriptionRouter from './shared/subscription-demo';
import { appointmentsRouter } from './modules/legal/appointments.router';
import { casesRouter } from './modules/legal/cases.router';
import { documentsRouter } from './modules/legal/documents.router';
import { documentSettingsRouter } from './modules/legal/document-settings.router';
import { caseSettingsRouter } from './modules/legal/case-settings.router';
import { caseTypesRouter } from './modules/legal/case-types.router';
import { appointmentSettingsRouter } from './modules/legal/appointment-settings.router';
import { reportSettingsRouter } from './modules/analytics/report-settings.router';
import { uploadRouter } from './modules/documents/upload.router';
import { agentRouter } from './modules/agent/agent.router';
import { approvalPoliciesRouter } from './modules/agent/approval-policies.router'; // PG-198
import { modelConfigRouter } from './modules/agent/model-config.router'; // PG-199
import { aiProviderKeyRouter } from './modules/agent/ai-provider-key.router'; // PG-199 BYOK
import { conversationRouter } from './modules/agent/conversation.router';
import { auditRouter } from './modules/security/audit.router';
import { authRouter } from './modules/auth/auth.router';
import { billingRouter } from './modules/billing/billing.router';
import { integrationsRouter } from './modules/integrations/integrations.router';
import { chainVersionRouter } from './modules/chain-version';
import { zepBudgetRouter } from './modules/zep/zep-budget.router';
import { intelligenceRouter } from './modules/intelligence/intelligence.router';
import { inboundEmailRouter } from './modules/email/inbound.router';
import { emailMailboxRouter } from './modules/email/email-mailbox.router';
import { calendarConnectionRouter } from './modules/calendar/calendar-connection.router';
import { emailProviderHintRouter } from './modules/email/email-provider-hint.router';
import { emailSettingsRouter } from './modules/email/email-settings.router';
import { emailSignaturesRouter } from './modules/email/email-signatures.router';
import { emailAttachmentsRouter } from './modules/email/email-attachments.router';
import { emailLogRouter } from './modules/email/email-log.router';
import { emailTriageRouter } from './modules/email/email-triage.router';
import { autoResponseRouter } from './modules/autoresponse';
import { aiMonitoringRouter } from './modules/ai-monitoring/ai-monitoring.router';
import { aiReviewRouter } from './modules/ai-review/ai-review.router';
import { homeRouter } from './modules/home/home.router';
import { notificationsRouter } from './modules/notifications/notifications.router';
import { workflowRouter } from './modules/workflow/workflow.router';
import { webhooksRouter } from './modules/webhooks/webhooks.router';
import { queuesAdminRouter } from './modules/admin/queues.router';
import { activityFeedRouter } from './modules/misc/activity-feed.router';
import { globalSearchRouter } from './modules/misc/global-search.router';
import { waitingRouter } from './modules/waiting/waiting.router';
import { moduleAccessRouter } from './modules/subscription/subscription.router';
import { experimentRouter } from './modules/experiment';
import { routingRouter } from './modules/routing';
import { feedbackSurveyRouter } from './modules/feedback/feedbackSurvey.router';
import { publicSurveyRouter } from './modules/feedback/publicSurvey.router';
import { publicFeedbackRouter } from './modules/public-feedback/public-feedback.router';
import { publicBookingRouter } from './modules/calendar/public-booking.router';
import { userRouter } from './modules/user/user.router';
import { teamRouter } from './modules/team/team.router';
import { calendarRouter } from './modules/calendar/calendar.router';
import { calendarWebhooksRouter } from './modules/calendar/calendar-webhook.router';
import { privacyRouter } from './modules/privacy/privacy.router';
import { workspaceExportRouter } from './modules/workspace-export/workspace-export.router';
import { complianceRouter } from './modules/compliance/compliance.router';
import { helpArticleRouter } from './modules/help-article/help-article.router';
import { customNodeTypeRouter } from './modules/custom-node-type/custom-node-type.router';
import { customActionHandlerRouter } from './modules/custom-action-handler/custom-action-handler.router';
import { inboundRouter } from './modules/inbound/inbound.router';
import { partnerRouter } from './modules/partner/partner.router';
import { onboardingRouter } from './modules/onboarding/onboarding.router';
import { termsAcceptanceRouter } from './modules/legal/terms-acceptance.router';

/**
 * Main application router
 *
 * All module routers are namespaced under their respective keys:
 *
 * Core CRM Modules:
 * - lead.*         - Lead management endpoints
 * - contact.*      - Contact management endpoints
 * - account.*      - Account management endpoints
 * - opportunity.*  - Opportunity/deal management endpoints
 * - task.*         - Task management endpoints
 *
 * System & Monitoring:
 * - health.*       - Health check and diagnostics endpoints
 * - system.*       - System information and configuration
 *
 * Real-Time Features:
 * - subscriptions.* - WebSocket subscriptions for real-time updates
 *
 * AI & Automation:
 * - agent.*        - AI agent tools and approval workflow (IFC-139)
 * - conversation.* - Conversation records, messages, tool call tracking (IFC-148)
 *
 * Security & Compliance:
 * - audit.*        - Audit logs and security events (IFC-098)
 *
 * Analytics & Reporting:
 * - analytics.*    - Dashboard analytics and metrics
 * - ticket.*       - Support ticket management
 *
 * External Integrations:
 * - integrations.* - ERP, Payment, Email, Messaging connectors (IFC-099)
 *
 * Email Infrastructure (IFC-144):
 * - email.*        - Inbound email webhooks and processing
 *
 * Webhook Infrastructure:
 * - webhooks.*     - Webhook management and processing (IFC-144)
 *
 * Home & Notifications:
 * - home.*          - Authenticated home page data (IFC-182)
 * - notifications.* - Notification inbox and preferences (IFC-183)
 *
 * Workflow Automation (IFC-028):
 * - workflow.*     - Workflow engine management
 */
export const appRouter = createTRPCRouter({
  // Authentication & Authorization
  auth: authRouter,

  // Onboarding (incident 2026-06-16 onboarding redesign)
  onboarding: onboardingRouter,

  // Billing & Subscriptions
  billing: billingRouter,

  // Core CRM entities
  lead: leadRouter,
  // MVP-003: undo a lead-to-deal conversion while nothing has happened since
  leadConversion: conversionUndoRouter,
  contact: contactRouter,
  // MVP-012: send, edit in Compose or dismiss an AI-drafted reply (never sent without a click)
  replyDraft: replyDraftRouter,
  account: accountRouter,
  opportunity: opportunityRouter,
  dealRelease: dealReleaseRouter,
  pipelineConfig: pipelineConfigRouter,
  task: taskRouter,
  ticket: ticketRouter,
  ticketRouting: ticketRoutingRouter, // IFC-067: Automatic Ticket Routing
  ticketConfig: ticketConfigRouter, // PG-173: Ticket Configuration Pages
  leadSettings: leadSettingsRouter, // PG-178: Lead Settings Configuration
  contactSettings: contactSettingsRouter, // PG-182: Contact Settings Configuration
  contactTypes: contactTypesRouter, // PG-205: Contact Types (applied at contact creation, ADR-080)
  accountSettings: accountSettingsRouter, // PG-183: Account Settings Configuration
  accountTiers: accountTiersRouter, // PG-196: tenant-configurable account revenue tiers
  accountTerritories: accountTerritoriesRouter, // PG-197: Territory Mapping
  dealSettings: dealSettingsRouter, // PG-184: Deal Settings Configuration
  ticketSettings: ticketSettingsRouter, // PG-185: Ticket Settings Configuration
  caseSettings: caseSettingsRouter, // PG-190: Case Settings Configuration
  caseTypes: caseTypesRouter, // PG-204: Case Types (applied at case creation, ADR-076)
  appointmentSettings: appointmentSettingsRouter, // PG-189: Appointment/Calendar Settings (wired alongside PG-190)
  reportSettings: reportSettingsRouter, // PG-187: Report Settings (wired alongside PG-190)
  taskSettings: taskSettingsRouter, // PG-191: Task Settings Configuration
  taskAutomation: taskAutomationRouter, // PG-208: Task Automation rules (ADR-084)

  // Analytics & Reporting
  analytics: analyticsRouter,

  // Legal domain
  cases: casesRouter,
  appointments: appointmentsRouter,
  documents: documentsRouter,
  documentSettings: documentSettingsRouter, // PG-186: Document Settings Configuration
  upload: uploadRouter, // IFC-094: File upload endpoint (AC-005)
  termsAcceptance: termsAcceptanceRouter, // IFC-309: server-side terms acceptance (all plans — plain tenantProcedure)

  // AI & Automation
  agent: agentRouter,
  approvalPolicies: approvalPoliciesRouter, // PG-198: Approval Policies
  modelConfig: modelConfigRouter, // PG-199: Model Config
  aiProviderKey: aiProviderKeyRouter, // PG-199 BYOK: the workspace's own provider key
  conversation: conversationRouter, // IFC-148: Conversation records, messages, tool calls
  chainVersion: chainVersionRouter,
  zepBudget: zepBudgetRouter,
  intelligence: intelligenceRouter,
  autoResponse: autoResponseRouter, // IFC-029: Auto-Response with Approval Gate
  aiMonitoring: aiMonitoringRouter, // IFC-197: AI Monitoring
  aiReview: aiReviewRouter, // IFC-180: AI Output Review
  experiment: experimentRouter, // IFC-025: A/B Testing Framework

  // Security & Compliance
  audit: auditRouter,

  // System utilities
  health: healthRouter,
  system: systemRouter,
  timeline: timelineRouter,

  // Real-time subscriptions
  subscriptions: subscriptionRouter,

  // External Integrations (IFC-099)
  integrations: integrationsRouter,

  // Email Infrastructure (IFC-144)
  email: inboundEmailRouter,
  // PG-207 (ADR-085): user mailboxes, email settings, signatures, attachments
  emailMailbox: emailMailboxRouter,
  calendarConnection: calendarConnectionRouter,
  // MVP-001: which provider runs an address's mail (MX), for the connect screen
  emailProviderHint: emailProviderHintRouter,
  emailSettings: emailSettingsRouter,
  emailSignatures: emailSignaturesRouter,
  emailAttachments: emailAttachmentsRouter,
  // #1177: one-click "Log to contact" for mail sent from the CRM
  emailLog: emailLogRouter,
  // IFC-333: what the AI read of inbound mail from unknown senders, and a person's overrule
  emailTriage: emailTriageRouter,

  // Webhook Infrastructure (IFC-144)
  webhooks: webhooksRouter,

  // Home Page (IFC-182)
  home: homeRouter,

  // Notifications (IFC-183)
  notifications: notificationsRouter,

  // Workflow Automation (IFC-028)
  workflow: workflowRouter,

  // Queue Administration
  queuesAdmin: queuesAdminRouter,

  // Activity Feed (IFC-069)
  activityFeed: activityFeedRouter,

  // Global Search (IFC-203: cross-entity search from header)
  globalSearch: globalSearchRouter,
  waiting: waitingRouter,

  // Module Access (IFC-209)
  moduleAccess: moduleAccessRouter,

  // Lead Routing (PG-132)
  routing: routingRouter,

  // Feedback Survey Analytics (IFC-068)
  feedbackSurvey: feedbackSurveyRouter,

  // Anonymous Public Feedback Widget (PG-126)
  publicFeedback: publicFeedbackRouter,

  // Public survey answer page, token only (MVP-012)
  publicSurvey: publicSurveyRouter,
  publicBooking: publicBookingRouter, // PG-203: unauthenticated booking page (ADR-083)

  // User Profile & Timezone (IFC-191)
  user: userRouter,

  // Teams (IFC-031 FU-005)
  team: teamRouter,

  // Custom Calendars
  calendar: calendarRouter,

  // Calendar Webhook Management (IFC-224)
  calendarWebhooks: calendarWebhooksRouter,

  // Privacy & GDPR (Fix #17 — IFC-140)
  compliance: complianceRouter, // PG-194: governance compliance dashboard data
  privacy: privacyRouter, // PG-203: public data requests, banner read, admin handling

  // Whole-workspace data export (agreement clause 5): admin request, list, fresh signed link
  workspaceExport: workspaceExportRouter,

  // Support Help Center (IFC-299)
  helpArticle: helpArticleRouter,

  // Workflow Custom Extensions (IFC-031 FU-011 / FU-012)
  customNodeType: customNodeTypeRouter,
  customActionHandler: customActionHandlerRouter,

  // Cross-repo intake from leangency-portal /discover form.
  // Bearer-authenticated, env-bound tenant. See module README.
  inbound: inboundRouter,

  // ADR-070: Partner API (per-partner API key + scopes; provisions tenants for partners).
  partner: partnerRouter,
});

/**
 * Export type definition of the API
 * This type will be used by the frontend to get full type safety
 */
export type AppRouter = typeof appRouter;
