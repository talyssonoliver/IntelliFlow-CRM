/**
 * Events Worker Entry Point
 *
 * Transactional outbox poller for publishing domain events.
 * Polls the domain_event_outbox table and dispatches events to handlers.
 *
 * @module @intelliflow/events-worker
 * @task IFC-163
 * @artifact apps/workers/events-worker/src/main.ts
 */

// Must stay the first import: refuses to start in production without a valid license key.
import '@intelliflow/validators/enforce-license';
import { Job } from 'bullmq';
import pino from 'pino';
import { BaseWorker, type ComponentHealth } from '@intelliflow/worker-shared';
import { PrismaClient, disconnectPrisma, assertHostedDbAllowed } from '@intelliflow/db';
import { PrismaPg } from '@prisma/adapter-pg';
import { QUEUE_NAMES, STORED_LEAD_FOR_AI_SELECT, claimStoreFromRedis } from '@intelliflow/platform';
import { queueLeadAiForCreatedLead } from './handlers/lead-ai-backstop';
import { sendLeadScoreNotices } from './handlers/lead-score-notices';
import { OutboxPoller, InMemoryOutboxRepository, type OutboxRepository } from './outbox/pollOutbox';
import { EventDispatcher, DOMAIN_EVENT_TYPES, type OutboxEvent } from './outbox/event-dispatcher';
import { loadEventsWorkerConfig, type EventsWorkerConfig as EnvEventsWorkerConfig } from './config';
import {
  createLeadScoredBridgeHandler,
  createTaskAssignedBridgeHandler,
  createSystemEventBridgeHandler,
  createAIProgressBridgeHandler,
} from './handlers/subscription-bridge';
import {
  getRulesEngine,
  createLeadScoringRule,
  createCaseEscalationRule,
  createTaskAssignmentRule,
} from '@intelliflow/platform';
import { MaintenanceScheduler } from './maintenance/scheduled-jobs';
import {
  createPortalDeliverySyncHandler,
  type PortalSyncInstalmentReader,
  type PortalSyncClient,
  type PortalSyncPrismaLike,
} from './handlers/portal-delivery-sync.handler';
import { createSubscriptionPortalSyncHandler } from './handlers/subscription-portal-sync.handler';
import { invoiceSetupInstalments } from './handlers/setup-fee-invoicing';
import {
  createPrismaOpportunityCustomers,
  type OpportunityCustomersPrisma,
} from './handlers/opportunity-customers';
import { createOpportunityLifecycleHandlers } from './handlers/opportunity-lifecycle';

// ============================================================================
// Types
// ============================================================================

interface EventsWorkerConfig extends EnvEventsWorkerConfig {
  /** PrismaClient instance (required when useDatabase is true) */
  prisma?: PrismaClient;
}

interface EventJobData {
  eventId: string;
  eventType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
}

interface EventJobResult {
  success: boolean;
  processedAt: string;
}

// ============================================================================
// Events Worker
// ============================================================================

export class EventsWorker extends BaseWorker<EventJobData, EventJobResult> {
  private outboxPoller: OutboxPoller | null = null;
  private maintenanceScheduler: MaintenanceScheduler | null = null;
  private readonly eventDispatcher: EventDispatcher;
  private readonly repository: OutboxRepository;
  private readonly workerConfig: EventsWorkerConfig;

