/**
 * Shared document text-extraction helpers.
 *
 * Single source of truth for turning an uploaded document buffer into plain
 * text + RAG chunks. Consumed by BOTH:
 *  - apps/workers/ingestion-worker (TextExtractionProcessor), and
 *  - apps/ai-worker (ingestion-workers.ts queue consumers).
 *
 * Lives in @intelliflow/worker-shared — the lean lib both already depend on —
 * so the logic is shared without the heavy ai-worker barrel (LangChain etc.)
 * leaking into ingestion-worker, and without a circular dependency.
 *
 * pdf-parse / mammoth are imported dynamically so the native parsers load only
 * when a pdf/docx is actually processed.
 *
 * @module @intelliflow/worker-shared/text-extraction
 */

/** Where an uploaded document's bytes live: the same download call the storage adapter exposes. */
export interface DocumentStorage {
  download(storageKey: string): Promise<Buffer>;
}

export interface FetchDocumentOptions {
  /** Downloads a `storage://` key. Defaults to the Supabase bucket named by the worker's env. */
  storage?: DocumentStorage;
  /**
   * The job's tenant. Required: a `storage://` key is read only from under `<tenantId>/`, and a
   * stored read without a tenant is refused rather than left unchecked.
   */
  tenantId: string;
}

const STORAGE_SCHEME = 'storage://';
const PRIMARY_BUCKET = 'case-documents';

/**
 * Download from the primary Supabase bucket over its REST API, so the lean worker library needs
 * no storage client. The service-role key stays in the worker's own environment.
 */
