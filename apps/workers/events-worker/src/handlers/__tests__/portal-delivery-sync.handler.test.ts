import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  createPortalDeliverySyncHandler,
  type PortalDeliverySyncHandlerDeps,
} from '../portal-delivery-sync.handler';
import type { OutboxEvent } from '../../outbox/event-dispatcher';

const OPP = 'opp_1';
const TENANT = 'tenant_1';

function makeEvent(overrides: Record<string, unknown> = {}): OutboxEvent {
  return {
    id: 'evt_1',
    eventType: 'opportunity.deal_won_enriched',
    aggregateId: OPP,
    payload: {
      opportunityId: OPP,
      tenantId: TENANT,
      closedAt: '2026-06-01T00:00:00.000Z',
      opportunityName: 'Acme Deal',
      ...overrides,
    },
  } as unknown as OutboxEvent;
}

/** Every condition of the release gate recorded; the deposit equals instalment 1. */
const RELEASE = {
  tenantId: TENANT,
  acceptanceRef: 'msg-1',
  proposalVersion: 'v2',
  acceptedAt: new Date('2026-05-28T00:00:00.000Z'),
  contractDocumentRef: 'doc-1',
  termsVersion: 'terms-1',
  clientSignedAt: new Date('2026-05-29T00:00:00.000Z'),
  countersignedAt: new Date('2026-05-30T00:00:00.000Z'),
  depositInvoiceRef: 'in_1',
  depositPaymentRef: 'pay-1',
  depositAmountCents: 16700,
  depositConfirmedAt: new Date('2026-05-31T00:00:00.000Z'),
  startUnpaidApprovalId: null,
  blockedReason: null,
  releasedAt: null,
};

/** A won deal of TENANT, as the routing query returns it. */
function wonDeal(over: Record<string, unknown>) {
  return { tenantId: TENANT, stage: 'CLOSED_WON', ...over };
}