  constructor(config?: EventsWorkerConfig) {
    super({
      name: 'events-worker',
      queues: ['intelliflow-domain-events'],
    });

    this.workerConfig =
      config ??
      ({
        useDatabase: false,
        outbox: {
          pollIntervalMs: 100,
          maxPollIntervalMs: 5000,
          batchSize: 100,
          lockTimeoutMs: 30000,
          maxRetries: 3,
        },
        handlers: {
          parallel: true,
          timeoutMs: 30000,
        },
      } satisfies EventsWorkerConfig);
    this.eventDispatcher = new EventDispatcher(this.logger);

    // Use PrismaOutboxRepository when database mode is enabled and PrismaClient is provided
    if (this.workerConfig.useDatabase && this.workerConfig.prisma) {
      // Dynamic require to avoid build-time dependency on adapters package types
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PrismaOutboxRepository } = require('@intelliflow/adapters') as {
        PrismaOutboxRepository: new (prisma: PrismaClient) => OutboxRepository;
      };
      this.repository = new PrismaOutboxRepository(this.workerConfig.prisma);
      this.logger.info('Using PrismaOutboxRepository for database-backed outbox');
    } else {
      // Use in-memory repository for development/testing
      this.repository = new InMemoryOutboxRepository();
      this.logger.info(
        'Using InMemoryOutboxRepository (set EVENTS_WORKER_USE_DATABASE=true for production)'
      );
    }
  }

  /**
   * Initialize worker resources
   */
  protected async onStart(): Promise<void> {
    this.logger.info('Initializing events worker');

    // Register built-in rules in the rules engine
    this.registerRules();

    // Register domain event handlers
    this.registerEventHandlers();

    // Initialize outbox poller
    this.outboxPoller = new OutboxPoller({
      config: {
        pollIntervalMs: this.workerConfig.outbox.pollIntervalMs,
        maxPollIntervalMs: this.workerConfig.outbox.maxPollIntervalMs,
        batchSize: this.workerConfig.outbox.batchSize,
        lockTimeoutMs: this.workerConfig.outbox.lockTimeoutMs,
        maxRetries: this.workerConfig.outbox.maxRetries,
      },
      repository: this.repository,
      dispatcher: this.eventDispatcher,
      logger: this.logger,
    });

    // Start polling
    await this.outboxPoller.start();

    // Start maintenance scheduler (SLA checks, reminders, cleanup)
    try {
      const { prisma } = await import('@intelliflow/db');
      this.maintenanceScheduler = new MaintenanceScheduler(prisma, this.logger, {
        slaCheckIntervalMs: Number(process.env.SLA_CHECK_INTERVAL_MS) || 60_000,
        followUpCheckIntervalMs: Number(process.env.FOLLOWUP_CHECK_INTERVAL_MS) || 15 * 60_000,
        staleDealCheckIntervalMs: Number(process.env.STALE_DEAL_CHECK_INTERVAL_MS) || 60 * 60_000,
        sessionCleanupIntervalMs: Number(process.env.SESSION_CLEANUP_INTERVAL_MS) || 30 * 60_000,
        appointmentReminderIntervalMs: Number(process.env.APPT_REMINDER_INTERVAL_MS) || 5 * 60_000,
        staleLeadDays: Number(process.env.STALE_LEAD_DAYS) || 7,
        staleDealDays: Number(process.env.STALE_DEAL_DAYS) || 14,
      });
      this.maintenanceScheduler.start();
    } catch (error) {
      this.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'Failed to start maintenance scheduler — maintenance jobs will not run'
      );
    }

    this.logger.info('Events worker initialized');
  }

  /**
   * Cleanup worker resources
   */
  protected async onStop(): Promise<void> {
    this.logger.info('Stopping events worker');

    // Stop maintenance scheduler
    this.maintenanceScheduler?.stop();

    // Stop polling
    await this.outboxPoller?.stop();

    // Disconnect Prisma client gracefully
    await disconnectPrisma();

    this.logger.info('Events worker stopped');
  }

  /**
   * Process a job from the queue (fallback for manually queued events)
   */
  protected async processJob(job: Job<EventJobData>): Promise<EventJobResult> {
    const { eventId, eventType, aggregateId, payload } = job.data;

    this.logger.debug({ eventId, eventType, aggregateId }, 'Processing event job');

    // Create outbox event from job data
    const event: OutboxEvent = {
      id: eventId,
      eventType,
      aggregateType: eventType.split('.')[0],
      aggregateId,
      payload,
      metadata: {
        correlationId: job.id || eventId,
        timestamp: new Date().toISOString(),
        version: '1.0',
      },
      status: 'pending',
      retryCount: job.attemptsMade,
      createdAt: new Date(),
    };

    // Dispatch to handlers
    await this.eventDispatcher.dispatch(event);

    return {
      success: true,
      processedAt: new Date().toISOString(),
    };
  }

  /**
   * Get additional health check dependencies
   */
  protected async getDependencyHealth(): Promise<Record<string, ComponentHealth>> {
    const pollerStats = this.outboxPoller?.getStats();

    return {
      outboxPoller: {
        status: pollerStats?.isPolling ? 'ok' : 'error',
        message: pollerStats
          ? `Processed: ${pollerStats.processed}, Failed: ${pollerStats.failed}, DLQ: ${pollerStats.dlq}`
          : 'Poller not started',
        lastCheck: new Date().toISOString(),
      },
      eventDispatcher: {
        status: 'ok',
        message: `Registered handlers: ${this.eventDispatcher.getRegisteredPatterns().length}`,
        lastCheck: new Date().toISOString(),
      },
    };
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  /**
   * Register built-in rules in the rules engine
   */
  private registerRules(): void {
    const engine = getRulesEngine();

    engine.registerRule(
      createLeadScoringRule({
        id: 'default-lead-scoring',
        triggerOnCreate: true,
        triggerOnUpdate: true,
      })
    );

    engine.registerRule(
      createCaseEscalationRule({
        id: 'default-case-escalation',
        priority: 'HIGH',
        daysOverdue: 3,
        notifyUsers: [],
      })
    );

    engine.registerRule(
      createTaskAssignmentRule({
        id: 'default-task-on-lead-qualified',
        eventType: 'lead.qualified',
        assigneeField: 'qualifiedBy',
        taskTitle: 'Follow up with qualified lead',
        priority: 'HIGH',
      })
    );

    this.logger.info('Rules engine initialized with default rules');
  }

  /**
   * Create activity and notifications for a lead score change event.
   */
  private async handleLeadScoredNotifications(
    leadId: string,
    score: number,
    previousScore: number | undefined,
    scoringModel: string | undefined,
    eventTenantId: string,
    eventUserId: string
  ): Promise<void> {
    const { prisma: rawPrisma } = await import('@intelliflow/db');
    const prisma = rawPrisma as unknown as import('@intelliflow/db').PrismaClient;

    let scoreLabel: string;
    if (score >= 80) scoreLabel = 'Hot';
    else if (score >= 50) scoreLabel = 'Warm';
    else scoreLabel = 'Cold';

    let sentiment: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE';
    if (score >= 80) sentiment = 'POSITIVE';
    else if (score >= 50) sentiment = 'NEUTRAL';
    else sentiment = 'NEGATIVE';

    await prisma.leadActivity.create({
      data: {
        leadId,
        type: 'SCORE_UPDATE',
        title: `Lead score updated to ${score} (${scoreLabel})`,
        description:
          previousScore !== undefined
            ? `Score changed from ${previousScore} to ${score} via ${scoringModel || 'AI scoring'}.`
            : `Initial score set to ${score} via ${scoringModel || 'AI scoring'}.`,
        userName: 'System',
        sentiment,
        metadata: { score, previousScore, scoringModel, scoreLabel },
        tenantId: eventTenantId,
      },
    });

    // Hot / warming-up notices: only for users who turned "Lead Scored" on (off by default).
    const notices = await sendLeadScoreNotices(prisma, {
      leadId,
      score,
      previousScore,
      tenantId: eventTenantId,
      userId: eventUserId,
    });
    if (notices > 0) this.logger.info({ leadId, score, notices }, 'Lead score notices created');
  }

  /**
   * Register domain event handlers
   */
  private registerEventHandlers(): void {
    // Lead events
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.LEAD_CREATED,
      this.createHandler('lead.created', async (event) => {
        const leadId = event.aggregateId;
        const { email, name, source } = event.payload as {
          email?: string;
          name?: string;
          source?: string;
        };

        // Trigger lead scoring, qualification and the next best action. Backstop to the API's
        // own enqueue: same jobIds, so a job the API already queued is not added twice.
        this.logger.info({ leadId, source }, 'Triggering AI lead scoring');
        await queueLeadAiForCreatedLead(event, {
          readLead: async (id, tenantId) => {
            const { prisma } = await import('@intelliflow/db');
            return (prisma as unknown as PrismaClient).lead.findFirst({
              where: { id, tenantId },
              select: STORED_LEAD_FOR_AI_SELECT,
            });
          },
          addJob: async (planned) => {
            await this.getQueue(QUEUE_NAMES[planned.queue]).add(
              planned.name,
              planned.data,
              planned.options
            );
          },
          // The scoring queue's Redis: the same store the API claims runs in.
          claimStore: async () =>
            claimStoreFromRedis(await this.getQueue(QUEUE_NAMES.AI_SCORING).client),
          logger: this.logger,
        });

        // Queue welcome notification if email is present
        if (email) {
          this.logger.info(
            { leadId, email: email.substring(0, 3) + '***' },
            'Queuing welcome notification'
          );
        }

        this.logger.info({ leadId, name, source }, 'Lead created event handled');
      }),
      'lead-created-handler'
    );

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.LEAD_SCORED,
      this.createHandler('lead.scored', async (event) => {
        const leadId = event.aggregateId;
        const { score, previousScore, scoringModel, tenantId, userId } = event.payload as {
          score?: number;
          previousScore?: number;
          scoringModel?: string;
          tenantId?: string;
          userId?: string;
        };
        const eventTenantId = tenantId || (event.metadata as any)?.tenantId;
        const eventUserId = userId || (event.metadata as any)?.userId;

        // Log score change for CRM sync
        this.logger.info(
          { leadId, score, previousScore, scoringModel },
          'Updating CRM with new lead score'
        );

        // Create notifications + activity entries for significant score events
        if (eventTenantId && eventUserId && score !== undefined) {
          try {
            await this.handleLeadScoredNotifications(
              leadId,
              score,
              previousScore,
              scoringModel,
              eventTenantId,
              eventUserId
            );
          } catch (notifError) {
            this.logger.warn(
              {
                leadId,
                error: notifError instanceof Error ? notifError.message : String(notifError),
              },
              'Failed to create lead score notification/activity — non-blocking'
            );
          }
        }

        this.logger.info({ leadId, score }, 'Lead scored event handled');
      }),
      'lead-scored-handler'
    );

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.LEAD_QUALIFIED,
      this.createHandler('lead.qualified', async (event) => {
        const leadId = event.aggregateId;
        const { qualificationScore, qualifiedBy, company } = event.payload as {
          qualificationScore?: number;
          qualifiedBy?: string;
          company?: string;
        };

        // Create opportunity from qualified lead
        const opportunityData = {
          leadId,
          company,
          qualificationScore,
          stage: 'prospecting',
          createdAt: new Date().toISOString(),
        };

        this.logger.info({ leadId, opportunityData }, 'Creating opportunity from qualified lead');

        // Notify sales team about the new opportunity
        this.logger.info(
          { leadId, qualifiedBy, company },
          'Notifying sales team of qualified lead'
        );

        this.logger.info({ leadId }, 'Lead qualified event handled');
      }),
      'lead-qualified-handler'
    );

    // Opportunity events
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.OPPORTUNITY_WON,
      this.createHandler('opportunity.won', async (event) => {
        const opportunityId = event.aggregateId;
        const { value, currency, closedBy, accountId } = event.payload as {
          value?: number;
          currency?: string;
          closedBy?: string;
          accountId?: string;
        };

        // Update analytics with won opportunity data
        const analyticsData = {
          opportunityId,
          value,
          currency: currency ?? 'GBP',
          closedAt: new Date().toISOString(),
          closedBy,
        };

        this.logger.info(
          { opportunityId, analyticsData },
          'Updating analytics with won opportunity'
        );

        // Trigger celebration notification to the team
        this.logger.info(
          { opportunityId, closedBy, value, accountId },
          'Sending celebration notification for won deal'
        );

        this.logger.info({ opportunityId }, 'Opportunity won event handled');
      }),
      'opportunity-won-handler'
    );

    // IFC-283 W-01/W-02: opportunity.created, opportunity.stage_changed,
    // opportunity.lost and opportunity.description_updated previously had no
    // registered handler — only opportunity.won did. The global wildcard (*)
    // caught them for audit logging only. Extracted to handlers/
    // opportunity-lifecycle.ts (matching the portal-delivery-sync /
    // opportunity-customers handlers already in this directory) so each is
    // unit-testable.
    const opportunityLifecycle = createOpportunityLifecycleHandlers(this.logger);

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.OPPORTUNITY_CREATED,
      this.createHandler('opportunity.created', opportunityLifecycle.handleCreated),
      'opportunity-created-handler'
    );

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.OPPORTUNITY_STAGE_CHANGED,
      this.createHandler('opportunity.stage_changed', opportunityLifecycle.handleStageChanged),
      'opportunity-stage-changed-handler'
    );

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.OPPORTUNITY_LOST,
      this.createHandler('opportunity.lost', opportunityLifecycle.handleLost),
      'opportunity-lost-handler'
    );

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.OPPORTUNITY_DESCRIPTION_UPDATED,
      this.createHandler(
        'opportunity.description_updated',
        opportunityLifecycle.handleDescriptionUpdated
      ),
      'opportunity-description-updated-handler'
    );

    // IFC-314: portal delivery/billing sync on deal-won (enriched event).
    // Gated on DB mode + the portal env being configured — otherwise inert, so
    // non-portal deployments are unaffected.
    this.registerPortalDeliverySyncHandler();

    // Notification events
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.NOTIFICATION_CREATED,
      this.createHandler('notification.created', async (event) => {
        const notificationId = event.aggregateId;
        const { channel, recipient, subject, priority } = event.payload as {
          channel?: 'email' | 'sms' | 'push' | 'in-app';
          recipient?: string;
          subject?: string;
          priority?: 'low' | 'normal' | 'high';
        };

        // Queue notification for delivery based on channel
        const deliveryJob = {
          notificationId,
          channel: channel ?? 'in-app',
          recipient,
          subject,
          priority: priority ?? 'normal',
          queuedAt: new Date().toISOString(),
        };

        this.logger.info(
          { notificationId, channel, priority },
          'Queuing notification for delivery'
        );

        // Log delivery job details (would be sent to notification worker)
        this.logger.debug({ deliveryJob }, 'Notification delivery job created');

        this.logger.info({ notificationId }, 'Notification created event handled');
      }),
      'notification-created-handler'
    );

    // ========================================================================
    // Real-Time Subscription Bridge Handlers
    // ========================================================================
    // These handlers emit events to the shared EventEmitter so tRPC
    // subscriptions can push real-time updates to connected clients.
    // @task IFC-150/IFC-016 Integration

    // Bridge lead.scored events to real-time subscriptions
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.LEAD_SCORED,
      createLeadScoredBridgeHandler(this.logger),
      'lead-scored-subscription-bridge'
    );

    // ========================================================================
    // Task Domain Event Handlers
    // ========================================================================

    // task.created — trigger analytics and onboarding workflows
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.TASK_CREATED,
      this.createHandler('task.created', async (event) => {
        const { taskId, title, priority, ownerId } = event.payload as {
          taskId?: string;
          title?: string;
          priority?: string;
          ownerId?: string;
        };
        this.logger.info({ taskId, title, priority, ownerId }, 'Task created event handled');
      }),
      'task-created-handler'
    );

    // task.completed — update metrics and trigger celebration
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.TASK_COMPLETED,
      this.createHandler('task.completed', async (event) => {
        const { taskId, completedBy } = event.payload as {
          taskId?: string;
          completedBy?: string;
        };
        this.logger.info({ taskId, completedBy }, 'Task completed event handled');
      }),
      'task-completed-handler'
    );

    // task.status_changed — update timeline
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.TASK_STATUS_CHANGED,
      this.createHandler('task.status_changed', async (event) => {
        const { taskId, previousStatus, newStatus, changedBy } = event.payload as {
          taskId?: string;
          previousStatus?: string;
          newStatus?: string;
          changedBy?: string;
        };
        this.logger.info(
          { taskId, previousStatus, newStatus, changedBy },
          'Task status changed event handled'
        );
      }),
      'task-status-changed-handler'
    );

    // task.priority_changed — trigger escalation if needed
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.TASK_PRIORITY_CHANGED,
      this.createHandler('task.priority_changed', async (event) => {
        const { taskId, previousPriority, newPriority, changedBy } = event.payload as {
          taskId?: string;
          previousPriority?: string;
          newPriority?: string;
          changedBy?: string;
        };
        if (newPriority === 'URGENT') {
          this.logger.info(
            { taskId, changedBy },
            'Task escalated to URGENT — triggering notification'
          );
        }
        this.logger.info(
          { taskId, previousPriority, newPriority },
          'Task priority changed event handled'
        );
      }),
      'task-priority-changed-handler'
    );

    // task.due_date_changed — trigger calendar sync
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.TASK_DUE_DATE_CHANGED,
      this.createHandler('task.due_date_changed', async (event) => {
        const { taskId, previousDueDate, newDueDate, changedBy } = event.payload as {
          taskId?: string;
          previousDueDate?: string;
          newDueDate?: string;
          changedBy?: string;
        };
        this.logger.info(
          { taskId, previousDueDate, newDueDate, changedBy },
          'Task due date changed event handled'
        );
      }),
      'task-due-date-changed-handler'
    );

    // task.cancelled — cleanup and notifications
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.TASK_CANCELLED,
      this.createHandler('task.cancelled', async (event) => {
        const { taskId, reason, cancelledBy } = event.payload as {
          taskId?: string;
          reason?: string;
          cancelledBy?: string;
        };
        this.logger.info({ taskId, reason, cancelledBy }, 'Task cancelled event handled');
      }),
      'task-cancelled-handler'
    );

    // Bridge task.assigned events to real-time subscriptions
    this.eventDispatcher.register(
      'task.assigned',
      createTaskAssignedBridgeHandler(this.logger),
      'task-assigned-subscription-bridge'
    );

    // Bridge system events to real-time subscriptions
    this.eventDispatcher.register(
      'system.*',
      createSystemEventBridgeHandler(this.logger),
      'system-event-subscription-bridge'
    );

    // Bridge AI progress events to real-time subscriptions
    this.eventDispatcher.register(
      'ai.progress',
      createAIProgressBridgeHandler(this.logger),
      'ai-progress-subscription-bridge'
    );

    // Wildcard handler for logging all events
    this.eventDispatcher.register(
      '*',
      this.createHandler('audit-logger', async (event) => {
        this.logger.debug(
          {
            eventType: event.eventType,
            aggregateId: event.aggregateId,
            correlationId: event.metadata.correlationId,
          },
          'Event processed (audit)'
        );
      }),
      'audit-logger'
    );

    this.logger.info(
      { patterns: this.eventDispatcher.getRegisteredPatterns() },
      'Event handlers registered'
    );
  }

  /**
   * IFC-314: wire the portal delivery sync handler for `deal_won_enriched`.
   * Requires DB mode (a PrismaClient) plus both portal env vars; otherwise the
   * handler is not registered and deal-won simply never pushes to the portal.
   */
  private registerPortalDeliverySyncHandler(): void {
    const prisma = this.workerConfig.prisma;
    const baseUrl = process.env.LEANGENCY_PORTAL_INTERNAL_URL;
    const secret = process.env.PORTAL_INTERNAL_SECRET;

    if (!prisma || !baseUrl || !secret) {
      this.logger.info(
        'Portal delivery sync disabled (needs DB mode + LEANGENCY_PORTAL_INTERNAL_URL + PORTAL_INTERNAL_SECRET)'
      );
      return;
    }

    type BillingCall<T> = Promise<{ isFailure: boolean; value?: T; error?: { message?: string } }>;
    // Dynamic require to avoid a build-time dependency on the adapters package
    // (mirrors the PrismaOutboxRepository wiring in the constructor). Kept on the
    // line directly under the disable so prettier reflow can't displace it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const adaptersModule = require('@intelliflow/adapters') as {
      PrismaSetupInstalmentRepository: new (p: PrismaClient) => {
        // Full record (superset of PortalSyncInstalmentReader's row + the invoicing
        // helper's row) so the one instance satisfies both consumers.
        findByOpportunity(
          opportunityId: string,
          tenantId: string
        ): Promise<
          Array<{
            n: number;
            amountCents: number;
            currency: string;
            status: 'due' | 'paid' | 'overdue';
            dueAt: Date | null;
            paidAt: Date | null;
            stripeInvoiceId: string | null;
            invoiceFinalizedAt: Date | null;
            hostedInvoiceUrl: string | null;
            authorisedAt: Date | null;
            authorisedAmountCents: number | null;
            authorisedCurrency: string | null;
            authorisedCustomerEmail: string | null;
            authorisedCustomerId: string | null;
          }>
        >;
        markInvoiceFinalized(args: {
          stripeInvoiceId: string;
          finalizedAt: Date;
          hostedInvoiceUrl: string | null;
        }): Promise<unknown>;
        recordAuthorisedCustomer(args: {
          opportunityId: string;
          tenantId: string;
          email: string;
          customerId: string;
        }): Promise<void>;
        setStripeInvoiceId(args: {
          opportunityId: string;
          tenantId: string;
          n: number;
          stripeInvoiceId: string;
          hostedInvoiceUrl?: string | null;
        }): Promise<void>;
      };
      HttpPortalDeliverySyncAdapter: new (cfg: {
        baseUrl: string;
        secret: string;
      }) => PortalSyncClient;
      StripeAdapter: new (cfg: {
        secretKey: string;
        webhookSecret?: string;
        apiVersion?: string;
      }) => {
        createCustomer(p: {
          email?: string;
          name?: string;
          metadata?: Record<string, string>;
          idempotencyKey: string;
        }): BillingCall<{ id: string }>;
        createInvoiceItem(p: {
          customerId: string;
          invoiceId: string;
          amountCents: number;
          currency: string;
          description?: string;
          idempotencyKey: string;
        }): BillingCall<{ id: string }>;
        createInvoice(p: {
          customerId: string;
          collectionMethod?: 'charge_automatically' | 'send_invoice';
          daysUntilDue?: number;
          autoAdvance?: boolean;
          description?: string;
          idempotencyKey: string;
        }): BillingCall<{ id: string }>;
        finalizeInvoice(
          id: string,
          options: { autoAdvance: boolean; idempotencyKey: string }
        ): BillingCall<{ id: string; hostedInvoiceUrl?: string | null }>;
      };
    };
    const { PrismaSetupInstalmentRepository, HttpPortalDeliverySyncAdapter, StripeAdapter } =
      adaptersModule;

    const instalmentRepo = new PrismaSetupInstalmentRepository(prisma);

    // IFC-314 step 8: setup-fee invoicing is wired only when Stripe is configured.
    // Without STRIPE_SECRET_KEY the deal still provisions + pushes; only charging
    // is skipped (the handler treats `invoiceSetupFee` as optional + best-effort).
    const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
    const invoiceSetupFee = stripeSecretKey
      ? async (args: {
          opportunityId: string;
          tenantId: string;
          onlyInstalment?: number;
        }): Promise<void> => {
          const stripe = new StripeAdapter({
            secretKey: stripeSecretKey,
            webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
            apiVersion: '2024-12-18.acacia',
          });
          await invoiceSetupInstalments(
            {
              instalments: instalmentRepo,
              customers: createPrismaOpportunityCustomers(
                prisma as unknown as OpportunityCustomersPrisma
              ),
              billing: stripe,
              logger: this.logger,
            },
            args
          );
        }
      : undefined;

    const handler = createPortalDeliverySyncHandler({
      prisma: prisma as unknown as PortalSyncPrismaLike,
      setupInstalments: instalmentRepo,
      portalSync: new HttpPortalDeliverySyncAdapter({ baseUrl, secret }),
      logger: this.logger,
      invoiceSetupFee,
    });

    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.DEAL_WON_ENRICHED,
      this.createHandler('opportunity.deal_won_enriched', handler),
      'portal-delivery-sync-handler'
    );
    // LAOS WP-W1-05: the same gated handler, re-run when release facts are recorded.
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.DEAL_RELEASE_REQUESTED,
      this.createHandler('opportunity.release_requested', handler),
      'portal-release-request-handler'
    );
    this.logger.info('Portal delivery sync handler registered');

    // Engine-subscription status pushes enqueued by the API's Stripe webhook.
    this.eventDispatcher.register(
      DOMAIN_EVENT_TYPES.SUBSCRIPTION_PORTAL_SYNC_REQUESTED,
      this.createHandler(
        'subscription.portal_sync_requested',
        createSubscriptionPortalSyncHandler({
          portalSync: new HttpPortalDeliverySyncAdapter({ baseUrl, secret }) as never,
          logger: this.logger,
        })
      ),
      'subscription-portal-sync-handler'
    );
    this.logger.info('Subscription portal sync handler registered');
  }

  /**
   * Create a wrapped handler with error handling
   */
  private createHandler(
    name: string,
    handler: (event: OutboxEvent) => Promise<void>
  ): (event: OutboxEvent) => Promise<void> {
    return async (event: OutboxEvent) => {
      const startTime = Date.now();

      try {
        await handler(event);
      } catch (error) {
        this.logger.error(
          {
            handler: name,
            eventId: event.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'Event handler failed'
        );
        throw error;
      } finally {
        const duration = Date.now() - startTime;
        this.logger.debug({ handler: name, duration }, 'Handler execution complete');
      }
    };
  }
}

