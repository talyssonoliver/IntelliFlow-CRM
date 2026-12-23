/**
 * Portal Delivery Sync Handler
 *
 * Consumes `opportunity.deal_won_enriched` from the outbox and pushes the won
 * deal into the Leangency portal: provision the tenant, then push the CRM-owned
 * delivery/billing facts (tier, signature, the setup-fee instalment set) so the
 * client dashboard reflects where things stand.
 *
 * **Release gate (LAOS WP-W1-05).** The portal is released only when the deal's
 * `DealRelease` record holds the acceptance, the signed and countersigned contract
 * and the deposit, or an owner start-unpaid approval id (`evaluateDealRelease`).
 * Otherwise nothing is provisioned or pushed, the reason is written to the deal and
 * the event completes; recording the facts enqueues `opportunity.release_requested`,
 * which runs this handler again. `signedAt` comes from the signature record only,
 * never from the close date.
 *
 * Only fires for **portal deals** — opportunities whose `tenantSlug` was set at
 * close-time. Legacy / non-portal deals are skipped (grandfathering).
 *
 * Dependencies are typed structurally so the handler is unit-testable without
 * the concrete Prisma / HTTP adapters. Failures from provision/push throw, so
 * the outbox retries (both portal endpoints are idempotent).
 *
 * After provisioning + pushing, it also fires the setup-fee *invoicing*
 * (`invoiceSetupFee`, optional dep): now that `Opportunity.stripeCustomerId`
 * exists (with an owner-fallback + create chain), each DUE instalment is billed
 * via a finalised Stripe invoice. Best-effort + idempotent — a billing failure
 * never blocks delivery, and already-invoiced instalments are skipped.
 *
 * @task IFC-314 - CRM->portal delivery/billing sync (steps 7 + 8)
 */

import {
  contractSignedAt,
  dealReleaseBlockedReason,
  evaluateDealRelease,
  isContractInForce,
  type DealReleaseBasis,
  type DealReleaseDecision,
  type DealReleaseFacts,
} from '@intelliflow/domain';
import type { OutboxEvent } from '../outbox/event-dispatcher';

/** Consumed by sales hand-over (CLS-01) and delivery (DLV-01): carries the deposit reference. */
export const DEAL_RELEASED_EVENT = 'opportunity.released';
/** FIN-02: raise the deposit invoice. Alerted after 24 h if nothing was raised. */
export const DEPOSIT_INVOICE_REQUESTED_EVENT = 'finance.deposit_invoice_requested';

type DeliveryTierDb = 'CORE' | 'PREMIUM' | 'PILOT';
type DeliveryTierApi = 'core' | 'premium' | 'pilot';

interface OpportunityRoutingRow {
  tenantId: string;
  stage: string;
  tenantSlug: string | null;
  deliveryTier: DeliveryTierDb | null;
  name: string;
  account: { name: string } | null;
  contact: { email: string } | null;
}

/** Minimal Prisma surface the handler needs. */
export interface PortalSyncPrismaLike {
  opportunity: {
    findUnique(args: {
      where: { id: string };
      select: {
        tenantId: true;
        stage: true;
        tenantSlug: true;
        deliveryTier: true;
        name: true;
        account: { select: { name: true } };
        contact: { select: { email: true } };
      };
    }): Promise<OpportunityRoutingRow | null>;
  };
  dealRelease: {
    findUnique(args: { where: { opportunityId: string } }): Promise<DealReleaseRow | null>;
    upsert(args: {
      where: { opportunityId: string };
      create: DealReleaseOutcome & { opportunityId: string; tenantId: string };
      update: DealReleaseOutcome;
    }): Promise<unknown>;
    updateMany(args: {
      where: {
        opportunityId: string;
        tenantId: string;
        startUnpaidApprovalId: string | null;
        releasedAt: null;
      };
      data: { releaseBasis: DealReleaseBasis };
    }): Promise<{ count: number }>;
  };
  domainEvent: {
    create(args: {
      data: {
        eventType: string;
        aggregateType: 'Opportunity';
        aggregateId: string;
        payload: Record<string, string | number | null>;
        metadata: Record<string, string>;
        tenantId: string;
      };
    }): Promise<unknown>;
  };
  activityEvent: {
    create(args: {
      data: {
        type: 'SYSTEM';
        title: string;
        description: string;
        opportunityId: string;
        tenantId: string;
      };
    }): Promise<unknown>;
  };
}

