/**
 * Setup-fee invoicing (IFC-314, step 8 — the deferred billing wire).
 *
 * Closes the loop the portal-delivery-sync handler left open: once a deal is won
 * and its 3×£167 setup-fee instalments are persisted (DUE, day 0/7/14), this
 * creates and finalises a Stripe invoice per instalment so the client is actually
 * billed. The portal still only *reflects* status — billing stays CRM-owned.
 *
 * Authorisation (RUL-018 D3): an instalment is invoiced only when the owner has authorised
 * it, for that amount and that client. The customer is the one on the authorisation record;
 * when none existed yet, one is created for the authorised email. Never the deal owner's.
 *
 * Scheduling: no cron / delayed jobs. All instalments are invoiced at deal-won;
 * each invoice carries `collection_method=send_invoice` + `days_until_due` equal
 * to the instalment's day offset, so Stripe sends/collects on the right date.
 *
 * Idempotent: only instalments that are DUE and have no `stripeInvoiceId` are
 * invoiced, so a retried deal-won closure never double-bills. Best-effort: a
 * billing failure is logged, never thrown — it must not block tenant
 * provisioning or the delivery push.
 *
 * Structurally typed (no concrete Prisma/Stripe imports) so it is unit-testable.
 */

import {
  isSetupInstalmentAuthorised,
  type SetupInstalmentAuthorisation,
} from '@intelliflow/domain';

const MS_PER_DAY = 86_400_000;

interface BillingResult<T> {
  isFailure: boolean;
  value?: T;
  error?: { message?: string } | null;
}

interface InstalmentRow extends SetupInstalmentAuthorisation {
  n: number;
  amountCents: number;
  currency: string;
  status: 'due' | 'paid' | 'overdue';
  dueAt: Date | null;
  stripeInvoiceId: string | null;
}

