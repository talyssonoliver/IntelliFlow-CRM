/**
 * Guards the repo secret-scan configuration (.gitleaks.toml + .gitleaks/).
 *
 * The scan itself is gitleaks (pre-commit hook and CI job run
 * `.gitleaks/scan.sh`). This test verifies the configuration deterministically
 * and without the gitleaks binary:
 *   - the repo config extends the shared rule file and keeps no legacy blanket
 *     allowlist (`[allowlist]`, global regexes, commit list) or `.gitleaksignore`;
 *   - every allowlist entry names its rules and lists exact files;
 *   - an entry may also name matched text, only as file AND literal text, and
 *     every password-call-pair entry must do so;
 *   - the shared uri-credentials / password-literal rules catch credential-shaped
 *     strings that this repo's old custom `postgres-literal-in-workflow` rule
 *     targeted, and do not flag env or template references.
 *
 * Trigger strings are assembled at runtime so this file holds no
 * credential-shaped literal.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const repoToml = fs.readFileSync(path.join(REPO_ROOT, '.gitleaks.toml'), 'utf8');
const sharedToml = fs.readFileSync(path.join(REPO_ROOT, '.gitleaks', 'shared.toml'), 'utf8');

/** Pull the `regex = '''...'''` value out of the shared rule block with the given id. */
function sharedRuleRegex(id: string): RegExp {
  const block = sharedToml.slice(sharedToml.indexOf(`id = "${id}"`));
  const m = /regex\s*=\s*'''([\s\S]*?)'''/.exec(block);
  if (!m) throw new Error(`rule regex not found for ${id}`);
  // gitleaks uses Go RE2; translate a leading (?i) into the JS `i` flag.
  let body = m[1];
  let flags = '';
  while (body.startsWith('(?i)')) {
    flags = 'i';
    body = body.slice(4);
  }
  return new RegExp(body, flags);
}

/**
 * The only two line shapes that may be exempted by pattern, for generated files
 * whose values change on every run: a "<file path>": "<sha256>" digest entry and
 * a SonarQube rule "key" UUID. The whole line must match.
 */
const LINE_SHAPES = [
  String.raw`^\s*"[A-Za-z0-9_@()\[\]./-]+\.[A-Za-z0-9]+": "[0-9a-f]{64}",?\s*$`,
  String.raw`^\s*"key": "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",?\s*$`,
];

/** One `'''...'''` string that opens and closes on the same line. */
const ITEM = String.raw`'''[^']*(?:'{1,2}[^']+)*'''`;

/**
 * The only lines the repo config may hold, outside and inside an array. gitleaks
 * reads TOML, so anything that makes a line mean something else there (indented
 * or quoted keys, multi-line strings, comments inside arrays) is refused.
 */
const OUTSIDE_ARRAY = [
  /^$/,
  /^#/,
  /^\[extend\]$/,
  /^path = "\.gitleaks\/shared\.toml"$/,
  /^\[\[allowlists\]\]$/,
  /^description = "(?:[^"\\]|\\.)*"$/,
  /^targetRules = \["[a-z-]+"\]$/,
  /^condition = "AND"$/,
  /^regexTarget = "(?:match|line)"$/,
  /^(?:paths|regexes) = \[$/,
  new RegExp(String.raw`^(?:paths|regexes) = \[${ITEM}\]$`),
];
const INSIDE_ARRAY = [new RegExp(String.raw`^ {2}${ITEM},$`), /^\]$/];

/** Line numbers that are not allowed where they stand. */
function unknownLines(toml: string): number[] {
  const unknown: number[] = [];
  let inArray = false;
  for (const [i, line] of toml.split(/\r?\n/).entries()) {
    const shapes = inArray ? INSIDE_ARRAY : OUTSIDE_ARRAY;
    if (!shapes.some((shape) => shape.test(line))) unknown.push(i + 1);
    if (line.endsWith('= [')) inArray = true;
    else if (line === ']') inArray = false;
  }
  return unknown;
}

/** The allowlist entries, split on real table headers only. */
function allowlistEntries(toml: string): string[] {
  return toml.split(/^\[\[allowlists\]\]$/m);
}

/** The `'''...'''` items of one array key inside an allowlist entry. */
function items(entry: string, key: string): string[] {
  const array = new RegExp(String.raw`^${key}\s*=\s*\[\s*('''[\s\S]*?'''),?\s*\]`, 'm').exec(entry);
  return array ? [...array[1].matchAll(/'''([\s\S]*?)'''/g)].map((m) => m[1]) : [];
}