/** The stored release record as the gate reads it. */
export interface DealReleaseRow extends DealReleaseFacts {
  tenantId: string;
  blockedReason: string | null;
  releasedAt: Date | null;
}

interface DealReleaseOutcome {
  blockedReason: string | null;
  releasedAt?: Date;
  releaseBasis?: string;
}

interface InstalmentRow {
  n: number;
  amountCents: number;
  currency: string;
  status: 'due' | 'paid' | 'overdue';
  dueAt: Date | null;
  paidAt: Date | null;
  hostedInvoiceUrl: string | null;
}

/** Minimal SetupInstalment reader surface. */
export interface PortalSyncInstalmentReader {
  findByOpportunity(opportunityId: string, tenantId: string): Promise<InstalmentRow[]>;
}

interface SyncResult {
  isFailure: boolean;
  error?: { message: string };
}

/** Minimal PortalDeliverySync surface (the HttpPortalDeliverySyncAdapter). */
export interface PortalSyncClient {
  provisionTenant(input: {
    slug: string;
    name: string;
    authorizedEmails: string[];
    sourceLeadId?: string | null;
    crmDealId?: string | null;
  }): Promise<SyncResult>;
  pushDelivery(input: {
    slug: string;
    tier?: DeliveryTierApi;
    phase?: 'pending_onboarding';
    signedAt?: string | null;
    signatureRef?: string;
    crmDealId?: string | null;
    setupInstalments?: Array<{
      n: number;
      amountCents: number;
      currency: string;
      status: 'due' | 'paid' | 'overdue';
      dueAt?: string | null;
      paidAt?: string | null;
      paymentUrl?: string | null;
    }>;
  }): Promise<SyncResult>;
}

