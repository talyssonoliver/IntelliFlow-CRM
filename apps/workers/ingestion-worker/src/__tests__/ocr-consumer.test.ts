/**
 * The ingestion worker's own OCR consumer (intelliflow-ocr-processing).
 *
 * The OCR engine lives in @intelliflow/ai-worker, so that package is the one boundary replaced
 * here: the fake records what the consumer asks of it. Everything else is the real IngestionWorker.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Job } from 'bullmq';

// main.ts builds its worker at import time; the worker config accepts only deployed environments.
vi.hoisted(() => {
  process.env.NODE_ENV = 'staging';
});

vi.mock('@intelliflow/validators/enforce-license', () => ({}));

const ocr = vi.hoisted(() => ({
  requests: [] as Array<Record<string, unknown>>,
  outcome: {} as Record<string, unknown>,
}));

vi.mock('@intelliflow/ai-worker', () => {
  class OCRWorker {
    async processDocument(request: Record<string, unknown>) {
      ocr.requests.push(request);
      return ocr.outcome;
    }
    normalizeText(text: string) {
      return text.trim();
    }
    createSearchableChunks(text: string) {
      return text ? [text] : [];
    }
  }
  return {
    OCRWorker,
    markAgentActive: vi.fn(async () => undefined),
    markAgentIdle: vi.fn(async () => undefined),
    markAgentError: vi.fn(async () => undefined),
  };
});

import { IngestionWorker, QUEUE_NAMES } from '../main';

const DOC_ID = '11111111-1111-4111-8111-111111111111';

function ocrJob(data: Record<string, unknown>): Job {
  return {
    id: 'ocr-job-1',
    queueName: QUEUE_NAMES.OCR_PROCESSING,
    data: {
      documentId: DOC_ID,
      sourceUrl: 'storage://tenant-1/documents/photo.png',
      format: 'png',
      tenantId: 'tenant-1',
      userId: 'user-1',
      language: 'en',
      ...data,
    },
  } as unknown as Job;
}

function completedOutcome(text: string): Record<string, unknown> {
  return {
    status: 'completed',
    extractedText: text,
    confidence: 0.9,
    pageCount: 1,
  };
}

async function runOcr(job: Job): Promise<{ status: string; error?: string; text: string }> {
  const worker = new IngestionWorker({ enableOCR: true });
  // processJob is the BaseWorker hook BullMQ calls; drive it as the queue would.
  return (worker as unknown as { processJob(j: Job): Promise<never> }).processJob(job);
}

describe('ingestion worker OCR consumer', () => {
  beforeEach(() => {
    ocr.requests.length = 0;
    ocr.outcome = completedOutcome('invoice total 42');
  });

  // PG-074 review (tenant-isolation-bypass): the stored image is read only for the job tenant.
  it('passes the job tenant to the OCR worker', async () => {
    await runOcr(ocrJob({ tenantId: 'tenant-1' }));

    expect(ocr.requests).toHaveLength(1);
    expect(ocr.requests[0]).toMatchObject({
      sourceUrl: 'storage://tenant-1/documents/photo.png',
      tenantId: 'tenant-1',
    });
  });

  // PG-074 review (placeholder-ocr-data): no OCR engine is integrated. The job is recorded as
  // unsupported with no text, and it completes, so the queue does not retry it.
  it('records an image the OCR worker cannot read as unsupported, with no text', async () => {
    ocr.outcome = {
      status: 'unsupported',
      errorCode: 'OCR_UNSUPPORTED',
      error: 'image OCR not supported: no tesseract engine is integrated',
      extractedText: '',
      confidence: 0,
      pageCount: 0,
    };

    const result = await runOcr(ocrJob({}));

    expect(result).toMatchObject({
      status: 'unsupported',
      text: '',
      normalizedText: '',
      wordCount: 0,
      chunks: [],
      error: expect.stringMatching(/image OCR not supported/),
    });
    expect(ocr.requests).toHaveLength(1);
  });

  it('tells the agent dashboard the image was not supported, not that the agent failed', async () => {
    const agents = (await import('@intelliflow/ai-worker')) as unknown as Record<
      string,
      ReturnType<typeof vi.fn>
    >;
    ocr.outcome = {
      status: 'unsupported',
      errorCode: 'OCR_UNSUPPORTED',
      error: 'image OCR not supported: no tesseract engine is integrated',
      extractedText: '',
      confidence: 0,
      pageCount: 0,
    };

    await runOcr(ocrJob({}));

    expect(agents.markAgentError).not.toHaveBeenCalled();
    expect(agents.markAgentIdle).toHaveBeenCalledWith(
      expect.objectContaining({ agentType: 'ocr', tenantId: 'tenant-1' }),
      expect.stringMatching(/not supported/i),
      expect.objectContaining({ result: { status: 'unsupported' } })
    );
  });
});