interface LoggerLike {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

/** The Opportunity→Stripe-customer link + the data needed to create a customer. */
export interface OpportunityCustomerLink {
  stripeCustomerId: string | null;
  email: string | null;
  name: string;
}

export interface SetupFeeInvoicingDeps {
  instalments: {
    findByOpportunity(opportunityId: string, tenantId: string): Promise<InstalmentRow[]>;
    setStripeInvoiceId(args: {
      opportunityId: string;
      tenantId: string;
      n: number;
      stripeInvoiceId: string;
      /** Stripe-hosted payment page URL (hosted_invoice_url), pushed to the portal. */
      hostedInvoiceUrl?: string | null;
    }): Promise<void>;
    recordAuthorisedCustomer(args: {
      opportunityId: string;
      tenantId: string;
      email: string;
      customerId: string;
    }): Promise<void>;
  };
  customers: {
    getLink(opportunityId: string, tenantId: string): Promise<OpportunityCustomerLink | null>;
    setStripeCustomerId(opportunityId: string, customerId: string): Promise<void>;
  };
  billing: {
    createCustomer(params: {
      email?: string;
      name?: string;
      metadata?: Record<string, string>;
    }): Promise<BillingResult<{ id: string }>>;
    createInvoiceItem(params: {
      customerId: string;
      amount: number;
      currency: string;
      description?: string;
    }): Promise<BillingResult<{ id: string }>>;
    createInvoice(params: {
      customerId: string;
      collectionMethod?: 'send_invoice' | 'charge_automatically';
      daysUntilDue?: number;
      autoAdvance?: boolean;
      description?: string;
    }): Promise<BillingResult<{ id: string }>>;
    finalizeInvoice(
      invoiceId: string
    ): Promise<BillingResult<{ id: string; hostedInvoiceUrl?: string | null }>>;
  };
  logger: LoggerLike;
  /** Injectable clock for deterministic `days_until_due` in tests. */
  now?: () => Date;
}

/**
 * The Stripe customer this instalment was authorised for (V9), creating one when none existed at
 * authorisation. Null when the deal no longer points at that client, or creation fails.
 */
async function resolveAuthorisedCustomer(
  deps: SetupFeeInvoicingDeps,
  ids: { opportunityId: string; tenantId: string },
  link: OpportunityCustomerLink,
  inst: InstalmentRow,
  rows: InstalmentRow[]
): Promise<string | null> {
  const { opportunityId, tenantId } = ids;
  const refuse = () => {
    deps.logger.error(
      { opportunityId, n: inst.n, code: 'invoice_customer_mismatch' },
      '[setup-fee] the client changed since authorisation; not invoicing'
    );
    return null;
  };

  if (inst.authorisedCustomerId) {
    if (link.stripeCustomerId && link.stripeCustomerId !== inst.authorisedCustomerId) {
      return refuse();
    }
    if (!link.stripeCustomerId) {
      await deps.customers.setStripeCustomerId(opportunityId, inst.authorisedCustomerId);
      link.stripeCustomerId = inst.authorisedCustomerId;
    }
    return inst.authorisedCustomerId;
  }

  // Authorised against an email, before any customer existed.
  const email = inst.authorisedCustomerEmail;
  if (link.stripeCustomerId || !email || link.email?.trim().toLowerCase() !== email) {
    return refuse();
  }
  const created = await deps.billing.createCustomer({
    email,
    name: link.name,
    metadata: { opportunityId },
  });
  if (created.isFailure || !created.value) {
    deps.logger.error(
      { opportunityId, error: created.error?.message },
      '[setup-fee] could not create Stripe customer'
    );
    return null;
  }
  const customerId = created.value.id;
  // The authorisation first: a crash before the next line is repaired from it.
  await deps.instalments.recordAuthorisedCustomer({ opportunityId, tenantId, email, customerId });
  await deps.customers.setStripeCustomerId(opportunityId, customerId);
  link.stripeCustomerId = customerId;
  // The rows read before the customer existed: the others authorised for this email share it.
  for (const row of rows) {
    if (!row.authorisedCustomerId && row.authorisedCustomerEmail === email) {
      row.authorisedCustomerId = customerId;
    }
  }
  return customerId;
}

/** Raise, finalise and record one instalment's invoice. False when Stripe refused a step. */
async function raiseInvoice(
  deps: SetupFeeInvoicingDeps,
  args: {
    opportunityId: string;
    tenantId: string;
    customerId: string;
    inst: InstalmentRow;
    total: number;
    now: Date;
  }
): Promise<boolean> {
  const { opportunityId, tenantId, customerId, inst, total, now } = args;
  const daysUntilDue = inst.dueAt
    ? Math.max(0, Math.round((inst.dueAt.getTime() - now.getTime()) / MS_PER_DAY))
    : 0;
  const label = `Leangency setup fee — instalment ${inst.n}/${total}`;
  const failed = (step: string, error: string | undefined) => {
    deps.logger.error({ opportunityId, n: inst.n, error }, `[setup-fee] ${step} failed`);
    return false;
  };

  // One pending invoice item → one invoice (createInvoice pulls the customer's
  // pending items, so item-then-invoice keeps each invoice to a single line).
  const item = await deps.billing.createInvoiceItem({
    customerId,
    amount: inst.amountCents,
    currency: inst.currency,
    description: label,
  });
  if (item.isFailure) return failed('createInvoiceItem', item.error?.message);
  const invoice = await deps.billing.createInvoice({
    customerId,
    collectionMethod: 'send_invoice',
    daysUntilDue,
    autoAdvance: true,
    description: label,
  });
  if (invoice.isFailure || !invoice.value) {
    return failed('createInvoice', invoice.error?.message);
  }
  const finalized = await deps.billing.finalizeInvoice(invoice.value.id);
  if (finalized.isFailure) return failed('finalizeInvoice', finalized.error?.message);
  await deps.instalments.setStripeInvoiceId({
    opportunityId,
    tenantId,
    n: inst.n,
    stripeInvoiceId: invoice.value.id,
    // The finalized invoice carries the Stripe-hosted payment page URL; persist
    // it so the deal-won handler can push it to the portal's Pay button.
    hostedInvoiceUrl: finalized.value?.hostedInvoiceUrl ?? null,
  });
  return true;
}

/**
 * Invoice every DUE, owner-authorised, not-yet-invoiced setup-fee instalment for an opportunity, or only
 * `onlyInstalment` (a held portal bills the deposit and nothing else).
 * Returns the count actually invoiced. Never throws.
 */
export async function invoiceSetupInstalments(
  deps: SetupFeeInvoicingDeps,
  args: { opportunityId: string; tenantId: string; onlyInstalment?: number }
): Promise<{ invoiced: number }> {
  const { opportunityId, tenantId, onlyInstalment } = args;
  try {
    const rows = await deps.instalments.findByOpportunity(opportunityId, tenantId);
    const open = rows
      .filter((r) => r.status === 'due' && !r.stripeInvoiceId)
      .filter((r) => onlyInstalment === undefined || r.n === onlyInstalment);
    const pending = open.filter(isSetupInstalmentAuthorised).sort((a, b) => a.n - b.n);
    if (pending.length < open.length) {
      deps.logger.info(
        { opportunityId, awaiting: open.length - pending.length },
        '[setup-fee] instalments awaiting owner authorisation'
      );
    }
    if (pending.length === 0) return { invoiced: 0 };

    const link = await deps.customers.getLink(opportunityId, tenantId);
    if (!link) {
      deps.logger.warn({ opportunityId }, '[setup-fee] opportunity not found; skipping invoicing');
      return { invoiced: 0 };
    }

    const now = (deps.now ?? (() => new Date()))();
    let invoiced = 0;
    for (const inst of pending) {
      const customerId = await resolveAuthorisedCustomer(
        deps,
        { opportunityId, tenantId },
        link,
        inst,
        rows
      );
      if (!customerId) continue;
      const raised = await raiseInvoice(deps, {
        opportunityId,
        tenantId,
        customerId,
        inst,
        total: rows.length,
        now,
      });
      if (raised) invoiced++;
    }

    deps.logger.info(
      { opportunityId, invoiced, pending: pending.length },
      '[setup-fee] invoiced setup-fee instalments'
    );
    return { invoiced };
  } catch (err) {
    // Best-effort: billing must never block provisioning/delivery push.
    deps.logger.error(
      { opportunityId, error: err instanceof Error ? err.message : String(err) },
      '[setup-fee] invoicing failed (non-fatal)'
    );
    return { invoiced: 0 };
  }
}