function makeDeps(): {
  findRelease: ReturnType<typeof vi.fn>;
  upsertRelease: ReturnType<typeof vi.fn>;
  claimRelease: ReturnType<typeof vi.fn>;
  createActivity: ReturnType<typeof vi.fn>;
  createEvent: ReturnType<typeof vi.fn>;
  deps: PortalDeliverySyncHandlerDeps;
  findUnique: ReturnType<typeof vi.fn>;
  findByOpportunity: ReturnType<typeof vi.fn>;
  provisionTenant: ReturnType<typeof vi.fn>;
  pushDelivery: ReturnType<typeof vi.fn>;
} {
  const findUnique = vi.fn().mockResolvedValue(
    wonDeal({
      tenantSlug: 'acme',
      deliveryTier: 'CORE',
      name: 'Acme Opportunity',
      account: { name: 'Acme Ltd' },
      contact: { email: 'owner@acme.com' },
    })
  );
  const findRelease = vi.fn().mockResolvedValue(RELEASE);
  const upsertRelease = vi.fn().mockResolvedValue({});
  const claimRelease = vi.fn().mockResolvedValue({ count: 1 });
  const createActivity = vi.fn().mockResolvedValue({});
  const createEvent = vi.fn().mockResolvedValue({});
  const findByOpportunity = vi.fn().mockResolvedValue([
    {
      n: 1,
      amountCents: 16700,
      currency: 'GBP',
      status: 'due',
      dueAt: new Date('2026-06-01T00:00:00.000Z'),
      paidAt: null,
    },
    {
      n: 2,
      amountCents: 16700,
      currency: 'GBP',
      status: 'paid',
      dueAt: new Date('2026-06-08T00:00:00.000Z'),
      paidAt: new Date('2026-06-08T09:00:00.000Z'),
    },
  ]);
  const provisionTenant = vi.fn().mockResolvedValue({ isFailure: false });
  const pushDelivery = vi.fn().mockResolvedValue({ isFailure: false });

  const deps: PortalDeliverySyncHandlerDeps = {
    prisma: {
      opportunity: { findUnique },
      dealRelease: { findUnique: findRelease, upsert: upsertRelease, updateMany: claimRelease },
      activityEvent: { create: createActivity },
      domainEvent: { create: createEvent },
    } as any,
    setupInstalments: { findByOpportunity } as any,
    portalSync: { provisionTenant, pushDelivery } as any,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
  return {
    deps,
    findUnique,
    findByOpportunity,
    provisionTenant,
    pushDelivery,
    findRelease,
    upsertRelease,
    claimRelease,
    createActivity,
    createEvent,
  };
}

describe('createPortalDeliverySyncHandler', () => {
  let h: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    h = makeDeps();
  });

  it('provisions then pushes for a portal deal', async () => {
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());

    expect(h.provisionTenant).toHaveBeenCalledWith({
      slug: 'acme',
      name: 'Acme Ltd',
      authorizedEmails: ['owner@acme.com'],
      crmDealId: OPP,
      sourceLeadId: OPP,
    });

    const pushArg = h.pushDelivery.mock.calls[0][0];
    expect(pushArg.slug).toBe('acme');
    expect(pushArg.tier).toBe('core'); // DB 'CORE' -> api 'core'
    expect(pushArg.phase).toBe('pending_onboarding');
    // The later of the two signatures, not the close date carried by the event.
    expect(pushArg.signedAt).toBe('2026-05-30T00:00:00.000Z');
    expect(pushArg.crmDealId).toBe(OPP);
    expect(pushArg.setupInstalments).toHaveLength(2);
    expect(pushArg.setupInstalments[0]).toEqual({
      n: 1,
      amountCents: 16700,
      currency: 'GBP',
      status: 'due',
      dueAt: '2026-06-01T00:00:00.000Z',
      paidAt: null,
    });
    expect(pushArg.setupInstalments[1].paidAt).toBe('2026-06-08T09:00:00.000Z');
  });

  it('provisions before pushing (order)', async () => {
    const order: string[] = [];
    h.provisionTenant.mockImplementation(async () => {
      order.push('provision');
      return { isFailure: false };
    });
    h.pushDelivery.mockImplementation(async () => {
      order.push('push');
      return { isFailure: false };
    });
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());
    expect(order).toEqual(['provision', 'push']);
  });

  it('skips entirely when the opportunity has no tenantSlug (not a portal deal)', async () => {
    h.findUnique.mockResolvedValue(
      wonDeal({
        tenantSlug: null,
        deliveryTier: null,
        name: 'X',
        account: null,
        contact: { email: 'x@y.com' },
      })
    );
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());
    expect(h.provisionTenant).not.toHaveBeenCalled();
    expect(h.pushDelivery).not.toHaveBeenCalled();
  });

  it('skips when the opportunity row is not found', async () => {
    h.findUnique.mockResolvedValue(null);
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());
    expect(h.provisionTenant).not.toHaveBeenCalled();
  });

  it('skips (no provision/push) when there is no contact email to own the portal', async () => {
    h.findUnique.mockResolvedValue(
      wonDeal({
        tenantSlug: 'acme',
        deliveryTier: 'CORE',
        name: 'Acme',
        account: { name: 'Acme Ltd' },
        contact: null,
      })
    );
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());
    expect(h.provisionTenant).not.toHaveBeenCalled();
    expect(h.pushDelivery).not.toHaveBeenCalled();
    expect(h.deps.logger.error).toHaveBeenCalled();
  });

  it('warns and skips when opportunityId/tenantId are missing', async () => {
    const event = makeEvent({ opportunityId: undefined, tenantId: undefined });
    // aggregateId still supplies opportunityId, so blank that too:
    (event as any).aggregateId = '';
    await createPortalDeliverySyncHandler(h.deps)(event);
    expect(h.findUnique).not.toHaveBeenCalled();
    expect(h.deps.logger.warn).toHaveBeenCalled();
  });

  it('falls back to opportunity name then slug when account name is absent', async () => {
    h.findUnique.mockResolvedValue(
      wonDeal({
        tenantSlug: 'acme',
        deliveryTier: null,
        name: 'Opp Name',
        account: null,
        contact: { email: 'o@a.com' },
      })
    );
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());
    expect(h.provisionTenant.mock.calls[0][0].name).toBe('Opp Name');
    // deliveryTier null -> tier omitted
    expect(h.pushDelivery.mock.calls[0][0].tier).toBeUndefined();
  });

  it('pushes an empty instalment array when none are persisted', async () => {
    h.findByOpportunity.mockResolvedValue([]);
    await createPortalDeliverySyncHandler(h.deps)(makeEvent());
    expect(h.pushDelivery.mock.calls[0][0].setupInstalments).toEqual([]);
  });

  it('throws (for outbox retry) when provisioning fails', async () => {
    h.provisionTenant.mockResolvedValue({ isFailure: true, error: { message: 'HTTP 500' } });
    await expect(createPortalDeliverySyncHandler(h.deps)(makeEvent())).rejects.toThrow(
      /provision failed/
    );
    expect(h.pushDelivery).not.toHaveBeenCalled();
  });

  it('throws (for outbox retry) when the delivery push fails', async () => {
    h.pushDelivery.mockResolvedValue({ isFailure: true, error: { message: 'HTTP 404' } });
    await expect(createPortalDeliverySyncHandler(h.deps)(makeEvent())).rejects.toThrow(
      /delivery push failed/
    );
  });

  it('uses aggregateId as the opportunityId when payload omits it', async () => {
    const event = makeEvent({ opportunityId: undefined });
    await createPortalDeliverySyncHandler(h.deps)(event);
    expect(h.findUnique.mock.calls[0][0].where.id).toBe(OPP);
  });

  it('fires setup-fee invoicing after a successful push', async () => {
    const invoiceSetupFee = vi.fn().mockResolvedValue(undefined);
    await createPortalDeliverySyncHandler({ ...h.deps, invoiceSetupFee })(makeEvent());
    expect(h.pushDelivery).toHaveBeenCalled();
    expect(invoiceSetupFee).toHaveBeenCalledWith({ opportunityId: OPP, tenantId: TENANT });
  });

  it('a throwing invoiceSetupFee never undoes the already-succeeded provision + push', async () => {
    const invoiceSetupFee = vi.fn().mockRejectedValue(new Error('stripe down'));
    await expect(
      createPortalDeliverySyncHandler({ ...h.deps, invoiceSetupFee })(makeEvent())
    ).resolves.toBeUndefined();
    expect(h.provisionTenant).toHaveBeenCalled();
    expect(h.pushDelivery).toHaveBeenCalled();
  });
});

