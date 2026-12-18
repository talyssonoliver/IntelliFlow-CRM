/**
 * Who may act on a stored document: a user holding the access level, or the document's creator.
 *
 * Shared by the legal documents router and by every module that hands out a stored document
 * (PG-074 deal files), so a module that does not need the LEGAL plan module still enforces the
 * same per-document access list.
 */
import { AccessLevel, type CaseDocument } from '@intelliflow/domain';
import { TRPCError } from '@trpc/server';

/** Whether the user holds `level` on the document or created it. */
export function holdsDocumentAccess(
  document: CaseDocument,
  userId: string,
  level: AccessLevel
): boolean {
  return document.hasAccess(userId, level) || document.toJSON().createdBy === userId;
}

/**
 * Whether the document's access list explicitly shuts this user out: a NONE entry for the user,
 * or a NONE entry for the whole tenant. An expired entry no longer applies, as in hasAccess.
 */
export function accessExplicitlyRestricted(
  document: CaseDocument,
  userId: string,
  tenantId: string
): boolean {
  const now = new Date();
  return document.acl.some(
    (entry) =>
      entry.accessLevel === AccessLevel.NONE &&
      !(entry.expiresAt && entry.expiresAt < now) &&
      ((entry.principalType === 'USER' && entry.principalId === userId) ||
        (entry.principalType === 'TENANT' && entry.principalId === tenantId))
  );
}

/**
 * FORBIDDEN unless the user may VIEW a document attached to a deal (PG-074). The caller has
 * already found the DealFile link in this tenant on a live deal (archived allowed, trashed not)
 * and refused a deleted document. Reaching that deal gives VIEW to everyone in the tenant, as the
 * deal's file list shows the file to all of them; a NONE entry on the access list still wins.
 */
export function assertDealFileAccess(
  document: CaseDocument,
  userId: string,
  tenantId: string
): void {
  if (holdsDocumentAccess(document, userId, AccessLevel.VIEW)) return;
  if (accessExplicitlyRestricted(document, userId, tenantId)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Insufficient permissions' });
  }
}

/** FORBIDDEN unless the user holds `level` on the document or created it. */
export function assertDocumentAccess(
  document: CaseDocument,
  userId: string,
  level: AccessLevel
): void {
  if (!holdsDocumentAccess(document, userId, level)) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Insufficient permissions' });
  }
}
