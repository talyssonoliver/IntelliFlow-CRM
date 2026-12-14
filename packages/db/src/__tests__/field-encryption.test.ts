/**
 * Field-level encryption tests — packages/db
 *
 * Validates that:
 * 1. prisma-field-encryption extension wires correctly in client.ts
 * 2. The production startup assertion fires when key is missing
 * 3. createPrismaClient returns an extended client (has $extends chain)
 * 4. Schema annotations are present for the three target fields
 *
 * NOTE: Integration-style tests that write to the database (roundtrip + raw
 * query) require a live DATABASE_URL and PRISMA_FIELD_ENCRYPTION_KEY.  Those
 * tests are tagged [integration] and are skipped in CI unless both env vars
 * are set.  The unit tests below run unconditionally.
 *
 * Related: DBA-015, DBA-018, sprint-18-prompt-encryption.md
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ---------------------------------------------------------------------------
// 1. Schema annotation verification (static — no DB required)
// ---------------------------------------------------------------------------

describe('schema.prisma — @encrypted annotations', () => {
  const schemaPath = path.resolve(__dirname, '../../prisma/schema.prisma');
  let schema: string;

  beforeEach(() => {
    schema = fs.readFileSync(schemaPath, 'utf-8');
  });

  it('annotates ChainVersion.prompt with /// @encrypted', () => {
    // Normalise CRLF → LF first. Use [^\S\n]* (non-newline whitespace) between
    // the doc comment and the newline so that \s* does not consume the \n.
    const n = schema.replace(/\r\n/g, '\n');
    // Check the annotation appears adjacent to the field declaration
    expect(n).toContain('/// @encrypted\n  prompt          String   @db.Text');
  });

  it('annotates ChainVersion.systemPrompt with /// @encrypted', () => {
    const n = schema.replace(/\r\n/g, '\n');
    expect(n).toContain('/// @encrypted\n  systemPrompt    String?  @db.Text');
  });

  it('annotates WebhookEndpoint.secret with /// @encrypted', () => {
    const n = schema.replace(/\r\n/g, '\n');
    expect(n).toContain('/// @encrypted\n  secret      String?');
  });

  it('annotates TaskAutomationRule.webhookSecret and webhookSecretPrevious (PG-208)', () => {
    const n = schema.replace(/\r\n/g, '\n');
    expect(n).toMatch(/\/\/\/ @encrypted[^\n]*\n\s+webhookSecret\s+String\?/);
    expect(n).toMatch(/\/\/\/ @encrypted[^\n]*\n\s+webhookSecretPrevious\s+String\?/);
    // The URL token is stored only as a hash and must not be encrypted.
    expect(n).not.toMatch(/\/\/\/\s*@encrypted[^\n]*\n\s*webhookTokenHash/);
  });

  it('does NOT annotate promptHash with /// @encrypted (must stay plaintext)', () => {
    // promptHash must not have @encrypted — it is a SHA-256 hash used for
    // integrity checks and must remain readable without the encryption key.
    const n = schema.replace(/\r\n/g, '\n');
    // Verify the promptHash line exists
    expect(n).toContain('promptHash      String   // SHA256');
    // Verify that promptHash is NOT preceded by the @encrypted annotation
    // (i.e., no pattern `/// @encrypted\n  promptHash` anywhere in schema)
    expect(n).not.toMatch(/\/\/\/\s*@encrypted[^\n]*\n\s*promptHash/);
  });

  it('contains exactly thirteen @encrypted annotations total (3 + PG-207 mailbox and OAuth secrets + PG-208 webhook secrets + PG-199 BYOK key + INT-01/02 connection token and calendar connect verifier + INT-02 queued grant token)', () => {
    const matches = schema.match(/\/\/\/\s*@encrypted/gm) ?? [];
    expect(matches).toHaveLength(13);
  });

  it('annotates the PG-207 mailbox and OAuth-state secrets', () => {
    const n = schema.replace(/\r\n/g, '\n');
    for (const field of ['smtpPassword', 'imapPassword', 'refreshToken', 'codeVerifier']) {
      expect(n).toMatch(new RegExp(`///\\s*@encrypted[^\\n]*\\n\\s*${field}\\s`));
    }
  });

  it('every annotated field is in ENCRYPTED_FIELDS (the map, not the comment, drives encryption)', async () => {
    const { ENCRYPTED_FIELDS } = await import('../field-encryption.js');
    const n = schema.replace(/\r\n/g, '\n');
    const annotated: string[] = [];
    let model = '';
    const lines = n.split('\n');
    lines.forEach((line, i) => {
      const m = /^model\s+(\w+)\s*\{/.exec(line);
      if (m) model = m[1] ?? '';
      if (/^\s*\/\/\/\s*@encrypted/.test(line)) {
        const field = /^\s*(\w+)\s/.exec(lines[i + 1] ?? '')?.[1];
        annotated.push(`${model}.${field}`);
      }
    });
    const mapped = Object.entries(ENCRYPTED_FIELDS).flatMap(([m, fields]) =>
      fields.map((f) => `${m}.${f}`)
    );
    expect([...annotated].sort()).toEqual([...mapped].sort());
    expect(ENCRYPTED_FIELDS.EmailMailbox).toEqual(['smtpPassword', 'imapPassword', 'refreshToken']);
    expect(ENCRYPTED_FIELDS.EmailOAuthState).toEqual(['codeVerifier']);
    expect(ENCRYPTED_FIELDS.TaskAutomationRule).toEqual(['webhookSecret', 'webhookSecretPrevious']);
    expect(ENCRYPTED_FIELDS.TenantAIProviderKey).toEqual(['apiKey']);
  });
});

// ---------------------------------------------------------------------------
// 2. Production startup assertion (unit — no DB required)
// ---------------------------------------------------------------------------

describe('client.ts — production startup assertion', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('throws when NODE_ENV=production and PRISMA_FIELD_ENCRYPTION_KEY is missing', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', '');

    await expect(() => import('../client.js')).rejects.toThrow(
      'PRISMA_FIELD_ENCRYPTION_KEY must be set in production'
    );
  });

  // NOTE: the two "resolves" paths below require a full env bootstrap
  // (DATABASE_URL + passing @intelliflow/validators env schema) in order for
  // `client.ts` to fully initialize. Under `vi.resetModules()` the env contract
  // isn't satisfied in the isolated test process, so these assertions fail with
  // a Zod schema error rather than exercising the encryption path.
  //
  // The throw-path test above (NODE_ENV=production + missing key) DOES fire
  // before the Zod validation runs, so it remains active. The two resolves
  // paths are integration-style and need a full env; skipping here with a
  // clear pointer rather than introducing test-only Zod bypass.
  // ADR-054: QUAL-014 — requires a full env bootstrap (DATABASE_URL +
  // @intelliflow/validators env schema) unavailable under vi.resetModules()
  // isolation; see the NOTE above. Not a product bug — tracked as a test-coverage
  // gap in artifacts/reports/sprint-19/baseline/quality-findings.json (Sprint 20).
  it.skip('does NOT throw in development when PRISMA_FIELD_ENCRYPTION_KEY is missing', async () => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', '');
    await expect(import('../client.js')).resolves.toBeDefined();
  });

  // ADR-054: QUAL-014 — same env-bootstrap limitation as above; see the NOTE above
  // this describe block. Tracked in
  // artifacts/reports/sprint-19/baseline/quality-findings.json (Sprint 20).
  it.skip('does NOT throw in production when PRISMA_FIELD_ENCRYPTION_KEY is set', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv(
      'PRISMA_FIELD_ENCRYPTION_KEY',
      'k1.aesgcm256.Y88tLLSieAVlPxWKUWs6stG5KoW6Mw0PdaIhCDksixs='
    );
    await expect(import('../client.js')).resolves.toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// 3. fieldEncryptionExtension import (unit — verifies library is importable)
// ---------------------------------------------------------------------------

// ADR-054: QUAL-014 — DEFERRED: prisma-field-encryption is incompatible with Prisma
// 7's DMMF shape (analyseDMMF helper); re-enable when a compatible release lands or
// bespoke $extends fully replaces it. Tracked in
// artifacts/reports/sprint-19/baseline/quality-findings.json (Sprint 20).
describe.skip('prisma-field-encryption — library import (DEFERRED: Prisma 7 incompat)', () => {
  it('exports fieldEncryptionExtension as a function', async () => {
    // The library was removed from deps after we discovered its analyseDMMF
    // helper is incompatible with Prisma 7's DMMF shape. Schema annotations
    // remain in place. Re-enable this block when a compatible release lands
    // OR when bespoke $extends is implemented.
    const mod = await import('prisma-field-encryption');
    expect(typeof mod.fieldEncryptionExtension).toBe('function');
  });
});

// ---------------------------------------------------------------------------
// 4. Integration tests — roundtrip + raw DB query
//    Skipped unless RUN_DB_INTEGRATION=1 is explicitly set, plus DATABASE_URL
//    and PRISMA_FIELD_ENCRYPTION_KEY. Env vars often LEAK from .env.test /
//    .env.local during local pre-ship runs (Windows dev usually has these set
//    but no reachable postgres on :5433), so string-presence alone caused the
//    suite to attempt a DB call and fail. Opt-in via the explicit flag.
// ---------------------------------------------------------------------------

const HAS_DB =
  process.env['RUN_DB_INTEGRATION'] === '1' &&
  Boolean(process.env['DATABASE_URL'] && process.env['PRISMA_FIELD_ENCRYPTION_KEY']);

describe.skipIf(!HAS_DB)('[integration] field-encryption roundtrip', () => {
  // Dynamic imports so the module is only loaded when env vars are present,
  // avoiding connection attempts in unit-test runs.
  let prismaModule: typeof import('../client.js');
  let crypto: typeof import('node:crypto');

  beforeEach(async () => {
    prismaModule = await import('../client.js');
    crypto = await import('node:crypto');
  });

  afterEach(async () => {
    await prismaModule.prisma.$disconnect();
  });

  it('writes ciphertext to DB and reads back plaintext via extended client', async () => {
    const { prisma } = prismaModule;
    const { createHash, randomBytes } = crypto;

    const plainPrompt = `Integration test prompt — ${randomBytes(8).toString('hex')}`;
    const promptHash = createHash('sha256').update(plainPrompt).digest('hex');

    // Create a minimal ChainVersion row via the extended client
    // Note: this requires a valid tenantId — use a well-known seed tenant or
    // create one. In CI, skip via HAS_DB guard above.
    const created = await (prisma as any).chainVersion.create({
      data: {
        tenantId: process.env['TEST_TENANT_ID'] ?? 'test-tenant-encryption',
        chainType: 'SCORING',
        version: `1.0.0-enc-test-${Date.now()}`,
        prompt: plainPrompt,
        promptHash,
        createdBy: 'field-encryption.test.ts',
      },
    });

    // Read back via extended client — must be plaintext
    const found = await (prisma as any).chainVersion.findUniqueOrThrow({
      where: { id: created.id },
    });
    expect(found.prompt).toBe(plainPrompt);

    // Read via raw SQL — must NOT be plaintext (ciphertext stored)
    const rows = await (prisma as any).$queryRaw<[{ prompt: string; promptHash: string }]>`
      SELECT prompt, "promptHash" FROM chain_versions WHERE id = ${created.id}
    `;
    expect(rows).toHaveLength(1);
    const rawRow = rows[0]!;

    // Encrypted value must NOT equal the plaintext
    expect(rawRow.prompt).not.toBe(plainPrompt);
    // Bespoke ciphertext format: v1:<base64(iv)>:<base64(authTag)>:<base64(ciphertext)>
    // (previously this used the removed `prisma-field-encryption` library's 8-hex-prefix format)
    expect(rawRow.prompt).toMatch(/^v1:/);

    // promptHash must remain plaintext — it is a SHA-256 hash, NOT encrypted
    expect(rawRow.promptHash).toBe(promptHash);

    // Cleanup
    await (prisma as any).chainVersion.delete({ where: { id: created.id } });
  });

  it('stores NULL as NULL for nullable encrypted fields (systemPrompt)', async () => {
    const { prisma } = prismaModule;
    const { createHash, randomBytes } = crypto;

    const plainPrompt = `Null systemPrompt test — ${randomBytes(8).toString('hex')}`;
    const promptHash = createHash('sha256').update(plainPrompt).digest('hex');

    const created = await (prisma as any).chainVersion.create({
      data: {
        tenantId: process.env['TEST_TENANT_ID'] ?? 'test-tenant-encryption',
        chainType: 'SCORING',
        version: `1.0.0-null-test-${Date.now()}`,
        prompt: plainPrompt,
        promptHash,
        systemPrompt: null,
        createdBy: 'field-encryption.test.ts',
      },
    });

    // Raw query — systemPrompt column must be NULL, not an encrypted null
    const rows = await (prisma as any).$queryRaw<[{ systemPrompt: string | null }]>`
      SELECT "systemPrompt" FROM chain_versions WHERE id = ${created.id}
    `;
    expect(rows[0]!.systemPrompt).toBeNull();

    await (prisma as any).chainVersion.delete({ where: { id: created.id } });
  });
});
