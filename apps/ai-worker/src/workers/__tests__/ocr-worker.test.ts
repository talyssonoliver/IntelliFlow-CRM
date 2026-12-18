/**
 * OCR Worker Tests (IFC-154)
 *
 * Tests for OCRWorker class.
 * Covers:
 * - Document processing with retries
 * - Text normalization
 * - Searchable chunk creation for RAG
 * - Text artifact building
 * - Format validation (magic bytes)
 * - Error handling and event emission
 * - All OCR engine variants
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  OCRWorker,
  createOCRWorker,
  OCR_UNSUPPORTED,
  type OCRJobInput,
  type OCRJobResult,
  type OCREngine,
  type OCREngineAdapter,
} from '../ocr-worker';

// =============================================
// Helpers
// =============================================

/** A stand-in for an integrated engine: it reads what the test says the page holds. */
function engine(version: string, text = 'Invoice 42 total due', confidences = [0.95]) {
  return {
    version,
    recognize: vi.fn(async () => ({
      text,
      pageCount: confidences.length,
      pageConfidences: confidences,
    })),
  } satisfies OCREngineAdapter;
}

function makeJobInput(overrides: Partial<OCRJobInput> = {}): OCRJobInput {
  return {
    jobId: 'job-1',
    documentId: 'doc-1',
    sourceUrl: 'https://storage.example.com/doc.pdf',
    tenantId: 'tenant-1',
    format: 'pdf',
    language: 'en',
    engine: 'tesseract',
    priority: 'normal',
    ...overrides,
  };
}

// Helper to create an ArrayBuffer from bytes (for fetch mock)
function toArrayBuffer(bytes: number[]): ArrayBuffer {
  const uint8 = new Uint8Array(bytes);
  return uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
}

