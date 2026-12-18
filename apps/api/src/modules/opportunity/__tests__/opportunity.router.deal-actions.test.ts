/**
 * PG-074: the four deal-page actions that used to show a "Coming soon" toast.
 *
 * Clone, archive (and unarchive), add product, and attach a file all persist through the
 * tenant-scoped Prisma client, and every query carries the caller's tenantId.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TEST_UUIDS, createTestContext, prismaMock } from '../../../test/setup';

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: vi.fn(() => ({
    logAction: vi.fn().mockResolvedValue('audit-id'),
  })),
}));

const enqueueProcessing = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock('../../documents/upload.router', () => ({
  enqueueDocumentProcessing: enqueueProcessing,
}));

const loadPolicies = vi.hoisted(() => vi.fn());
vi.mock('../../legal/document-policies', () => ({
  loadDocumentPolicies: loadPolicies,
  assertMimeAllowed: vi.fn(),
  assertSizeAllowed: vi.fn(),
}));
vi.mock('../../legal/document-automation', () => ({
  loadDocumentAutomation: vi.fn().mockResolvedValue({ normalizeFilename: false }),
  normalizeFilename: (name: string) => name,
}));

import { opportunityRouter } from '../opportunity.router';
import { readableDealWhere } from '../deal-read-access';

const OPP = TEST_UUIDS.opportunity1;
const TENANT = TEST_UUIDS.tenant;
const USER = TEST_UUIDS.user1;
const DOC = 'cmj0000000000000000000d01';
const OTHER = TEST_UUIDS.user2;
const FILE = 'cmj0000000000000000000f01';
const FILE_OTHER = 'cmj0000000000000000000f02';

const dealRow = (overrides: Record<string, unknown> = {}) => ({
  id: OPP,
  tenantId: TENANT,
  name: 'Enterprise Deal',
  value: 50000,
  stage: 'NEGOTIATION',
  probability: 60,
  description: 'Large deal',
  accountId: TEST_UUIDS.account1,
  contactId: TEST_UUIDS.contact1,
  ownerId: TEST_UUIDS.user2,
  deletedAt: null,
  archivedAt: null,
  archiveRevision: 0,
  ...overrides,
});

describe('opportunity deal actions (PG-074)', () => {
  const ctx = createTestContext();
  const caller = opportunityRouter.createCaller(ctx);
  const db = prismaMock as any;
  const orchestrator = { ingestFile: vi.fn() };
  const storageService = { deleteFromPrimary: vi.fn().mockResolvedValue(true) };

  beforeEach(() => {
    vi.clearAllMocks();
    enqueueProcessing.mockResolvedValue(undefined);
    db.opportunity.findFirst = vi.fn().mockResolvedValue(dealRow());
    db.opportunity.updateMany = vi.fn().mockResolvedValue({ count: 1 });
    // the source deal's contact still belongs to its account unless a test says otherwise
    db.contact.findFirst = vi.fn().mockResolvedValue({ id: TEST_UUIDS.contact1 });
    db.dealProduct = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    db.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(db));
    db.dealFile = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      count: vi.fn().mockResolvedValue(0),
    };
    // The parent-deal row lock: one row back means the deal is live and now locked. An archive
    // also reads the database clock under that lock.
    db.$queryRaw = vi.fn().mockResolvedValue([{ id: OPP, now: new Date('2026-12-18T09:00:00Z') }]);
    db.opportunityArchivePeriod = {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    };
    db.caseDocumentACL = { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) };
    db.caseDocument = { delete: vi.fn().mockResolvedValue({}) };
    loadPolicies.mockResolvedValue({ general: { allowedMimeTypes: [], maxUploadSizeMb: 25 } });
    orchestrator.ingestFile.mockResolvedValue({
      success: true,
      documentId: 'doc-1',
      storageKey: `${TENANT}/hash-1`,
    });
    (ctx.container!.get as any).mockImplementation((name: string) => {
      // The real container registers it camelCase and THROWS for any other name (container.ts get()).
      if (name === 'ingestionOrchestrator') return orchestrator;
      if (name === 'adapters') return { storageService };
      if (name === 'IngestionOrchestrator')
        throw new Error("Service 'IngestionOrchestrator' not found in container.");
      return name === 'moduleAccess'
        ? { isModuleEnabled: async () => true, getEnabledModules: async () => [] }
        : undefined;
    });
    ctx.services!.opportunity!.createOpportunity = vi.fn().mockResolvedValue({
      isFailure: false,
      value: { id: { value: 'new-deal-id' }, name: 'Enterprise Deal (copy)' },
    });
  });

  describe('clone', () => {
    it('creates a fresh deal at PROSPECTING for the caller, in the same tenant', async () => {
      const result = await caller.clone({ id: OPP });

      expect(db.opportunity.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: OPP, tenantId: TENANT, deletedAt: null }),
        })
      );
      expect(ctx.services!.opportunity!.createOpportunity).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'Enterprise Deal (copy)',
          value: 50000,
          stage: 'PROSPECTING',
          accountId: TEST_UUIDS.account1,
          contactId: TEST_UUIDS.contact1,
          description: 'Large deal',
          ownerId: USER,
          tenantId: TENANT,
        }),
        { tx: expect.anything() }
      );
      expect(result).toEqual({
        id: 'new-deal-id',
        name: 'Enterprise Deal (copy)',
        contactDropped: false,
      });
    });

    it('copies the line items onto the clone with the clone tenant and id', async () => {
      db.dealProduct.findMany.mockResolvedValue([
        { name: 'Seat', description: 'Annual', quantity: 3, unitPrice: 100, totalPrice: 300 },
      ]);

      await caller.clone({ id: OPP });

      expect(db.dealProduct.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { opportunityId: OPP, tenantId: TENANT } })
      );
      expect(db.dealProduct.createMany).toHaveBeenCalledWith({
        data: [
          {
            name: 'Seat',
            description: 'Annual',
            quantity: 3,
            unitPrice: 100,
            totalPrice: 300,
            opportunityId: 'new-deal-id',
            tenantId: TENANT,
          },
        ],
      });
    });

    it('creates the deal and its line items in ONE transaction, events after commit', async () => {
      const committed: string[] = [];
      const publish = vi.fn();
      const svc = ctx.services!.opportunity as any;
      svc.publishDomainEvents = publish;
      svc.createOpportunity = vi.fn(async (_props: unknown, opts: { tx?: unknown }) => {
        expect(opts?.tx).toBeDefined();
        committed.push('opportunity');
        return { isFailure: false, value: { id: { value: 'new-deal-id' }, name: 'X (copy)' } };
      });
      db.dealProduct.findMany.mockResolvedValue([
        { name: 'Seat', description: null, quantity: 1, unitPrice: 1, totalPrice: 1 },
      ]);
      db.dealProduct.createMany.mockImplementation(async () => {
        expect(publish).not.toHaveBeenCalled();
        committed.push('lines');
        return { count: 1 };
      });

      await caller.clone({ id: OPP });

      expect(db.$transaction).toHaveBeenCalledTimes(1);
      expect(committed).toEqual(['opportunity', 'lines']);
      expect(publish).toHaveBeenCalledTimes(1);
    });

    it('leaves no deal behind and publishes nothing when the line items fail', async () => {
      const writes: string[] = [];
      const publish = vi.fn();
      const svc = ctx.services!.opportunity as any;
      svc.publishDomainEvents = publish;
      svc.createOpportunity = vi.fn(async () => {
        writes.push('opportunity');
        return { isFailure: false, value: { id: { value: 'new-deal-id' }, name: 'X (copy)' } };
      });
      // A real transaction discards its writes when the callback throws.
      db.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
        const before = writes.length;
        try {
          return await work(db);
        } catch (error) {
          writes.length = before;
          throw error;
        }
      });
      db.dealProduct.findMany.mockResolvedValue([
        { name: 'Seat', description: null, quantity: 1, unitPrice: 1, totalPrice: 1 },
      ]);
      db.dealProduct.createMany.mockRejectedValue(new Error('createMany failed'));

      await expect(caller.clone({ id: OPP })).rejects.toThrow();

      expect(writes).toEqual([]);
      expect(publish).not.toHaveBeenCalled();
    });

    it('does not write line items when the source has none', async () => {
      await caller.clone({ id: OPP });
      expect(db.dealProduct.createMany).not.toHaveBeenCalled();
    });

    it('keeps the cloned name inside the 200 character limit', async () => {
      db.opportunity.findFirst.mockResolvedValue(dealRow({ name: 'N'.repeat(200) }));
      await caller.clone({ id: OPP });
      const call = (ctx.services!.opportunity!.createOpportunity as any).mock.calls[0][0];
      expect(call.name.length).toBeLessThanOrEqual(200);
      expect(call.name.endsWith(' (copy)')).toBe(true);
    });

    it('answers NOT_FOUND for a deal outside the tenant and creates nothing', async () => {
      db.opportunity.findFirst.mockResolvedValue(null);
      await expect(caller.clone({ id: OPP })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(ctx.services!.opportunity!.createOpportunity).not.toHaveBeenCalled();
    });

    describe("the source deal's contact", () => {
      it('keeps the contact when it still belongs to the deal account, checked in this tenant', async () => {
        db.contact.findFirst = vi.fn().mockResolvedValue({ id: TEST_UUIDS.contact1 });

        const result = await caller.clone({ id: OPP });

        expect(db.contact.findFirst).toHaveBeenCalledWith({
          where: { id: TEST_UUIDS.contact1, tenantId: TENANT, accountId: TEST_UUIDS.account1 },
          select: { id: true },
        });
        const props = (ctx.services!.opportunity!.createOpportunity as any).mock.calls[0][0];
        expect(props.contactId).toBe(TEST_UUIDS.contact1);
        expect(result.contactDropped).toBe(false);
      });

      it('clones without a contact that moved to another account, and says it was dropped', async () => {
        db.contact.findFirst = vi.fn().mockResolvedValue(null);

        const result = await caller.clone({ id: OPP });

        const props = (ctx.services!.opportunity!.createOpportunity as any).mock.calls[0][0];
        expect(props.contactId).toBeUndefined();
        expect(result).toEqual({
          id: 'new-deal-id',
          name: 'Enterprise Deal (copy)',
          contactDropped: true,
        });
      });

      it('looks nothing up for a deal with no contact, and drops nothing', async () => {
        db.contact.findFirst = vi.fn();
        db.opportunity.findFirst.mockResolvedValue(dealRow({ contactId: null }));

        const result = await caller.clone({ id: OPP });

        expect(db.contact.findFirst).not.toHaveBeenCalled();
        expect(result.contactDropped).toBe(false);
      });
    });

    it('maps a failed create (for example a moved contact) to BAD_REQUEST', async () => {
      (ctx.services!.opportunity!.createOpportunity as any).mockResolvedValue({
        isFailure: true,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Contact must belong to the specified account',
        },
      });
      await expect(caller.clone({ id: OPP })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Contact must belong to the specified account',
      });
    });
  });

  describe('archive and unarchive', () => {
    it('stamps archivedAt, scoped by tenant', async () => {
      const result = await caller.archive({ id: OPP });

      // only a deal that is not archived yet: a concurrent second archive must not restamp it
      expect(db.opportunity.updateMany).toHaveBeenCalledWith({
        where: { id: OPP, tenantId: TENANT, deletedAt: null, archiveRevision: 0 },
        data: { archivedAt: expect.any(Date), archiveRevision: { increment: 1 } },
      });
      expect(result.id).toBe(OPP);
      expect(result.archivedAt).toBeInstanceOf(Date);
    });

    // PG-074 review (backdated-archive-history): the race itself runs on the real database in
    // tests/integration/deal-actions-write-races.test.ts.
    it('stamps the archive with the database clock read under the row lock', async () => {
      const result = await caller.archive({ id: OPP });

      expect(String(db.$queryRaw.mock.calls[0][0].join('?'))).toMatch(
        /clock_timestamp\(\).*FOR UPDATE/s
      );
      expect(result.archivedAt).toEqual(new Date('2026-12-18T09:00:00Z'));
      expect(db.opportunityArchivePeriod.create).toHaveBeenCalledWith({
        data: { tenantId: TENANT, opportunityId: OPP, archivedAt: result.archivedAt },
      });
    });

    it('writes nothing when the deal is deleted before the lock', async () => {
      db.$queryRaw.mockResolvedValue([]);
      db.opportunity.findFirst.mockResolvedValueOnce(dealRow()).mockResolvedValueOnce(null);

      await expect(caller.archive({ id: OPP })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(db.opportunity.updateMany).not.toHaveBeenCalled();
      expect(db.opportunityArchivePeriod.create).not.toHaveBeenCalled();
    });

    describe('the archive history behind past open-deal counts', () => {
      it('records when the archive began, in the same transaction as the archive', async () => {
        const order: string[] = [];
        db.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
          order.push('begin');
          const out = await work(db);
          order.push('commit');
          return out;
        });
        db.opportunity.updateMany.mockImplementation(async () => {
          order.push('update');
          return { count: 1 };
        });
        db.opportunityArchivePeriod.create.mockImplementation(async () => {
          order.push('period');
          return {};
        });

        const { archivedAt } = await caller.archive({ id: OPP });

        expect(order).toEqual(['begin', 'update', 'period', 'commit']);
        expect(db.opportunityArchivePeriod.create).toHaveBeenCalledWith({
          data: { tenantId: TENANT, opportunityId: OPP, archivedAt },
        });
      });

      it('records no period when the archive lost the race and changed nothing', async () => {
        db.opportunity.updateMany.mockResolvedValue({ count: 0 });
        db.opportunity.findFirst
          .mockResolvedValueOnce(dealRow())
          .mockResolvedValueOnce(dealRow({ archivedAt: new Date('2026-12-02T10:00:00Z') }));
        await caller.archive({ id: OPP });
        expect(db.opportunityArchivePeriod.create).not.toHaveBeenCalled();
      });

      it('closes the open period when the deal is unarchived', async () => {
        db.opportunity.findFirst.mockResolvedValue(
          dealRow({ archivedAt: new Date('2026-11-15T09:00:00Z'), archiveRevision: 1 })
        );

        await caller.unarchive({ id: OPP });

        expect(db.opportunityArchivePeriod.updateMany).toHaveBeenCalledWith({
          where: { tenantId: TENANT, opportunityId: OPP, unarchivedAt: null },
          data: { unarchivedAt: expect.any(Date) },
        });
        expect(db.opportunityArchivePeriod.create).not.toHaveBeenCalled();
      });

      it('keeps the history of a deal archived before periods were recorded', async () => {
        const archivedAt = new Date('2026-11-15T09:00:00Z');
        db.opportunity.findFirst.mockResolvedValue(dealRow({ archivedAt, archiveRevision: 1 }));
        db.opportunityArchivePeriod.updateMany.mockResolvedValue({ count: 0 }); // no open period

        await caller.unarchive({ id: OPP });

        expect(db.opportunityArchivePeriod.create).toHaveBeenCalledWith({
          data: {
            tenantId: TENANT,
            opportunityId: OPP,
            archivedAt,
            unarchivedAt: expect.any(Date),
          },
        });
      });
    });

    it('is idempotent: an archived deal is not stamped again', async () => {
      const at = new Date('2026-12-01T10:00:00Z');
      db.opportunity.findFirst.mockResolvedValue(dealRow({ archivedAt: at }));
      const result = await caller.archive({ id: OPP });
      expect(db.opportunity.updateMany).not.toHaveBeenCalled();
      expect(result.archivedAt).toEqual(at);
    });

    it('when a concurrent archive wins, answers with the timestamp it stored', async () => {
      const winner = new Date('2026-12-01T10:00:00Z');
      db.opportunity.findFirst
        .mockResolvedValueOnce(dealRow()) // this request read the deal as not archived
        .mockResolvedValueOnce(dealRow({ archivedAt: winner })); // the other request stamped it
      db.opportunity.updateMany.mockResolvedValue({ count: 0 });

      const result = await caller.archive({ id: OPP });

      expect(result).toEqual({ id: OPP, archivedAt: winner });
    });

    it('answers CONFLICT, not success, when the deal was unarchived again after the race', async () => {
      db.opportunity.findFirst
        .mockResolvedValueOnce(dealRow()) // read as not archived
        .mockResolvedValueOnce(dealRow({ archivedAt: null })); // archived and unarchived by others
      db.opportunity.updateMany.mockResolvedValue({ count: 0 });
      await expect(caller.archive({ id: OPP })).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('answers CONFLICT when an unarchive finds the deal archived again after the race', async () => {
      db.opportunity.findFirst
        .mockResolvedValueOnce(dealRow({ archivedAt: new Date('2026-12-01T10:00:00Z') })) // A
        .mockResolvedValueOnce(dealRow({ archivedAt: new Date('2026-12-02T10:00:00Z') })); // B
      db.opportunity.updateMany.mockResolvedValue({ count: 0 });
      await expect(caller.unarchive({ id: OPP })).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('unarchive answers with the stored state when another request already unarchived it', async () => {
      db.opportunity.findFirst
        .mockResolvedValueOnce(dealRow({ archivedAt: new Date() }))
        .mockResolvedValueOnce(dealRow({ archivedAt: null }));
      db.opportunity.updateMany.mockResolvedValue({ count: 0 });
      await expect(caller.unarchive({ id: OPP })).resolves.toEqual({ id: OPP, archivedAt: null });
    });

    it('answers NOT_FOUND when the deal is gone by the time the update matches nothing', async () => {
      db.opportunity.findFirst.mockResolvedValueOnce(dealRow()).mockResolvedValueOnce(null);
      db.opportunity.updateMany.mockResolvedValue({ count: 0 });
      await expect(caller.archive({ id: OPP })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('answers NOT_FOUND for a deal outside the tenant', async () => {
      db.opportunity.findFirst.mockResolvedValue(null);
      await expect(caller.archive({ id: OPP })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(db.opportunity.updateMany).not.toHaveBeenCalled();
    });

    it('unarchive clears archivedAt, scoped by tenant', async () => {
      const at = new Date('2026-12-01T10:00:00Z');
      db.opportunity.findFirst.mockResolvedValue(dealRow({ archivedAt: at, archiveRevision: 4 }));
      const result = await caller.unarchive({ id: OPP });
      // the exact revision it read, so a newer archive made meanwhile is not cleared by this request,
      // even when it carries the same timestamp
      expect(db.opportunity.updateMany).toHaveBeenCalledWith({
        where: { id: OPP, tenantId: TENANT, deletedAt: null, archiveRevision: 4 },
        data: { archivedAt: null, archiveRevision: { increment: 1 } },
      });
      expect(result).toEqual({ id: OPP, archivedAt: null });
    });

    it('unarchive answers NOT_FOUND for a deal outside the tenant', async () => {
      db.opportunity.findFirst.mockResolvedValue(null);
      await expect(caller.unarchive({ id: OPP })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('list hides archived deals by default', () => {
    beforeEach(() => {
      db.opportunity.findMany = vi.fn().mockResolvedValue([]);
      db.opportunity.count = vi.fn().mockResolvedValue(0);
    });

    it('excludes archived deals unless asked', async () => {
      await caller.list({ page: 1, limit: 20 });
      expect(db.opportunity.findMany.mock.calls[0][0].where).toMatchObject({ archivedAt: null });
    });

    it('lists only archived deals with archived: only', async () => {
      await caller.list({ page: 1, limit: 20, archived: 'only' });
      expect(db.opportunity.findMany.mock.calls[0][0].where).toMatchObject({
        archivedAt: { not: null },
      });
    });

    it('lists both with archived: include', async () => {
      await caller.list({ page: 1, limit: 20, archived: 'include' });
      expect(db.opportunity.findMany.mock.calls[0][0].where).not.toHaveProperty('archivedAt');
    });
  });

  describe('addProduct', () => {
    it('saves a line item with a server-computed total, tenant stamped', async () => {
      db.dealProduct.create.mockResolvedValue({ id: 'p1' });

      await caller.addProduct({
        opportunityId: OPP,
        name: ' Onboarding ',
        description: 'Two day workshop',
        quantity: 3,
        unitPrice: 19.99,
      });

      expect(db.opportunity.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: OPP, tenantId: TENANT, deletedAt: null }),
        })
      );
      expect(db.dealProduct.create).toHaveBeenCalledWith({
        data: {
          name: 'Onboarding',
          description: 'Two day workshop',
          quantity: 3,
          unitPrice: '19.99',
          totalPrice: '59.97',
          opportunityId: OPP,
          tenantId: TENANT,
        },
      });
    });

    it('defaults the quantity to one and the description to null', async () => {
      db.dealProduct.create.mockResolvedValue({ id: 'p1' });
      await caller.addProduct({ opportunityId: OPP, name: 'Licence', unitPrice: 500 });
      expect(db.dealProduct.create.mock.calls[0][0].data).toMatchObject({
        quantity: 1,
        description: null,
        totalPrice: '500.00',
      });
    });

    it('rejects a price with more than 2 decimal places and a total the column cannot hold', async () => {
      await expect(
        caller.addProduct({ opportunityId: OPP, name: 'Licence', unitPrice: 19.999 })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.addProduct({
          opportunityId: OPP,
          name: 'Licence',
          quantity: 1_000_000,
          unitPrice: 1_000_000_000,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(db.dealProduct.create).not.toHaveBeenCalled();
    });

    it('answers NOT_FOUND for a deal outside the tenant and writes nothing', async () => {
      db.opportunity.findFirst.mockResolvedValue(null);
      await expect(
        caller.addProduct({ opportunityId: OPP, name: 'Licence', unitPrice: 500 })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(db.dealProduct.create).not.toHaveBeenCalled();
    });

    // PG-074 review (soft-delete-race): the race itself runs on the real database in
    // tests/integration/deal-actions-write-races.test.ts.
    it('locks the deal as the line is written and writes nothing once it is deleted', async () => {
      db.$queryRaw.mockResolvedValue([]); // deleted between the check and the write

      await expect(
        caller.addProduct({ opportunityId: OPP, name: 'Licence', unitPrice: 500 })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(String(db.$queryRaw.mock.calls[0][0].join('?'))).toMatch(
        /"deletedAt" IS NULL FOR SHARE/
      );
      expect(db.dealProduct.create).not.toHaveBeenCalled();
    });

    it('rejects a blank name and a negative price at the input boundary', async () => {
      await expect(
        caller.addProduct({ opportunityId: OPP, name: '   ', unitPrice: 5 })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.addProduct({ opportunityId: OPP, name: 'Licence', unitPrice: -1 })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('files', () => {
    const b64 = (text: string) => Buffer.from(text).toString('base64');

    it('lists the deal files for this tenant, newest first, and none of a deleted deal', async () => {
      db.dealFile.findMany.mockResolvedValue([{ id: 'f1', name: 'a.pdf' }]);
      const rows = await caller.listFiles({ opportunityId: OPP });
      expect(db.dealFile.findMany).toHaveBeenCalledWith({
        where: {
          opportunityId: OPP,
          tenantId: TENANT,
          opportunity: readableDealWhere(TENANT, OPP),
        },
        orderBy: { uploadedAt: 'desc' },
      });
      expect(rows).toEqual([{ id: 'f1', name: 'a.pdf' }]);
    });

    it('ingests the file, then records a DealFile pointing at the stored document', async () => {
      db.dealFile.create.mockResolvedValue({ id: 'f1' });

      await caller.attachFile({
        opportunityId: OPP,
        filename: 'proposal.pdf',
        mimeType: 'application/pdf',
        content: b64('hello world'),
      });

      expect(orchestrator.ingestFile).toHaveBeenCalledWith(
        expect.any(Buffer),
        expect.objectContaining({
          tenantId: TENANT,
          filename: 'proposal.pdf',
          mimeType: 'application/pdf',
          uploadedBy: USER,
        })
      );
      expect(db.dealFile.create).toHaveBeenCalledWith({
        data: {
          name: 'proposal.pdf',
          size: '11 B',
          sizeBytes: 11,
          fileType: 'PDF',
          url: '/documents/doc-1',
          opportunityId: OPP,
          tenantId: TENANT,
          uploadedById: USER,
        },
      });
      expect(enqueueProcessing).toHaveBeenCalledWith(
        expect.objectContaining({
          documentId: 'doc-1',
          storageKey: `${TENANT}/hash-1`,
          tenantId: TENANT,
        })
      );
    });

    it('asks the container for the orchestrator under the name it is registered with', async () => {
      db.dealFile.create.mockResolvedValue({ id: 'f1' });
      await caller.attachFile({
        opportunityId: OPP,
        filename: 'proposal.pdf',
        mimeType: 'application/pdf',
        content: b64('hello world'),
      });
      expect(ctx.container!.get).toHaveBeenCalledWith('ingestionOrchestrator');
      expect(ctx.container!.get).not.toHaveBeenCalledWith('IngestionOrchestrator');
    });

    it('maps the MIME type to a file type and formats larger sizes', async () => {
      db.dealFile.create.mockResolvedValue({ id: 'f1' });
      await caller.attachFile({
        opportunityId: OPP,
        filename: 'logo.png',
        mimeType: 'image/png',
        content: Buffer.alloc(2048).toString('base64'),
      });
      expect(db.dealFile.create.mock.calls[0][0].data).toMatchObject({
        fileType: 'IMAGE',
        size: '2.0 KB',
        sizeBytes: 2048,
      });
    });

    it('does not re-queue processing for a duplicate of a stored file', async () => {
      orchestrator.ingestFile.mockResolvedValue({
        success: true,
        documentId: 'doc-9',
        duplicate: true,
      });
      db.dealFile.create.mockResolvedValue({ id: 'f1' });
      await caller.attachFile({
        opportunityId: OPP,
        filename: 'a.txt',
        mimeType: 'text/plain',
        content: b64('x'),
      });
      expect(enqueueProcessing).not.toHaveBeenCalled();
      expect(db.dealFile.create.mock.calls[0][0].data.url).toBe('/documents/doc-9');
    });

    describe('a deal deleted while its file is being stored', () => {
      const attach = () =>
        caller.attachFile({
          opportunityId: OPP,
          filename: 'a.txt',
          mimeType: 'text/plain',
          content: b64('x'),
        });

      beforeEach(() => {
        orchestrator.ingestFile.mockResolvedValue({
          success: true,
          documentId: 'doc-new',
          storageKey: `${TENANT}/hash-new`,
        });
      });

      it('re-checks and locks the parent deal in the transaction that creates the file', async () => {
        db.dealFile.create.mockResolvedValue({ id: 'f1' });
        const order: string[] = [];
        db.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
          order.push('begin');
          const out = await work(db);
          order.push('commit');
          return out;
        });
        db.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
          order.push(strings.join('?').includes('FOR SHARE') ? 'lock' : 'select');
          return [{ id: OPP }];
        });
        db.dealFile.create.mockImplementation(async () => {
          order.push('create');
          return { id: 'f1' };
        });

        await attach();

        expect(order).toEqual(['begin', 'lock', 'create', 'commit']);
      });

      it('answers NOT_FOUND, links nothing and removes the stored document', async () => {
        db.$queryRaw.mockResolvedValue([]); // soft-deleted between the first check and the lock

        await expect(attach()).rejects.toMatchObject({ code: 'NOT_FOUND' });

        expect(db.dealFile.create).not.toHaveBeenCalled();
        expect(enqueueProcessing).not.toHaveBeenCalled();
        expect(db.caseDocument.delete).toHaveBeenCalledWith({ where: { id: 'doc-new' } });
        // storage is content-addressed: the object may be another document's, so it stays
        expect(storageService.deleteFromPrimary).not.toHaveBeenCalled();
      });

      it('removes the stored document when saving the link fails, and reports the failure', async () => {
        db.dealFile.create.mockRejectedValue(new Error('connection lost'));

        await expect(attach()).rejects.toThrow('connection lost');

        expect(db.caseDocument.delete).toHaveBeenCalledWith({ where: { id: 'doc-new' } });
        expect(storageService.deleteFromPrimary).not.toHaveBeenCalled();
      });

      it('leaves the first document its file when a second one with the same bytes fails to attach', async () => {
        // Same bytes, same tenant: both documents carry the same content-addressed storage key.
        orchestrator.ingestFile.mockResolvedValue({
          success: true,
          documentId: 'doc-second',
          storageKey: `${TENANT}/hash-shared`,
        });
        db.dealFile.create.mockRejectedValue(new Error('connection lost'));

        await expect(attach()).rejects.toThrow('connection lost');

        expect(db.caseDocument.delete).toHaveBeenCalledWith({ where: { id: 'doc-second' } });
        expect(storageService.deleteFromPrimary).not.toHaveBeenCalled();
      });

      it('keeps a document another file already points at', async () => {
        db.dealFile.count.mockResolvedValue(1);
        db.dealFile.create.mockRejectedValue(new Error('connection lost'));

        await expect(attach()).rejects.toThrow('connection lost');

        expect(db.caseDocument.delete).not.toHaveBeenCalled();
        expect(storageService.deleteFromPrimary).not.toHaveBeenCalled();
      });

      it('never removes a document that was already stored before this upload', async () => {
        orchestrator.ingestFile.mockResolvedValue({
          success: true,
          documentId: 'doc-old',
          duplicate: true,
        });
        db.$queryRaw.mockResolvedValue([]);

        await expect(attach()).rejects.toMatchObject({ code: 'NOT_FOUND' });

        expect(db.caseDocument.delete).not.toHaveBeenCalled();
        expect(storageService.deleteFromPrimary).not.toHaveBeenCalled();
      });
    });

    it('answers NOT_FOUND for a deal outside the tenant before touching storage', async () => {
      db.opportunity.findFirst.mockResolvedValue(null);
      await expect(
        caller.attachFile({
          opportunityId: OPP,
          filename: 'a.txt',
          mimeType: 'text/plain',
          content: b64('x'),
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(orchestrator.ingestFile).not.toHaveBeenCalled();
    });

    it('refuses a file over the 10 MB limit', async () => {
      await expect(
        caller.attachFile({
          opportunityId: OPP,
          filename: 'big.bin',
          mimeType: 'application/octet-stream',
          content: Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64'),
        })
      ).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
      expect(orchestrator.ingestFile).not.toHaveBeenCalled();
    });

    describe('fileUrl (open a deal file)', () => {
      const getSignedUrl = vi.fn();
      const starterPlan = () =>
        (ctx.container!.get as any).mockImplementation((name: string) => {
          if (name === 'moduleAccess') {
            // STARTER: CORE_CRM only, no LEGAL
            return {
              isModuleEnabled: async (_tenant: string, module: string) => module === 'CORE_CRM',
              getEnabledModules: async () => ['CORE_CRM'],
            };
          }
          if (name === 'adapters') return { storageService: { getSignedUrl } };
          return undefined;
        });

      // A stored document row as the repository reads it: who made it and who holds an access entry.
      const stored = (
        createdBy = OTHER,
        acl: Record<string, unknown>[] = [viewGrant()],
        deletedAt: Date | null = null
      ) => {
        db.caseDocument = {
          findFirst: vi.fn().mockResolvedValue({
            id: DOC,
            tenantId: TENANT,
            storageKey: 'tenant/abc123',
            status: 'DRAFT',
            title: 'Proposal',
            documentType: 'OTHER',
            classification: 'INTERNAL',
            tags: [],
            contentHash: 'a'.repeat(64),
            mimeType: 'application/pdf',
            sizeBytes: 11,
            versionMajor: 1,
            versionMinor: 0,
            versionPatch: 0,
            isLatestVersion: true,
            createdBy,
            createdAt: new Date(),
            updatedBy: createdBy,
            updatedAt: new Date(),
            deletedAt,
            acl,
          }),
        };
      };
      const viewGrant = (accessLevel = 'VIEW', principalId = USER) => ({
        principalId,
        principalType: 'USER',
        accessLevel,
        grantedBy: OTHER,
        grantedAt: new Date(),
        expiresAt: null,
      });

      beforeEach(() => {
        getSignedUrl.mockReset().mockResolvedValue('https://storage.example.invalid/signed');
        db.dealFile.findFirst = vi
          .fn()
          .mockResolvedValue({ id: 'f1', url: `/documents/${DOC}`, opportunityId: OPP });
        stored();
      });

      it('gives a Starter tenant (no LEGAL module) a signed link to its deal file', async () => {
        starterPlan();

        const result = await caller.fileUrl({ opportunityId: OPP, fileId: FILE });

        expect(result.url).toBe('https://storage.example.invalid/signed');
        expect(new Date(result.expiresAt).getTime()).toBeGreaterThan(Date.now());
        expect(getSignedUrl).toHaveBeenCalledWith('tenant/abc123', 3600);
      });

      it('looks the file up by tenant and deal, and the document by tenant', async () => {
        starterPlan();
        await caller.fileUrl({ opportunityId: OPP, fileId: FILE });

        expect(db.dealFile.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              id: FILE,
              opportunityId: OPP,
              tenantId: TENANT,
              // a file of a deleted deal is gone with it
              opportunity: readableDealWhere(TENANT, OPP),
            },
          })
        );
        expect(db.caseDocument.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: DOC, tenantId: TENANT }, include: { acl: true } })
        );
      });

      it('lets the creator of the document open it without an access entry', async () => {
        starterPlan();
        stored(USER, []);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).resolves.toMatchObject({
          url: 'https://storage.example.invalid/signed',
        });
      });

      it('answers NOT_FOUND for a soft-deleted document, even to its creator, and signs nothing', async () => {
        starterPlan();
        stored(USER, [viewGrant()], new Date('2026-12-10T09:00:00Z'));
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      // Who may open a deal file: anyone in the tenant who can reach the live deal (archived
      // deals included, trashed ones not), unless the document's access list restricts them.
      it.each([
        ['no access entry', []],
        ['an entry for another user only', [viewGrant('ADMIN', TEST_UUIDS.contact1)]],
      ])('lets a teammate who did not upload the file open it with %s', async (_name, acl) => {
        starterPlan();
        stored(OTHER, acl as never);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).resolves.toMatchObject({
          url: 'https://storage.example.invalid/signed',
        });
      });

      it.each([
        ['a NONE entry for this user', [viewGrant('NONE')]],
        [
          'a NONE entry for the whole tenant',
          [{ ...viewGrant('NONE', TENANT), principalType: 'TENANT' }],
        ],
      ])('denies a teammate the access list restricts (%s), and signs nothing', async (_n, acl) => {
        starterPlan();
        stored(OTHER, acl as never);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('opens a file through the same rule that opens the deal page, so the two cannot drift', async () => {
        starterPlan();
        await caller.fileUrl({ opportunityId: OPP, fileId: FILE });
        db.opportunity.findFirst = vi.fn().mockResolvedValue({
          ...dealRow(),
          owner: null,
          account: null,
          contact: null,
        });
        await caller.getById({ id: OPP });

        const dealRule = readableDealWhere(TENANT, OPP);
        expect(db.dealFile.findFirst.mock.calls[0][0].where.opportunity).toEqual(dealRule);
        expect(db.opportunity.findFirst.mock.calls[0][0].where).toEqual(dealRule);
      });

      it('answers NOT_FOUND to a teammate who cannot open the deal, and signs nothing', async () => {
        starterPlan();
        // the deal rule matches no deal for this caller (trashed, or not in the caller tenant)
        db.dealFile.findFirst.mockResolvedValue(null);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(db.dealFile.findFirst.mock.calls[0][0].where.opportunity).toEqual(
          readableDealWhere(TENANT, OPP)
        );
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('gives a teammate a read link only: no access entry is written, the document is untouched', async () => {
        starterPlan();
        stored(OTHER, []);
        await caller.fileUrl({ opportunityId: OPP, fileId: FILE });

        expect(getSignedUrl).toHaveBeenCalledTimes(1);
        // the only document calls are the read; nothing grants, edits or deletes
        expect(Object.keys(db.caseDocument)).toEqual(['findFirst']);
        expect(db.caseDocumentACL.deleteMany).not.toHaveBeenCalled();
      });

      it('answers NOT_FOUND to another tenant: the file is looked up in the caller tenant only', async () => {
        starterPlan();
        // the row belongs to another tenant, so the tenant-scoped lookup matches nothing
        db.dealFile.findFirst.mockResolvedValue(null);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(db.dealFile.findFirst.mock.calls[0][0].where).toMatchObject({ tenantId: TENANT });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('answers NOT_FOUND for a soft-deleted document to a teammate too', async () => {
        starterPlan();
        stored(OTHER, [], new Date('2026-12-10T09:00:00Z'));
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('answers NOT_FOUND for a file of a soft-deleted deal, and signs nothing', async () => {
        starterPlan();
        // the lookup filters on the deal's deletedAt, so a deleted deal matches no file
        db.dealFile.findFirst.mockResolvedValue(null);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(db.dealFile.findFirst.mock.calls[0][0].where).toMatchObject({
          opportunity: readableDealWhere(TENANT, OPP),
        });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('answers NOT_FOUND for a file that is not attached to this deal', async () => {
        starterPlan();
        db.dealFile.findFirst.mockResolvedValue(null);
        await expect(
          caller.fileUrl({ opportunityId: OPP, fileId: FILE_OTHER })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('answers NOT_FOUND when the stored document is missing or in another tenant', async () => {
        starterPlan();
        db.caseDocument.findFirst.mockResolvedValue(null);
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(getSignedUrl).not.toHaveBeenCalled();
      });

      it('answers NOT_FOUND for a file row whose link is not a stored document', async () => {
        starterPlan();
        db.dealFile.findFirst.mockResolvedValue({ id: 'f1', url: 'https://elsewhere.invalid/x' });
        await expect(caller.fileUrl({ opportunityId: OPP, fileId: FILE })).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(db.caseDocument.findFirst).not.toHaveBeenCalled();
      });
    });

    it('reports a failed ingestion (for example a virus) and records no file', async () => {
      orchestrator.ingestFile.mockResolvedValue({ success: false, error: 'Threat detected' });
      await expect(
        caller.attachFile({
          opportunityId: OPP,
          filename: 'a.txt',
          mimeType: 'text/plain',
          content: b64('x'),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: 'Threat detected' });
      expect(db.dealFile.create).not.toHaveBeenCalled();
    });
  });
});
