/**
 * PG-074 review (placeholder-ocr-data): the ai-worker OCR consumer with the REAL OCRWorker.
 *
 * No OCR engine is integrated. A stored image must come back as unsupported, with nothing embedded
 * and nothing retried: never a made-up "extraction" that is then stored and embedded as if it were
 * the document. Only the queue (BullMQ) and the network are replaced.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import pino from 'pino';

const workers = vi.hoisted(() => [] as unknown[][]);

vi.mock('bullmq', () => {
  class Queue {
    async close() {}
  }
  class Worker {
    constructor(...args: unknown[]) {
      workers.push(args);
    }
    on() {}
    async close() {}
  }
  return { Queue, Worker };
});

import { bootIngestionWorkers, OCR_PROCESSING_QUEUE } from '../ingestion-workers.js';

type OcrProcessor = (job: { id: string; data: Record<string, unknown> }) => Promise<{
  status: string;
  text: string;
  normalizedText: string;
  chunks: string[];
  error?: string;
}>;

describe('ai-worker OCR consumer with no OCR engine', () => {
  let embed: ReturnType<typeof vi.fn>;
  let processOcr: OcrProcessor;

  beforeEach(async () => {
    workers.length = 0;
    embed = vi.fn().mockResolvedValue([0.1]);
    await bootIngestionWorkers(
      { host: 'localhost', port: 6379 },
      embed as unknown as (text: string) => Promise<number[] | null>,
      pino({ level: 'silent' })
    );
    processOcr = workers.find((args) => args[0] === OCR_PROCESSING_QUEUE)![1] as OcrProcessor;
  });

  it('records a stored image as unsupported and embeds nothing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await processOcr({
      id: 'ocr-1',
      data: {
        documentId: '11111111-1111-4111-8111-111111111111',
        sourceUrl: 'storage://tenant-1/documents/photo.png',
        format: 'png',
        tenantId: 'tenant-1',
        language: 'en',
        options: { generateEmbeddings: true },
      },
    });

    expect(result.status).toBe('unsupported');
    expect(result.error).toMatch(/image OCR not supported/);
    expect(result.text).toBe('');
    expect(result.chunks).toEqual([]);
    expect(embed).not.toHaveBeenCalled();
    // The image is never downloaded: there is nothing that could read it.
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
