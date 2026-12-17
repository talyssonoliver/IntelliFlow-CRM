/**
 * Prisma implementation of SetupInstalmentRepository.
 *
 * Persists the setup-fee instalments for a won opportunity. Maps the domain's
 * lowercase status (`due`/`paid`/`overdue`) to the Prisma `SetupInstalmentStatus`
 * enum (`DUE`/`PAID`/`OVERDUE`) and back.
 *
 * @task IFC-314 - CRM->portal delivery/billing sync
 */

import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@intelliflow/db';
import { depositPaymentMismatch } from '@intelliflow/domain';
import type {
  SetupInstalmentRepository,
  SetupInstalmentSpec,
  SetupInstalmentRecord,
  SetupInstalmentStatus,
} from '@intelliflow/application';

type DbStatus = 'DUE' | 'PAID' | 'OVERDUE';

const TO_DB: Record<SetupInstalmentStatus, DbStatus> = {
  due: 'DUE',
  paid: 'PAID',
  overdue: 'OVERDUE',
};

const FROM_DB: Record<DbStatus, SetupInstalmentStatus> = {
  DUE: 'due',
  PAID: 'paid',
  OVERDUE: 'overdue',
};

export class PrismaSetupInstalmentRepository implements SetupInstalmentRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createForOpportunity(args: {
    opportunityId: string;
    tenantId: string;
    instalments: SetupInstalmentSpec[];
  }): Promise<void> {
    if (args.instalments.length === 0) return;

    await this.prisma.setupInstalment.createMany({
      data: args.instalments.map((inst) => ({
        opportunityId: args.opportunityId,
        tenantId: args.tenantId,
        n: inst.n,
        amountCents: inst.amountCents,
        currency: inst.currency,
        status: TO_DB[inst.status],
        dueAt: inst.dueAt,
      })),
      // Idempotent: a retried deal-won closure skips already-created instalments
      // (the @@unique([opportunityId, n]) constraint backs this).
      skipDuplicates: true,
    });
  }

  async findByOpportunity(
    opportunityId: string,
    tenantId: string
  ): Promise<SetupInstalmentRecord[]> {
    const rows = await this.prisma.setupInstalment.findMany({
      where: { opportunityId, tenantId },
      orderBy: { n: 'asc' },
    });

    return rows.map((row) => ({
      n: row.n,
      amountCents: row.amountCents,
      currency: row.currency,
      status: FROM_DB[row.status as DbStatus],
      dueAt: row.dueAt,
      paidAt: row.paidAt,
      stripeInvoiceId: row.stripeInvoiceId,
      invoiceFinalizedAt: row.invoiceFinalizedAt,
      hostedInvoiceUrl: row.hostedInvoiceUrl,
      authorisedAt: row.authorisedAt,
      authorisedAmountCents: row.authorisedAmountCents,
      authorisedCurrency: row.authorisedCurrency,
      authorisedCustomerEmail: row.authorisedCustomerEmail,
      authorisedCustomerId: row.authorisedCustomerId,
    }));
  }

  async setStripeInvoiceId(args: {
    opportunityId: string;
    tenantId: string;
    n: number;
    stripeInvoiceId: string;
    hostedInvoiceUrl?: string | null;
  }): Promise<void> {
    // Scope the write by tenant too: updateMany lets us add the tenantId guard
    // that the (opportunityId, n) unique key alone would not enforce. Only stamp
    // the hosted URL when the caller supplies it (undefined = leave untouched).
    await this.prisma.setupInstalment.updateMany({
      where: { opportunityId: args.opportunityId, tenantId: args.tenantId, n: args.n },
      data: {
        stripeInvoiceId: args.stripeInvoiceId,
        ...(args.hostedInvoiceUrl !== undefined ? { hostedInvoiceUrl: args.hostedInvoiceUrl } : {}),
      },
    });
  }

  async recordAuthorisedCustomer(args: {
    opportunityId: string;
    tenantId: string;
    email: string;
    customerId: string;
  }): Promise<void> {
    await this.prisma.setupInstalment.updateMany({
      where: {
        opportunityId: args.opportunityId,
        tenantId: args.tenantId,
        authorisedCustomerEmail: args.email,
        authorisedCustomerId: null,
      },
      data: { authorisedCustomerId: args.customerId },
    });
  }

  async markInvoiceFinalized(args: {
    stripeInvoiceId: string;
    finalizedAt: Date;
    hostedInvoiceUrl: string | null;
  }): Promise<{ opportunityId: string; tenantId: string; tenantSlug: string | null } | null> {
    const row = await this.prisma.setupInstalment.findFirst({
      where: { stripeInvoiceId: args.stripeInvoiceId },
      select: {
        opportunityId: true,
        tenantId: true,
        opportunity: { select: { tenantSlug: true } },
      },
    });
    if (!row) return null;
    // The first finalisation time stands; a redelivered event only refreshes the URL.
    await this.prisma.setupInstalment.updateMany({
      where: { stripeInvoiceId: args.stripeInvoiceId, invoiceFinalizedAt: null },
      data: { invoiceFinalizedAt: args.finalizedAt },
    });
    if (args.hostedInvoiceUrl) {
      await this.prisma.setupInstalment.updateMany({
        where: { stripeInvoiceId: args.stripeInvoiceId },
        data: { hostedInvoiceUrl: args.hostedInvoiceUrl },
      });
    }
    return {
      opportunityId: row.opportunityId,
      tenantId: row.tenantId,
      tenantSlug: row.opportunity?.tenantSlug ?? null,
    };
  }

  async markPaidByStripeInvoiceId(args: {
    stripeInvoiceId: string;
    paidAt: Date;
    amountPaidCents?: number | null;
    currency?: string | null;
    paymentRef?: string | null;
  }): Promise<{ opportunityId: string; tenantId: string; tenantSlug: string | null } | null> {
    // Resolve the row first (the invoice id is globally @unique) to return the
    // identifiers + portal slug the caller needs to re-push the paid set. Null
    // when the invoice is not a setup-fee instalment (no throw).
    const row = await this.prisma.setupInstalment.findFirst({
      where: { stripeInvoiceId: args.stripeInvoiceId },
      select: {
        n: true,
        amountCents: true,
        currency: true,
        opportunityId: true,
        tenantId: true,
        opportunity: {
          select: {
            tenantSlug: true,
            stage: true,
            release: { select: { depositInvoiceRef: true } },
          },
        },
      },
    });
    if (!row) return null;
    const markPaid = this.prisma.setupInstalment.updateMany({
      where: { stripeInvoiceId: args.stripeInvoiceId },
      data: { status: TO_DB.paid, paidAt: args.paidAt },
    });
    // Instalment 1 is the deposit: it counts only when it matches its invoice.
    if (row.n !== 1) {
      await markPaid;
    } else if (!(await this.recordDeposit(row, args, markPaid))) {
      return null;
    }
    return {
      opportunityId: row.opportunityId,
      tenantId: row.tenantId,
      tenantSlug: row.opportunity?.tenantSlug ?? null,
    };
  }

  /**
   * Match the deposit and store its payment reference, then ask for the release gate to run.
   * A mismatch leaves the instalment unpaid and asks FIN-02 to check it.
   */
  private async recordDeposit(
    row: {
      amountCents: number;
      currency: string;
      opportunityId: string;
      tenantId: string;
      opportunity: {
        stage: string;
        release: { depositInvoiceRef: string | null } | null;
      } | null;
    },
    args: {
      stripeInvoiceId: string;
      paidAt: Date;
      amountPaidCents?: number | null;
      currency?: string | null;
      paymentRef?: string | null;
    },
    markPaid: ReturnType<PrismaClient['setupInstalment']['updateMany']>
  ): Promise<boolean> {
    const { opportunityId, tenantId } = row;
    const wrong = depositPaymentMismatch({
      expected: {
        amountCents: row.amountCents,
        currency: row.currency,
        invoiceRef: row.opportunity?.release?.depositInvoiceRef,
      },
      paid: {
        invoiceId: args.stripeInvoiceId,
        amountCents: args.amountPaidCents ?? null,
        currency: args.currency ?? null,
      },
    });
    const event = (eventType: string, payload: Record<string, string>) =>
      this.prisma.domainEvent.create({
        data: {
          eventType,
          aggregateType: 'Opportunity',
          aggregateId: opportunityId,
          payload: { opportunityId, tenantId, ...payload },
          metadata: { tenantId, correlationId: randomUUID(), version: '1.0' },
          tenantId,
        },
      });

    if (wrong.length > 0) {
      const detail = `Invoice ${args.stripeInvoiceId} does not match the deposit: ${wrong.join(', ')}.`;
      const asked = await this.prisma.activityEvent.findFirst({
        where: { opportunityId, tenantId, description: detail },
        select: { id: true },
      });
      if (asked) return false;
      await this.prisma.$transaction([
        this.prisma.activityEvent.create({
          data: {
            type: 'SYSTEM',
            title: 'Deposit needs a finance check',
            description: detail,
            opportunityId,
            tenantId,
          },
        }),
        event('finance.deposit_check_requested', {
          invoiceId: args.stripeInvoiceId,
          mismatch: wrong.join(', '),
        }),
      ]);
      return false;
    }

    const deposit = {
      depositInvoiceRef: args.stripeInvoiceId,
      depositPaymentRef: args.paymentRef ?? args.stripeInvoiceId,
      depositAmountCents: row.amountCents,
      depositConfirmedAt: args.paidAt,
    };
    await this.prisma.$transaction([
      markPaid,
      this.prisma.dealRelease.upsert({
        where: { opportunityId },
        create: { ...deposit, opportunityId, tenantId },
        update: deposit,
      }),
      // Only a won deal has anything to release.
      ...(row.opportunity?.stage === 'CLOSED_WON'
        ? [event('opportunity.release_requested', {})]
        : []),
    ]);
    return true;
  }
}