describe('release gate (LAOS WP-W1-05)', () => {
  let h: ReturnType<typeof makeDeps>;
  let invoiceSetupFee: ReturnType<typeof vi.fn>;
  const run = () =>
    createPortalDeliverySyncHandler({ ...h.deps, invoiceSetupFee: invoiceSetupFee as any })(
      makeEvent()
    );

  beforeEach(() => {
    h = makeDeps();
    invoiceSetupFee = vi.fn().mockResolvedValue(undefined);
  });

  function expectHeld() {
    expect(h.provisionTenant).not.toHaveBeenCalled();
    expect(h.pushDelivery).not.toHaveBeenCalled();
  }

  const emitted = () => h.createEvent.mock.calls.map((c) => c[0].data);

  it('requests the deposit invoice with amount and terms version', async () => {
    h.findRelease.mockResolvedValue({
      ...RELEASE,
      depositInvoiceRef: null,
      depositPaymentRef: null,
      depositConfirmedAt: null,
    });
    await run();

    expect(emitted()).toEqual([
      expect.objectContaining({
        eventType: 'finance.deposit_invoice_requested',
        payload: expect.objectContaining({
          amountCents: 16700,
          currency: 'GBP',
          termsVersion: 'terms-1',
        }),
      }),
    ]);
  });

  it('the released event carries the deposit reference, once', async () => {
    await run();
    expect(emitted()).toEqual([
      expect.objectContaining({
        eventType: 'opportunity.released',
        payload: expect.objectContaining({ depositPaymentRef: 'pay-1', basis: 'complete' }),
      }),
    ]);

    h.createEvent.mockClear();
    h.findRelease.mockResolvedValue({ ...RELEASE, releasedAt: new Date() });
    await run();
    expect(h.createEvent).not.toHaveBeenCalled();
  });

  it('holds a won deal with no release record, shows why, and raises no invoice', async () => {
    h.findRelease.mockResolvedValue(null);
    await run();

    expectHeld();
    expect(invoiceSetupFee).not.toHaveBeenCalled();
    const note = h.createActivity.mock.calls[0][0].data;
    expect(note).toMatchObject({ opportunityId: OPP, tenantId: TENANT, type: 'SYSTEM' });
    expect(note.description).toContain('client signature');
    expect(h.upsertRelease.mock.calls[0][0].update.blockedReason).toBe(note.description);
  });

  it('holds without a signature', async () => {
    h.findRelease.mockResolvedValue({ ...RELEASE, countersignedAt: null });
    await run();

    expectHeld();
    expect(invoiceSetupFee).not.toHaveBeenCalled();
    expect(h.createActivity.mock.calls[0][0].data.description).toContain('countersignature');
  });

  it('holds without the deposit, and still raises the deposit invoice', async () => {
    h.findRelease.mockResolvedValue({ ...RELEASE, depositPaymentRef: null });
    await run();

    expectHeld();
    expect(invoiceSetupFee).toHaveBeenCalledWith({
      opportunityId: OPP,
      tenantId: TENANT,
      onlyInstalment: 1,
    });
  });

  it('holds when the recorded deposit differs from the invoiced amount', async () => {
    h.findRelease.mockResolvedValue({ ...RELEASE, depositAmountCents: 100 });
    await run();

    expectHeld();
    expect(h.createActivity.mock.calls[0][0].data.description).toContain(
      'deposit amount matching the invoice'
    );
  });

  it('does not repeat an unchanged reason on the deal', async () => {
    h.findRelease.mockResolvedValue({
      ...RELEASE,
      depositPaymentRef: null,
      blockedReason: 'Client portal held. Not recorded: deposit payment reference.',
    });
    await run();

    expectHeld();
    expect(h.createActivity).not.toHaveBeenCalled();
  });

  it('releases on an owner start-unpaid approval id, records the id and shows not signed', async () => {
    h.findRelease.mockResolvedValue({ tenantId: TENANT, startUnpaidApprovalId: 'owner-ok-7' });
    await run();

    expect(h.provisionTenant).toHaveBeenCalled();
    expect(h.pushDelivery.mock.calls[0][0].signedAt).toBeNull();
    expect(h.pushDelivery.mock.calls[0][0]).not.toHaveProperty('signatureRef');
    expect(invoiceSetupFee).not.toHaveBeenCalled(); // no contract, no invoice
    expect(h.createActivity.mock.calls[0][0].data.description).toContain('owner-ok-7');
    expect(h.upsertRelease.mock.calls[0][0].update).toMatchObject({
      releaseBasis: 'start_unpaid',
      blockedReason: null,
    });
  });

  it('marks the approval as used before the portal opens', async () => {
    h.findRelease.mockResolvedValue({ tenantId: TENANT, startUnpaidApprovalId: 'owner-ok-7' });
    await run();
    expect(h.claimRelease).toHaveBeenCalledWith({
      where: {
        opportunityId: OPP,
        tenantId: TENANT,
        startUnpaidApprovalId: 'owner-ok-7',
        releasedAt: null,
      },
      data: { releaseBasis: 'start_unpaid' },
    });
    expect(h.claimRelease.mock.invocationCallOrder[0]).toBeLessThan(
      h.provisionTenant.mock.invocationCallOrder[0]!
    );
  });

  it('opens nothing when the approval was withdrawn after it was read', async () => {
    h.findRelease.mockResolvedValue({ tenantId: TENANT, startUnpaidApprovalId: 'owner-ok-7' });
    h.claimRelease.mockResolvedValue({ count: 0 });
    await expect(run()).rejects.toThrow('approval changed');
    expect(h.provisionTenant).not.toHaveBeenCalled();
    expect(h.pushDelivery).not.toHaveBeenCalled();
    expect(h.upsertRelease).not.toHaveBeenCalled();
  });

  it('needs no approval for a complete deal, or for one that is released already', async () => {
    await run();
    h.findRelease.mockResolvedValue({
      tenantId: TENANT,
      startUnpaidApprovalId: 'owner-ok-7',
      releasedAt: new Date(),
    });
    await run();
    expect(h.claimRelease).not.toHaveBeenCalled();
    expect(h.pushDelivery).toHaveBeenCalledTimes(2);
  });

  it('names the filed contract behind the signature date it pushes', async () => {
    await run();
    expect(h.pushDelivery.mock.calls[0][0]).toMatchObject({
      signedAt: '2026-05-30T00:00:00.000Z',
      signatureRef: 'doc-1',
    });
    expect(invoiceSetupFee).toHaveBeenCalledWith({ opportunityId: OPP, tenantId: TENANT });
  });

  it("ignores another tenant's release record", async () => {
    h.findRelease.mockResolvedValue({ ...RELEASE, tenantId: 'tenant_other' });
    await run();
    expectHeld();
  });

  it.each([
    ['a deal that is not won', { stage: 'NEGOTIATION' }],
    ["another tenant's deal", { tenantId: 'tenant_other' }],
  ])('releases nothing for %s', async (_label, over) => {
    h.findUnique.mockResolvedValue(
      wonDeal({ tenantSlug: 'acme', contact: { email: 'o@a.com' }, ...over })
    );
    await run();
    expectHeld();
    expect(h.findRelease).not.toHaveBeenCalled();
  });

  it('throws for a retry, releasing nothing, when the record cannot be read', async () => {
    h.findRelease.mockRejectedValue(new Error('db down'));
    await expect(run()).rejects.toThrow('db down');
    expectHeld();
  });

  it('a later run after release neither rewinds the phase nor releases twice', async () => {
    h.findRelease.mockResolvedValue({ ...RELEASE, releasedAt: new Date() });
    await run();

    expect(h.pushDelivery.mock.calls[0][0].phase).toBeUndefined();
    expect(h.createActivity).not.toHaveBeenCalled();
    expect(h.upsertRelease).not.toHaveBeenCalled();
  });
});
