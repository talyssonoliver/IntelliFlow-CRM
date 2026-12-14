/**
 * Who may act on a stored document: a user holding the access level, or the document's creator.
 *
 * Shared by the legal documents router and by every module that hands out a stored document
 * (PG-074 deal files), so a module that does not need the LEGAL plan module still enforces the
 * same per-document access list.
 */
import type { AccessLevel, CaseDocument } from '@intelliflow/domain';
import { TRPCError } from '@trpc/server';

/** Whether the user holds `level` on the document or created it. */
export function holdsDocumentAccess(
  document: CaseDocument,
  userId: string,
  level: AccessLevel
): boolean {
  return document.hasAccess(userId, level) || document.toJSON().createdBy === userId;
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
