/**
 * Verified Stripe webhook entry point (IFC-314, step 3).
 *
 * Closes the audit's security gap: the legacy tRPC `handleSubscriptionWebhook`
 * trusted unverified, JSON-parsed input. tRPC discards the raw bytes that Stripe
 * signature verification needs, so the *verified* entry point is a thin raw-body
 * route on the SAME apps/api service (mounted in http-server.ts) — NOT a new
 * system. It reuses the existing, tested {@link WebhookHandler} +
 * {@link StripeSignatureVerifier} (timestamp tolerance + timing-safe compare +
 * idempotency dedup) and dispatches verified events to the shared
 * subscription-sync (persist + portal reflect) and module-sync logic.
 *
 * Fails CLOSED: if STRIPE_WEBHOOK_SECRET is unset the route does not process the
 * event (it cannot verify it), so an unverified event is never trusted.
 */

import { WebhookHandler, SignatureVerifiers, type WebhookHandlerResult } from './handler';
import {
  createSubscriptionSyncHandler,
  type SubscriptionWebhookEvent,
} from '../modules/billing/subscription-sync';
import {
  followPlan,
  settleLevel,
  switchPlanOn,
  type ModuleSwitch,
  type PlanNow,
} from '../modules/billing/settle-plan';
import type {
  PlanTier,
  PortalSubscriptionStatus,
  StripeSubscriptionRepository,
} from '@intelliflow/domain';

const STRIPE_SOURCE = 'stripe';

const SUBSCRIPTION_EVENTS = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  // A plan change that waited for its payment was paid, or given up.
  'customer.subscription.pending_update_applied',
  'customer.subscription.pending_update_expired',
];

// IFC-314 step 8: a paid setup-fee invoice marks its instalment PAID.
const INVOICE_EVENTS = ['invoice.paid'];
const ALLOWED_EVENTS = [...SUBSCRIPTION_EVENTS, ...INVOICE_EVENTS];

/** One persisted instalment row (the subset the paid re-push needs). */
interface InstalmentRow {
  n: number;
  amountCents: number;
  currency: string;
  status: 'due' | 'paid' | 'overdue';
  dueAt: Date | null;
  paidAt: Date | null;
  hostedInvoiceUrl: string | null;
}

/** Mark a setup-fee instalment paid by its (unique) Stripe invoice id. */
interface SetupInstalmentPaidWriter {
  /**
   * Returns the row's ids + portal slug on a match (null otherwise) so the caller
   * can re-push the now-paid set to the portal.
   */
  markPaidByStripeInvoiceId(args: {
    stripeInvoiceId: string;
    paidAt: Date;
    /** What Stripe says was paid: the deposit counts only when it matches. */
    amountPaidCents: number | null;
    currency: string | null;
    paymentRef: string | null;
  }): Promise<{ opportunityId: string; tenantId: string; tenantSlug: string | null } | null>;
  /** Optional: re-read the whole set so the paid status reflects on the portal. */
  findByOpportunity?(opportunityId: string, tenantId: string): Promise<InstalmentRow[]>;
}

interface PortalSyncClient {
  pushDelivery(input: {
    slug: string;
    subscriptionStatus?: PortalSubscriptionStatus;
    subscriptionRenewsAt?: string | null;
    setupInstalments?: Array<{
      n: number;
      amountCents: number;
      currency: string;
      status: 'due' | 'paid' | 'overdue';
      dueAt?: string | null;
      paidAt?: string | null;
      paymentUrl?: string | null;
    }>;
  }): Promise<{ isFailure: boolean; error?: { message: string } }>;
}

/** A subscription as Stripe has it at this moment. */
export interface CurrentSubscription extends PlanNow {
  customerId: string;
  cancelAtPeriodEnd: boolean;
}