/** True for `^literal text$`, where only `\s+` and `[,]` are not literal. */
function isAnchoredLiteral(regex: string): boolean {
  if (!regex.startsWith('^') || !regex.endsWith('$')) return false;
  const rest = regex
    .slice(1, -1)
    .replace(/\\s\+|\[,\]/g, '')
    .replace(/\\[^A-Za-z0-9]/g, '');
  return !/[.*+?()|[\]{}^$\\]/.test(rest);
}

/** Assemble a connection URI with embedded credentials at runtime. */
function uri(scheme: string, user: string, pass: string, host: string): string {
  return [scheme, '://', user, ':', pass, '@', host].join('');
}

describe('repo gitleaks configuration', () => {
  it('extends the shared rule file', () => {
    expect(/^\[extend\]\r?\npath = "\.gitleaks\/shared\.toml"\r?$/m.test(repoToml)).toBe(true);
  });

  it('keeps no legacy blanket exemptions', () => {
    expect(/^\[allowlist\]/m.test(repoToml)).toBe(false);
    const keys = repoToml.split('\n').map((l) => l.trim().split('=')[0].trim());
    expect(keys.includes('commits')).toBe(false);
    // matched-text regexes belong to a file entry, never above the entries
    const preamble = allowlistEntries(repoToml)[0].split('\n');
    expect(preamble.some((l) => l.trim().startsWith('regexes'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, '.gitleaksignore'))).toBe(false);
  });

  it('holds only known lines, each where it belongs', () => {
    // line numbers only: a failing line may hold matched text
    expect(unknownLines(repoToml)).toEqual([]);
  });

  it('scopes every allowlist entry to named rules and exact files', () => {
    const entries = allowlistEntries(repoToml).slice(1);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(/^description = ".{20,}"/m.test(entry)).toBe(true);
      expect(/^targetRules = \["[a-z-]+"/m.test(entry)).toBe(true);
      const paths = items(entry, 'paths');
      expect(paths.length).toBeGreaterThan(0);
      for (const p of paths) {
        // exact file: anchored literal, no classes, wildcards or alternation
        expect(isAnchoredLiteral(p)).toBe(true);
      }
    }
  });

  it('narrows every entry to exact files AND exact text or a reviewed line shape', () => {
    for (const entry of allowlistEntries(repoToml).slice(1)) {
      // no entry may exempt a whole file
      expect(/^regexes\s*=/m.test(entry)).toBe(true);
      expect(/^condition\s*=\s*"AND"/m.test(entry)).toBe(true);
      if (/^regexTarget\s*=\s*"line"/m.test(entry)) {
        const shapes = items(entry, 'regexes');
        expect(shapes.length).toBeGreaterThan(0);
        for (const shape of shapes) expect(LINE_SHAPES).toContain(shape);
        continue;
      }
      expect(/^regexTarget\s*=\s*"match"/m.test(entry)).toBe(true);
      expect(items(entry, 'paths')).toHaveLength(1);
      const regexes = items(entry, 'regexes');
      expect(regexes.length).toBeGreaterThan(0);
      for (const regex of regexes) expect(isAnchoredLiteral(regex)).toBe(true);
    }
  });
});

describe('shared rules cover the old postgres-literal-in-workflow cases', () => {
  const uriRule = sharedRuleRegex('uri-credentials');
  const pwRule = sharedRuleRegex('password-literal');

  it('flags a postgres URI with literal credentials, on a real host or localhost', () => {
    const pg = ['post', 'gres'].join('');
    expect(uriRule.test(uri('postgresql', pg, pg, 'db.internal.example.invalid:5432/app'))).toBe(
      true
    );
    expect(uriRule.test(uri('postgresql', pg, pg, 'localhost:5432/app'))).toBe(true);
  });

  it('flags a quoted password literal', () => {
    const line = ['password: ', "'", ['post', 'gres'].join(''), "'"].join('');
    expect(pwRule.test(line)).toBe(true);
  });

  it('does not flag secret, env or template references', () => {
    expect(uriRule.test('DATABASE_URL: ${{ secrets.DATABASE_URL }}')).toBe(false);
    expect(
      uriRule.test('DATABASE_URL=postgresql://${DB_USER}:${DB_PASSWORD}@localhost:5432/db')
    ).toBe(false);
    expect(uriRule.test(uri('postgresql', '<user>', '<password>', 'localhost'))).toBe(false);
    expect(pwRule.test('password: ${{ secrets.DB_PASSWORD }}')).toBe(false);
  });
});