export function createSupabaseDocumentStorage(
  env: NodeJS.ProcessEnv = process.env
): DocumentStorage {
  return {
    async download(storageKey) {
      const base = env.SUPABASE_URL;
      const key = env.SUPABASE_SERVICE_ROLE_KEY;
      if (!base || !key) {
        throw new Error('Document storage is not configured: SUPABASE_URL or key is missing');
      }
      const path = storageKey.split('/').map(encodeURIComponent).join('/');
      const response = await fetch(`${base}/storage/v1/object/${PRIMARY_BUCKET}/${path}`, {
        headers: { Authorization: `Bearer ${key}` },
      });
      if (!response.ok) {
        throw new Error(`Failed to download document: ${response.status} ${response.statusText}`);
      }
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

/**
 * The storage key a `storage://` reference names, once it is proven to sit inside the tenant's own
 * folder. A missing or blank tenant, another tenant's key, and any empty, `.` or `..` segment are
 * refused: the download URL is resolved by `fetch`, which would collapse `tenant/../other`.
 */
function tenantStorageKey(url: string, tenantId: unknown): string {
  if (typeof tenantId !== 'string' || tenantId.trim() === '' || tenantId.includes('/')) {
    throw new Error('Refusing to read a stored document without the job tenant');
  }
  const storageKey = url.slice(STORAGE_SCHEME.length);
  const [owner, ...rest] = storageKey.split('/');
  if (owner !== tenantId) {
    throw new Error('Refusing to read a document outside the job tenant');
  }
  const unsafe = (segment: string) => segment === '' || segment === '.' || segment === '..';
  if (rest.length === 0 || rest.some(unsafe)) {
    throw new Error('Refusing a storage key that does not name a file inside the job tenant');
  }
  return storageKey;
}

/**
 * Fetch a document into a Buffer: an http(s) URL is fetched; a `storage://<storage key>` reference
 * (what the API enqueues for an uploaded file) is downloaded through the storage adapter, after
 * checking the key sits under the job's own tenant.
 * Throws a descriptive error on a non-2xx response.
 */
export async function fetchDocument(url: string, options: FetchDocumentOptions): Promise<Buffer> {
  if (url.startsWith(STORAGE_SCHEME)) {
    const storageKey = tenantStorageKey(url, options?.tenantId);
    return (options.storage ?? createSupabaseDocumentStorage()).download(storageKey);
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to fetch document: ${response.status} ${response.statusText}`);
  }
  const arrayBuffer = await response.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

/**
 * Remove `<tag …>…</tag>` blocks (script/style) from HTML, INCLUDING their text
 * content, using linear index scanning rather than a backtracking regex.
 *
 * Why not regex: a lazy `[\s\S]*?` with an end-of-input alternation is flagged
 * by SonarQube S5852 (super-linear backtracking / ReDoS). This indexOf-based
 * scan is strictly O(n).
 *
 * Robustness:
 *  - An UNCLOSED `<script>…EOF` (no `</script>`) strips through end-of-input, so
 *    the script body can never leak as extracted text.
 *  - `<scriptx>` is left intact (matched only at a real tag boundary).
 */
function stripTagBlocks(input: string, tag: string): string {
  const lower = input.toLowerCase();
  const openLead = `<${tag}`;
  const closeLead = `</${tag}`;
  const boundary = new Set(['>', '/', ' ', '\t', '\n', '\r', '\f']);

  let out = '';
  let cursor = 0;

  while (cursor < input.length) {
    const open = lower.indexOf(openLead, cursor);
    if (open === -1) {
      out += input.slice(cursor);
      break;
    }

    const charAfterName = lower[open + openLead.length];
    // Not a real tag boundary (e.g. `<scriptx`) — keep `<` and rescan after it.
    if (charAfterName !== undefined && !boundary.has(charAfterName)) {
      out += input.slice(cursor, open + 1);
      cursor = open + 1;
      continue;
    }

    // Text before the opening tag is preserved.
    out += input.slice(cursor, open);

    const openTagEnd = input.indexOf('>', open + openLead.length);
    if (openTagEnd === -1) {
      // Malformed open tag with no '>' — drop the remainder.
      break;
    }

    const close = lower.indexOf(closeLead, openTagEnd + 1);
    if (close === -1) {
      // Unclosed block — drop everything through end-of-input.
      break;
    }

    const closeTagEnd = input.indexOf('>', close + closeLead.length);
    if (closeTagEnd === -1) {
      break;
    }

    // Skip the whole `<tag …>…</tag …>` block.
    cursor = closeTagEnd + 1;
  }

  return out;
}

/**
 * Convert raw HTML to plain text: drop script/style blocks (content included),
 * strip remaining tags, and collapse whitespace.
 */
export function htmlToText(html: string): string {
  const withoutBlocks = stripTagBlocks(stripTagBlocks(html, 'script'), 'style');
  return withoutBlocks
    .replaceAll(/<[^>]{0,10000}>/g, ' ')
    .replaceAll(/\s+/g, ' ')
    .trim();
}

/**
 * Extract plain text (and best-effort metadata) from a document buffer by
 * format. Unknown formats fall back to a UTF-8 read.
 */
export async function extractTextFromBuffer(
  buffer: Buffer,
  format: string
): Promise<{ text: string; metadata?: Record<string, unknown> }> {
  switch (format) {
    case 'pdf': {
      const { PDFParse } = await import('pdf-parse');
      const parser = new PDFParse({ data: buffer });
      const textResult = await parser.getText();
      let pageCount: number | undefined;
      try {
        const info = await parser.getInfo();
        pageCount = info.total;
      } catch {
        // getInfo is best-effort
      }
      return { text: textResult.text, metadata: { pages: pageCount } };
    }
    case 'docx': {
      const mammoth = await import('mammoth');
      const result = await mammoth.extractRawText({ buffer });
      return { text: result.value };
    }
    case 'txt':
    case 'md':
    case 'rtf':
      return { text: buffer.toString('utf-8') };
    case 'html':
      return { text: htmlToText(buffer.toString('utf-8')) };
    default:
      // Fall back to plain-text read for unknown formats
      return { text: buffer.toString('utf-8') };
  }
}

/**
 * Split normalized text into overlapping word chunks for RAG indexing.
 */
export function createChunks(text: string, chunkSize = 512, overlap = 64): string[] {
  const words = text.split(' ');
  const chunks: string[] = [];
  let currentChunk: string[] = [];
  let currentLength = 0;

  for (const word of words) {
    if (currentLength + word.length + 1 > chunkSize && currentChunk.length > 0) {
      chunks.push(currentChunk.join(' '));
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
