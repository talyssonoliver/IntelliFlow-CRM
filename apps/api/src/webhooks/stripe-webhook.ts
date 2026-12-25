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
import { grantsPlan, planTierOfPaidPrice, type PaidPrice } from '../modules/billing/plan-price';
import type { StripeSubscriptionRepository, PortalSubscriptionStatus } from '@intelliflow/domain';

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

interface ModuleAccessLike {
  syncModulesToPlan(tenantId: string, planTier: string): Promise<string[]>;
}

/** A subscription as Stripe has it at this moment. */
export interface CurrentSubscription {
  customerId: string;
  status: string;
  priceId: string;
  currentPeriodEnd: Date;
  cancelAtPeriodEnd: boolean;
}

export interface StripeWebhookDeps {
  /** Asks Stripe. Null: this account has no such subscription. Throws when Stripe can't be asked. */
  currentSubscription(subscriptionId: string): Promise<CurrentSubscription | null>;
  workspaceExists(tenantId: string): Promise<boolean>;
  /** Settles the checkout attempt that made this subscription. It never asks Stripe for one. */
  settleAttempt(
    tenantId: string,
    made: { id: string; attemptId?: string; status?: string }
  ): Promise<void>;
  /** Tells us when someone pays for a workspace that no longer exists. */
  paidWithoutWorkspace(made: {
    tenantId: string;
    stripeSubscriptionId: string;
    stripeCustomerId: string;
    attemptId?: string;
    status?: string;
  }): void;
  /** Ends an open plan change of this workspace that was paid or given up in Stripe. */
  followPlanChange?(tenantId: string): Promise<void>;
  subscriptionRepository: StripeSubscriptionRepository;
  portalSync?: PortalSyncClient | null;
  /** Optional: sync TenantModules on a plan change (parity with the legacy handler). */
  moduleAccess?: ModuleAccessLike | null;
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
  items?: { data?: Array<{ price?: PaidPrice }> };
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
    const obj = (event.payload as { object?: StripeSubscriptionObject }).object;
    if (!obj) {
      logger.warn({ eventId: event.id }, '[stripe-webhook] no data.object on event');
      return;
    }

    await followSubscription(deps, event.type, obj, { syncSubscription, storeOnly }, logger);
  });

  return handler;
}

type Logger = NonNullable<StripeWebhookDeps['logger']>;
type Sync = ReturnType<typeof createSubscriptionSyncHandler>;

/** A subscription that keeps changing is followed this often before Stripe is asked to resend. */
const FOLLOW_AT_MOST = 4;

/**
 * Stores a subscription as it is in Stripe NOW, and gives a paid one its plan. Events arrive late,
 * twice or out of order, so the state inside one is only a hint that something changed: following it
 * could put a workspace back on an old plan. The state is read again after it is stored, so that
 * of two events handled at once the last to finish has stored the newest.
 *
 * A failure is thrown, so the webhook answers 5xx and Stripe sends the event again: otherwise the
 * customer has paid and stays on the trial (#1237).
 */
async function followSubscription(
  deps: StripeWebhookDeps,
  eventType: string,
  obj: StripeSubscriptionObject,
  { syncSubscription, storeOnly }: { syncSubscription: Sync; storeOnly: Sync },
  logger: Logger
): Promise<void> {
  const tenantId = obj.metadata?.tenantId;
  const asSent: SubscriptionWebhookEvent = {
    type: eventType,
    subscriptionId: obj.id,
    customerId: obj.customer,
    status: obj.status ?? 'active',
    currentPeriodEnd: obj.current_period_end ?? null,
    cancelAtPeriodEnd: obj.cancel_at_period_end ?? false,
    tenantId,
    tenantSlug: obj.metadata?.tenantSlug,
  };
  if (!tenantId || !(await deps.workspaceExists(tenantId))) {
    // Deleted, or another system's on the same Stripe account. Sending it again changes nothing.
    if (tenantId) {
      logger.error({ tenantId, subscriptionId: obj.id }, '[stripe-webhook] no such workspace');
      deps.paidWithoutWorkspace({
        tenantId,
        stripeSubscriptionId: obj.id,
        stripeCustomerId: obj.customer,
        attemptId: obj.metadata?.attemptId,
        status: obj.status,
      });
    }
    await storeOnly(asSent);
    return;
  }

  await deps.settleAttempt(tenantId, {
    id: obj.id,
    attemptId: obj.metadata?.attemptId,
    status: obj.status,
  });

  let now = await subscriptionNow(deps, obj.id);
  for (let round = 0; round < FOLLOW_AT_MOST; round++) {
    await syncSubscription({
      ...asSent,
      // The status says whether it ended. A first payment that expired is not a customer who left.
      type: 'customer.subscription.updated',
      customerId: now.customerId,
      status: now.status,
      currentPeriodEnd: Math.floor(now.currentPeriodEnd.getTime() / 1000),
      cancelAtPeriodEnd: now.cancelAtPeriodEnd,
    });
    if (grantsPlan('customer.subscription.updated', now.status))
      await switchPlanOn(deps, obj, now, logger);
    const after = await subscriptionNow(deps, obj.id);
    if (sameState(now, after)) {
      await deps.followPlanChange?.(tenantId);
      return;
    }
    now = after;
  }
  throw new Error('the subscription keeps changing');
}

async function subscriptionNow(deps: StripeWebhookDeps, id: string): Promise<CurrentSubscription> {
  const subscription = await deps.currentSubscription(id);
  // Our workspace, but not in the Stripe account we ask: the key is wrong, and someone may have paid.
  if (!subscription) throw new Error('Stripe does not know this subscription');
  return subscription;
}

function sameState(a: CurrentSubscription, b: CurrentSubscription): boolean {
  return (
    a.status === b.status &&
    a.priceId === b.priceId &&
    a.cancelAtPeriodEnd === b.cancelAtPeriodEnd &&
    a.currentPeriodEnd.getTime() === b.currentPeriodEnd.getTime()
  );
}

async function switchPlanOn(
  deps: StripeWebhookDeps,
  obj: StripeSubscriptionObject,
  now: CurrentSubscription,
  logger: Logger
): Promise<void> {
  const { tenantId, tenantSlug } = obj.metadata ?? {};
  // A client portal's subscription is for the client's own service, never for a plan of ours.
  if (tenantSlug) return;
  const sent = obj.items?.data?.[0]?.price;
  // The event's price says more than the id, when it is still the one being paid.
  const planTier = planTierOfPaidPrice(sent?.id === now.priceId ? sent : { id: now.priceId });
  if (!planTier) {
    logger.error(
      { tenantId, subscriptionId: obj.id },
      '[stripe-webhook] a paid subscription has a price that belongs to no plan'
    );
    // Someone paid and has no plan: Stripe sends it again until the price is known.
    throw new Error('a paid price belongs to no plan');
  }
  if (!deps.moduleAccess) throw new Error('no module service to switch the plan on');
  await deps.moduleAccess.syncModulesToPlan(tenantId!, planTier);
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
