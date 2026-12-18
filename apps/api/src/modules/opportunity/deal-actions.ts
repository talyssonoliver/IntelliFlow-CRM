/**
 * Deal detail actions (PG-074): clone, archive / unarchive, add a product, attach a file.
 *
 * These are the four actions on /deals/[id] that used to answer with a "Coming soon" toast. Each
 * one persists through the tenant-scoped Prisma client and puts the caller's tenantId on every
 * query, so another tenant's deal is answered exactly like a missing one.
 */

import { TRPCError } from '@trpc/server';
import type { IngestionOrchestrator } from '@intelliflow/application';
import type { RepositoryTransaction } from '@intelliflow/domain';
import { PrismaCaseDocumentRepository } from '@intelliflow/adapters';
import {
  dealActionSchema,
  addDealProductSchema,
  dealLineAmounts,
  attachDealFileSchema,
  dealFileLinkSchema,
  opportunityFilesQuerySchema,
  DEAL_FILE_MAX_BYTES,
} from '@intelliflow/validators/opportunity';
import { tenantProcedure } from '../../trpc';
import { getTenantContext } from '../../security/tenant-context';
import { getAuditLogger } from '../../security/audit-logger';
import type { Context } from '../../context';
import type { Container } from '../../container';
import { assertDealFileAccess } from '../documents/document-access';
import { readableDealWhere } from './deal-read-access';
import { enqueueDocumentProcessing } from '../documents/upload.router';
import { loadDocumentAutomation, normalizeFilename } from '../legal/document-automation';
import {
  assertMimeAllowed,
  assertSizeAllowed,
  loadDocumentPolicies,
} from '../legal/document-policies';

const NAME_MAX = 200;
const FILE_LINK_SECONDS = 3600;
/** A deal file's stored link: the page of the document the upload went into. */
const STORED_DOCUMENT_LINK = /^\/documents\/([A-Za-z0-9_-]+)$/;
const COPY_SUFFIX = ' (copy)';

type DealFileType = 'PDF' | 'DOC' | 'DOCX' | 'XLS' | 'XLSX' | 'IMAGE' | 'OTHER';

const FILE_TYPE_BY_MIME: Record<string, DealFileType> = {
  'application/pdf': 'PDF',
  'application/msword': 'DOC',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'application/vnd.ms-excel': 'XLS',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'XLSX',
};

