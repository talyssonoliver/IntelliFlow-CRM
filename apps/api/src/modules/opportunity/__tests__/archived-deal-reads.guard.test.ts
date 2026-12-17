/**
 * PG-074 guard: archived deals stay out of every count, list and forecast.
 *
 * An archive sweep adds the filter to the reads that exist when it is written. A query added later
 * (or merged in from main, as the forecast snapshots of #1644 were) can miss it and quietly count
 * archived deals again. This parses every production file (TypeScript AST, so strings and comments
 * never count as code) and finds two kinds of read site:
 *
 * - `opportunity.findMany/count/groupBy/aggregate(...)` calls, and
 * - relation reads of deals inside a `select` or `include`: `opportunities: true`, or
 *   `opportunities: { ... }` (this also covers `_count: { select: { opportunities: ... } }`).
 *
 * A site passes when its own `where` holds an effective archive predicate: `archivedAt: null`, a
 * spread or value of `ACTIVE_OPPORTUNITY`, or a call to a recognised helper that applies it. A
 * `where` held in a local variable is followed to the variable's declaration and assignments in the
 * same function. Merely selecting `archivedAt` is a projection and proves nothing.
 *
 * Every other site must be listed in `ALLOWED`, one entry per site with its reason. A site is keyed
 * by file, enclosing function or procedure, read kind and an ordinal within that function, so it
 * survives line moves but a new read beside an old one has no entry. The test fails on an unfiltered
 * site with no entry, and on an entry that matches no unfiltered site any more.
 *
 * Not covered: relation filters in a `where` (`opportunities: { some: ... }`) and by-id reads
 * (`findFirst`, `findUnique`).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';

const repoRoot = resolve(__dirname, '../../../../../..');
const roots = [
  'apps/api/src',
  'apps/ai-worker/src',
  'apps/workers',
  'packages/adapters/src',
  'packages/application/src',
];

const READ_METHODS = new Set(['findMany', 'count', 'groupBy', 'aggregate']);
/** The archive filter's own field, read from the shared constant. */
const [ARCHIVE_FIELD] = Object.keys(ACTIVE_OPPORTUNITY);
/** Names whose value or call result carries the archive predicate. */
const FILTER_NAMES = new Set(['ACTIVE_OPPORTUNITY', 'activeOpportunityWhere']);
/** Helpers that build a where which excludes archived deals unless the caller asks otherwise. */
const FILTER_HELPERS = new Set(['buildOpportunityWhere', 'buildOpportunityWhereClause']);
/** Helpers that return the where they are given, widened or narrowed by tenant access only. */
const WHERE_WRAPPERS = new Set(['createTenantWhereClause']);
/** Callbacks passed to these are not procedures: the enclosing name is taken from further out. */
const ANONYMOUS_CALLBACKS = new Set([
  'map',
  'forEach',
  'flatMap',
  'filter',
  'reduce',
  'some',
  'every',
  'find',
  'then',
  'all',
  '$transaction',
]);

/** A read site of deals that has no archive predicate of its own. */
interface Site {
  key: string;
  line: number;
}

