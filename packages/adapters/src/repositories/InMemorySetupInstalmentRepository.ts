/**
 * In-memory implementation of SetupInstalmentRepository.
 *
 * For tests and local wiring. Mirrors the Prisma adapter's semantics: idempotent
 * on (opportunityId, n) and tenant-scoped reads.
 *
 * @task IFC-314 - CRM->portal delivery/billing sync
 */

import type {
  SetupInstalmentRepository,
  SetupInstalmentSpec,
  SetupInstalmentRecord,
} from '@intelliflow/application';

interface StoredInstalment extends SetupInstalmentRecord {
  opportunityId: string;
  tenantId: string;
}

export class InMemorySetupInstalmentRepository implements SetupInstalmentRepository {
  private readonly store: StoredInstalment[] = [];

  async createForOpportunity(args: {
    opportunityId: string;
    tenantId: string;
    instalments: SetupInstalmentSpec[];
  }): Promise<void> {
    for (const inst of args.instalments) {
      const exists = this.store.some(
        (row) => row.opportunityId === args.opportunityId && row.n === inst.n
      );
      if (exists) continue; // idempotent on (opportunityId, n)

      this.store.push({
        opportunityId: args.opportunityId,
        tenantId: args.tenantId,
        n: inst.n,
        amountCents: inst.amountCents,
        currency: inst.currency,
        status: inst.status,
        dueAt: inst.dueAt,
        paidAt: null,
        stripeInvoiceId: null,
        invoiceFinalizedAt: null,
        hostedInvoiceUrl: null,
        authorisedAt: null,
        authorisedAmountCents: null,
        authorisedCurrency: null,
        authorisedCustomerEmail: null,
        authorisedCustomerId: null,
      });
    }
  }

  async findByOpportunity(
    opportunityId: string,
    tenantId: string
  ): Promise<SetupInstalmentRecord[]> {
    return this.store
      .filter((row) => row.opportunityId === opportunityId && row.tenantId === tenantId)
      .sort((a, b) => a.n - b.n)
      .map(({ opportunityId: _o, tenantId: _t, ...record }) => ({ ...record }));
  }

  async setStripeInvoiceId(args: {
    opportunityId: string;
    tenantId: string;
    n: number;
    stripeInvoiceId: string;
    hostedInvoiceUrl?: string | null;
  }): Promise<void> {
    const row = this.store.find(
      (r) =>
        r.opportunityId === args.opportunityId && r.tenantId === args.tenantId && r.n === args.n
    );
    if (row) {
      row.stripeInvoiceId = args.stripeInvoiceId;
      if (args.hostedInvoiceUrl !== undefined) row.hostedInvoiceUrl = args.hostedInvoiceUrl;
    }
  }

  async recordAuthorisedCustomer(args: {
    opportunityId: string;
    tenantId: string;
    email: string;
    customerId: string;
  }): Promise<void> {
    for (const row of this.store) {
      if (
        row.opportunityId === args.opportunityId &&
        row.tenantId === args.tenantId &&
        row.authorisedCustomerEmail === args.email &&
        row.authorisedCustomerId === null
      ) {
        row.authorisedCustomerId = args.customerId;
      }
    }
  }

  async markInvoiceFinalized(args: {
    stripeInvoiceId: string;
    finalizedAt: Date;
    hostedInvoiceUrl: string | null;
  }): Promise<{ opportunityId: string; tenantId: string; tenantSlug: string | null } | null> {
    const row = this.store.find((r) => r.stripeInvoiceId === args.stripeInvoiceId);
    if (!row) return null;
    row.invoiceFinalizedAt ??= args.finalizedAt;
    if (args.hostedInvoiceUrl) row.hostedInvoiceUrl = args.hostedInvoiceUrl;
    return { opportunityId: row.opportunityId, tenantId: row.tenantId, tenantSlug: null };
  }

  async markPaidByStripeInvoiceId(args: {
    stripeInvoiceId: string;
    paidAt: Date;
  }): Promise<{ opportunityId: string; tenantId: string; tenantSlug: string | null } | null> {
    const row = this.store.find((r) => r.stripeInvoiceId === args.stripeInvoiceId);
    if (!row) return null;
    row.status = 'paid';
    row.paidAt = args.paidAt;
    // The in-memory store has no Opportunity join, so the portal slug is unknown.
    return { opportunityId: row.opportunityId, tenantId: row.tenantId, tenantSlug: null };
  }
}