function fileTypeFor(mimeType: string): DealFileType {
  if (mimeType.startsWith('image/')) return 'IMAGE';
  return FILE_TYPE_BY_MIME[mimeType] ?? 'OTHER';
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** "Name (copy)" that still fits the 200 character name limit. */
function cloneName(name: string): string {
  const room = NAME_MAX - COPY_SUFFIX.length;
  return `${name.length > room ? name.slice(0, room) : name}${COPY_SUFFIX}`;
}

function notFound(id: string): TRPCError {
  return new TRPCError({ code: 'NOT_FOUND', message: `Opportunity not found: ${id}` });
}

type StoredUpload = { documentId: string; duplicate?: boolean };

/**
 * Undo the storage of a file whose link to the deal could not be saved. Only a document this
 * upload created is removed (never one that was stored before), and never one another deal file
 * already points at. Best effort: the error that got us here is the one the caller must see.
 *
 * The stored object itself is never deleted here. Storage is content-addressed per tenant (the key
 * is the file's hash), so another document with identical bytes may be using the same object, and a
 * concurrent upload of the same bytes could race any check made first. An orphaned object is
 * harmless; a deleted one is lost data. The storage sweep owns removing unreferenced objects.
 */
async function discardStoredDocument(
  prisma: ReturnType<typeof getTenantContext>['prismaWithTenant'],
  tenantId: string,
  upload: StoredUpload
): Promise<void> {
  if (upload.duplicate) return;
  try {
    const linked = await prisma.dealFile.count({
      where: { tenantId, url: `/documents/${upload.documentId}` },
    });
    if (linked > 0) return;
    await new PrismaCaseDocumentRepository(prisma as never).delete(upload.documentId);
  } catch {
    // leave the leftover for the storage sweep rather than mask the real failure
  }
}

function logDealAction(
  ctx: Context,
  tenantId: string,
  actorId: string,
  id: string,
  action: string,
  metadata: Record<string, unknown>
): void {
  getAuditLogger(ctx.prisma)
    .logAction('UPDATE', 'opportunity', id, tenantId, {
      actorId,
      metadata: { action, ...metadata },
    })
    .catch((err) => console.error('[opportunity.deal-actions] Audit log failed:', err));
}

type TenantPrisma = ReturnType<typeof getTenantContext>['prismaWithTenant'];

/**
 * Keep when the deal was archived and restored. Opportunity.archivedAt is cleared on unarchive, so
 * without this a past "open on that date" count would change when a deal is restored. An archive
 * opens a period; an unarchive closes it. A deal archived before periods were recorded has no open
 * period to close, so its one period is written whole, from the archive time the deal still carries.
 */
async function recordArchivePeriod(
  tx: Pick<TenantPrisma, 'opportunityArchivePeriod'>,
  period: { tenantId: string; opportunityId: string },
  change: { archivedAt: Date } | { unarchivedAt: Date; wasArchivedAt: Date | null }
): Promise<void> {
  if ('archivedAt' in change) {
    await tx.opportunityArchivePeriod.create({
      data: { ...period, archivedAt: change.archivedAt },
    });
    return;
  }
  const closed = await tx.opportunityArchivePeriod.updateMany({
    where: { ...period, unarchivedAt: null },
    data: { unarchivedAt: change.unarchivedAt },
  });
  if (closed.count === 0 && change.wasArchivedAt) {
    await tx.opportunityArchivePeriod.create({
      data: { ...period, archivedAt: change.wasArchivedAt, unarchivedAt: change.unarchivedAt },
    });
  }
}

/**
 * Lock the deal for the archive write and read the time from the database under that lock: a
 * stamp taken earlier (when the request arrived) could predate an archive or unarchive that
 * committed in between, and the history would get overlapping periods. Null when the deal is gone.
 */
async function lockForArchiveWrite(
  tx: Pick<TenantPrisma, '$queryRaw'>,
  where: { id: string; tenantId: string }
): Promise<Date | null> {
  const rows = await tx.$queryRaw<Array<{ now: Date }>>`
    SELECT clock_timestamp() AS now FROM opportunities
    WHERE id = ${where.id} AND "tenantId" = ${where.tenantId} AND "deletedAt" IS NULL
    FOR UPDATE`;
  return rows[0] ? new Date(rows[0].now) : null;
}

async function setArchived(ctx: Context, id: string, archive: boolean) {
  const { tenant, prismaWithTenant } = getTenantContext(ctx);
  const where = { id, tenantId: tenant.tenantId, deletedAt: null };

  const deal = await prismaWithTenant.opportunity.findFirst({
    where,
    select: { id: true, archivedAt: true, archiveRevision: true },
  });
  if (!deal) throw notFound(id);

  // Already in the requested state: answer with what is stored, change nothing.
  if ((deal.archivedAt !== null) === archive) {
    return { id, archivedAt: deal.archivedAt };
  }

  // Only a deal still at the archive revision this request read: every archive or unarchive bumps
  // it, so when requests race one write matches and the others must not overwrite it, not even a
  // newer archive that was stamped with the same millisecond.
  // The archive history is written in the same transaction, so the two never disagree, and the
  // change is stamped under the row lock, so periods follow each other in the order they happened.
  const written = await prismaWithTenant.$transaction(async (tx) => {
    const at = await lockForArchiveWrite(tx, { id, tenantId: tenant.tenantId });
    if (!at) return null;
    const archivedAt = archive ? at : null;
    const changed = await tx.opportunity.updateMany({
      where: { ...where, archiveRevision: deal.archiveRevision },
      data: { archivedAt, archiveRevision: { increment: 1 } },
    });
    if (changed.count === 0) return null;
    await recordArchivePeriod(
      tx,
      { tenantId: tenant.tenantId, opportunityId: id },
      archive ? { archivedAt: at } : { unarchivedAt: at, wasArchivedAt: deal.archivedAt }
    );
    return { archivedAt };
  });
  if (!written) {
    // Lost the race, or the deal was deleted: look at what is stored now.
    const current = await prismaWithTenant.opportunity.findFirst({
      where,
      select: { id: true, archivedAt: true, archiveRevision: true },
    });
    if (!current) throw notFound(id);
    // Success only when the stored state is the one asked for. If other requests changed it
    // again (archived then unarchived), say so instead of reporting a state the deal is not in.
    if ((current.archivedAt !== null) !== archive) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The deal was changed by someone else, try again',
      });
    }
    return { id, archivedAt: current.archivedAt };
  }

  logDealAction(ctx, tenant.tenantId, tenant.userId, id, archive ? 'archive' : 'unarchive', {});
  return { id, archivedAt: written.archivedAt };
}

