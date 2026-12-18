import { z } from 'zod';
import { createTRPCRouter, protectedProcedure, tenantProcedure } from '../../trpc';
import { TRPCError } from '@trpc/server';
import { IngestionOrchestrator } from '@intelliflow/application';
import type { CaseDocumentRepository } from '@intelliflow/domain';
import { enqueueOneShot } from '../../lib/queue-producer';
import { loadDocumentAutomation, normalizeFilename } from '../legal/document-automation';
import {
  assertMimeAllowed,
  assertSizeAllowed,
  loadDocumentPolicies,
} from '../legal/document-policies';

/**
 * File Upload Input Schema
 */
const uploadInputSchema = z.object({
  filename: z.string().min(1).max(255),
  mimeType: z.string(),
  content: z.string(), // Base64 encoded file content
  relatedCaseId: z.string().optional(),
  relatedContactId: z.string().optional(),
});

/** MIME types that should go through OCR instead of text extraction */
const IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/tiff', 'image/webp'];

/** Map MIME type to the format string expected by the ingestion worker */
function mimeToFormat(mimeType: string): string {
  const map: Record<string, string> = {
    'application/pdf': 'pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/msword': 'docx',
    'text/plain': 'txt',
    'text/html': 'html',
    'text/markdown': 'md',
    'application/rtf': 'rtf',
  };
  return map[mimeType] || 'txt';
}

/**
 * Enqueue document for async text extraction, OCR, or embedding generation.
 * Routes to the correct queue based on MIME type:
 * - Image files → intelliflow-ocr-processing
 * - Text/PDF/DOCX → intelliflow-text-extraction
 */
export async function enqueueDocumentProcessing(params: {
  documentId: string;
  /** The stored document's tenant-scoped storage key: what the worker downloads. */
  storageKey: string;
  mimeType: string;
  tenantId: string;
  userId: string;
  filename: string;
}) {
  const isImage = IMAGE_MIME_TYPES.includes(params.mimeType);
  const queueName = isImage ? 'intelliflow-ocr-processing' : 'intelliflow-text-extraction';

  const jobData = {
    documentId: params.documentId,
    sourceUrl: `storage://${params.storageKey}`,
    format: isImage ? params.mimeType.split('/')[1] : mimeToFormat(params.mimeType),
    tenantId: params.tenantId,
    userId: params.userId,
    language: 'en',
    options: {
      extractMetadata: true,
      generateEmbeddings: true,
    },
  };

  await enqueueOneShot(queueName, isImage ? 'ocr-process' : 'extract-text', jobData);
}

/**
 * Document Upload Router
 *
 * Handles file uploads through the ingestion pipeline:
 * - Validates user authentication and authorization
 * - Decodes base64 content
 * - Orchestrates ingestion (AV scan, metadata extraction, storage)
 * - Returns document ID or error
 */
export const uploadRouter = createTRPCRouter({
  /**
   * Upload a document
   */
  upload: tenantProcedure.input(uploadInputSchema).mutation(async ({ input, ctx }) => {
    const { filename, mimeType, content, relatedCaseId, relatedContactId } = input;

    // Decode base64 content first so we know the real byte length before
    // enforcing the tenant's size policy.
    let fileBuffer: Buffer;
    try {
      fileBuffer = Buffer.from(content, 'base64');
    } catch {
      throw new TRPCError({
        code: 'BAD_REQUEST',
        message: 'Invalid base64 content',
      });
    }

    // PG-186: enforce tenant Document Settings policies (MIME allowlist +
    // size ceiling) before hitting the ingestion orchestrator. Required
    // fields are not checked here because the raw upload endpoint doesn't
    // carry the metadata payload — that's enforced on documents.create.
    const policies = await loadDocumentPolicies(ctx);
    assertMimeAllowed(mimeType, policies.general);
    assertSizeAllowed(fileBuffer.byteLength, policies.general);

    // PG-186: apply filename normalization when enabled. This operates on
    // the real uploaded filename (not the display title), matching the
    // semantics advertised by the Automation toggle.
    const automationFlags = await loadDocumentAutomation(ctx);
    const normalizedFilename = normalizeFilename(filename, automationFlags);

    // Get ingestion orchestrator from container
    const orchestrator = ctx.container!.get<IngestionOrchestrator>('ingestionOrchestrator');

    // Ingest file
    const result = await orchestrator.ingestFile(fileBuffer, {
      tenantId: ctx.user.tenantId,
      filename: normalizedFilename,
      mimeType,
      uploadedBy: ctx.user.userId,
      relatedCaseId,
      relatedContactId,
    });

    if (!result.success) {
      throw new TRPCError({
        code: 'INTERNAL_SERVER_ERROR',
        message: result.error || 'Upload failed',
      });
    }

    // Fire-and-forget: enqueue document processing (best-effort)
    if (!result.duplicate && result.storageKey) {
      enqueueDocumentProcessing({
        documentId: result.documentId!,
        storageKey: result.storageKey,
        mimeType,
        tenantId: ctx.user.tenantId,
        userId: ctx.user.userId,
        filename: normalizedFilename,
      }).catch(() => {});
    }

    return {
      documentId: result.documentId!,
      duplicate: result.duplicate || false,
    };
  }),

  /**
   * Get upload status (for async processing)
   */
  getUploadStatus: protectedProcedure
    .input(z.object({ documentId: z.string() }))
    .query(async ({ input, ctx }) => {
      // Typed, so the compiler checks the tenant-scoped signature (#1075 review).
      const repository: CaseDocumentRepository = ctx.container!.adapters.caseDocumentRepository;
      // Another tenant's document is answered exactly like a missing one, so the
      // reply never confirms that a foreign document id exists.
      const document = await repository.findById(input.documentId, ctx.user.tenantId);

      if (!document) {
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'Document not found',
        });
      }

      return {
        id: document.id,
        filename: document.metadata.title,
        status: document.status,
        // CaseDocument has no createdAt getter; this was always undefined while untyped.
        createdAt: document.toJSON().createdAt,
      };
    }),
});
