/**
 * OCR Worker
 *
 * Processes scanned PDFs and images to extract text for search and RAG.
 * Supports multiple OCR engines with quality metrics tracking.
 *
 * @module workers/ocr-worker
 * @task IFC-154
 */

import { EventEmitter } from 'node:events';
import {
  fetchDocument as fetchStoredDocument,
  type DocumentStorage,
} from '@intelliflow/worker-shared';

// ============================================================================
// Types
// ============================================================================

export type SupportedFormat = 'pdf' | 'png' | 'jpg' | 'jpeg' | 'tiff' | 'webp';

export type OCREngine = 'tesseract' | 'google-vision' | 'aws-textract' | 'azure-vision';

export interface OCRJobInput {
  jobId: string;
  documentId: string;
  sourceUrl: string;
  /** The tenant the job belongs to. Required: a storage:// source is read only from under it. */
  tenantId: string;
  format: SupportedFormat;
  language?: string;
  engine?: OCREngine;
  priority?: 'low' | 'normal' | 'high';
}

/** The text an engine read from a document, page by page. */
export interface OCRRecognition {
  text: string;
  pageCount: number;
  pageConfidences: number[];
}

/**
 * One integrated OCR engine. None ships today: until one is supplied for an engine name, a job for
 * it is answered as unsupported, never with made-up text (repo rule: never mock or simulate data).
 */
export interface OCREngineAdapter {
  /** The engine's real version, recorded in each result's provenance. */
  readonly version: string;
  recognize(buffer: Buffer, format: SupportedFormat, language?: string): Promise<OCRRecognition>;
}

/** The error code of a job no integrated engine can read. Not transient: never retried. */
export const OCR_UNSUPPORTED = 'OCR_UNSUPPORTED' as const;

export interface OCRWorkerOptions {
  maxRetries?: number;
  retryDelayMs?: number;
  defaultEngine?: OCREngine;
  /** Reads storage:// sources; defaults to the Supabase storage REST API. */
  storage?: DocumentStorage;
  /** The integrated engines, by name. Empty by default: every job is answered as unsupported. */
  engines?: Partial<Record<OCREngine, OCREngineAdapter>>;
}

export interface OCRJobResult {
  jobId: string;
  documentId: string;
  /** `unsupported`: no OCR engine is integrated for the request; nothing was read or retried. */
  status: 'completed' | 'failed' | 'partial' | 'unsupported';
  /** Set with `unsupported`, so a caller can tell it from a transient failure. */
  errorCode?: typeof OCR_UNSUPPORTED;
  extractedText: string;
  confidence: number;
  pageCount: number;
  processingTimeMs: number;
  engine: OCREngine;
  provenance: OCRProvenance;
  quality: OCRQualityMetrics;
  error?: string;
}

export interface OCRProvenance {
  sourceUrl: string;
  format: SupportedFormat;
  extractedAt: Date;
  engineVersion: string;
  modelVersion?: string;
}

export interface OCRQualityMetrics {
  overallConfidence: number;
  characterAccuracy?: number;
  wordCount: number;
  pageConfidences: number[];
  lowConfidenceRegions: LowConfidenceRegion[];
}

export interface LowConfidenceRegion {
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  text: string;
}

export interface ExtractedTextArtifact {
  documentId: string;
  text: string;
  normalizedText: string;
  metadata: {
    sourceUrl: string;
    format: SupportedFormat;
    language: string;
    pageCount: number;
    wordCount: number;
    extractedAt: Date;
    engine: OCREngine;
    confidence: number;
  };
  searchableContent: string[];
  embeddings?: number[][];
}

// ============================================================================
// OCR Worker Class
// ============================================================================

export class OCRWorker extends EventEmitter {
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly defaultEngine: OCREngine;
  private readonly storage?: DocumentStorage;
  private readonly engines: Partial<Record<OCREngine, OCREngineAdapter>>;

  constructor(options?: OCRWorkerOptions) {
    super();
    this.maxRetries = options?.maxRetries ?? 3;
    this.retryDelayMs = options?.retryDelayMs ?? 1000;
    this.defaultEngine = options?.defaultEngine ?? 'tesseract';
    this.storage = options?.storage;
    this.engines = options?.engines ?? {};
  }