/**
 * The source deal's contact for a clone, or null. A contact can move to another account after
 * the deal was linked to it (ContactService.replaceAccount, disassociateFromAccount), and the
 * service refuses a deal whose contact is not on its account; such a clone goes without the
 * contact and says so, rather than failing.
 */
async function contactStillOnAccount(
  db: ReturnType<typeof getTenantContext>['prismaWithTenant'],
  tenantId: string,
  source: { contactId: string | null; accountId: string | null }
): Promise<string | null> {
  if (!source.contactId) return null;
  const contact = await db.contact.findFirst({
    where: { id: source.contactId, tenantId, accountId: source.accountId },
    select: { id: true },
  });
  return contact?.id ?? null;
}

export const dealActionProcedures = {
  /**
   * Clone a deal: a new open deal (PROSPECTING, owned by the caller) with the same account,
   * contact, value, description and line items. Dates, history and files stay with the original.
   */
  clone: tenantProcedure.input(dealActionSchema).mutation(async ({ ctx, input }) => {
    const { tenant, prismaWithTenant } = getTenantContext(ctx);
    const service = ctx.services?.opportunity;
    if (!service) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Opportunity service not available',
      });
    }

    const source = await prismaWithTenant.opportunity.findFirst({
      where: { id: input.id, tenantId: tenant.tenantId, deletedAt: null },
    });
    if (!source) throw notFound(input.id);

    const lines = await prismaWithTenant.dealProduct.findMany({
      where: { opportunityId: source.id, tenantId: tenant.tenantId },
      orderBy: { createdAt: 'asc' },
    });
    const contactId = await contactStillOnAccount(prismaWithTenant, tenant.tenantId, source);

    // The deal and its line items are one unit: both commit or neither does. Domain events
    // go out only after the commit, so a rolled-back clone announces nothing.
    const created = await prismaWithTenant.$transaction(async (tx) => {
      const result = await service.createOpportunity(
        {
          name: cloneName(source.name),
          value: Number(source.value),
          stage: 'PROSPECTING',
          accountId: source.accountId,
          contactId: contactId ?? undefined,
          description: source.description ?? undefined,
          ownerId: tenant.userId,
          tenantId: tenant.tenantId,
          // A source with no value yet (a converted lead) clones with no value yet.
          valueNotYetKnown: Number(source.value) === 0,
        },
        { tx: tx as unknown as RepositoryTransaction }
      );
      if (result.isFailure) {
        throw new TRPCError({
          code: result.error.code === 'NOT_FOUND_ERROR' ? 'NOT_FOUND' : 'BAD_REQUEST',
          message: result.error.message,
        });
      }
      if (lines.length > 0) {
        await tx.dealProduct.createMany({
          data: lines.map((line) => ({
            name: line.name,
            description: line.description,
            quantity: line.quantity,
            unitPrice: line.unitPrice,
            totalPrice: line.totalPrice,
            opportunityId: result.value.id.value,
            tenantId: tenant.tenantId,
          })),
        });
      }
      return result.value;
    });
    await service.publishDomainEvents(created);
    const cloneId = created.id.value;

    logDealAction(ctx, tenant.tenantId, tenant.userId, cloneId, 'clone', {
      sourceId: source.id,
      lineItems: lines.length,
    });
    return { id: cloneId, name: created.name, contactDropped: contactId !== source.contactId };
  }),

  /** Archive: hide the deal from lists, pipeline and forecast without trashing it. */
  archive: tenantProcedure
    .input(dealActionSchema)
    .mutation(({ ctx, input }) => setArchived(ctx, input.id, true)),

  unarchive: tenantProcedure
    .input(dealActionSchema)
    .mutation(({ ctx, input }) => setArchived(ctx, input.id, false)),

  /** Add one line item; the line total is quantity x unit price, worked out here. */
  addProduct: tenantProcedure.input(addDealProductSchema).mutation(async ({ ctx, input }) => {
    const { tenant, prismaWithTenant } = getTenantContext(ctx);

    const deal = await prismaWithTenant.opportunity.findFirst({
      where: { id: input.opportunityId, tenantId: tenant.tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!deal) throw notFound(input.opportunityId);

    const amounts = dealLineAmounts(input.quantity, input.unitPrice);
    if (!amounts) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'The line total is too large for a deal line',
      });
    }

    // Lock the deal and check it again as the line is written, so a deletion that landed after the
    // check above cannot leave a line on a deleted deal (as attachFile does).
    const product = await prismaWithTenant.$transaction(async (tx) => {
      const live = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM opportunities
        WHERE id = ${input.opportunityId} AND "tenantId" = ${tenant.tenantId}
          AND "deletedAt" IS NULL FOR SHARE`;
      if (live.length === 0) throw notFound(input.opportunityId);
      return tx.dealProduct.create({
        data: {
          name: input.name,
          description: input.description ?? null,
          quantity: input.quantity,
          unitPrice: amounts.unitPrice,
          totalPrice: amounts.totalPrice,
          opportunityId: input.opportunityId,
          tenantId: tenant.tenantId,
        },
      });
    });

    logDealAction(ctx, tenant.tenantId, tenant.userId, input.opportunityId, 'add-product', {
      name: input.name,
    });
    return product;
  }),

  /** The deal's stored files, newest first. */
  listFiles: tenantProcedure.input(opportunityFilesQuerySchema).query(({ ctx, input }) => {
    const { tenant, prismaWithTenant } = getTenantContext(ctx);
    return prismaWithTenant.dealFile.findMany({
      where: {
        opportunityId: input.opportunityId,
        tenantId: tenant.tenantId,
        // only a deal the caller can open shows its files (the rule opportunity.getById uses)
        opportunity: readableDealWhere(tenant.tenantId, input.opportunityId),
      },
      orderBy: { uploadedAt: 'desc' },
    });
  }),

  /**
   * A short-lived link to open or download one of the deal's files. It works on CORE_CRM alone:
   * the document page behind the stored link needs the LEGAL module, which a Starter workspace
   * does not have. The file must belong to this tenant and be attached to this live deal, and its
   * stored document must be in this tenant too. Whoever can open the deal (readableDealWhere, the
   * rule the deal page uses) may view the file (assertDealFileAccess), unless the document's
   * access list says NONE for them. That view is a signed read link only: it writes no access
   * entry, so editing, deleting or sharing the document still needs a real grant.
   */
  fileUrl: tenantProcedure.input(dealFileLinkSchema).query(async ({ ctx, input }) => {
    const { tenant, prismaWithTenant } = getTenantContext(ctx);
    const missing = () => new TRPCError({ code: 'NOT_FOUND', message: 'File not found' });

    const file = await prismaWithTenant.dealFile.findFirst({
      where: {
        id: input.fileId,
        opportunityId: input.opportunityId,
        tenantId: tenant.tenantId,
        // only a deal the caller can open gives VIEW on its files (the rule getById uses)
        opportunity: readableDealWhere(tenant.tenantId, input.opportunityId),
      },
      select: { id: true, url: true },
    });
    const documentId = file?.url ? STORED_DOCUMENT_LINK.exec(file.url)?.[1] : undefined;
    if (!documentId) throw missing();

    const document = await new PrismaCaseDocumentRepository(prismaWithTenant as never).findById(
      documentId,
      tenant.tenantId
    );
    // A soft-deleted document is gone, as the document detail answers it: no access check, no link.
    if (!document || document.isDeleted) throw missing();
    // Everyone who reaches this live deal may view its file, unless the access list says NONE.
    assertDealFileAccess(document, tenant.userId, tenant.tenantId);

    const { storageService } = ctx.container!.get<Container['adapters']>('adapters');
    const url = await storageService.getSignedUrl(document.storageKey, FILE_LINK_SECONDS);
    return { url, expiresAt: new Date(Date.now() + FILE_LINK_SECONDS * 1000).toISOString() };
  }),

  /**
   * Attach a file: it goes through the same tenant policies and ingestion pipeline as a document
   * upload (virus scan, storage, text extraction), and the deal keeps a row pointing at the
   * stored document.
   */
  attachFile: tenantProcedure.input(attachDealFileSchema).mutation(async ({ ctx, input }) => {
    const { tenant, prismaWithTenant } = getTenantContext(ctx);

    const deal = await prismaWithTenant.opportunity.findFirst({
      where: { id: input.opportunityId, tenantId: tenant.tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!deal) throw notFound(input.opportunityId);

    // Base64 is 4 characters per 3 bytes: refuse an oversized body before decoding it.
    const tooLarge = new TRPCError({
      code: 'PAYLOAD_TOO_LARGE',
      message: `File is larger than ${DEAL_FILE_MAX_BYTES / 1024 / 1024} MB`,
    });
    if (input.content.length > Math.ceil((DEAL_FILE_MAX_BYTES * 4) / 3) + 4) throw tooLarge;
    const fileBuffer = Buffer.from(input.content, 'base64');
    if (fileBuffer.byteLength > DEAL_FILE_MAX_BYTES) throw tooLarge;
    if (fileBuffer.byteLength === 0) {
      throw new TRPCError({ code: 'BAD_REQUEST', message: 'The file is empty' });
    }

    const policies = await loadDocumentPolicies(ctx as never);
    assertMimeAllowed(input.mimeType, policies.general);
    assertSizeAllowed(fileBuffer.byteLength, policies.general);
    const automation = await loadDocumentAutomation(ctx as never);
    const filename = normalizeFilename(input.filename, automation);

    const orchestrator = ctx.container!.get<IngestionOrchestrator>('ingestionOrchestrator');
    const result = await orchestrator.ingestFile(fileBuffer, {
      tenantId: tenant.tenantId,
      filename,
      mimeType: input.mimeType,
      uploadedBy: tenant.userId,
    });
    if (!result.success || !result.documentId) {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: result.error || 'The file could not be stored',
      });
    }

    let file;
    try {
      // The deal was checked before the (slow) ingestion: lock it and check again here, so a
      // deletion that landed meanwhile cannot leave a file attached to a deleted deal.
      file = await prismaWithTenant.$transaction(async (tx) => {
        const live = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM opportunities
          WHERE id = ${input.opportunityId} AND "tenantId" = ${tenant.tenantId}
            AND "deletedAt" IS NULL FOR SHARE`;
        if (live.length === 0) throw notFound(input.opportunityId);
        return tx.dealFile.create({
          data: {
            name: filename,
            size: formatBytes(fileBuffer.byteLength),
            sizeBytes: fileBuffer.byteLength,
            fileType: fileTypeFor(input.mimeType),
            url: `/documents/${result.documentId}`,
            opportunityId: input.opportunityId,
            tenantId: tenant.tenantId,
            uploadedById: tenant.userId,
          },
        });
      });
    } catch (error) {
      await discardStoredDocument(prismaWithTenant, tenant.tenantId, {
        documentId: result.documentId,
        duplicate: result.duplicate,
      });
      throw error;
    }

    // Only a file that is really attached is worth extracting text from.
    if (!result.duplicate && result.storageKey) {
      enqueueDocumentProcessing({
        documentId: result.documentId,
        storageKey: result.storageKey,
        mimeType: input.mimeType,
        tenantId: tenant.tenantId,
        userId: tenant.userId,
        filename,
      }).catch(() => {});
    }

    logDealAction(ctx, tenant.tenantId, tenant.userId, input.opportunityId, 'attach-file', {
      name: filename,
    });
    return file;
  }),
};

export type DealActionProcedures = typeof dealActionProcedures;
