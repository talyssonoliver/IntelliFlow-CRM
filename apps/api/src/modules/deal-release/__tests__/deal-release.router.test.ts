/**
 * LAOS WP-W1-05: who may write the release record, what is refused, and the re-run request.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { dealReleaseRouter } from '../deal-release.router';
import { prismaMock, createAdminContext, createTestContext, TEST_UUIDS } from '../../../test/setup';

const mocks = prismaMock as any;
const ID = 'opp-1';

const owner = () =>
  dealReleaseRouter.createCaller(
    createTestContext({
      user: {
        userId: TEST_UUIDS.admin1,
        email: 'ops@leangency.test',
        role: 'ADMIN',
        tenantId: TEST_UUIDS.tenant,
        emailVerified: true,
      },
    }) as any
  );
const tenantAdmin = () => dealReleaseRouter.createCaller(createAdminContext() as any);

beforeEach(() => {
  vi.stubEnv('PLATFORM_ADMIN_EMAILS', 'ops@leangency.test');
  mocks.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(mocks));
  mocks.opportunity.findFirst.mockResolvedValue({ id: ID, stage: 'CLOSED_WON' });
  mocks.dealRelease.findFirst.mockResolvedValue(null);
  mocks.dealRelease.upsert.mockResolvedValue({});
  mocks.dealRelease.create.mockResolvedValue({});
  mocks.dealRelease.updateMany.mockResolvedValue({ count: 1 });
  mocks.setupInstalment.findFirst.mockResolvedValue({ amountCents: 5000 });
  mocks.activityEvent.create.mockResolvedValue({});
  mocks.domainEvent.create.mockResolvedValue({});
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function expectNothingWritten() {
  expect(mocks.dealRelease.upsert).not.toHaveBeenCalled();
  expect(mocks.dealRelease.create).not.toHaveBeenCalled();
  expect(mocks.dealRelease.updateMany).not.toHaveBeenCalled();
  expect(mocks.domainEvent.create).not.toHaveBeenCalled();
}

describe('writes are an allow-list', () => {
  it('refuses a tenant ADMIN who is not on the platform list', async () => {
    await expect(tenantAdmin().record({ opportunityId: ID, termsVersion: 't1' })).rejects.toThrow();
    await expect(
      tenantAdmin().approveStartUnpaid({ opportunityId: ID, approvalId: 'a1' })
    ).rejects.toThrow();
    expectNothingWritten();
  });

  it('refuses everyone when the list is not configured', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    await expect(
      owner().approveStartUnpaid({ opportunityId: ID, approvalId: 'a1' })
    ).rejects.toThrow();
    expectNothingWritten();
  });

  it('refuses a deal outside the caller tenant', async () => {
    mocks.opportunity.findFirst.mockResolvedValue(null);
    await expect(owner().record({ opportunityId: ID, termsVersion: 't1' })).rejects.toThrow(
      'Deal not found'
    );
    expect(mocks.opportunity.findFirst.mock.calls[0][0].where).toEqual({
      id: ID,
      tenantId: TEST_UUIDS.tenant,
    });
    expectNothingWritten();
  });
});

describe('record', () => {
  it('stores the facts for this tenant and asks for the gate to run again', async () => {
    await owner().record({
      opportunityId: ID,
      clientSignedAt: '2026-05-29T10:00:00.000Z',
      depositAmountCents: 5000,
    });

    const arg = mocks.dealRelease.upsert.mock.calls[0][0];
    expect(arg.create).toMatchObject({
      opportunityId: ID,
      tenantId: TEST_UUIDS.tenant,
      clientSignedAt: new Date('2026-05-29T10:00:00.000Z'),
      depositAmountCents: 5000,
    });
    expect(mocks.domainEvent.create.mock.calls[0][0].data).toMatchObject({
      eventType: 'opportunity.release_requested',
      aggregateId: ID,
      payload: { opportunityId: ID, tenantId: TEST_UUIDS.tenant },
      tenantId: TEST_UUIDS.tenant,
    });
  });

  it('merges new promises with the stored ones, keyed by message id', async () => {
    mocks.dealRelease.findFirst.mockResolvedValue({ promises: { 'msg-1': 'old' } });
    await owner().record({ opportunityId: ID, promises: { 'msg-2': 'launch in May' } });

    expect(mocks.dealRelease.updateMany.mock.calls[0][0].data.promises).toEqual({
      'msg-1': 'old',
      'msg-2': 'launch in May',
    });
    // The merge reads only after the upsert has locked the row.
    expect(mocks.dealRelease.upsert.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.dealRelease.findFirst.mock.invocationCallOrder.at(-1)!
    );
  });

  it('writes an ambiguous acceptance on the deal as an owner question', async () => {
    await owner().record({ opportunityId: ID, acceptanceQuestion: 'Is "sounds good" a yes?' });

    expect(mocks.activityEvent.create.mock.calls[0][0].data.description).toContain(
      'Owner question on the acceptance: Is "sounds good" a yes?'
    );
  });

  it('requests no release for a deal that is not won yet', async () => {
    mocks.opportunity.findFirst.mockResolvedValue({ id: ID, stage: 'NEGOTIATION' });
    await owner().record({ opportunityId: ID, acceptanceRef: 'msg-1' });
    expect(mocks.dealRelease.upsert).toHaveBeenCalled();
    expect(mocks.domainEvent.create).not.toHaveBeenCalled();
  });

  it.each([
    ['nothing to record', {}],
    ['a null signature date', { countersignedAt: null }],
    ['a date in the future', { countersignedAt: '2999-01-01T00:00:00.000Z' }],
    ['a date that is not a date', { acceptedAt: 'yesterday' }],
    ['an epoch date', { countersignedAt: '1970-01-01T00:00:00.000Z' }],
    ['a blank reference', { acceptanceRef: '  ' }],
    ['a negative deposit', { depositAmountCents: -1 }],
    ['an approval id smuggled in', { startUnpaidApprovalId: 'a1' }],
    ['a release stamp', { releasedAt: '2026-05-29T10:00:00.000Z' }],
  ])('refuses %s', async (_label, extra) => {
    await expect(owner().record({ opportunityId: ID, ...extra } as any)).rejects.toThrow();
    expectNothingWritten();
  });
});

describe('approveStartUnpaid', () => {
  it('records the id with who and when', async () => {
    await owner().approveStartUnpaid({ opportunityId: ID, approvalId: 'a1' });
    expect(mocks.dealRelease.create.mock.calls[0][0].data).toMatchObject({
      startUnpaidApprovalId: 'a1',
      startUnpaidApprovedById: TEST_UUIDS.admin1,
      startUnpaidApprovedAt: expect.any(Date),
    });
    expect(mocks.domainEvent.create).toHaveBeenCalledTimes(1);
  });

  it('writes onto an existing record only while it still has no approval', async () => {
    mocks.dealRelease.findFirst.mockResolvedValue({ startUnpaidApprovalId: null });
    await owner().approveStartUnpaid({ opportunityId: ID, approvalId: 'a1' });
    expect(mocks.dealRelease.updateMany.mock.calls[0][0].where).toEqual({
      opportunityId: ID,
      tenantId: TEST_UUIDS.tenant,
      startUnpaidApprovalId: null,
    });
  });

  it('refuses the loser of two simultaneous approvals', async () => {
    mocks.dealRelease.findFirst.mockResolvedValue({ startUnpaidApprovalId: null });
    mocks.dealRelease.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      owner().approveStartUnpaid({ opportunityId: ID, approvalId: 'a2' })
    ).rejects.toThrow('already has a start-unpaid approval');
    expect(mocks.domainEvent.create).not.toHaveBeenCalled();
  });

  it('never replaces an existing approval, and repeating it changes nothing', async () => {
    mocks.dealRelease.findFirst.mockResolvedValue({ startUnpaidApprovalId: 'a1' });
    await expect(
      owner().approveStartUnpaid({ opportunityId: ID, approvalId: 'a2' })
    ).rejects.toThrow('already has');
    await owner().approveStartUnpaid({ opportunityId: ID, approvalId: 'a1' });
    expectNothingWritten();
  });
});

describe('authoriseSetupInvoice', () => {
  const input = {
    opportunityId: ID,
    n: 1,
    amountCents: 16700,
    currency: 'GBP',
    customerEmail: 'client@example.invalid',
    stripeCustomerId: null,
  };
  const row = {
    id: 'si_1',
    n: 1,
    amountCents: 16700,
    currency: 'GBP',
    status: 'DUE',
    stripeInvoiceId: null,
    authorisedAt: null,
    authorisedAmountCents: null,
    authorisedCurrency: null,
  };

  beforeEach(() => {
    mocks.opportunity.findFirst.mockResolvedValue({
      stage: 'CLOSED_WON',
      stripeCustomerId: null,
      contact: { email: ' Client@Example.invalid ' },
    });
    mocks.setupInstalment.findFirst.mockResolvedValue(row);
    mocks.setupInstalment.updateMany.mockResolvedValue({ count: 1 });
  });

  const expectNotAuthorised = () => {
    expect(mocks.setupInstalment.updateMany).not.toHaveBeenCalled();
    expect(mocks.domainEvent.create).not.toHaveBeenCalled();
  };

  it('records who, the amount and the client, then asks for the gate to run', async () => {
    await expect(owner().authoriseSetupInvoice(input)).resolves.toEqual({ authorised: true });

    const arg = mocks.setupInstalment.updateMany.mock.calls[0][0];
    expect(arg.where).toEqual({ id: 'si_1', tenantId: TEST_UUIDS.tenant, authorisedAt: null });
    expect(arg.data).toMatchObject({
      authorisedById: TEST_UUIDS.admin1,
      authorisedAt: expect.any(Date),
      authorisedAmountCents: 16700,
      authorisedCurrency: 'GBP',
      authorisedCustomerEmail: 'client@example.invalid',
      authorisedCustomerId: null,
    });
    expect(mocks.domainEvent.create.mock.calls[0][0].data.eventType).toBe(
      'opportunity.release_requested'
    );
  });

  it('refuses a tenant ADMIN who is not on the platform list', async () => {
    await expect(tenantAdmin().authoriseSetupInvoice(input)).rejects.toThrow();
    expectNotAuthorised();
  });

  it('refuses everyone when the list is not configured', async () => {
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', '');
    await expect(owner().authoriseSetupInvoice(input)).rejects.toThrow();
    expectNotAuthorised();
  });

  it.each([
    ['another amount', { amountCents: 100 }],
    ['another currency', { currency: 'USD' }],
    ['a lower-case currency', { currency: 'gbp' }],
    ['instalment zero', { n: 0 }],
    ['a smuggled customer', { authorisedCustomerId: 'cus_x' }],
  ])('refuses %s', async (_label, extra) => {
    await expect(owner().authoriseSetupInvoice({ ...input, ...extra } as any)).rejects.toThrow();
    expectNotAuthorised();
  });

  it.each([
    ['a paid instalment', { status: 'PAID' }],
    ['an instalment already invoiced', { stripeInvoiceId: 'in_1' }],
  ])('refuses %s', async (_label, extra) => {
    mocks.setupInstalment.findFirst.mockResolvedValue({ ...row, ...extra });
    await expect(owner().authoriseSetupInvoice(input)).rejects.toThrow('already invoiced');
    expectNotAuthorised();
  });

  it('refuses a deal with no client to invoice', async () => {
    mocks.opportunity.findFirst.mockResolvedValue({
      stage: 'CLOSED_WON',
      stripeCustomerId: null,
      contact: null,
    });
    await expect(owner().authoriseSetupInvoice({ ...input, customerEmail: null })).rejects.toThrow(
      'contact email'
    );
    expectNotAuthorised();
  });

  it.each([
    ['a contact email changed since the owner saw it', { customerEmail: 'old@example.invalid' }],
    ['a Stripe customer the owner did not see', { stripeCustomerId: 'cus_other' }],
  ])('refuses %s', async (_label, extra) => {
    await expect(owner().authoriseSetupInvoice({ ...input, ...extra })).rejects.toThrow(
      'client differs'
    );
    expectNotAuthorised();
  });

  it('refuses a deal stamped with a team member’s Stripe customer', async () => {
    mocks.opportunity.findFirst.mockResolvedValue({
      stage: 'CLOSED_WON',
      stripeCustomerId: 'cus_owner',
      contact: { email: 'client@example.invalid' },
    });
    mocks.user.findFirst.mockResolvedValueOnce({ id: TEST_UUIDS.admin1 });
    await expect(
      owner().authoriseSetupInvoice({ ...input, stripeCustomerId: 'cus_owner' })
    ).rejects.toThrow('team member');
    expectNotAuthorised();
  });

  it('authorises each invoice once', async () => {
    mocks.setupInstalment.findFirst.mockResolvedValue({
      ...row,
      authorisedAt: new Date(),
      authorisedAmountCents: 16700,
      authorisedCurrency: 'GBP',
    });
    await expect(owner().authoriseSetupInvoice(input)).resolves.toEqual({ authorised: false });
    expectNotAuthorised();

    // and the loser of two simultaneous requests asks for no run
    mocks.setupInstalment.findFirst.mockResolvedValue(row);
    mocks.setupInstalment.updateMany.mockResolvedValue({ count: 0 });
    await expect(owner().authoriseSetupInvoice(input)).resolves.toEqual({ authorised: false });
    expect(mocks.domainEvent.create).not.toHaveBeenCalled();
  });
});

describe('get', () => {
  it('reads the record with what is still missing', async () => {
    mocks.dealRelease.findFirst.mockResolvedValue({ termsVersion: 't1' });
    const result = await tenantAdmin().get({ opportunityId: ID });
    expect(result.released).toBe(false);
    expect(result.missing).toContain('countersignature');
    expect(mocks.dealRelease.findFirst.mock.calls[0][0].where).toEqual({
      opportunityId: ID,
      tenantId: TEST_UUIDS.tenant,
    });
  });
});
