/**
 * Storage Service Port
 *
 * Interface for file storage operations following the quarantine-then-promote pattern.
 * Implementations can use Supabase Storage, AWS S3, or other object storage.
 */
export interface StorageServicePort {
  /**
   * Upload file to quarantine bucket for AV scanning
   * @param file File buffer
   * @param filename Original filename
   * @param tenantId Tenant ID for isolation
   * @returns Storage key in quarantine bucket
   */
  uploadToQuarantine(file: Buffer, filename: string, tenantId: string): Promise<string>;

  /**
   * Move file from quarantine to primary storage after successful AV scan
   * @param quarantineKey Key in quarantine bucket
   * @param primaryKey Destination key in primary bucket
   * @returns Final storage key
   */
  moveToPrimary(quarantineKey: string, primaryKey: string): Promise<string>;

  /**
   * Delete file from quarantine (rejected or failed)
   * @param quarantineKey Key in quarantine bucket
   */
  deleteFromQuarantine(quarantineKey: string): Promise<void>;

  /**
   * Download file from storage (for AV scanning)
   * @param storageKey Storage key
   * @returns File buffer
   */
  download(storageKey: string): Promise<Buffer>;

  /**
   * Generate a signed URL for temporary file access
   * @param storageKey Storage key
   * @param expiresIn Expiration in seconds
   * @returns Signed URL
   */
  getSignedUrl(storageKey: string, expiresIn: number): Promise<string>;
}

/**
 * Email attachment storage (PG-207, ADR-085). Attachments a user adds in compose
 * are stored per tenant and read back when the email is sent from the user's
 * mailbox. Paths are always `<tenantId>/...`; a path outside the caller's
 * tenant is refused.
 */
export interface EmailAttachmentStoragePort {
  /** Stores the file and returns its storage path (`<tenantId>/<uuid>-<name>`). */
  uploadEmailAttachment(
    tenantId: string,
    file: Buffer,
    fileName: string,
    contentType: string
  ): Promise<string>;

  /** Reads a stored attachment; refuses any path not under `<tenantId>/`. */
  downloadEmailAttachment(tenantId: string, storagePath: string): Promise<Buffer>;

  /** A signed download link valid for `expiresInSeconds`; same tenant rule as download. */
  emailAttachmentDownloadUrl(
    tenantId: string,
    storagePath: string,
    expiresInSeconds: number
  ): Promise<string>;
}

/**
 * Deletes the stored objects of an erased person (IFC-316). Never throws for a storage failure:
 * it returns which objects it could not delete. An object already gone is a success. An object
 * outside the tenant's prefix or outside the buckets the CRM owns is refused and never touched.
 */
export interface StoredObjectDeletionPort {
  deleteStoredObjects(
    tenantId: string,
    objects: ReadonlyArray<{ id: string; bucket: string; path: string }>
  ): Promise<{ failed: Array<{ id: string; code: StoredObjectDeleteFailure }> }>;
}

/**
 * Removes a document the CRM has just stored in primary storage, when whatever should have used it
 * could not be saved. Refuses a key outside "<tenantId>/". Returns false, never throws, when the
 * object could not be removed, so a failed cleanup cannot hide the original error.
 */
export interface PrimaryDocumentDeletionPort {
  deleteFromPrimary(tenantId: string, storageKey: string): Promise<boolean>;
}

export type StoredObjectDeleteFailure = 'REFUSED' | 'STORAGE_ERROR';
