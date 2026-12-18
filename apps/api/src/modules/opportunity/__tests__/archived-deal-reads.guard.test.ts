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
 * A site passes when its own `where` holds an effective archive predicate, as a top-level
 * conjunct: `archivedAt: null`, a spread or value of `ACTIVE_OPPORTUNITY`, an `AND` member, or an
 * `OR` whose every branch has one. `NOT` never counts. The last assignment to a key wins, so a
 * spread or property after the filter can undo it. A `where` held in a variable is followed only
 * for a `const` of the same function (an object literal, or an expression proven as a whole), plus
 * unconditional `v.archivedAt = ...` statements. A helper is trusted only when the file defines it
 * and every return path carries the predicate. Anything else is unproven. Merely selecting
 * `archivedAt` is a projection and proves nothing.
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
  'apps/api/src/modules/opportunity/opportunity.router.ts::list::findMany#1':
    "the deal list filters archived deals through buildOpportunityWhereClause's `archived` option: " +
    "'exclude' (the default) hides them, 'include' and 'only' show them on request (the Archived view)",
  'apps/api/src/modules/opportunity/opportunity.router.ts::list::count#1':
    'the deal list total counts the same where as its page, so it follows the `archived` option',
  'apps/workers/events-worker/src/maintenance/forecast-actuals.ts::freezeClosedMonthActuals::findMany#1':
    'month freeze keeps a won deal archived after the month ended (OR of live and archivedAt >= ' +
    'periodEnd): it still counted in that month; archived before the month ended is out',
  'packages/adapters/src/repositories/PrismaAnalyticsRepository.ts::countOpenOpportunitiesAsOf::count#1':
    'point-in-time count: a deal archived after asOf was still open on asOf (OR of live and ' +
    'archivedAt > asOf), mirroring deletedAt; one archived before asOf is out',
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