/** Unfiltered read sites. One entry per site: the key is `file::function::kind#ordinal`. */
const ALLOWED: Record<string, string> = {
  'apps/api/src/modules/opportunity/opportunity.router.ts::listTrashed::findMany#1':
    'the trash list reads deleted deals (deletedAt not null); a deal can be archived and trashed',
  'apps/api/src/modules/opportunity/opportunity.router.ts::listTrashed::count#1':
    'the trash list total counts the same deleted deals as its page',
  'apps/api/src/modules/opportunity/opportunity.router.ts::bulkUpdateStage::findMany#1':
    "bulk stage change (main's MVP-012) reads the same ids its updateMany writes, to survey new wins",
  'apps/api/src/modules/account/account.router.ts::delete::count#1':
    'the account delete guard counts every open deal, archived included, before deleting',
  'apps/api/src/modules/contact/contact.router.ts::delete::relation#1':
    'the contact delete guard counts every open deal of the contact, archived included, as the ' +
    'account delete guard does; an archived open deal still references the contact',
  'apps/api/src/modules/contact/contact.router.ts::bulkDelete::relation#1':
    'bulk delete counts every deal of each contact, archived included, before deleting it',
  'apps/api/src/modules/billing/billing.router.ts::getUsageMetrics::count#1':
    'plan usage counts every stored deal; an archived deal is still stored',
  'apps/api/src/security/tenant-limiter.ts::checkResourceUsage::count#1':
    'a resource limit counts every stored record',
  'apps/ai-worker/src/lib/data-request-guard.ts::dealContactIds::findMany#1':
    'resolves the deals a data request names by id; an archived deal is still personal data',
  'apps/ai-worker/src/lib/data-request-guard.ts::currentDeals::findMany#1':
    'resolves the deals a data request names by id; an archived deal is still personal data',
  'packages/adapters/src/repositories/PrismaConversionUndoAdapter.ts::findBlockers::count#1':
    'an integrity check before undoing a conversion; every deal of the contact counts',
  'packages/adapters/src/repositories/PrismaOpportunityRepository.ts::findTrashed::findMany#1':
    'the trash list reads deleted deals (deletedAt not null)',
  'packages/adapters/src/repositories/PrismaOpportunityRepository.ts::findTrashed::count#1':
    'the trash list total counts the same deleted deals as its page',
  'packages/adapters/src/repositories/PrismaSubjectDataRepository.ts::exportFrom::findMany#1':
    'DSAR export of one data subject must include archived deals',
  'packages/adapters/src/repositories/PrismaSubjectDataRepository.ts::exportFrom::count#1':
    'DSAR export of one data subject must include archived deals',
  'packages/adapters/src/repositories/subject-communications.ts::subjectDealIds::findMany#1':
    'DSAR erasure of one data subject must reach archived deals',
  'packages/adapters/src/repositories/subject-stored-files.ts::dealsAndTasks::count#1':
    'DSAR erasure of one data subject must reach archived deals',
};

// ---------------------------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------------------------

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression;

function isFunctionLike(node: ts.Node): node is FunctionLike {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node)
  );
}

function propertyName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) return undefined;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name))
    return name.text;
  return undefined;
}

function calleeName(call: ts.CallExpression): string | undefined {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
}

/** Wrappers a function expression can sit inside on its way to the name it is assigned to. */
function isTransparent(node: ts.Node): boolean {
  return (
    ts.isCallExpression(node) ||
    ts.isPropertyAccessExpression(node) ||
    ts.isParenthesizedExpression(node) ||
    ts.isAwaitExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  );
}

/** Whether `child` is a callback handed to an iteration helper rather than a procedure resolver. */
function isIterationCallback(parent: ts.Node, child: ts.Node): boolean {
  if (!ts.isCallExpression(parent) || !parent.arguments.includes(child as ts.Expression))
    return false;
  const callee = calleeName(parent);
  return !!callee && ANONYMOUS_CALLBACKS.has(callee);
}

/** The name a function is known by: its declaration, or the variable/property it is assigned to. */
function nameOfFunction(fn: FunctionLike): string | undefined {
  if (ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) return propertyName(fn.name);
  if (ts.isFunctionExpression(fn) && fn.name) return fn.name.text;
  let child: ts.Node = fn;
  for (let parent = fn.parent; parent; child = parent, parent = parent.parent) {
    if (isIterationCallback(parent, child)) return undefined;
    if (ts.isVariableDeclaration(parent)) return propertyName(parent.name as ts.Identifier);
    if (ts.isPropertyAssignment(parent)) return propertyName(parent.name);
    if (!isTransparent(parent)) return undefined;
  }
  return undefined;
}
function enclosingName(node: ts.Node): string {
  for (let p: ts.Node | undefined = node.parent; p; p = p.parent) {
    if (isFunctionLike(p)) {
      const name = nameOfFunction(p);
      if (name) return name;
    }
  }
  return '<module>';
}

function objectProperty(
  obj: ts.ObjectLiteralExpression,
  name: string
): ts.ObjectLiteralElementLike | undefined {
  return obj.properties.find((p) => propertyName(p.name) === name);
}

