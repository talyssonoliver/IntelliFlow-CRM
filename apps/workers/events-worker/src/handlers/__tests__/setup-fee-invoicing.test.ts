import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { StripeAdapter } from '@intelliflow/adapters';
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
    invoiceFinalizedAt: Date | null;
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
    invoiceFinalizedAt: null,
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
  _finalized: ReturnType<typeof vi.fn>;
} {
  const setInvoice = vi.fn(async () => {});
  const setCustomer = vi.fn(async () => {});
  const recordCustomer = vi.fn(async () => {});
  const finalized = vi.fn(async () => null);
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
      markInvoiceFinalized: finalized,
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
    _finalized: finalized,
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
    expect(deps._finalized).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeInvoiceId: 'in_1',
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
        makeInstalment({ n: 2, stripeInvoiceId: 'in_existing', invoiceFinalizedAt: new Date() }),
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

describe('invoiceSetupInstalments, repeats and crashes', () => {
  const ids = { opportunityId: 'opp_1', tenantId: 't_1' };

  it('setup-fee-invoicing.passes-stripe-idempotency-key-per-opportunity-instalment', async () => {
    const deps = makeDeps({ instalmentRows: [makeInstalment(), makeInstalment({ n: 2 })] });

    await invoiceSetupInstalments(deps, ids);

    const keys = (fn: unknown, arg: number) =>
      (fn as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[arg].idempotencyKey);
    expect(keys(deps.billing.createInvoice, 0)).toEqual(['setup-fee:opp_1:1', 'setup-fee:opp_1:2']);
    expect(keys(deps.billing.createInvoiceItem, 0)).toEqual([
      'setup-fee:opp_1:1:item',
      'setup-fee:opp_1:2:item',
    ]);
    expect(keys(deps.billing.finalizeInvoice, 1)).toEqual([
      'setup-fee-finalize:in_1',
      'setup-fee-finalize:in_2',
    ]);
  });

  it('sends the same create parameters on a retry days later', async () => {
    const row = makeInstalment({ dueAt: new Date('2026-06-22T00:00:00.000Z') });
    const sent = [];
    for (const today of ['2026-06-08', '2026-06-12']) {
      const deps = makeDeps({ instalmentRows: [row] });
      deps.now = () => new Date(today);
      await invoiceSetupInstalments(deps, ids);
      sent.push((deps.billing.createInvoice as ReturnType<typeof vi.fn>).mock.calls[0][0]);
    }
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]).toMatchObject({ daysUntilDue: 14, autoAdvance: false });
  });

  it('setup-fee-invoicing.stores-invoice-id-before-finalize', async () => {
    // First run: the worker dies at finalize.
    const rows = [makeInstalment()];
    const first = makeDeps({
      instalmentRows: rows,
      billing: {
        finalizeInvoice: vi.fn(async () => {
          throw new Error('worker killed');
        }),
      },
    });
    await invoiceSetupInstalments(first, ids);
    expect(first._setInvoice).toHaveBeenCalledWith(
      expect.objectContaining({ n: 1, stripeInvoiceId: 'in_1' })
    );
    expect(first._finalized).not.toHaveBeenCalled();

    // Second run reads the stored id: finalise only, nothing is created again.
    const second = makeDeps({ instalmentRows: [makeInstalment({ stripeInvoiceId: 'in_1' })] });
    const r = await invoiceSetupInstalments(second, ids);

    expect(r).toEqual({ invoiced: 1 });
    expect(second.billing.createInvoice).not.toHaveBeenCalled();
    expect(second.billing.createInvoiceItem).not.toHaveBeenCalled();
    expect(second.billing.finalizeInvoice).toHaveBeenCalledWith('in_1', {
      autoAdvance: true,
      idempotencyKey: 'setup-fee-finalize:in_1',
    });
    expect(second._finalized).toHaveBeenCalledWith(
      expect.objectContaining({ stripeInvoiceId: 'in_1' })
    );
  });

  it('stores no id for a draft that never got its line', async () => {
    const deps = makeDeps({
      billing: { createInvoiceItem: vi.fn(async () => fail('card_declined')) },
    });

    await expect(invoiceSetupInstalments(deps, ids)).resolves.toEqual({ invoiced: 0 });
    expect(deps._setInvoice).not.toHaveBeenCalled();
    expect(deps.billing.finalizeInvoice).not.toHaveBeenCalled();
  });
});

describe('invoiceSetupInstalments against the real Stripe adapter', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('sends a draft, a line attached to it, then finalize, each with its key', async () => {
    const requests: { path: string; key: string | undefined; body: Record<string, string> }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: { headers: Record<string, string>; body?: string }) => {
        requests.push({
          path: new URL(url).pathname,
          key: init.headers['Idempotency-Key'],
          body: Object.fromEntries(new URLSearchParams(init.body)),
        });
        return new Response(JSON.stringify({ id: 'in_9' }), { status: 200 });
      })
    );
    const deps = makeDeps();
    deps.billing = new StripeAdapter({ secretKey: 'x'.repeat(8) });

    await invoiceSetupInstalments(deps, { opportunityId: 'opp_1', tenantId: 't_1' });

    expect(requests.map((r) => [r.path, r.key])).toEqual([
      ['/v1/invoices', 'setup-fee:opp_1:1'],
      ['/v1/invoice_items', 'setup-fee:opp_1:1:item'],
      ['/v1/invoices/in_9/finalize', 'setup-fee-finalize:in_9'],
    ]);
    expect(requests[0].body).toMatchObject({ customer: 'cus_opp', auto_advance: 'false' });
    expect(requests[1].body).toMatchObject({
      invoice: 'in_9',
      amount: '16700',
      currency: 'gbp',
    });
    expect(requests[2].body).toEqual({ auto_advance: 'true' });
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