  /**
   * Process a document for OCR extraction
   */
  async processDocument(input: OCRJobInput): Promise<OCRJobResult> {
    const startTime = Date.now();
    const engine = input.engine ?? this.defaultEngine;

    this.emit('job:started', { jobId: input.jobId, documentId: input.documentId });

    // No engine for this request: say so at once. The document is not downloaded (nothing could
    // read it) and the job is not retried (it would fail the same way every time).
    const adapter = this.engines[engine];
    if (!adapter) {
      const unsupported = this.unsupportedResult(input, engine, startTime);
      this.emit('job:unsupported', unsupported);
      return unsupported;
    }

    let lastError: Error | undefined;

    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      try {
        // Fetch document
        const documentBuffer = await this.fetchDocument(input.sourceUrl, input.tenantId);

        // Validate format
        this.validateFormat(input.format, documentBuffer);

        const ocrResult = await this.performOCR(
          adapter,
          documentBuffer,
          input.format,
          input.language
        );

        // Calculate quality metrics
        const quality = this.calculateQualityMetrics(ocrResult);

        // Build result
        const result: OCRJobResult = {
          jobId: input.jobId,
          documentId: input.documentId,
          status: quality.overallConfidence >= 0.7 ? 'completed' : 'partial',
          extractedText: ocrResult.text,
          confidence: quality.overallConfidence,
          pageCount: ocrResult.pageCount,
          processingTimeMs: Date.now() - startTime,
          engine,
          provenance: {
            sourceUrl: input.sourceUrl,
            format: input.format,
            extractedAt: new Date(),
            engineVersion: adapter.version,
          },
          quality,
        };

        this.emit('job:completed', result);
        return result;
      } catch (error) {
        lastError = error as Error;
        this.emit('job:retry', {
          jobId: input.jobId,
          attempt: attempt + 1,
          error: lastError.message,
        });

        if (attempt < this.maxRetries - 1) {
          await this.delay(this.retryDelayMs * Math.pow(2, attempt));
        }
      }
    }

    // All retries failed
    const failedResult: OCRJobResult = {
      ...this.emptyResult(input, engine, adapter.version, startTime),
      status: 'failed',
      error: lastError?.message ?? 'Unknown error',
    };