interface LoggerLike {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface PortalDeliverySyncHandlerDeps {
  prisma: PortalSyncPrismaLike;
  setupInstalments: PortalSyncInstalmentReader;
  portalSync: PortalSyncClient;
  logger: LoggerLike;
  /**
   * Optional: bill the persisted setup-fee instalments (IFC-314 step 8). Wired in
   * the container to {@link invoiceSetupInstalments}. Best-effort — left undefined
   * (e.g. in unit tests / when Stripe is unconfigured) the deal still provisions +
   * pushes; only the charging is skipped.
   */
  invoiceSetupFee?: (args: {
    opportunityId: string;
    tenantId: string;
    onlyInstalment?: number;
  }) => Promise<void>;
}

/**
 * Build the `opportunity.deal_won_enriched` handler. Returns a function the
 * EventDispatcher can register.
 */
export function createPortalDeliverySyncHandler(deps: PortalDeliverySyncHandlerDeps) {
  return async (event: OutboxEvent): Promise<void> => {
    const payload = event.payload as {
      opportunityId?: string;
      tenantId?: string;
      opportunityName?: string;
    };
    const opportunityId = payload.opportunityId ?? event.aggregateId;
    const tenantId = payload.tenantId;

    if (!opportunityId || !tenantId) {
      deps.logger.warn(
        { eventId: event.id },
        '[portal-sync] missing opportunityId/tenantId; skipping'
      );
      return;
    }

    const opp = await deps.prisma.opportunity.findUnique({
      where: { id: opportunityId },
      select: {
        tenantId: true,
        stage: true,
        tenantSlug: true,
        deliveryTier: true,
        name: true,
        account: { select: { name: true } },
        contact: { select: { email: true } },
      },
    });

    if (!opp?.tenantSlug) {
      deps.logger.info(
        { opportunityId },
        '[portal-sync] no tenantSlug (not a portal deal); skipping'
      );
      return;
    }

    if (opp.tenantId !== tenantId || opp.stage !== 'CLOSED_WON') {
      deps.logger.warn(
        { opportunityId, stage: opp.stage },
        '[portal-sync] deal is not a won deal of this tenant; skipping'
      );
      return;
    }

    const slug = opp.tenantSlug;
    const ownerEmail = opp.contact?.email;
    if (!ownerEmail) {
      deps.logger.error(
        { opportunityId, slug },
        '[portal-sync] no contact email to own the portal; cannot provision; skipping'
      );
      return;
    }

    // 0. The release gate. Reading it can throw: the outbox retries and nothing is released.
    const record = await deps.prisma.dealRelease.findUnique({ where: { opportunityId } });
    const facts = record?.tenantId === tenantId ? record : null;
    const rows = await deps.setupInstalments.findByOpportunity(opportunityId, tenantId);
    const deposit = rows.find((r) => r.n === 1);
    const decision = evaluateDealRelease(facts, deposit ? deposit.amountCents : null);
    if (!decision.released) {
      await holdRelease(deps, { opportunityId, tenantId, slug, facts, decision, deposit });
      return;
    }

    await claimApproval(deps, { opportunityId, tenantId, facts, decision });

    const name = opp.account?.name ?? opp.name ?? payload.opportunityName ?? slug;
    const tier = opp.deliveryTier ? (opp.deliveryTier.toLowerCase() as DeliveryTierApi) : undefined;

    // 1. Provision the tenant (idempotent: 409 slug_conflict = success in the adapter).
    const provision = await deps.portalSync.provisionTenant({
      slug,
      name,
      authorizedEmails: [ownerEmail],
      crmDealId: opportunityId,
      // Backwards compatibility: the portal route still reads this key.
      sourceLeadId: opportunityId,
    });
    if (provision.isFailure) {
      // Throw → outbox retries (likely transient: 5xx / network).
      throw new Error(`[portal-sync] provision failed for ${slug}: ${provision.error?.message}`);
    }

    // 2. The persisted instalment plan → portal payload (whole set, not deltas).
    const setupInstalments = toPortalInstalments(rows);

    // 3. Push the CRM-owned delivery/billing facts. CRM sets phase only once.
    const signedAt = contractSignedAt(facts);
    const push = await deps.portalSync.pushDelivery({
      slug,
      tier,
      // CRM sets the phase once: a re-run after the first release must not rewind it.
      ...(facts?.releasedAt ? {} : { phase: 'pending_onboarding' as const }),
      signedAt: signedAt?.toISOString() ?? null,
      // The portal stores a signature date only with the filed contract it came from.
      ...(signedAt && facts?.contractDocumentRef
        ? { signatureRef: facts.contractDocumentRef }
        : {}),
      crmDealId: opportunityId,
      setupInstalments,
    });
    if (push.isFailure) {
      throw new Error(`[portal-sync] delivery push failed for ${slug}: ${push.error?.message}`);
    }

    await recordRelease(deps, { opportunityId, tenantId, facts, decision });

    deps.logger.info(
      { opportunityId, slug, instalments: setupInstalments.length, basis: decision.basis },
      '[portal-sync] provisioned + pushed delivery'
    );

    // 4. IFC-314 step 8: bill the setup-fee instalments. A start-unpaid approval releases the
    // portal only: with no contract in force nothing is invoiced.
    if (
      isContractInForce(facts) &&
      (await invoiceSafely(deps, { opportunityId, tenantId, slug }))
    ) {
      await rePushPaymentUrls(deps, { opportunityId, tenantId, slug });
    }
  };
}

/**
 * Mark a start-unpaid approval as used before anything opens: from here on it cannot be withdrawn.
 * When it was withdrawn after we read it, no row matches; the outbox retries and the gate reads the
 * deal again.
 */
async function claimApproval(
  deps: PortalDeliverySyncHandlerDeps,
  ctx: {
    opportunityId: string;
    tenantId: string;
    facts: DealReleaseRow | null;
    decision: DealReleaseDecision;
  }
): Promise<void> {
  const { opportunityId, tenantId, facts, decision } = ctx;
  if (decision.basis !== 'start_unpaid' || facts?.releasedAt) return;
  const startUnpaidApprovalId = facts?.startUnpaidApprovalId ?? null;
  const { count } = await deps.prisma.dealRelease.updateMany({
    where: { opportunityId, tenantId, startUnpaidApprovalId, releasedAt: null },
    data: { releaseBasis: 'start_unpaid' },
  });
  if (count !== 1) {
    throw new Error(`[portal-sync] the approval changed while releasing ${opportunityId}`);
  }
}

/**
 * Best-effort billing: the helper swallows its own errors, but guard here too so a throw can never
 * undo an already-succeeded step. True when the invoicing ran.
 */
async function invoiceSafely(
  deps: PortalDeliverySyncHandlerDeps,
  ctx: { opportunityId: string; tenantId: string; slug: string; onlyInstalment?: number }
): Promise<boolean> {
  if (!deps.invoiceSetupFee) return false;
  const { opportunityId, tenantId, slug, onlyInstalment } = ctx;
  try {
    await deps.invoiceSetupFee({
      opportunityId,
      tenantId,
      ...(onlyInstalment === undefined ? {} : { onlyInstalment }),
    });
    return true;
  } catch (err) {
    deps.logger.error(
      { opportunityId, slug, error: err instanceof Error ? err.message : String(err) },
      '[portal-sync] setup-fee invoicing threw (non-fatal)'
    );
    return false;
  }
}

/**
 * Hold the release and show why on the deal. With a contract in force only the deposit is missing,
 * so the deposit invoice is still raised; without one, no invoice (LEG-01.02.02.03).
 */
async function holdRelease(
  deps: PortalDeliverySyncHandlerDeps,
  ctx: {
    opportunityId: string;
    tenantId: string;
    slug: string;
    facts: DealReleaseRow | null;
    decision: DealReleaseDecision;
    deposit: InstalmentRow | undefined;
  }
): Promise<void> {
  const { opportunityId, tenantId, slug, facts, decision, deposit } = ctx;
  const blockedReason = dealReleaseBlockedReason(decision.missing);
  // The activity goes first: if the upsert then fails, the retry repeats the note rather than
  // losing it. An unchanged reason is not repeated.
  if (facts?.blockedReason !== blockedReason) {
    await deps.prisma.activityEvent.create({
      data: {
        type: 'SYSTEM',
        title: 'Client portal held',
        description: blockedReason,
        opportunityId,
        tenantId,
      },
    });
  }
  // Asked once, when the hold first changes to a contract in force with no deposit invoice.
  if (
    isContractInForce(facts) &&
    !facts?.depositInvoiceRef &&
    facts?.blockedReason !== blockedReason
  ) {
    await emit(
      deps,
      DEPOSIT_INVOICE_REQUESTED_EVENT,
      { opportunityId, tenantId },
      {
        amountCents: deposit?.amountCents ?? null,
        currency: deposit?.currency ?? null,
        termsVersion: facts?.termsVersion ?? null,
      }
    );
  }
  await deps.prisma.dealRelease.upsert({
    where: { opportunityId },
    create: { opportunityId, tenantId, blockedReason },
    update: { blockedReason },
  });
  deps.logger.warn(
    { opportunityId, slug, missing: decision.missing },
    '[portal-sync] release held'
  );
  if (isContractInForce(facts)) {
    await invoiceSafely(deps, { opportunityId, tenantId, slug, onlyInstalment: 1 });
  }
}

/** Queue a domain event about this deal in the outbox. */
async function emit(
  deps: PortalDeliverySyncHandlerDeps,
  eventType: string,
  ids: { opportunityId: string; tenantId: string },
  payload: Record<string, string | number | null>
): Promise<void> {
  await deps.prisma.domainEvent.create({
    data: {
      eventType,
      aggregateType: 'Opportunity',
      aggregateId: ids.opportunityId,
      payload: { ...ids, ...payload },
      metadata: { tenantId: ids.tenantId, timestamp: new Date().toISOString(), version: '1.0' },
      tenantId: ids.tenantId,
    },
  });
}

/** Store the first release (and the basis it happened on) and note it on the deal. */
async function recordRelease(
  deps: PortalDeliverySyncHandlerDeps,
  ctx: {
    opportunityId: string;
    tenantId: string;
    facts: DealReleaseRow | null;
    decision: DealReleaseDecision;
  }
): Promise<void> {
  const { opportunityId, tenantId, facts, decision } = ctx;
  if (facts?.releasedAt) return;
  const releaseBasis = decision.basis ?? 'complete';
  await deps.prisma.activityEvent.create({
    data: {
      type: 'SYSTEM',
      title: 'Client portal released',
      description:
        releaseBasis === 'start_unpaid'
          ? `Owner start-unpaid approval ${facts?.startUnpaidApprovalId}. Not yet recorded: ${decision.missing.join(', ')}.`
          : `Acceptance, signatures and deposit recorded. Payment reference ${facts?.depositPaymentRef}.`,
      opportunityId,
      tenantId,
    },
  });
  await emit(
    deps,
    DEAL_RELEASED_EVENT,
    { opportunityId, tenantId },
    {
      basis: releaseBasis,
      depositPaymentRef: facts?.depositPaymentRef ?? null,
      startUnpaidApprovalId: facts?.startUnpaidApprovalId ?? null,
    }
  );
  const outcome = { blockedReason: null, releasedAt: new Date(), releaseBasis };
  await deps.prisma.dealRelease.upsert({
    where: { opportunityId },
    create: { opportunityId, tenantId, ...outcome },
    update: outcome,
  });
}

/** Map persisted instalment rows to the portal push payload (whole set, not deltas). */
function toPortalInstalments(xs: InstalmentRow[]) {
  return xs.map((r) => ({
    n: r.n,
    amountCents: r.amountCents,
    currency: r.currency,
    status: r.status,
    dueAt: r.dueAt ? r.dueAt.toISOString() : null,
    paidAt: r.paidAt ? r.paidAt.toISOString() : null,
    // The portal renders a Pay button that redirects here; null until invoiced,
    // and null again once paid (the contract retains no payment URL for a paid
    // instalment — there is nothing left to pay).
    paymentUrl: r.status === 'paid' ? null : r.hostedInvoiceUrl,
  }));
}

/**
 * The deal-won push happens BEFORE invoicing, so it carries no payment URLs.
 * After invoicing, re-read (the rows now hold each finalized invoice's hosted
 * URL) and re-push so the portal's Pay buttons light up immediately. Best-effort:
 * a failure here never undoes the provision/push or the billing that already
 * succeeded (the next sync would carry the URLs anyway).
 */
async function rePushPaymentUrls(
  deps: PortalDeliverySyncHandlerDeps,
  ctx: { opportunityId: string; tenantId: string; slug: string }
): Promise<void> {
  const { opportunityId, tenantId, slug } = ctx;
  try {
    const rows = await deps.setupInstalments.findByOpportunity(opportunityId, tenantId);
    const withUrls = toPortalInstalments(rows);
    if (!withUrls.some((i) => i.paymentUrl)) return;
    const rePush = await deps.portalSync.pushDelivery({ slug, setupInstalments: withUrls });
    if (rePush.isFailure) {
      deps.logger.warn(
        { opportunityId, slug, error: rePush.error?.message },
        '[portal-sync] payment-URL re-push failed (non-fatal)'
      );
      return;
    }
    deps.logger.info(
      { opportunityId, slug },
      '[portal-sync] re-pushed instalments with payment URLs'
    );
  } catch (err) {
    deps.logger.warn(
      { opportunityId, slug, error: err instanceof Error ? err.message : String(err) },
      '[portal-sync] payment-URL re-push threw (non-fatal)'
    );
  }
}