/** All declarations and assignments that give a value to `name` in the function around `from`. */
function valuesOfVariable(from: ts.Node, name: string): ts.Node[] {
  const values: ts.Node[] = [];
  for (let scope: ts.Node | undefined = from.parent; scope; scope = scope.parent) {
    if (!isFunctionLike(scope) && !ts.isSourceFile(scope)) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name) {
        if (node.initializer) values.push(node.initializer);
      } else if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const left = node.left;
        if (ts.isIdentifier(left) && left.text === name) values.push(node.right);
        else if (
          ts.isPropertyAccessExpression(left) &&
          ts.isIdentifier(left.expression) &&
          left.expression.text === name &&
          left.name.text === ARCHIVE_FIELD
        ) {
          values.push(archiveAssignment(node.right));
        } else if (
          ts.isElementAccessExpression(left) &&
          ts.isIdentifier(left.expression) &&
          left.expression.text === name &&
          ts.isStringLiteralLike(left.argumentExpression) &&
          left.argumentExpression.text === ARCHIVE_FIELD
        ) {
          values.push(archiveAssignment(node.right));
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'assign' &&
        node.arguments.length > 1 &&
        ts.isIdentifier(node.arguments[0]) &&
        node.arguments[0].text === name
      ) {
        values.push(...node.arguments.slice(1));
      }
      ts.forEachChild(node, visit);
    };
    visit(scope);
    if (values.length > 0) return values;
  }
  return values;
}

/** `where.archivedAt = <value>` as a synthetic `{ archivedAt: <value> }` for the predicate check. */
function archiveAssignment(value: ts.Expression): ts.Node {
  return ts.factory.createObjectLiteralExpression([
    ts.factory.createPropertyAssignment(ARCHIVE_FIELD, value),
  ]);
}

function isNullish(node: ts.Expression): boolean {
  return node.kind === ts.SyntaxKind.NullKeyword;
}

/** An `archivedAt` value that means live deals only: `null` or `{ equals: null }`. */
function isLiveArchiveValue(v: ts.Expression): boolean {
  if (isNullish(v)) return true;
  if (!ts.isObjectLiteralExpression(v)) return false;
  const eq = objectProperty(v, 'equals');
  return !!eq && ts.isPropertyAssignment(eq) && isNullish(eq.initializer);
}

interface Trail {
  anchor: ts.Node;
  seen: Set<string>;
  depth: number;
}

function identifierHasPredicate(node: ts.Identifier, trail: Trail): boolean {
  if (FILTER_NAMES.has(node.text)) return true;
  if (trail.depth >= 4 || trail.seen.has(node.text)) return false;
  trail.seen.add(node.text);
  const next = { ...trail, depth: trail.depth + 1 };
  return valuesOfVariable(trail.anchor, node.text).some((v) => hasPredicate(v, next));
}

function callHasPredicate(node: ts.CallExpression, trail: Trail): boolean {
  const callee = calleeName(node);
  if (!callee) return false;
  if (FILTER_NAMES.has(callee) || FILTER_HELPERS.has(callee)) return true;
  // A wrapper that adds tenant access to the where it is given keeps that where's predicate.
  return WHERE_WRAPPERS.has(callee) && node.arguments.some((a) => hasPredicate(a, trail));
}

function propertyHasPredicate(p: ts.ObjectLiteralElementLike, trail: Trail): boolean {
  if (ts.isSpreadAssignment(p)) return hasPredicate(p.expression, trail);
  if (!ts.isPropertyAssignment(p)) return false;
  const name = propertyName(p.name);
  if (name === ARCHIVE_FIELD) return isLiveArchiveValue(p.initializer);
  // Nested boolean structure: AND/OR members may carry the predicate.
  return (name === 'AND' || name === 'OR') && hasPredicate(p.initializer, trail);
}

/**
 * Whether a where expression holds an effective archive predicate. Identifiers are followed only
 * where they stand for a whole where (the value itself, a spread, an AND/OR member), never for
 * ordinary values such as ids.
 */
function hasPredicate(node: ts.Node, trail: Trail): boolean {
  if (ts.isIdentifier(node)) return identifierHasPredicate(node, trail);
  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node)
  )
    return hasPredicate(node.expression, trail);
  if (ts.isCallExpression(node)) return callHasPredicate(node, trail);
  if (ts.isConditionalExpression(node))
    return hasPredicate(node.whenTrue, trail) && hasPredicate(node.whenFalse, trail);
  if (ts.isArrayLiteralExpression(node)) return node.elements.some((e) => hasPredicate(e, trail));
  if (ts.isObjectLiteralExpression(node))
    return node.properties.some((p) => propertyHasPredicate(p, trail));
  return false;
}