    this.emit('job:failed', failedResult);
    return failedResult;
  }

  /** A result that read nothing: no text, no pages, no confidence. */
  private emptyResult(
    input: OCRJobInput,
    engine: OCREngine,
    engineVersion: string,
    startTime: number
  ): Omit<OCRJobResult, 'status'> {
    return {
      jobId: input.jobId,
      documentId: input.documentId,
      extractedText: '',
      confidence: 0,
      pageCount: 0,
      processingTimeMs: Date.now() - startTime,
      engine,
      provenance: {
        sourceUrl: input.sourceUrl,
        format: input.format,
        extractedAt: new Date(),
        engineVersion,
      },
      quality: {
        overallConfidence: 0,
        wordCount: 0,
        pageConfidences: [],
        lowConfidenceRegions: [],
      },
    };
  }

  private unsupportedResult(
    input: OCRJobInput,
    engine: OCREngine,
    startTime: number
  ): OCRJobResult {
    return {
      ...this.emptyResult(input, engine, 'none', startTime),
      status: 'unsupported',
      errorCode: OCR_UNSUPPORTED,
      error: `image OCR not supported: no ${engine} engine is integrated`,
    };
  }

  /**
   * Normalize extracted text for search and RAG
   */
  normalizeText(text: string): string {
    return (
      text
        // Normalize whitespace
        .replaceAll(/\s+/g, ' ')
        // Remove control characters
        // eslint-disable-next-line no-control-regex
        .replaceAll(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
        // Normalize quotes (U+201C left and U+201D right double quotation marks — distinct chars)
        .replaceAll(/[""]/g, '"') // NOSONAR javascript:S5869
        .replaceAll("'", "'")
        // Normalize dashes
        .replaceAll(/[–—]/g, '-')
        // Trim
        .trim()
    );
  }

  /**
   * Create searchable content chunks for RAG
   */
  createSearchableChunks(text: string, chunkSize = 512, overlap = 64): string[] {
    const normalized = this.normalizeText(text);
    const words = normalized.split(' ');
    const chunks: string[] = [];

    let currentChunk: string[] = [];
    let currentLength = 0;

    for (const word of words) {
      if (currentLength + word.length + 1 > chunkSize && currentChunk.length > 0) {
        chunks.push(currentChunk.join(' '));

        // Keep overlap words for context
        const overlapWords = Math.ceil(overlap / 5);
        currentChunk = currentChunk.slice(-overlapWords);
        currentLength = currentChunk.join(' ').length;
      }

      currentChunk.push(word);
      currentLength += word.length + 1;
    }

    if (currentChunk.length > 0) {
      chunks.push(currentChunk.join(' '));
    }

    return chunks;
  }

  /**
   * Build artifact for storage
   */
  buildTextArtifact(
    documentId: string,
    result: OCRJobResult,
    language = 'en'
  ): ExtractedTextArtifact {
    const normalizedText = this.normalizeText(result.extractedText);
    const chunks = this.createSearchableChunks(normalizedText);

    return {
      documentId,
      text: result.extractedText,
      normalizedText,
      metadata: {
        sourceUrl: result.provenance.sourceUrl,
        format: result.provenance.format,
        language,
        pageCount: result.pageCount,
        wordCount: result.quality.wordCount,
        extractedAt: result.provenance.extractedAt,
        engine: result.engine,
        confidence: result.confidence,
      },
      searchableContent: chunks,
    };
  }

  // ============================================================================
  // Private Methods
  // ============================================================================

  private async fetchDocument(url: string, tenantId: string): Promise<Buffer> {
    this.emit('document:fetching', { url });

    // An uploaded file is addressed as storage://<tenant>/<path>: fetch() cannot read that, so it goes
    // through the storage adapter, which also refuses a key outside the job's tenant.
    if (url.startsWith('storage://')) {
      return fetchStoredDocument(url, { storage: this.storage, tenantId });
    }

    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Failed to fetch document: ${response.status}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }

  private validateFormat(format: SupportedFormat, buffer: Buffer): void {
    // Validate magic bytes for each format
    const magicBytes: Record<SupportedFormat, number[][]> = {
      pdf: [[0x25, 0x50, 0x44, 0x46]], // %PDF
      png: [[0x89, 0x50, 0x4e, 0x47]], // PNG signature
      jpg: [[0xff, 0xd8, 0xff]],
      jpeg: [[0xff, 0xd8, 0xff]],
      tiff: [
        [0x49, 0x49, 0x2a, 0x00], // Little endian
        [0x4d, 0x4d, 0x00, 0x2a], // Big endian
      ],
      webp: [[0x52, 0x49, 0x46, 0x46]], // RIFF
    };

    const expectedMagic = magicBytes[format];
    const bufferStart = Array.from(buffer.subarray(0, 8));

    const isValid = expectedMagic.some((magic) =>
      magic.every((byte, idx) => bufferStart[idx] === byte)
    );

    if (!isValid) {
      throw new Error(`Invalid file format: expected ${format}`);
    }
  }

  /** Reads the document with the engine integrated for the request (no engine, no call). */
  private performOCR(
    adapter: OCREngineAdapter,
    buffer: Buffer,
    format: SupportedFormat,
    language?: string
  ): Promise<OCRRecognition> {
    return adapter.recognize(buffer, format, language);
  }

  private calculateQualityMetrics(ocrResult: OCRRecognition): OCRQualityMetrics {
    const words = ocrResult.text.split(/\s+/).filter((w) => w.length > 0);
    const overallConfidence =
      ocrResult.pageConfidences.reduce((a, b) => a + b, 0) / ocrResult.pageConfidences.length;

    return {
      overallConfidence,
      wordCount: words.length,
      pageConfidences: ocrResult.pageConfidences,
      lowConfidenceRegions: [], // Would be populated by actual OCR engine
    };
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

// ============================================================================
// Factory and Exports
// ============================================================================

export function createOCRWorker(options?: OCRWorkerOptions): OCRWorker {
  return new OCRWorker(options);
}

export default OCRWorker;
