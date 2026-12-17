import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  invoiceSetupInstalments,
  type SetupFeeInvoicingDeps,
  type OpportunityCustomerLink,
} from '../setup-fee-invoicing';

const NOW = new Date('2026-06-08T00:00:00.000Z');

function ok<T>(value: T) {
  return { isFailure: false, value };
}
function fail(message: string) {
  return { isFailure: true, error: { message } };
}

function makeInstalment(
  over: Partial<{
    n: number;
    amountCents: number;
    currency: string;
    status: 'due' | 'paid' | 'overdue';
    dueAt: Date | null;
    stripeInvoiceId: string | null;
    authorisedAt: Date | null;
    authorisedAmountCents: number | null;
    authorisedCurrency: string | null;
    authorisedCustomerEmail: string | null;
    authorisedCustomerId: string | null;
  }> = {}
) {
  return {
    authorisedAt: NOW,
    authorisedAmountCents: over.amountCents ?? 16700,
    authorisedCurrency: over.currency ?? 'GBP',
    authorisedCustomerEmail: 'a@b.co',
    authorisedCustomerId: 'cus_opp',
    n: 1,
    amountCents: 16700,
    currency: 'GBP',
    status: 'due' as const,
    dueAt: NOW,
    stripeInvoiceId: null,
    ...over,
  };
}

function makeDeps(
  over: {
    instalmentRows?: ReturnType<typeof makeInstalment>[];
    link?: OpportunityCustomerLink | null;
    billing?: Partial<SetupFeeInvoicingDeps['billing']>;
  } = {}
): SetupFeeInvoicingDeps & {
  _setInvoice: ReturnType<typeof vi.fn>;
  _setCustomer: ReturnType<typeof vi.fn>;
  _recordCustomer: ReturnType<typeof vi.fn>;
} {
  const setInvoice = vi.fn(async () => {});
  const setCustomer = vi.fn(async () => {});
  const recordCustomer = vi.fn(async () => {});
  let invoiceSeq = 0;
  const billing: SetupFeeInvoicingDeps['billing'] = {
    createCustomer: vi.fn(async () => ok({ id: 'cus_new' })),
    createInvoiceItem: vi.fn(async () => ok({ id: 'ii_x' })),
    createInvoice: vi.fn(async () => ok({ id: `in_${++invoiceSeq}` })),
    finalizeInvoice: vi.fn(async (id: string) => ok({ id })),
    ...over.billing,
  };
  return {
    instalments: {
      findByOpportunity: vi.fn(async () => over.instalmentRows ?? [makeInstalment()]),
      setStripeInvoiceId: setInvoice,
      recordAuthorisedCustomer: recordCustomer,
    },
    customers: {
      getLink: vi.fn(async () =>
        over.link === undefined
          ? {
              stripeCustomerId: 'cus_opp',
              email: 'a@b.co',
              name: 'Acme',
            }
          : over.link
      ),
      setStripeCustomerId: setCustomer,
    },
    billing,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    now: () => NOW,
    _setInvoice: setInvoice,
    _setCustomer: setCustomer,
    _recordCustomer: recordCustomer,
  };
}

const ARGS = { opportunityId: 'opp_1', tenantId: 'ten_1' };

