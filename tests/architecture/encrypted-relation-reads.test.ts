import { describe, test, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';
import { constantsOf, findViolations, parseSchema } from './encrypted-relation-reads';

/** No Prisma include/select may reach an encrypted relation (see encrypted-relation-reads.ts). */

const root = path.join(__dirname, '../../');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf-8');

/** The map the extension itself encrypts and decrypts by, read from its source. */
function encryptedFields(): Record<string, string[]> {
  const text = read('packages/db/src/field-encryption.ts');
  const literal = /ENCRYPTED_FIELDS[^=]*=\s*(\{[\s\S]*?\n\});/.exec(text);
  if (!literal) throw new Error('ENCRYPTED_FIELDS not found in field-encryption.ts');
  const js = ts.transpileModule(`export default ${literal[1]};`, {
    compilerOptions: { module: ts.ModuleKind.CommonJS },
  }).outputText;
  const module: { exports: { default?: Record<string, string[]> } } = { exports: {} };
  new Function('module', 'exports', js)(module, module.exports);
  return module.exports.default!;
}

function sourceFiles(dir: string): string[] {
  if (!fs.existsSync(path.join(root, dir))) return [];
  return fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((entry) => {
    const next = `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      return /^(node_modules|dist|__tests__|test|\.next|\.turbo|generated)$/.test(entry.name)
        ? []
        : sourceFiles(next);
    }
    return /(?<!\.d|\.test|\.spec)\.tsx?$/.test(entry.name) ? [next] : [];
  });
}

describe('encrypted relations are never read through include/select', () => {
  const fixture = parseSchema(
    [
      'model CalendarConnection {',
      '  id         String             @id',
      '  status     String',
      '  connection ProviderConnection @relation(fields: [id], references: [id])',
      '}',
      'model ProviderConnection {',
      '  id           String @id',
      '  status       String',
      '  refreshToken String',
      '}',
      'model EmailRecord {',
      '  id      String        @id',
      '  mailbox EmailMailbox?',
      '}',
      'model EmailMailbox {',
      '  id           String @id',
      '  fromAddress  String',
      '  refreshToken String',
      '}',
    ].join('\n'),
    { ProviderConnection: ['refreshToken'], EmailMailbox: ['refreshToken'] }
  );
  const violations = (code: string) => findViolations(fixture, 'x.ts', code).map((v) => v.relation);

  test.each([
    ['connection: true', 'db.calendarConnection.findMany({ include: { connection: true } });'],
    ['include: { mailbox: true }', 'db.emailRecord.findFirst({ include: { mailbox: true } });'],
    ['an include with no select', 'x({ include: { connection: { include: {} } } });'],
    ['a selected secret', 'x({ select: { mailbox: { select: { refreshToken: true } } } });'],
    ['a nested read', 'x({ select: { a: { include: { connection: true } } } });'],
    ['a shared include', 'const emailInclude = { mailbox: true };'],
    ['an unknown selection', 'x({ include: { mailbox: build() } });'],
    [
      'a constant that selects a secret',
      'const F = { refreshToken: true };\nx({ include: { connection: { select: F } } });',
    ],
  ])('fails on %s', (_name, code) => {
    expect(violations(code)).toHaveLength(1);
  });

  test.each([
    ['public fields', 'x({ include: { mailbox: { select: { fromAddress: true } } } });'],
    [
      'a public-field constant',
      'const F = { id: true } as const;\nx({ include: { connection: { select: F } } });',
    ],
    [
      'a relation filter',
      'db.calendarConnection.findMany({ where: { connection: { status: 1 } } });',
    ],
    ['a top-level read', 'db.providerConnection.findUnique({ where: { id } });'],
    ['the relation switched off', 'x({ include: { mailbox: false } });'],
  ])('allows %s', (_name, code) => {
    expect(violations(code)).toEqual([]);
  });

  test('the repository has none', () => {
    const schema = parseSchema(read('packages/db/prisma/schema.prisma'), encryptedFields());
    const files = ['apps', 'packages']
      .flatMap((top) => fs.readdirSync(path.join(root, top)).map((name) => `${top}/${name}`))
      .flatMap((pkg) => ['src', 'app', 'lib'].flatMap((dir) => sourceFiles(`${pkg}/${dir}`)))
      .map((file) => ({ file, text: read(file) }));
    // An empty scan would pass for the wrong reason.
    expect(files.length).toBeGreaterThan(200);
    const constants = constantsOf(files);
    const found = files
      .filter((f) => /\b(include|select)\b/i.test(f.text))
      .flatMap((f) => findViolations(schema, f.file, f.text, constants));
    expect(found.map((v) => `${v.file}:${v.line} ${v.relation}: ${v.reason}`)).toEqual([]);
  });
});