function hasArchivePredicate(node: ts.Node, anchor: ts.Node): boolean {
  return hasPredicate(node, { anchor, seen: new Set(), depth: 0 });
}
/** The where of a read: a call's first argument, or a relation object's own `where`. */
function whereIsFiltered(options: ts.Expression | undefined): boolean {
  if (!options) return false;
  if (!ts.isObjectLiteralExpression(options)) return false;
  const where = objectProperty(options, 'where');
  if (!where) return false;
  if (ts.isShorthandPropertyAssignment(where)) return hasArchivePredicate(where.name, where);
  if (ts.isPropertyAssignment(where)) return hasArchivePredicate(where.initializer, where);
  return false;
}

/** Whether an object literal is the value of a `select` or `include` property. */
function isSelectOrInclude(obj: ts.Node): boolean {
  const parent = obj.parent;
  return (
    !!parent &&
    ts.isPropertyAssignment(parent) &&
    ['select', 'include'].includes(propertyName(parent.name) ?? '')
  );
}

/** Every deal read site in `text` that carries no archive predicate. */
function unfilteredSites(file: string, text: string): Site[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const ordinals = new Map<string, number>();
  const sites: Site[] = [];
  const add = (node: ts.Node, kind: string): void => {
    const base = `${file}::${enclosingName(node)}::${kind}`;
    const n = (ordinals.get(base) ?? 0) + 1;
    ordinals.set(base, n);
    sites.push({
      key: `${base}#${n}`,
      line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
    });
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      READ_METHODS.has(node.expression.name.text) &&
      ts.isPropertyAccessExpression(node.expression.expression) &&
      node.expression.expression.name.text === 'opportunity'
    ) {
      if (!whereIsFiltered(node.arguments[0])) add(node, node.expression.name.text);
    } else if (
      ts.isPropertyAssignment(node) &&
      propertyName(node.name) === 'opportunities' &&
      ts.isObjectLiteralExpression(node.parent) &&
      isSelectOrInclude(node.parent)
    ) {
      const v = node.initializer;
      if (v.kind === ts.SyntaxKind.TrueKeyword) add(node, 'relation');
      else if (ts.isObjectLiteralExpression(v) && !whereIsFiltered(v)) add(node, 'relation');
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return ['__tests__', 'test', 'node_modules', 'dist', 'generated'].includes(name)
        ? []
        : files(path);
    }
    return /\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name) ? [path] : [];
  });
}

/** Keys of the unfiltered production sites, with the line they are on today (for messages only). */
function productionSites(): Site[] {
  const found: Site[] = [];
  for (const root of roots) {
    for (const path of files(join(repoRoot, root))) {
      const rel = relative(repoRoot, path).replace(/\\/g, '/');
      found.push(...unfilteredSites(rel, readFileSync(path, 'utf8')));
    }
  }
  return found;
}

const keysOf = (src: string): string[] => unfilteredSites('f.ts', src).map((s) => s.key);