function unwrap(node: ts.Node): ts.Node {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function isNullish(node: ts.Node): boolean {
  return unwrap(node).kind === ts.SyntaxKind.NullKeyword;
}

/** An `archivedAt` value that means live deals only: `null` or `{ equals: null }`. */
function isLiveArchiveValue(value: ts.Node): boolean {
  const v = unwrap(value);
  if (isNullish(v)) return true;
  if (!ts.isObjectLiteralExpression(v) || v.properties.length !== 1) return false;
  const eq = objectProperty(v, 'equals');
  return !!eq && ts.isPropertyAssignment(eq) && isNullish(eq.initializer);
}

// ---------------------------------------------------------------------------------------------
// Variables: only a same-function `const` initialised with an object literal is resolved
// ---------------------------------------------------------------------------------------------

interface ConstBinding {
  declaration: ts.VariableDeclaration & { initializer: ts.Expression };
  /** The block (or file) whose statement list declares it. */
  block: ts.Node;
}

function bindsName(name: ts.BindingName, text: string): boolean {
  if (ts.isIdentifier(name)) return name.text === text;
  return (name.elements as readonly ts.ArrayBindingElement[]).some(
    (e) => !ts.isOmittedExpression(e) && bindsName(e.name, text)
  );
}

function asConstBinding(
  declaration: ts.VariableDeclaration,
  list: ts.VariableDeclarationList,
  block: ts.Node
): ConstBinding | null {
  const isConst = (list.flags & ts.NodeFlags.Const) !== 0;
  if (!isConst || !ts.isIdentifier(declaration.name) || !declaration.initializer) return null;
  return { declaration: declaration as ConstBinding['declaration'], block };
}

/** What a statement list says about `name`: a const binding, an untrusted one, or nothing. */
function declarationIn(
  scope: ts.Block | ts.SourceFile | ts.ModuleBlock,
  name: string
): ConstBinding | null | undefined {
  for (const statement of scope.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return null;
    if (!ts.isVariableStatement(statement)) continue;
    const list = statement.declarationList;
    const declared = list.declarations.find((d) => bindsName(d.name, name));
    if (declared) return asConstBinding(declared, list, scope);
  }
  return undefined;
}

/**
 * The binding `name` stands for at `from`, looking outwards through blocks of the same function
 * only. `null`: a binding that cannot be trusted (a parameter, `let`, `var`, a call result).
 * `undefined`: no binding in this function (module level, an outer function, a global).
 */
function bindingOf(from: ts.Node, name: string): ConstBinding | null | undefined {
  for (let scope = from.parent; scope; scope = scope.parent) {
    if (isFunctionLike(scope)) {
      return scope.parameters.some((p) => bindsName(p.name, name)) ? null : undefined;
    }
    if (ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isModuleBlock(scope)) {
      const found = declarationIn(scope, name);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Writes to a variable's properties after its declaration
// ---------------------------------------------------------------------------------------------

interface PropertyWrite {
  /** The property written; undefined when it cannot be told (computed key, `Object.assign`). */
  key: string | undefined;
  value: ts.Expression | undefined;
  /** A plain statement of the declaring block, not inside a branch, loop or callback. */
  unconditional: boolean;
}

interface WriteTarget {
  name: string;
  key: string | undefined;
  value: ts.Expression | undefined;
}

/** The variable and property named by `v.key`, `v["key"]` or `v[expr]` (key undefined). */
function accessTarget(node: ts.Node): { name: string; key: string | undefined } | undefined {
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression))
    return { name: node.expression.text, key: node.name.text };
  if (!ts.isElementAccessExpression(node) || !ts.isIdentifier(node.expression)) return undefined;
  const arg = node.argumentExpression;
  return { name: node.expression.text, key: ts.isStringLiteralLike(arg) ? arg.text : undefined };
}

function isObjectAssign(call: ts.CallExpression): boolean {
  const callee = call.expression;
  return (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    callee.expression.text === 'Object' &&
    callee.name.text === 'assign'
  );
}

function writeTargetOf(node: ts.Node): WriteTarget | undefined {
  if (ts.isBinaryExpression(node)) {
    const kind = node.operatorToken.kind;
    if (kind < ts.SyntaxKind.FirstAssignment || kind > ts.SyntaxKind.LastAssignment)
      return undefined;
    const target = accessTarget(node.left);
    const plain = kind === ts.SyntaxKind.EqualsToken;
    return target && { ...target, value: plain ? node.right : undefined };
  }
  if (ts.isDeleteExpression(node)) {
    const target = accessTarget(node.expression);
    return target && { ...target, value: undefined };
  }
  if (ts.isCallExpression(node) && isObjectAssign(node) && ts.isIdentifier(node.arguments[0])) {
    return { name: node.arguments[0].text, key: undefined, value: undefined };
  }
  return undefined;
}

/** Every write to a property of `name` inside `block`, in source order. */
function writesTo(block: ts.Node, name: string): PropertyWrite[] {
  const writes: PropertyWrite[] = [];
  const visit = (node: ts.Node): void => {
    const target = writeTargetOf(node);
    if (target?.name === name) {
      const { key, value } = target;
      const unconditional = ts.isExpressionStatement(node.parent) && node.parent.parent === block;
      writes.push({ key, value, unconditional });
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(block, visit);
  return writes;
}

// ---------------------------------------------------------------------------------------------
// Where expressions: which top-level conjuncts keep archived deals out
// ---------------------------------------------------------------------------------------------

const MAX_DEPTH = 8;
/** The only keys that can establish the predicate. NOT never does. */
const TRACKED_KEYS = [ARCHIVE_FIELD, 'AND', 'OR'];

interface Trail {
  depth: number;
  /** Helpers being analysed, so a helper that calls itself is not trusted. */
  helpers: ReadonlySet<string>;
}

/** Whether the last value given to each key holds the predicate. The last assignment wins. */
interface Conjuncts {
  direct: boolean;
  and: boolean;
  or: boolean;
}

/** An object whose keys are all known, with what its tracked keys amount to. */
interface Shape {
  flags: Conjuncts;
  keys: ReadonlySet<string>;
}

const noConjuncts = (): Conjuncts => ({ direct: false, and: false, or: false });
const holds = (c: Conjuncts): boolean => c.direct || c.and || c.or;

/** An AND counts when any one member holds the predicate. */
function andHasPredicate(value: ts.Expression, trail: Trail): boolean {
  const v = unwrap(value);
  if (!ts.isArrayLiteralExpression(v)) return hasPredicate(v, trail);
  return v.elements.some((e) => !ts.isSpreadElement(e) && hasPredicate(e, trail));
}

/** An OR counts only when every branch holds the predicate. */
function orHasPredicate(value: ts.Expression, trail: Trail): boolean {
  const v = unwrap(value);
  if (!ts.isArrayLiteralExpression(v)) return hasPredicate(v, trail);
  return (
    v.elements.length > 0 &&
    v.elements.every((e) => !ts.isSpreadElement(e) && hasPredicate(e, trail))
  );
}

function applyKey(
  state: Conjuncts,
  key: string,
  value: ts.Expression | undefined,
  trail: Trail
): void {
  if (key === ARCHIVE_FIELD) state.direct = !!value && isLiveArchiveValue(value);
  else if (key === 'AND') state.and = !!value && andHasPredicate(value, trail);
  else if (key === 'OR') state.or = !!value && orHasPredicate(value, trail);
}

/** The shape of a spread operand when all its keys are visible: a literal or a const literal. */
function shapeOf(expr: ts.Expression, outer: Trail): Shape | undefined {
  if (outer.depth > MAX_DEPTH) return undefined;
  const trail = { ...outer, depth: outer.depth + 1 };
  const node = unwrap(expr);
  if (ts.isIdentifier(node)) {
    if (FILTER_NAMES.has(node.text))
      return { flags: { ...noConjuncts(), direct: true }, keys: new Set([ARCHIVE_FIELD]) };
    const binding = bindingOf(node, node.text);
    const init = binding && unwrap(binding.declaration.initializer);
    if (!binding || !init || !ts.isObjectLiteralExpression(init)) return undefined;
    return literalShape(init, trail, writesTo(binding.block, node.text));
  }
  return ts.isObjectLiteralExpression(node) ? literalShape(node, trail, []) : undefined;
}

function literalShape(
  obj: ts.ObjectLiteralExpression,
  trail: Trail,
  writes: PropertyWrite[]
): Shape | undefined {
  const keys = new Set<string>(writes.map((w) => w.key ?? '*'));
  for (const p of obj.properties) {
    const key = ts.isSpreadAssignment(p) ? undefined : propertyName(p.name);
    if (key === undefined) return undefined;
    keys.add(key);
  }
  if (keys.has('*')) return undefined;
  return { flags: conjunctsAfter(objectConjuncts(obj, trail), writes), keys };
}

const isAndAnd = (n: ts.Node): n is ts.BinaryExpression =>
  ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken;

/** `const owner = cond ? { ownerId } : {}` spread as `...owner`: read as the ternary itself. */
function unwrapBranchingConst(node: ts.Expression): ts.Expression {
  if (!ts.isIdentifier(node)) return node;
  const binding = bindingOf(node, node.text);
  if (!binding) return node;
  const init = unwrap(binding.declaration.initializer);
  const branching = ts.isConditionalExpression(init) || isAndAnd(init);
  return branching && writesTo(binding.block, node.text).length === 0
    ? (init as ts.Expression)
    : node;
}

/**
 * A spread that is a ternary or `cond && {...}` has several outcomes; the predicate holds after it
 * only if it holds after each. `cond && x` can also spread nothing, which leaves the state alone.
 */
function applyBranchingSpread(
  state: Conjuncts,
  branches: ts.Expression[],
  keepsState: boolean,
  trail: Trail
): void {
  const outcomes = branches.map((branch) => {
    const outcome = { ...state };
    applySpread(outcome, branch, trail);
    return outcome;
  });
  if (keepsState) outcomes.push({ ...state });
  state.direct = outcomes.every((o) => o.direct);
  state.and = outcomes.every((o) => o.and);
  state.or = outcomes.every((o) => o.or);
}

/** A spread overwrites the keys it has; one whose keys are unknown may overwrite any of them. */
function applySpread(state: Conjuncts, expr: ts.Expression, trail: Trail): void {
  const node = unwrapBranchingConst(unwrap(expr) as ts.Expression);
  if (ts.isConditionalExpression(node))
    return applyBranchingSpread(state, [node.whenTrue, node.whenFalse], false, trail);
  if (isAndAnd(node)) return applyBranchingSpread(state, [node.right], true, trail);
  const shape = shapeOf(expr, trail);
  if (!shape) {
    if (hasPredicate(expr, trail)) state.direct = true;
    else Object.assign(state, noConjuncts());
    return;
  }
  for (const key of TRACKED_KEYS.filter((k) => shape.keys.has(k))) {
    const mine = key === ARCHIVE_FIELD ? 'direct' : (key.toLowerCase() as 'and' | 'or');
    state[mine] = shape.flags[mine];
  }
}

function applyProperty(state: Conjuncts, p: ts.ObjectLiteralElementLike, trail: Trail): void {
  if (ts.isSpreadAssignment(p)) applySpread(state, p.expression, trail);
  else if (ts.isPropertyAssignment(p) && propertyName(p.name) !== undefined)
    applyKey(state, propertyName(p.name) as string, p.initializer, trail);
  else if (ts.isShorthandPropertyAssignment(p)) applyKey(state, p.name.text, undefined, trail);
}

function objectConjuncts(obj: ts.ObjectLiteralExpression, trail: Trail): Conjuncts {
  const state = noConjuncts();
  for (const p of obj.properties) applyProperty(state, p, trail);
  return state;
}

/** Later writes to the variable's properties: only a plain statement can set `archivedAt`. */
function conjunctsAfter(flags: Conjuncts, writes: PropertyWrite[]): Conjuncts {
  const result = { ...flags };
  for (const w of writes) {
    if (w.key === ARCHIVE_FIELD)
      result.direct = w.unconditional && !!w.value && isLiveArchiveValue(w.value);
    else if (w.key === 'AND') result.and = false;
    else if (w.key === 'OR') result.or = false;
    else if (w.key === undefined) Object.assign(result, noConjuncts());
  }
  return result;
}

function identifierHasPredicate(node: ts.Identifier, trail: Trail): boolean {
  if (FILTER_NAMES.has(node.text)) return true;
  const binding = bindingOf(node, node.text);
  if (!binding) return false;
  const init = unwrap(binding.declaration.initializer);
  // A const holds one value for good: an object literal is read key by key, anything else (a call
  // to a helper, a ternary) holds the predicate only if that expression is proven as a whole.
  const start = ts.isObjectLiteralExpression(init)
    ? objectConjuncts(init, trail)
    : { ...noConjuncts(), direct: hasPredicate(init, trail) };
  return holds(conjunctsAfter(start, writesTo(binding.block, node.text)));
}

// ---------------------------------------------------------------------------------------------
// Helpers: trusted only when every return path carries the filter
// ---------------------------------------------------------------------------------------------

/** A function or const arrow named `name` anywhere in the file. */
function findFunction(source: ts.SourceFile, name: string): FunctionLike | undefined {
  let found: FunctionLike | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrap(node.initializer);
      if (node.name.text === name && isFunctionLike(init)) found = init;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The returned expressions of a function, or undefined when it can also end without returning. */
function returnedExpressions(fn: FunctionLike): ts.Expression[] | undefined {
  if (!fn.body) return undefined;
  if (!ts.isBlock(fn.body)) return [fn.body];
  const last = fn.body.statements[fn.body.statements.length - 1];
  if (!last || !ts.isReturnStatement(last)) return undefined;
  const returned: ts.Expression[] = [];
  let bare = false;
  const visit = (node: ts.Node): void => {
    if (isFunctionLike(node)) return;
    if (ts.isReturnStatement(node)) {
      if (node.expression) returned.push(node.expression);
      else bare = true;
    }
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return bare ? undefined : returned;
}

function helperAlwaysFilters(call: ts.CallExpression, name: string, trail: Trail): boolean {
  if (trail.helpers.has(name)) return false;
  const fn = findFunction(call.getSourceFile(), name);
  const returned = fn && returnedExpressions(fn);
  if (!returned || returned.length === 0) return false;
  const next = { depth: trail.depth, helpers: new Set([...trail.helpers, name]) };
  return returned.every((r) => hasPredicate(r, next));
}

function callHasPredicate(node: ts.CallExpression, trail: Trail): boolean {
  const callee = calleeName(node);
  if (!callee) return false;
  if (FILTER_NAMES.has(callee)) return true;
  // A wrapper that adds tenant access to the where it is given keeps that where's predicate.
  if (WHERE_WRAPPERS.has(callee)) return node.arguments.some((a) => hasPredicate(a, trail));
  return ts.isIdentifier(node.expression) && helperAlwaysFilters(node, callee, trail);
}

/**
 * Whether a where expression keeps archived deals out. Only top-level conjuncts count: a direct
 * `archivedAt: null`, an `AND` member, or an `OR` whose every branch does. `NOT` never counts, the
 * last assignment to a key wins, and a spread after the filter makes it unproven.
 */
function hasPredicate(node: ts.Node, trail: Trail): boolean {
  if (trail.depth > MAX_DEPTH) return false;
  const next = { ...trail, depth: trail.depth + 1 };
  const expr = unwrap(node);
  if (ts.isIdentifier(expr)) return identifierHasPredicate(expr, next);
  if (ts.isCallExpression(expr)) return callHasPredicate(expr, next);
  if (ts.isObjectLiteralExpression(expr)) return holds(objectConjuncts(expr, next));
  if (ts.isConditionalExpression(expr))
    return hasPredicate(expr.whenTrue, next) && hasPredicate(expr.whenFalse, next);
  return false;
}

function hasArchivePredicate(node: ts.Node): boolean {
  return hasPredicate(node, { depth: 0, helpers: new Set() });
}
/** The where of a read: a call's first argument, or a relation object's own `where`. */
function whereIsFiltered(options: ts.Expression | undefined): boolean {
  if (!options) return false;
  if (!ts.isObjectLiteralExpression(options)) return false;
  const where = objectProperty(options, 'where');
  if (!where) return false;
  if (ts.isShorthandPropertyAssignment(where)) return hasArchivePredicate(where.name);
  if (ts.isPropertyAssignment(where)) return hasArchivePredicate(where.initializer);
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
        'function a(i: any) { return db.opportunity.count({ where: activeOpportunityWhere(i) }) }'
      )
    ).toEqual([]);
  });

  // Rule 1: only a top-level conjunct counts, direct or inside AND. An OR counts only when every
  // branch carries the filter. NOT never counts.
  it('counts an OR only when every branch is filtered, and never a NOT', () => {
    const read = (where: string): string[] =>
      keysOf(`function a(id: string) { return db.opportunity.findMany({ where: ${where} }) }`);
    const bad = ['f.ts::a::findMany#1'];
    expect(read('{ OR: [{ archivedAt: null }, { id }] }')).toEqual(bad);
    expect(read('{ OR: [{ id }, { archivedAt: null }] }')).toEqual(bad);
    expect(read('{ AND: [{ OR: [{ archivedAt: null }, { id }] }] }')).toEqual(bad);
    expect(read('{ OR: [] }')).toEqual(bad);
    expect(read('{ OR: [...branches, { archivedAt: null }] }')).toEqual(bad);
    expect(read('{ NOT: { archivedAt: null } }')).toEqual(bad);
    expect(read('{ NOT: [{ archivedAt: null }], id }')).toEqual(bad);
    expect(read('{ OR: [{ archivedAt: null, id }, { archivedAt: null, name: "x" }] }')).toEqual([]);
    expect(read('{ AND: [{ id }, { archivedAt: null }] }')).toEqual([]);
    expect(read('{ AND: { archivedAt: null }, id }')).toEqual([]);
    expect(
      read('{ id, AND: [{ OR: [{ archivedAt: null, id }, { ...ACTIVE_OPPORTUNITY }] }] }')
    ).toEqual([]);
  });

  // Rule 2: a where held in a variable is resolved only for a `const` declared in the same function
  // and initialised with an object literal.
  it('resolves a variable only when it is a same-function const object literal', () => {
    const bad = ['f.ts::a::count#1'];
    expect(
      keysOf(
        'function a() { let where: any = { archivedAt: null }; where = { tenantId }; return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'function a() { let where: any = { tenantId }; where = { archivedAt: null }; return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'const where = { archivedAt: null }; function a(where: any) { return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'const where = { archivedAt: null }; function a() { return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'function a(where: any) { const w = { archivedAt: null }; { const where = { tenantId }; return db.opportunity.count({ where }) } }'
      )
    ).toEqual(bad);
    expect(
      keysOf('function a() { const where = mkWhere(); return db.opportunity.count({ where }) }')
    ).toEqual(bad);
    expect(
      keysOf(
        'function a() { const where = { archivedAt: null }; where.archivedAt = x; return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'function a(x: boolean) { const where: any = { tenantId }; if (x) where.archivedAt = null; return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'function a(x: any) { const where = { archivedAt: null }; Object.assign(where, x); return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'function a() { const base = { archivedAt: null }; const where = { ...base, tenantId }; return db.opportunity.count({ where }) }'
      )
    ).toEqual([]);
    expect(
      keysOf(
        'function a() { const where: any = { tenantId }; where.archivedAt = null; return db.opportunity.count({ where }) }'
      )
    ).toEqual([]);
  });

  // Rule 3: the last assignment to archivedAt wins; a spread after the filter makes it unproven.
  it('lets a later property or spread overwrite the archive filter', () => {
    const read = (where: string): string[] =>
      keysOf(`function a() { return db.opportunity.count({ where: ${where} }) }`);
    const bad = ['f.ts::a::count#1'];
    expect(read('{ archivedAt: null, ...rest }')).toEqual(bad);
    expect(read('{ ...ACTIVE_OPPORTUNITY, ...rest }')).toEqual(bad);
    expect(read('{ archivedAt: null, archivedAt: x }')).toEqual(bad);
    expect(read('{ ...ACTIVE_OPPORTUNITY, archivedAt: { not: null } }')).toEqual(bad);
    expect(read('{ archivedAt: null, ...{ archivedAt: { not: null } } }')).toEqual(bad);
    expect(read('{ archivedAt: null, ...(cond ? { archivedAt: { not: null } } : {}) }')).toEqual(
      bad
    );
    expect(read('{ archivedAt: null, ...(cond ? rest : {}) }')).toEqual(bad);
    expect(read('{ archivedAt: null, ...(cond && { archivedAt: x }) }')).toEqual(bad);
    expect(read('{ archivedAt: null, ...(cond ? ACTIVE_OPPORTUNITY : {}) }')).toEqual([]);
    expect(read('{ ...ACTIVE_OPPORTUNITY, ...(ownerId ? { ownerId } : {}) }')).toEqual([]);
    expect(read('{ ...ACTIVE_OPPORTUNITY, ...(range && { createdAt: range }) }')).toEqual([]);
    expect(read('{ ...(cond ? { tenantId } : {}), archivedAt: null }')).toEqual([]);
    const held = (owner: string): string[] =>
      keysOf(
        `function a(c: boolean) { const owner = ${owner}; return db.opportunity.count({ where: { ...ACTIVE_OPPORTUNITY, ...owner } }) }`
      );
    expect(held('c ? { ownerId: 1 } : {}')).toEqual([]);
    expect(held('c ? rest : {}')).toEqual(bad);
    expect(held('c ? { archivedAt: { not: null } } : {}')).toEqual(bad);
    expect(read('{ ...rest, archivedAt: null }')).toEqual([]);
    expect(read('{ archivedAt: x, archivedAt: null }')).toEqual([]);
    expect(read('{ archivedAt: null, ...{ tenantId } }')).toEqual([]);
    expect(read('{ archivedAt: { not: null }, ...ACTIVE_OPPORTUNITY }')).toEqual([]);
  });

  // Rule 4: a helper is trusted only when every return path provably carries the filter.
  it('trusts a helper only when every return path carries the filter', () => {
    const use = (helper: string): string[] =>
      keysOf(`${helper} function a(i: any) { return db.opportunity.count({ where: mk(i) }) }`);
    const bad = ['f.ts::a::count#1'];
    expect(use('function mk(inc: boolean) { return inc ? {} : { archivedAt: null }; }')).toEqual(
      bad
    );
    expect(
      use(
        'function mk(inc: boolean) { if (inc) return { tenantId }; return { archivedAt: null }; }'
      )
    ).toEqual(bad);
    expect(
      use(
        "function mk(archived: string) { const where: any = { deletedAt: null }; if (archived === 'only') where.archivedAt = { not: null }; else if (archived !== 'include') where.archivedAt = null; return where; }"
      )
    ).toEqual(bad);
    expect(
      use('const mk = (inc: boolean) => (inc ? { tenantId } : { archivedAt: null });')
    ).toEqual(bad);
    expect(use('function mk() {}')).toEqual(bad);
    // A helper the file does not define cannot be proven.
    expect(keysOf('function a(i: any) { return db.opportunity.count({ where: mk(i) }) }')).toEqual(
      bad
    );
    expect(
      keysOf(
        'function mk(inc: boolean) { return inc ? {} : { archivedAt: null }; } function a(i: any) { const where = mk(i); return db.opportunity.count({ where }) }'
      )
    ).toEqual(bad);
    expect(
      keysOf(
        'function mk() { return { archivedAt: null }; } function a() { const where = mk(); return db.opportunity.count({ where }) }'
      )
    ).toEqual([]);
    expect(
      use(
        'function mk(t: string) { const where = { ...ACTIVE_OPPORTUNITY }; where.tenantId = t; return where; }'
      )
    ).toEqual([]);
    expect(use('const mk = (t: string) => ({ archivedAt: null, tenantId: t });')).toEqual([]);
    expect(
      use(
        'function mk(i: boolean) { return i ? { archivedAt: null, a: 1 } : { archivedAt: null, b: 2 }; }'
      )
    ).toEqual([]);
    expect(
      use(
        'function mk(i: boolean) { if (i) return { archivedAt: null, a: 1 }; return { ...ACTIVE_OPPORTUNITY }; }'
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
