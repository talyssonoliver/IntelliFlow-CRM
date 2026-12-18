/**
 * PG-074: opening a deal's file gives VIEW to whoever can open the deal. That VIEW lives only in
 * assertDealFileAccess; it is never an access-list entry, so edit, delete and share on the
 * document (assertDocumentAccess at EDIT or ADMIN) still need a real grant or the creator.
 */
import { describe, it, expect } from 'vitest';
import { AccessLevel, CaseDocument } from '@intelliflow/domain';
import { TEST_UUIDS } from '../../../test/setup';
import {
  accessExplicitlyRestricted,
  assertDealFileAccess,
  assertDocumentAccess,
} from '../document-access';

const TENANT = TEST_UUIDS.tenant;
const UPLOADER = TEST_UUIDS.user2;
const TEAMMATE = TEST_UUIDS.user1;

const documentWith = (acl: Array<Record<string, unknown>> = []) =>
  CaseDocument.fromPersistence({
    id: 'cmj0000000000000000000d01',
    tenantId: TENANT,
    metadata: {
      title: 'Proposal',
      documentType: 'OTHER',
      classification: 'INTERNAL',
      tags: [],
    },
    version: { major: 1, minor: 0, patch: 0 },
    status: 'DRAFT',
    storageKey: 'tenant/abc123',
    contentHash: 'a'.repeat(64),
    mimeType: 'application/pdf',
    sizeBytes: 11,
    isLatestVersion: true,
    acl,
    createdBy: UPLOADER,
    createdAt: new Date(),
    updatedBy: UPLOADER,
    updatedAt: new Date(),
  } as never);

const entry = (principalId: string, principalType: string, accessLevel: AccessLevel) => ({
  principalId,
  principalType,
  accessLevel,
  grantedBy: UPLOADER,
  grantedAt: new Date(),
});

describe('deal file access', () => {
  it('lets a teammate view a deal file with no access entry', () => {
    expect(() => assertDealFileAccess(documentWith(), TEAMMATE, TENANT)).not.toThrow();
  });

  it.each([AccessLevel.EDIT, AccessLevel.ADMIN])(
    'never turns that view into %s (edit, delete, share) on the document',
    (level) => {
      const document = documentWith();
      assertDealFileAccess(document, TEAMMATE, TENANT);
      expect(() => assertDocumentAccess(document, TEAMMATE, level)).toThrow(
        expect.objectContaining({ code: 'FORBIDDEN' })
      );
      expect(document.acl).toEqual([]);
    }
  );

  it.each([
    ['the user', entry(TEAMMATE, 'USER', AccessLevel.NONE)],
    ['the tenant', entry(TENANT, 'TENANT', AccessLevel.NONE)],
  ])('refuses a teammate when a NONE entry names %s', (_who, restriction) => {
    const document = documentWith([restriction]);
    expect(accessExplicitlyRestricted(document, TEAMMATE, TENANT)).toBe(true);
    expect(() => assertDealFileAccess(document, TEAMMATE, TENANT)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' })
    );
  });

  it.each([
    ['the user', entry(TEAMMATE, 'USER', AccessLevel.NONE)],
    ['the tenant', entry(TENANT, 'TENANT', AccessLevel.NONE)],
  ])('applies a NONE entry for %s only until it expires', (_who, restriction) => {
    const anHour = 60 * 60 * 1000;
    const endingIn = (ms: number) =>
      documentWith([{ ...restriction, expiresAt: new Date(Date.now() + ms) }]);

    expect(() => assertDealFileAccess(endingIn(anHour), TEAMMATE, TENANT)).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' })
    );
    expect(accessExplicitlyRestricted(endingIn(-anHour), TEAMMATE, TENANT)).toBe(false);
    expect(() => assertDealFileAccess(endingIn(-anHour), TEAMMATE, TENANT)).not.toThrow();
  });
});