export interface StripeWebhookDeps {
  /** Asks Stripe. Null: this account has no such subscription. Throws when Stripe can't be asked. */
  currentSubscription(subscriptionId: string): Promise<CurrentSubscription | null>;
  /** Every plan of this workspace, whoever pays for it. Throws when Stripe can't be asked. */
  plansOfWorkspace(tenantId: string): Promise<PlanNow[]>;
  workspaceExists(tenantId: string): Promise<boolean>;
  /** Settles the checkout attempt that made this subscription. It never asks Stripe for one. */
  settleAttempt(
    tenantId: string,
    made: { id: string; attemptId?: string; status?: string }
  ): Promise<void>;
  /**
   * Reports a subscription of a workspace that no longer exists, whatever its status. The status
   * decides there: only one that is in use, and that our checkout sold, raises an alarm.
   */
  workspaceIsGone(made: {
    tenantId: string;
    stripeSubscriptionId: string;
    stripeCustomerId: string;
    attemptId?: string;
    status?: string;
  }): void;
  /**
   * Reports a subscription that is for another workspace than before, or for none: nothing of ours
   * changes that label. The old workspace keeps its plan, and nobody is told that it is not paid for.
   */
  workspaceIsChanged(made: {
    before: string;
    tenantId?: string;
    stripeSubscriptionId: string;
    stripeCustomerId: string;
  }): void;
  /** Decides which card pays from now on, once the bank has approved the first payment of a plan. */
  settleCard?(subscriptionId: string): Promise<void>;
  /** Ends an open plan change of this workspace that was paid or given up in Stripe. */
  followPlanChange?(tenantId: string): Promise<void>;
  subscriptionRepository: StripeSubscriptionRepository;
  portalSync?: PortalSyncClient | null;
  /** Optional: sync TenantModules on a plan change (parity with the legacy handler). */
  moduleAccess?: ModuleSwitch | null;
  /** Optional: mark setup-fee instalments paid on `invoice.paid` (IFC-314 step 8). */
  setupInstalments?: SetupInstalmentPaidWriter | null;
  /**
   * Optional: called once a subscription is persisted as canceled/ended, to queue the
   * whole-workspace data export (agreement clause 5). Throwing makes the webhook 5xx so Stripe
   * redelivers.
   */
  onSubscriptionEnded?: (info: { tenantId: string; subscriptionId: string }) => Promise<void>;
  /** Stripe webhook signing secret (whsec_…). */
  webhookSecret: string;
  logger?: {
    info(o: unknown, m?: string): void;
    warn(o: unknown, m?: string): void;
    error(o: unknown, m?: string): void;
  };
}

const noopLogger = { info() {}, warn() {}, error() {} };

/** Stripe `data.object` shape we read (a subscription). */
interface StripeSubscriptionObject {
  id: string;
  customer: string;
  status?: string;
  current_period_end?: number;
  cancel_at_period_end?: boolean;
  metadata?: Record<string, string>;
}

/**
 * Build a {@link WebhookHandler} configured for verified Stripe subscription
 * events. Returns the handler — call `.handleRequest('stripe', rawBody, headers)`.
 */
export function buildStripeWebhookHandler(deps: StripeWebhookDeps): WebhookHandler {
  const logger = deps.logger ?? noopLogger;
  const handler = new WebhookHandler();

  handler.registerSource({
    source: STRIPE_SOURCE,
    secret: deps.webhookSecret,
    signatureVerifier: SignatureVerifiers.stripe(),
    enabled: true,
    allowedEvents: ALLOWED_EVENTS,
  });

  const syncSubscription = createSubscriptionSyncHandler({
    repo: deps.subscriptionRepository,
    portalSync: deps.portalSync ?? undefined,
    onSubscriptionEnded: deps.onSubscriptionEnded,
    logger,
  });

  const storeOnly = createSubscriptionSyncHandler({ repo: deps.subscriptionRepository, logger });

  handler.getRouter().onAll(async (event) => {
    // IFC-314 step 8: a paid setup-fee invoice → mark its instalment PAID.
    if (INVOICE_EVENTS.includes(event.type)) {
      await handleInvoicePaid(deps, event, logger);
      return;
    }

    if (!SUBSCRIPTION_EVENTS.includes(event.type)) return;

    // WebhookHandler maps `payload = parsed.data`, so the subscription is at .object.
    const { object: obj, previous_attributes: before } = event.payload as {
      object?: StripeSubscriptionObject;
      previous_attributes?: { status?: string; metadata?: { tenantId?: string | null } };
    };
    if (!obj) {
      logger.warn({ eventId: event.id }, '[stripe-webhook] no data.object on event');
      return;
    }

    reportOtherWorkspace(deps, obj, before?.metadata?.tenantId);
    const stored = { syncSubscription, storeOnly };
    const paid = await followSubscription(deps, event.type, obj, stored, logger);
    if (paid && before?.status === 'incomplete') await deps.settleCard?.(obj.id);
  });

  return handler;
}

/** Stripe names what an event changed as it was before. */
function reportOtherWorkspace(
  deps: StripeWebhookDeps,
  { id, customer, metadata }: StripeSubscriptionObject,
  before: string | null | undefined
): void {
  const tenantId = metadata?.tenantId;
  if (!before || before === tenantId) return;
  const names = { stripeSubscriptionId: id, stripeCustomerId: customer };
  deps.workspaceIsChanged({ before, tenantId, ...names });
}

type Logger = NonNullable<StripeWebhookDeps['logger']>;
type Sync = ReturnType<typeof createSubscriptionSyncHandler>;

