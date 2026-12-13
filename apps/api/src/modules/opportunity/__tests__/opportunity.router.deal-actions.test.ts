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

const OPP = TEST_UUIDS.opportunity1;
const TENANT = TEST_UUIDS.tenant;
const USER = TEST_UUIDS.user1;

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
  ...overrides,
});

describe('opportunity deal actions (PG-074)', () => {
  const ctx = createTestContext();
  const caller = opportunityRouter.createCaller(ctx);
  const db = prismaMock as any;
  const orchestrator = { ingestFile: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    enqueueProcessing.mockResolvedValue(undefined);
    db.opportunity.findFirst = vi.fn().mockResolvedValue(dealRow());
    db.opportunity.updateMany = vi.fn().mockResolvedValue({ count: 1 });
    db.dealProduct = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    };
    db.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(db));
    db.dealFile = {
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn(),
    };
    loadPolicies.mockResolvedValue({ general: { allowedMimeTypes: [], maxUploadSizeMb: 25 } });
    orchestrator.ingestFile.mockResolvedValue({ success: true, documentId: 'doc-1' });
    (ctx.container!.get as any).mockImplementation((name: string) => {
      // The real container registers it camelCase and THROWS for any other name (container.ts get()).
      if (name === 'ingestionOrchestrator') return orchestrator;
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
      expect(result).toEqual({ id: 'new-deal-id', name: 'Enterprise Deal (copy)' });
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

      expect(db.opportunity.updateMany).toHaveBeenCalledWith({
        where: { id: OPP, tenantId: TENANT, deletedAt: null },
        data: { archivedAt: expect.any(Date) },
      });
      expect(result.id).toBe(OPP);
      expect(result.archivedAt).toBeInstanceOf(Date);
    });

    it('is idempotent: an archived deal is not stamped again', async () => {
      const at = new Date('2026-12-01T10:00:00Z');
      db.opportunity.findFirst.mockResolvedValue(dealRow({ archivedAt: at }));
      const result = await caller.archive({ id: OPP });
      expect(db.opportunity.updateMany).not.toHaveBeenCalled();
      expect(result.archivedAt).toEqual(at);
    });

    it('answers NOT_FOUND for a deal outside the tenant', async () => {
      db.opportunity.findFirst.mockResolvedValue(null);
      await expect(caller.archive({ id: OPP })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(db.opportunity.updateMany).not.toHaveBeenCalled();
    });

    it('unarchive clears archivedAt, scoped by tenant', async () => {
      db.opportunity.findFirst.mockResolvedValue(dealRow({ archivedAt: new Date() }));
      const result = await caller.unarchive({ id: OPP });
      expect(db.opportunity.updateMany).toHaveBeenCalledWith({
        where: { id: OPP, tenantId: TENANT, deletedAt: null },
        data: { archivedAt: null },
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

    it('lists the deal files for this tenant, newest first', async () => {
      db.dealFile.findMany.mockResolvedValue([{ id: 'f1', name: 'a.pdf' }]);
      const rows = await caller.listFiles({ opportunityId: OPP });
      expect(db.dealFile.findMany).toHaveBeenCalledWith({
        where: { opportunityId: OPP, tenantId: TENANT },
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
        expect.objectContaining({ documentId: 'doc-1', tenantId: TENANT })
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
