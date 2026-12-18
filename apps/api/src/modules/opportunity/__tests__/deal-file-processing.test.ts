/**
 * PG-074 review (invalid-processing-source-url): an uploaded deal file must reach text extraction.
 *
 * Nothing between the upload and the worker is mocked except the two real boundaries: the queue
 * (we capture the job it would carry) and the storage adapter the worker downloads from. The real
 * enqueueDocumentProcessing builds the job, and the real worker fetch + extraction consume it.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TEST_UUIDS, createTestContext, prismaMock } from '../../../test/setup';
import {
  fetchDocument,
  extractTextFromBuffer,
} from '../../../../../workers/shared/src/text-extraction';

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: vi.fn(() => ({ logAction: vi.fn().mockResolvedValue('audit-id') })),
}));

const queued = vi.hoisted(() => [] as Array<{ queue: string; name: string; data: any }>);
vi.mock('../../../lib/queue-producer', () => ({
  enqueueOneShot: vi.fn(async (queue: string, name: string, data: unknown) => {
    queued.push({ queue, name, data });
  }),
}));

const loadPolicies = vi.hoisted(() => vi.fn());
vi.mock('../../legal/document-policies', () => ({
  loadDocumentPolicies: loadPolicies,
  assertMimeAllowed: vi.fn(),
  assertSizeAllowed: vi.fn(),
}));
const loadAutomation = vi.hoisted(() => vi.fn());
vi.mock('../../legal/document-automation', () => ({
  loadDocumentAutomation: loadAutomation,
  normalizeFilename: (name: string) => name,
}));

import { opportunityRouter } from '../opportunity.router';

const OPP = TEST_UUIDS.opportunity1;
const TENANT = TEST_UUIDS.tenant;

// The primary key is `<tenant>/<content hash>`: it is NOT the document id.
const STORAGE_KEY = `${TENANT}/9f2c1ab77d`;
const DOCUMENT_ID = 'cmj0000000000000000000d01';

describe('deal file processing (PG-074)', () => {
  const ctx = createTestContext();
  const caller = opportunityRouter.createCaller(ctx);
  const db = prismaMock as any;

  beforeEach(() => {
    vi.clearAllMocks();
    queued.length = 0;
    loadPolicies.mockResolvedValue({ general: {} });
    loadAutomation.mockResolvedValue({});
    db.opportunity.findFirst = vi.fn().mockResolvedValue({ id: OPP, deletedAt: null });
    db.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(db));
    db.$queryRaw = vi.fn().mockResolvedValue([{ id: OPP }]);
    db.dealFile = { create: vi.fn().mockResolvedValue({ id: 'f1' }) };
    const orchestrator = {
      ingestFile: vi.fn().mockResolvedValue({
        success: true,
        documentId: DOCUMENT_ID,
        storageKey: STORAGE_KEY,
        duplicate: false,
      }),
    };
    (ctx.container!.get as any).mockImplementation((name: string) =>
      name === 'ingestionOrchestrator' ? orchestrator : undefined
    );
  });

  it('puts the document bytes in front of extraction, through the storage adapter only', async () => {
    const bytes = Buffer.from('Renewal terms: net 30, 12 months.');
    const storage = {
      download: vi.fn(async (key: string) => {
        if (key !== STORAGE_KEY) throw new Error(`no such object: ${key}`);
        return bytes;
      }),
    };

    await caller.attachFile({
      opportunityId: OPP,
      filename: 'terms.txt',
      mimeType: 'text/plain',
      content: bytes.toString('base64'),
    });

    await vi.waitFor(() => expect(queued).toHaveLength(1));
    const job = queued[0];
    expect(job.queue).toBe('intelliflow-text-extraction');

    const buffer = await fetchDocument(job.data.sourceUrl, {
      storage,
      tenantId: job.data.tenantId,
    });
    const { text } = await extractTextFromBuffer(buffer, job.data.format);

    expect(storage.download).toHaveBeenCalledWith(STORAGE_KEY);
    expect(text).toBe('Renewal terms: net 30, 12 months.');
  });

  it('refuses a storage key that belongs to another tenant', async () => {
    const storage = { download: vi.fn() };
    await expect(
      fetchDocument(`storage://${TEST_UUIDS.user2}/abc`, { storage, tenantId: TENANT })
    ).rejects.toThrow(/tenant/i);
    expect(storage.download).not.toHaveBeenCalled();
  });
});