/**
 * Stores a subscription as it is in Stripe NOW, and gives a paid one its plan. Events arrive late,
 * twice or out of order, so what is inside one is only a hint that something changed: following it
 * could put a workspace back on an old plan, or give a plan to a workspace it is no longer for. So
 * the workspace, too, is the one Stripe names now.
 *
 * A failure is thrown, so the webhook answers 5xx and Stripe sends the event again: otherwise the
 * customer has paid and stays on the trial (#1237). Says whether a workspace of ours has the plan.
 */
async function followSubscription(
  deps: StripeWebhookDeps,
  eventType: string,
  obj: StripeSubscriptionObject,
  { syncSubscription, storeOnly }: { syncSubscription: Sync; storeOnly: Sync },
  logger: Logger
): Promise<boolean> {
  const { id } = obj;
  const first = await deps.currentSubscription(id);
  if (!first) {
    await storeUnknown(deps, eventType, obj, storeOnly);
    return false;
  }

  let workspace: string | undefined;
  let level: PlanTier | undefined;
  await followPlan(
    first,
    async () => (await deps.currentSubscription(id)) ?? refuseUnknown(),
    async (now) => {
      const { tenantId, tenantSlug, attemptId } = now.metadata ?? {};
      const { customerId, status, cancelAtPeriodEnd } = now;
      const event: SubscriptionWebhookEvent = {
        // The status says whether it ended. A first payment that expired is not a customer who left.
        type: 'customer.subscription.updated',
        currentPeriodEnd: Math.floor(now.currentPeriodEnd.getTime() / 1000),
        ...{ subscriptionId: id, customerId, status, cancelAtPeriodEnd, tenantId, tenantSlug },
      };
      workspace = tenantId && (await deps.workspaceExists(tenantId)) ? tenantId : undefined;
      if (!workspace) {
        // Deleted, or another system's on the same Stripe account: sent again, it changes nothing.
        if (tenantId) {
          logger.error({ tenantId, subscriptionId: id }, '[stripe-webhook] no such workspace');
          const names = { stripeSubscriptionId: id, stripeCustomerId: customerId };
          deps.workspaceIsGone({ tenantId, ...names, attemptId, status });
        }
        await storeOnly(event);
        return;
      }
      await deps.settleAttempt(workspace, { id, attemptId, status });
      await syncSubscription(event);
      const tenant = workspace;
      level = await mustSwitch({ tenantId: tenant, subscriptionId: id }, logger, () =>
        switchPlanOn(deps.moduleAccess, tenant, now)
      );
    }
  );
  if (!workspace) return false;
  if (!first.metadata?.tenantSlug) await settleWorkspace(deps, workspace, { id, level }, logger);
  await deps.followPlanChange?.(workspace);
  return level !== undefined;
}

const refuseUnknown = (): never => {
  throw new Error('Stripe does not know this subscription');
};

/** The Stripe account we ask has no such subscription, so what the event says is all there is. */
async function storeUnknown(
  deps: StripeWebhookDeps,
  type: string,
  obj: StripeSubscriptionObject,
  storeOnly: Sync
): Promise<void> {
  const { tenantId, tenantSlug } = obj.metadata ?? {};
  // Our workspace, but not in our Stripe account: the key is wrong, and someone may have paid.
  if (tenantId && (await deps.workspaceExists(tenantId))) refuseUnknown();
  await storeOnly({
    type,
    subscriptionId: obj.id,
    customerId: obj.customer,
    status: obj.status ?? 'active',
    currentPeriodEnd: obj.current_period_end ?? null,
    cancelAtPeriodEnd: obj.cancel_at_period_end ?? false,
    tenantId,
    tenantSlug,
  });
}

/** What was just switched on may be of a plan that has ended since: another one may be paid now. */
const settleWorkspace = (
  { moduleAccess, plansOfWorkspace }: StripeWebhookDeps,
  tenantId: string,
  { id: subscriptionId, level }: { id: string; level: PlanTier | undefined },
  logger: Logger
): Promise<void> =>
  mustSwitch({ tenantId, subscriptionId }, logger, () =>
    settleLevel(moduleAccess, tenantId, level, () => plansOfWorkspace(tenantId))
  );

/** Someone paid and has no plan when this fails: it is logged, and Stripe sends the event again. */
async function mustSwitch<T>(
  names: { tenantId: string; subscriptionId: string },
  logger: Logger,
  work: () => Promise<T>
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    logger.error(names, `[stripe-webhook] a paid plan is not switched on: ${why}`);
    throw error;
  }
}

/**
 * Handle an `invoice.paid` event: mark the matching setup-fee instalment paid
 * (no-op when {@link StripeWebhookDeps.setupInstalments} is absent) and re-push
 * the set so the portal reflects the payment immediately. `invoice.paid` also
 * fires for subscription-renewal invoices, which match no instalment — the
 * writer returns null then and nothing is logged/pushed.
 */