describe('archived deal reads (PG-074)', () => {
  it('reads the filter from the shared constant: one field, and null means live', () => {
    expect(ACTIVE_OPPORTUNITY).toEqual({ [ARCHIVE_FIELD]: null });
  });

  it('counts a read without the filter, and not one with it', () => {
    expect(keysOf('const f = () => db.opportunity.count({ where: { tenantId } })')).toEqual([
      'f.ts::f::count#1',
    ]);
    expect(keysOf('function g() { return db.opportunity.findMany({ take: 5 }) }')).toEqual([
      'f.ts::g::findMany#1',
    ]);
    expect(keysOf('db.opportunity.count({ where: { tenantId, archivedAt: null } })')).toEqual([]);
    expect(
      keysOf('db.opportunity\n  .groupBy({ by: ["x"], where: { ...ACTIVE_OPPORTUNITY, f: g(1) } })')
    ).toEqual([]);
  });

  it('does not take a projection of archivedAt for a filter', () => {
    expect(
      keysOf('function p() { return db.opportunity.findMany({ select: { archivedAt: true } }) }')
    ).toEqual(['f.ts::p::findMany#1']);
    expect(
      keysOf(
        'function p() { return db.opportunity.findMany({ where: { tenantId }, select: { archivedAt: true } }) }'
      )
    ).toEqual(['f.ts::p::findMany#1']);
    expect(
      keysOf(
        'function p() { return db.opportunity.count({ where: { archivedAt: { not: null } } }) }'
      )
    ).toEqual(['f.ts::p::count#1']);
  });

  it('ignores archive words inside strings and comments, and brackets inside strings', () => {
    expect(
      keysOf(
        'function s() { return db.opportunity.count({ where: { name: "archivedAt: null )", /* archivedAt: null */ tenantId } }) }'
      )
    ).toEqual(['f.ts::s::count#1']);
    expect(
      keysOf(
        'function s() { return db.opportunity.count({ where: { name: ")", tenantId, archivedAt: null } }) }'
      )
    ).toEqual([]);
  });

  it('follows a where held in a local variable, and a recognised helper', () => {
    expect(
      keysOf(
        'function a() { const where = { tenantId, ...ACTIVE_OPPORTUNITY }; return db.opportunity.count({ where }) }'
      )
    ).toEqual([]);
    expect(
      keysOf(
        'function a() { const where: any = { tenantId }; where.archivedAt = null; return db.opportunity.count({ where }) }'
      )
    ).toEqual([]);
    expect(
      keysOf('function a() { const where = { tenantId }; return db.opportunity.count({ where }) }')
    ).toEqual(['f.ts::a::count#1']);
    expect(keysOf('function a(where: any) { return db.opportunity.count({ where }) }')).toEqual([
      'f.ts::a::count#1',
    ]);
    expect(
      keysOf(
        'function a(i: any) { return db.opportunity.count({ where: buildOpportunityWhere(i) }) }'
      )
    ).toEqual([]);
  });

  it('counts a relation read of every deal, and a filtered object one only with a predicate', () => {
    expect(
      keysOf('const q = () => ({ _count: { select: { contacts: true, opportunities: true } } })')
    ).toEqual(['f.ts::q::relation#1']);
    expect(
      keysOf('const q = () => ({ include: { opportunities: { select: { id: true } } } })')
    ).toEqual(['f.ts::q::relation#1']);
    expect(
      keysOf('const q = () => ({ include: { opportunities: { orderBy: { createdAt: "desc" } } } })')
    ).toEqual(['f.ts::q::relation#1']);
    expect(
      keysOf('const q = () => ({ include: { opportunities: { select: { archivedAt: true } } } })')
    ).toEqual(['f.ts::q::relation#1']);
    expect(
      keysOf(
        'const q = () => ({ _count: { select: { opportunities: { where: ACTIVE_OPPORTUNITY } } } })'
      )
    ).toEqual([]);
    expect(
      keysOf(
        'const q = () => ({ include: { opportunities: { where: { archivedAt: null }, take: 3 } } })'
      )
    ).toEqual([]);
  });

  it('keys a site by function and ordinal, so a second read beside a listed one is new', () => {
    const two =
      'function a() { db.opportunity.count({ where: { x } }); db.opportunity.count({ where: { y } }) }';
    expect(keysOf(two)).toEqual(['f.ts::a::count#1', 'f.ts::a::count#2']);
    const moved = '\n\n\n' + two;
    expect(keysOf(moved)).toEqual(keysOf(two));
  });

  it('finds every production deal read filtered for archive, or listed with its reason', () => {
    const sites = productionSites();
    const found = new Map(sites.map((s) => [s.key, s.line]));
    const unlisted = [...found]
      .filter(([key]) => !(key in ALLOWED))
      .map(([k, l]) => `${k} (line ${l})`);
    const stale = Object.keys(ALLOWED).filter((key) => !found.has(key));
    expect({ unlisted, stale }).toEqual({ unlisted: [], stale: [] });
  });

  it('gives every exception a reason', () => {
    for (const [key, why] of Object.entries(ALLOWED)) {
      expect(why.trim().length, key).toBeGreaterThan(15);
    }
  });
});