describe('invoiceSetupInstalments', () => {
  beforeEach(() => vi.clearAllMocks());

  it('invoices each DUE un-invoiced instalment and stores its invoice id', async () => {
    const deps = makeDeps({
      instalmentRows: [
        makeInstalment({ n: 1 }),
        makeInstalment({ n: 2 }),
        makeInstalment({ n: 3 }),
      ],
    });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(3);
    expect(deps.billing.createInvoiceItem).toHaveBeenCalledTimes(3);
    expect(deps.billing.createInvoice).toHaveBeenCalledTimes(3);
    expect(deps.billing.finalizeInvoice).toHaveBeenCalledTimes(3);
    expect(deps._setInvoice).toHaveBeenCalledTimes(3);
    expect(deps._setInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ opportunityId: 'opp_1', tenantId: 'ten_1', n: 1 })
    );
  });

  it('captures the finalized invoice hosted URL and stores it for the portal Pay button', async () => {
    const deps = makeDeps({
      instalmentRows: [makeInstalment({ n: 1 })],
      billing: {
        finalizeInvoice: vi.fn(async (id: string) =>
          ok({ id, hostedInvoiceUrl: `https://invoice.stripe.com/i/${id}` })
        ),
      },
    });
    await invoiceSetupInstalments(deps, ARGS);
    expect(deps._setInvoice).toHaveBeenCalledWith(
      expect.objectContaining({
        n: 1,
        hostedInvoiceUrl: expect.stringContaining('invoice.stripe.com'),
      })
    );
  });

  it('uses the authorised customer (no create)', async () => {
    const deps = makeDeps();

    await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

    expect(deps.billing.createCustomer).not.toHaveBeenCalled();
    expect(deps._setCustomer).not.toHaveBeenCalled();
    expect(deps.billing.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_opp' })
    );
  });

  it('setup-fee-invoicing.requires-owner-authorisation-record', async () => {
    const unauthorised = [
      { authorisedAt: null, authorisedAmountCents: null, authorisedCurrency: null },
      { authorisedAmountCents: 100 },
      { authorisedCurrency: 'USD' },
    ];
    for (const over of unauthorised) {
      const deps = makeDeps({ instalmentRows: [makeInstalment(over)] });

      const r = await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

      expect(r).toEqual({ invoiced: 0 });
      expect(deps.billing.createCustomer).not.toHaveBeenCalled();
      expect(deps.billing.createInvoiceItem).not.toHaveBeenCalled();
      expect(deps.billing.createInvoice).not.toHaveBeenCalled();
    }
  });

  it('setup-fee-invoicing.no-deal-owner-customer-fallback', async () => {
    // A deal owner with their own Stripe customer is not even read.
    const link = {
      stripeCustomerId: null,
      ownerStripeCustomerId: 'cus_owner',
      email: 'A@B.co ',
      name: 'Acme',
    } as OpportunityCustomerLink;
    const deps = makeDeps({
      link,
      instalmentRows: [makeInstalment({ authorisedCustomerId: null })],
    });

    await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

    expect(deps.billing.createCustomer).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'a@b.co' })
    );
    expect(deps._recordCustomer).toHaveBeenCalledWith({
      opportunityId: 'opp_1',
      tenantId: 't_1',
      email: 'a@b.co',
      customerId: 'cus_new',
    });
    expect(deps._setCustomer).toHaveBeenCalledWith('opp_1', 'cus_new');
    expect(deps.billing.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_new' })
    );
  });

  it('refuses a client that changed since authorisation', async () => {
    const cases = [
      // another Stripe customer now on the deal
      { link: { stripeCustomerId: 'cus_other', email: 'a@b.co', name: 'Acme' }, over: {} },
      // authorised by email, but the contact email changed
      {
        link: { stripeCustomerId: null, email: 'new@b.co', name: 'Acme' },
        over: { authorisedCustomerId: null },
      },
      // authorised by email, but a customer appeared on the deal from elsewhere
      {
        link: { stripeCustomerId: 'cus_other', email: 'a@b.co', name: 'Acme' },
        over: { authorisedCustomerId: null },
      },
    ];
    for (const c of cases) {
      const deps = makeDeps({ link: c.link, instalmentRows: [makeInstalment(c.over)] });

      const r = await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

      expect(r).toEqual({ invoiced: 0 });
      expect(deps.billing.createCustomer).not.toHaveBeenCalled();
      expect(deps.billing.createInvoice).not.toHaveBeenCalled();
      expect(deps.logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ code: 'invoice_customer_mismatch' }),
        expect.any(String)
      );
    }
  });

  it('restores the authorised customer onto a deal that lost it', async () => {
    const deps = makeDeps({ link: { stripeCustomerId: null, email: null, name: 'Acme' } });

    await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

    expect(deps.billing.createCustomer).not.toHaveBeenCalled();
    expect(deps._setCustomer).toHaveBeenCalledWith('opp_1', 'cus_opp');
  });

  it('is idempotent: skips PAID and already-invoiced instalments', async () => {
    const deps = makeDeps({
      instalmentRows: [
        makeInstalment({ n: 1, status: 'paid' }),
        makeInstalment({ n: 2, stripeInvoiceId: 'in_existing' }),
        makeInstalment({ n: 3 }),
      ],
    });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(1);
    expect(deps.billing.createInvoice).toHaveBeenCalledTimes(1);
  });

  it('no pending instalments → no-op (no customer resolution)', async () => {
    const deps = makeDeps({ instalmentRows: [makeInstalment({ status: 'paid' })] });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(0);
    expect(deps.customers.getLink).not.toHaveBeenCalled();
  });

  it('opportunity not found → no-op', async () => {
    const deps = makeDeps({ link: null });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(0);
    expect(deps.billing.createInvoiceItem).not.toHaveBeenCalled();
  });

  it('customer creation failure → invoices nothing, never throws', async () => {
    const deps = makeDeps({
      instalmentRows: [makeInstalment({ authorisedCustomerId: null })],
      link: { stripeCustomerId: null, email: 'a@b.co', name: 'Acme' },
      billing: { createCustomer: vi.fn(async () => fail('stripe down')) },
    });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(0);
    expect(deps.logger.error).toHaveBeenCalled();
  });

  it('best-effort: one invoice failing does not block the others', async () => {
    let call = 0;
    const deps = makeDeps({
      instalmentRows: [makeInstalment({ n: 1 }), makeInstalment({ n: 2 })],
      billing: {
        createInvoice: vi.fn(async () => {
          call += 1;
          return call === 1 ? fail('boom') : ok({ id: 'in_ok' });
        }),
      },
    });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(1);
    expect(deps._setInvoice).toHaveBeenCalledTimes(1);
  });

  it('computes days_until_due from the instalment due date', async () => {
    const sevenDays = new Date(NOW.getTime() + 7 * 86_400_000);
    const deps = makeDeps({ instalmentRows: [makeInstalment({ n: 2, dueAt: sevenDays })] });
    await invoiceSetupInstalments(deps, ARGS);
    expect(deps.billing.createInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ daysUntilDue: 7 })
    );
  });

  it('swallows unexpected errors (best-effort, never throws)', async () => {
    const deps = makeDeps();
    deps.instalments.findByOpportunity = vi.fn(async () => {
      throw new Error('db exploded');
    });
    const res = await invoiceSetupInstalments(deps, ARGS);
    expect(res.invoiced).toBe(0);
    expect(deps.logger.error).toHaveBeenCalled();
  });
});

describe('invoiceSetupInstalments, deposit only', () => {
  it('bills instalment 1 and leaves the rest of the plan alone', async () => {
    const deps = makeDeps({
      instalmentRows: [makeInstalment({ n: 2 }), makeInstalment({ n: 1 })],
    });
    const res = await invoiceSetupInstalments(deps, { ...ARGS, onlyInstalment: 1 });
    expect(res.invoiced).toBe(1);
    expect(deps.instalments.setStripeInvoiceId).toHaveBeenCalledWith(
      expect.objectContaining({ n: 1 })
    );
  });
});

describe('invoiceSetupInstalments, several instalments authorised before a customer exists', () => {
  it('invoices them all against the one customer it creates', async () => {
    const byEmail = { authorisedCustomerId: null, authorisedCustomerEmail: 'a@b.co' };
    const deps = makeDeps({
      instalmentRows: [1, 2, 3].map((n) => makeInstalment({ n, ...byEmail })),
      link: { stripeCustomerId: null, email: 'a@b.co', name: 'Acme' },
    });

    const res = await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

    expect(res).toEqual({ invoiced: 3 });
    expect(deps.billing.createCustomer).toHaveBeenCalledTimes(1);
  });
});