async function handleInvoicePaid(
  deps: Pick<StripeWebhookDeps, 'setupInstalments' | 'portalSync'>,
  event: { id: string; payload: unknown },
  logger: Logger
): Promise<void> {
  const invoice = (
    event.payload as {
      object?: {
        id?: string;
        amount_paid?: number;
        currency?: string;
        payment_intent?: string | null;
        status_transitions?: { paid_at?: number | null };
      };
    }
  ).object;
  if (!invoice?.id) {
    logger.warn({ eventId: event.id }, '[stripe-webhook] invoice event without object.id');
    return;
  }
  if (!deps.setupInstalments) return;

  const paidUnix = invoice.status_transitions?.paid_at;
  const paidAt = typeof paidUnix === 'number' ? new Date(paidUnix * 1000) : new Date();
  const ctx = await deps.setupInstalments.markPaidByStripeInvoiceId({
    stripeInvoiceId: invoice.id,
    paidAt,
    amountPaidCents: invoice.amount_paid ?? null,
    currency: invoice.currency ?? null,
    paymentRef: typeof invoice.payment_intent === 'string' ? invoice.payment_intent : null,
  });
  // Only log a "marked paid" line when a row was actually updated (ctx !== null),
  // so a renewal invoice does not produce a misleading log.
  if (ctx) {
    logger.info(
      { eventId: event.id, invoiceId: invoice.id },
      '[stripe-webhook] setup-fee instalment marked paid'
    );
  }
  // Re-push so the portal reflects the payment immediately. No-op when ctx is
  // null (rePushPaidToPortal guards on it internally).
  await rePushPaidToPortal(deps, ctx, event.id, logger);
}

/**
 * After an instalment is marked paid, re-push the whole instalment set to the
 * portal so it reflects the payment immediately (instead of showing it as still
 * due until the next deal sync). Best-effort: needs the slug (resolved by the
 * repo) + a reader + a portal client; any failure is logged, never thrown.
 */
async function rePushPaidToPortal(
  deps: Pick<StripeWebhookDeps, 'portalSync' | 'setupInstalments'>,
  ctx: { opportunityId: string; tenantId: string; tenantSlug: string | null } | null,
  eventId: string,
  logger: Logger
): Promise<void> {
  const setup = deps.setupInstalments;
  if (!ctx?.tenantSlug || !deps.portalSync || !setup?.findByOpportunity) return;
  try {
    // Call as a method (not an extracted bare reference) so the repository's
    // `this` is preserved — PrismaSetupInstalmentRepository.findByOpportunity
    // reads `this.prisma`, which would be undefined if invoked unbound.
    const rows = await setup.findByOpportunity(ctx.opportunityId, ctx.tenantId);
    const res = await deps.portalSync.pushDelivery({
      slug: ctx.tenantSlug,
      setupInstalments: rows.map((r) => ({
        n: r.n,
        amountCents: r.amountCents,
        currency: r.currency,
        status: r.status,
        dueAt: r.dueAt ? r.dueAt.toISOString() : null,
        paidAt: r.paidAt ? r.paidAt.toISOString() : null,
        // Contract: paymentUrl is null once paid (nothing left to pay). Only a
        // still-due/overdue instalment carries its hosted invoice URL.
        paymentUrl: r.status === 'paid' ? null : r.hostedInvoiceUrl,
      })),
    });
    if (res.isFailure) {
      logger.warn(
        { eventId, slug: ctx.tenantSlug, error: res.error?.message },
        '[stripe-webhook] paid re-push failed (non-fatal)'
      );
      return;
    }
    logger.info(
      { eventId, slug: ctx.tenantSlug },
      '[stripe-webhook] re-pushed paid instalment set to portal'
    );
  } catch (err) {
    logger.warn(
      { eventId, slug: ctx.tenantSlug, error: err instanceof Error ? err.message : String(err) },
      '[stripe-webhook] paid re-push threw (non-fatal)'
    );
  }
}

/**
 * Process a raw Stripe webhook request. Fails CLOSED when the signing secret is
 * absent — an unverifiable event is rejected, never trusted.
 */
export async function processStripeWebhook(
  rawBody: string,
  headers: Record<string, string>,
  deps: Omit<StripeWebhookDeps, 'webhookSecret'> & { webhookSecret?: string }
): Promise<WebhookHandlerResult> {
  if (!deps.webhookSecret) {
    return {
      success: false,
      message: 'Stripe webhook secret not configured',
      statusCode: 503,
      retryable: false,
    };
  }
  const handler = buildStripeWebhookHandler({ ...deps, webhookSecret: deps.webhookSecret });
  return handler.handleRequest(STRIPE_SOURCE, rawBody, headers);
}