// ============================================================================
// Top-Level Execution
// ============================================================================

const envConfig = loadEventsWorkerConfig();

// Backward compatibility: keep legacy USE_DATABASE_OUTBOX while transitioning to EVENTS_WORKER_USE_DATABASE
const useDatabase = envConfig.useDatabase || process.env.USE_DATABASE_OUTBOX === 'true';
// One client, one pool, for the whole process. The default pg pool is 10 connections; this worker
// runs a few timers and one outbox poller, so 5 is plenty and leaves Supavisor's free-plan
// connections for the API. DATABASE_POOL_MAX (or the older DB_POOL_MAX) overrides it.
const poolMax = Number.parseInt(
  process.env.DATABASE_POOL_MAX || process.env.DB_POOL_MAX || '5',
  10
);
// Refuse a hosted Supabase DATABASE_URL outside a deployed runtime (incident 2026-11-27).
if (useDatabase) assertHostedDbAllowed(process.env.DATABASE_URL, { variableName: 'DATABASE_URL' });
const prismaClient = useDatabase
  ? new PrismaClient({
      adapter: new PrismaPg({
        connectionString: process.env.DATABASE_URL!,
        max: Number.isFinite(poolMax) && poolMax > 0 ? poolMax : 5,
      }),
    })
  : undefined;

const worker = new EventsWorker({
  useDatabase,
  outbox: envConfig.outbox,
  handlers: envConfig.handlers,
  prisma: prismaClient,
});

// Run if executed directly (CommonJS modules cannot use top-level await - TS error 1309)
if (require.main === module) {
  const logger = pino({ name: 'events-worker-main' });

  worker
    .start()
    .then(() => {
      logger.info('Events worker is running. Press Ctrl+C to stop.');
    })
    .catch((error: Error) => {
      logger.error({ error: error.message }, 'Failed to start events worker');
      process.exit(1);
    });
}

// The configured instance, for in-process composition (apps/workers/combined-worker).
export { worker as eventsWorker };

// Exports - EventsWorker is already exported at class declaration
export { EventDispatcher, DOMAIN_EVENT_TYPES } from './outbox/event-dispatcher';
export { OutboxPoller, InMemoryOutboxRepository } from './outbox/pollOutbox';
export type { OutboxEvent, OutboxEventStatus, EventHandler } from './outbox/event-dispatcher';
export type { OutboxRepository, OutboxPollerConfig } from './outbox/pollOutbox';