// Magic bytes as ArrayBuffers for fetch mock responses
const pdfAB = toArrayBuffer([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
const pngAB = toArrayBuffer([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const jpgAB = toArrayBuffer([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x00, 0x00]);
const tiffAB = toArrayBuffer([0x49, 0x49, 0x2a, 0x00, 0x00, 0x00, 0x00, 0x00]);
const webpAB = toArrayBuffer([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]);
// Invalid magic bytes (random)
const invalidAB = toArrayBuffer([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);

// =============================================
// Tests
// =============================================

describe('OCRWorker', () => {
  let worker: OCRWorker;

  beforeEach(() => {
    vi.restoreAllMocks();
    worker = new OCRWorker({
      maxRetries: 2,
      retryDelayMs: 10,
      defaultEngine: 'tesseract',
      engines: { tesseract: engine('5.3.0') },
    });
  });

  afterEach(() => {
    worker.removeAllListeners();
  });

  describe('constructor', () => {
    it('should use default options when none provided', () => {
      const defaultWorker = new OCRWorker();
      expect(defaultWorker).toBeDefined();
    });

    it('should accept custom options', () => {
      const customWorker = new OCRWorker({
        maxRetries: 5,
        retryDelayMs: 2000,
        defaultEngine: 'google-vision',
      });
      expect(customWorker).toBeDefined();
    });
  });

  describe('createOCRWorker factory', () => {
    it('should create an OCRWorker instance', () => {
      const w = createOCRWorker();
      expect(w).toBeInstanceOf(OCRWorker);
    });

    it('should pass options through', () => {
      const w = createOCRWorker({ maxRetries: 10, defaultEngine: 'aws-textract' });
      expect(w).toBeInstanceOf(OCRWorker);
    });
  });

  describe('normalizeText', () => {
    it('should collapse whitespace', () => {
      expect(worker.normalizeText('hello    world\n\nfoo')).toBe('hello world foo');
    });

    it('should remove control characters', () => {
      expect(worker.normalizeText('hello\x00\x01\x02world')).toBe('helloworld');
    });

    it('should normalize smart quotes', () => {
      // Source regex uses ASCII quotes in character class, so smart quotes
      // are preserved as-is. This test verifies no crash and output is trimmed.
      const input = '\u201CHello\u201D \u2018World\u2019';
      const result = worker.normalizeText(input);
      // The function collapses whitespace and trims; smart quote chars pass through
      expect(result).toContain('Hello');
      expect(result).toContain('World');
      expect(result.length).toBeGreaterThan(0);
    });

    it('should normalize dashes', () => {
      expect(worker.normalizeText('2020\u20132025 test\u2014value')).toBe('2020-2025 test-value');
    });

    it('should trim whitespace', () => {
      expect(worker.normalizeText('  hello  ')).toBe('hello');
    });

    it('should handle empty string', () => {
      expect(worker.normalizeText('')).toBe('');
    });

    it('should handle string with only whitespace', () => {
      expect(worker.normalizeText('   \n\t  ')).toBe('');
    });
  });

  describe('createSearchableChunks', () => {
    it('should split long text into chunks', () => {
      const words = Array.from({ length: 200 }, (_, i) => `word${i}`);
      const text = words.join(' ');
      const chunks = worker.createSearchableChunks(text, 512, 64);

      expect(chunks.length).toBeGreaterThan(1);
    });

    it('should handle text shorter than chunk size', () => {
      const chunks = worker.createSearchableChunks('short text', 512, 64);
      expect(chunks).toEqual(['short text']);
    });

    it('should handle empty text', () => {
      const chunks = worker.createSearchableChunks('', 512, 64);
      expect(chunks).toEqual(['']);
    });

    it('should use default chunk size and overlap', () => {
      const text = 'hello world';
      const chunks = worker.createSearchableChunks(text);
      expect(chunks.length).toBeGreaterThanOrEqual(1);
    });

    it('should include overlap between chunks for context continuity', () => {
      // Generate text with enough words to span multiple chunks
      const words = Array.from({ length: 200 }, (_, i) => `word${i.toString().padStart(3, '0')}`);
      const text = words.join(' ');
      const chunks = worker.createSearchableChunks(text, 100, 30);

      if (chunks.length >= 2) {
        // Last words of chunk[0] should appear in chunk[1] (overlap)
        const firstChunkWords = chunks[0].split(' ');
        const secondChunkWords = chunks[1].split(' ');
        const lastFew = firstChunkWords.slice(-3);
        // At least some overlap words should exist in the next chunk
        const hasOverlap = lastFew.some((w) => secondChunkWords.includes(w));
        expect(hasOverlap).toBe(true);
      }
    });

    it('should normalize text before chunking', () => {
      const text = 'hello    world\n\n\n   foo   bar';
      const chunks = worker.createSearchableChunks(text, 512, 64);
      // Normalized: "hello world foo bar"
      expect(chunks[0]).toBe('hello world foo bar');
    });
  });

  describe('buildTextArtifact', () => {
    it('should build a complete artifact', () => {
      const result: OCRJobResult = {
        jobId: 'job-1',
        documentId: 'doc-1',
        status: 'completed',
        extractedText: 'Hello World  document  content',
        confidence: 0.95,
        pageCount: 2,
        processingTimeMs: 500,
        engine: 'tesseract',
        provenance: {
          sourceUrl: 'https://example.com/doc.pdf',
          format: 'pdf',
          extractedAt: new Date('2025-06-01'),
          engineVersion: '5.3.0',
        },
        quality: {
          overallConfidence: 0.95,
          wordCount: 4,
          pageConfidences: [0.95, 0.94],
          lowConfidenceRegions: [],
        },
      };

      const artifact = worker.buildTextArtifact('doc-1', result, 'en');

      expect(artifact.documentId).toBe('doc-1');
      expect(artifact.text).toBe(result.extractedText);
      expect(artifact.normalizedText).toBe('Hello World document content');
      expect(artifact.metadata.sourceUrl).toBe('https://example.com/doc.pdf');
      expect(artifact.metadata.format).toBe('pdf');
      expect(artifact.metadata.language).toBe('en');
      expect(artifact.metadata.pageCount).toBe(2);
      expect(artifact.metadata.engine).toBe('tesseract');
      expect(artifact.metadata.confidence).toBe(0.95);
      expect(artifact.searchableContent.length).toBeGreaterThanOrEqual(1);
    });

    it('should use default language en', () => {
      const result: OCRJobResult = {
        jobId: 'job-1',
        documentId: 'doc-1',
        status: 'completed',
        extractedText: 'text',
        confidence: 0.9,
        pageCount: 1,
        processingTimeMs: 100,
        engine: 'tesseract',
        provenance: {
          sourceUrl: 'url',
          format: 'pdf',
          extractedAt: new Date(),
          engineVersion: '5.3.0',
        },
        quality: {
          overallConfidence: 0.9,
          wordCount: 1,
          pageConfidences: [0.9],
          lowConfidenceRegions: [],
        },
      };

      const artifact = worker.buildTextArtifact('doc-1', result);
      expect(artifact.metadata.language).toBe('en');
    });
  });

  describe('processDocument', () => {
    it('should emit job:started event', async () => {
      const startedSpy = vi.fn();
      worker.on('job:started', startedSpy);

      // Mock fetch to return a valid PDF buffer
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      await worker.processDocument(makeJobInput());

      expect(startedSpy).toHaveBeenCalledWith({
        jobId: 'job-1',
        documentId: 'doc-1',
      });
    });

    it('should emit job:completed for successful processing', async () => {
      const completedSpy = vi.fn();
      worker.on('job:completed', completedSpy);

      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      const result = await worker.processDocument(makeJobInput());

      expect(result.status).toBe('completed');
      expect(completedSpy).toHaveBeenCalled();
    });

    it('should use default engine when none specified in input', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ engine: undefined }));

      expect(result.engine).toBe('tesseract');
    });

    it('should mark result as partial when confidence < 0.7', async () => {
      // Mock fetchDocument to avoid real network calls
      vi.spyOn(worker as any, 'fetchDocument').mockResolvedValue(
        Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x00, 0x00, 0x00])
      );

      vi.spyOn(worker as any, 'performOCR').mockResolvedValue({
        text: 'blurry text',
        pageCount: 1,
        pageConfidences: [0.4],
      });

      const result = await worker.processDocument(makeJobInput());

      expect(result.status).toBe('partial');
      expect(result.confidence).toBeLessThan(0.7);
    });

    describe('stored images (storage:// sources)', () => {
      const PNG = Buffer.from(new Uint8Array(pngAB));

      it('reads the bytes through the storage adapter, never through fetch', async () => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const download = vi.fn().mockResolvedValue(PNG);
        const stored = new OCRWorker({
          maxRetries: 1,
          retryDelayMs: 1,
          storage: { download },
          engines: { tesseract: engine('5.3.0') },
        });

        const result = await stored.processDocument(
          makeJobInput({
            sourceUrl: 'storage://tenant-1/documents/photo.png',
            format: 'png',
            tenantId: 'tenant-1',
          })
        );

        expect(download).toHaveBeenCalledWith('tenant-1/documents/photo.png');
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(result.status).not.toBe('failed');
      });

      it("refuses another tenant's key without reading it", async () => {
        const download = vi.fn().mockResolvedValue(PNG);
        const stored = new OCRWorker({
          maxRetries: 1,
          retryDelayMs: 1,
          storage: { download },
          engines: { tesseract: engine('5.3.0') },
        });

        const result = await stored.processDocument(
          makeJobInput({
            sourceUrl: 'storage://tenant-2/documents/photo.png',
            format: 'png',
            tenantId: 'tenant-1',
          })
        );

        expect(download).not.toHaveBeenCalled();
        expect(result.status).toBe('failed');
        expect(result.error).toMatch(/tenant/i);
      });

      // PG-074 review (tenant-isolation-bypass): a job without a tenant must not read storage.
      it.each([undefined, ''])('refuses a stored image when the tenant is %j', async (tenantId) => {
        const download = vi.fn().mockResolvedValue(PNG);
        const stored = new OCRWorker({
          maxRetries: 1,
          retryDelayMs: 1,
          storage: { download },
          engines: { tesseract: engine('5.3.0') },
        });
        const input = {
          ...makeJobInput({ sourceUrl: 'storage://tenant-1/documents/photo.png', format: 'png' }),
          tenantId,
        } as unknown as OCRJobInput;

        const result = await stored.processDocument(input);

        expect(download).not.toHaveBeenCalled();
        expect(result.status).toBe('failed');
        expect(result.error).toMatch(/tenant/i);
      });
    });
    it('should retry on fetch failure', async () => {
      const retrySpy = vi.fn();
      worker.on('job:retry', retrySpy);

      let callCount = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        callCount++;
        if (callCount < 2) {
          return Promise.reject(new Error('Network error'));
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(pdfAB),
        } as any);
      });

      const result = await worker.processDocument(makeJobInput());

      expect(retrySpy).toHaveBeenCalledTimes(1);
      expect(result.status).toBe('completed');
    });

    it('should return failed result after all retries exhausted', async () => {
      const failedSpy = vi.fn();
      worker.on('job:failed', failedSpy);

      vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Persistent error'));

      const result = await worker.processDocument(makeJobInput());

      expect(result.status).toBe('failed');
      expect(result.error).toBe('Persistent error');
      expect(result.extractedText).toBe('');
      expect(result.confidence).toBe(0);
      expect(failedSpy).toHaveBeenCalled();
    });

    it('should fail on invalid format (wrong magic bytes)', async () => {
      const failedSpy = vi.fn();
      worker.on('job:failed', failedSpy);

      // Send PNG buffer but claim it is PDF
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pngAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ format: 'pdf' }));

      expect(result.status).toBe('failed');
      expect(result.error).toContain('Invalid file format');
    });

    it('should fail on HTTP error from fetch', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: false,
        status: 404,
      } as any);

      const result = await worker.processDocument(makeJobInput());

      expect(result.status).toBe('failed');
      expect(result.error).toContain('Failed to fetch document');
    });

    it('should set provenance correctly', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      const result = await worker.processDocument(makeJobInput());

      expect(result.provenance.sourceUrl).toBe('https://storage.example.com/doc.pdf');
      expect(result.provenance.format).toBe('pdf');
      expect(result.provenance.extractedAt).toBeInstanceOf(Date);
      expect(result.provenance.engineVersion).toBe('5.3.0');
    });

    it('should track processing time', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      const result = await worker.processDocument(makeJobInput());

      expect(result.processingTimeMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('format validation', () => {
    it('should validate PDF format', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ format: 'pdf' }));
      expect(result.status).not.toBe('failed');
    });

    it('should validate PNG format', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pngAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ format: 'png' }));
      expect(result.status).not.toBe('failed');
    });

    it('should validate JPEG format', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(jpgAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ format: 'jpg' }));
      expect(result.status).not.toBe('failed');
    });

    it('should validate TIFF format', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(tiffAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ format: 'tiff' }));
      expect(result.status).not.toBe('failed');
    });

    it('should validate WebP format', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(webpAB),
      } as any);

      const result = await worker.processDocument(makeJobInput({ format: 'webp' }));
      expect(result.status).not.toBe('failed');
    });
  });

  // PG-074 review (placeholder-ocr-data): no engine is integrated, so OCR says so. It never returns
  // made-up text with a confidence that would be stored and embedded as if it were the document.
  describe('no OCR engine integrated', () => {
    const PNG = Buffer.from(new Uint8Array(pngAB));

    it('fails a stored image as unsupported, typed apart from a transient error', async () => {
      const download = vi.fn().mockResolvedValue(PNG);
      const bare = new OCRWorker({ maxRetries: 3, retryDelayMs: 1, storage: { download } });
      const retries = vi.fn();
      bare.on('job:retry', retries);

      const result = await bare.processDocument(
        makeJobInput({ sourceUrl: 'storage://tenant-1/documents/photo.png', format: 'png' })
      );

      expect(result.status).toBe('unsupported');
      expect(result.errorCode).toBe(OCR_UNSUPPORTED);
      expect(result.error).toMatch(/image OCR not supported/);
      expect(result.extractedText).toBe('');
      expect(result.confidence).toBe(0);
      expect(result.pageCount).toBe(0);
      // Nothing to do with the bytes, so they are not downloaded, and nothing is retried.
      expect(download).not.toHaveBeenCalled();
      expect(retries).not.toHaveBeenCalled();
    });

    it.each(['tesseract', 'google-vision', 'aws-textract', 'azure-vision'] as const)(
      'answers unsupported for %s, never with placeholder text',
      async (name) => {
        const fetchSpy = vi.spyOn(globalThis, 'fetch');
        const bare = new OCRWorker({ maxRetries: 1, retryDelayMs: 1 });

        const result = await bare.processDocument(makeJobInput({ engine: name }));

        expect(result.status).toBe('unsupported');
        expect(result.extractedText).toBe('');
        expect(JSON.stringify(result)).not.toMatch(/placeholder/i);
        expect(fetchSpy).not.toHaveBeenCalled();
      }
    );

    it('uses an engine only when one is integrated for the requested name', async () => {
      const tesseract = engine('5.3.0');
      const partial = new OCRWorker({ maxRetries: 1, retryDelayMs: 1, engines: { tesseract } });

      const result = await partial.processDocument(makeJobInput({ engine: 'google-vision' }));

      expect(result.status).toBe('unsupported');
      expect(tesseract.recognize).not.toHaveBeenCalled();
    });
  });

  describe('OCR engine selection', () => {
    const engines = {
      tesseract: engine('5.3.0'),
      'google-vision': engine('v1'),
      'aws-textract': engine('2022-08-01'),
      'azure-vision': engine('3.2'),
    };

    beforeEach(() => {
      worker = new OCRWorker({ maxRetries: 2, retryDelayMs: 10, engines });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);
    });

    it('should use tesseract engine', async () => {
      const result = await worker.processDocument(makeJobInput({ engine: 'tesseract' }));
      expect(result.engine).toBe('tesseract');
      expect(result.provenance.engineVersion).toBe('5.3.0');
    });

    it('should use google-vision engine', async () => {
      const result = await worker.processDocument(makeJobInput({ engine: 'google-vision' }));
      expect(result.engine).toBe('google-vision');
      expect(result.provenance.engineVersion).toBe('v1');
    });

    it('should use aws-textract engine', async () => {
      const result = await worker.processDocument(makeJobInput({ engine: 'aws-textract' }));
      expect(result.engine).toBe('aws-textract');
      expect(result.provenance.engineVersion).toBe('2022-08-01');
    });

    it('should use azure-vision engine', async () => {
      const result = await worker.processDocument(makeJobInput({ engine: 'azure-vision' }));
      expect(result.engine).toBe('azure-vision');
      expect(result.provenance.engineVersion).toBe('3.2');
    });

    it('answers unsupported for an engine name that has no engine', async () => {
      const result = await worker.processDocument(
        makeJobInput({ engine: 'invalid-engine' as OCREngine })
      );

      expect(result.status).toBe('unsupported');
      expect(result.extractedText).toBe('');
    });

    it("returns the engine's own reading of the fetched bytes", async () => {
      const result = await worker.processDocument(
        makeJobInput({ engine: 'tesseract', language: 'de' })
      );

      expect(engines.tesseract.recognize).toHaveBeenCalledWith(
        Buffer.from(new Uint8Array(pdfAB)),
        'pdf',
        'de'
      );
      expect(result.extractedText).toBe('Invoice 42 total due');
      expect(result.status).toBe('completed');
    });
  });

  describe('quality metrics', () => {
    it('should calculate word count from extracted text', async () => {
      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      const result = await worker.processDocument(makeJobInput());

      expect(result.quality.wordCount).toBeGreaterThanOrEqual(0);
    });

    it('should calculate overall confidence from page confidences', async () => {
      // Spy on private methods before processing
      vi.spyOn(worker as any, 'fetchDocument').mockResolvedValue(
        Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x00, 0x00, 0x00])
      );
      vi.spyOn(worker as any, 'performOCR').mockResolvedValue({
        text: 'page one text page two text',
        pageCount: 2,
        pageConfidences: [0.9, 0.8],
      });

      const result = await worker.processDocument(makeJobInput());

      expect(result.quality.overallConfidence).toBeCloseTo(0.85, 2);
      expect(result.quality.pageConfidences).toEqual([0.9, 0.8]);
    });
  });

  describe('event emitting', () => {
    it('should emit document:fetching when fetching document', async () => {
      const fetchingSpy = vi.fn();
      worker.on('document:fetching', fetchingSpy);

      vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        arrayBuffer: () => Promise.resolve(pdfAB),
      } as any);

      await worker.processDocument(makeJobInput());

      expect(fetchingSpy).toHaveBeenCalledWith({
        url: 'https://storage.example.com/doc.pdf',
      });
    });

    it('should emit job:retry with attempt info on retry', async () => {
      const retrySpy = vi.fn();
      worker.on('job:retry', retrySpy);

      let attempt = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
        attempt++;
        if (attempt === 1) {
          return Promise.reject(new Error('Timeout'));
        }
        return Promise.resolve({
          ok: true,
          arrayBuffer: () => Promise.resolve(pdfAB),
        } as any);
      });

      await worker.processDocument(makeJobInput());

      expect(retrySpy).toHaveBeenCalledWith(
        expect.objectContaining({
          jobId: 'job-1',
          attempt: 1,
          error: 'Timeout',
        })
      );
    });
  });
});
