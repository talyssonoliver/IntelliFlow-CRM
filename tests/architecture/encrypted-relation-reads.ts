/**
 * Which Prisma `include` / `select` reaches an encrypted model through a relation.
 *
 * The field-encryption extension (packages/db/src/field-encryption.ts) decrypts only the top-level
 * result of a `find*`. A row loaded through a relation keeps its ciphertext, so code that reads a
 * secret from it sends ciphertext to the provider (review finding V21-2, 12/12/2026). Read the
 * secret with a top-level find on the encrypted model; a relation may select public fields only.
 */
import ts from 'typescript';

export interface Schema {
  /** model name -> relation field name -> related model */
  relations: Map<string, Map<string, string>>;
  /** model name -> encrypted field names */
  encrypted: Map<string, readonly string[]>;
  /** every field name of every model, with the models that declare it */
  fieldOwners: Map<string, string[]>;
}

export interface Violation {
  file: string;
  line: number;
  relation: string;
  reason: string;
}

export function parseSchema(prisma: string, encrypted: Record<string, readonly string[]>): Schema {
  const bodies = new Map<string, string>();
  for (const m of prisma.matchAll(/^model (\w+) \{\r?\n([\s\S]*?)^\}/gm)) bodies.set(m[1], m[2]);
  const relations = new Map<string, Map<string, string>>();
  const fieldOwners = new Map<string, string[]>();
  for (const [model, body] of bodies) {
    const own = new Map<string, string>();
    for (const line of body.split(/\r?\n/)) {
      const field = /^\s*([a-z]\w*)\s+(\w+)/.exec(line);
      if (!field) continue;
      const [, name, type] = field;
      fieldOwners.set(name, [...(fieldOwners.get(name) ?? []), model]);
      if (bodies.has(type)) own.set(name, type);
    }
    relations.set(model, own);
  }
  return { relations, encrypted: new Map(Object.entries(encrypted)), fieldOwners };
}

const parse = (file: string, text: string) =>
  ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

const propertyName = (p: ts.ObjectLiteralElementLike) =>
  p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;

/** Strips `x as const`, `x satisfies T` and parentheses. */
function bare(node: ts.Expression): ts.Expression {
  while (
    ts.isAsExpression(node) ||
    ts.isSatisfiesExpression(node) ||
    ts.isParenthesizedExpression(node)
  ) {
    node = node.expression;
  }
  return node;
}

/** `const NAME = { ... }` object literals of all files, so a shared select can be read. */
export function constantsOf(files: { file: string; text: string }[]) {
  const constants = new Map<string, ts.ObjectLiteralExpression[]>();
  for (const { file, text } of files) {
    const visit = (node: ts.Node) => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const value = bare(node.initializer);
        if (ts.isObjectLiteralExpression(value)) {
          constants.set(node.name.text, [...(constants.get(node.name.text) ?? []), value]);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(parse(file, text));
  }
  return constants;
}

/** The model of the enclosing `client.<delegate>.<method>(...)` call, or null. */
function queriedModel(node: ts.Node, schema: Schema): string | null {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (!ts.isCallExpression(at) || !ts.isPropertyAccessExpression(at.expression)) continue;
    const target = at.expression.expression;
    if (!ts.isPropertyAccessExpression(target)) continue;
    const delegate = target.name.text;
    const model = delegate.charAt(0).toUpperCase() + delegate.slice(1);
    // Prisma lower-cases only the first letter: tenantAIProviderKey -> TenantAIProviderKey.
    if (schema.relations.has(model)) return model;
  }
  return null;
}

type Constants = ReturnType<typeof constantsOf>;

/** The object literals a value stands for, or null when it cannot be read. */
function resolve(value: ts.Expression, constants: Constants) {
  const node = bare(value);
  if (ts.isObjectLiteralExpression(node)) return [node];
  return ts.isIdentifier(node) ? (constants.get(node.text) ?? null) : null;
}

/** The value of `key: value` or shorthand `key`, or null for a method or a spread. */
function valueOf(p: ts.ObjectLiteralElementLike): ts.Expression | null {
  if (ts.isPropertyAssignment(p)) return p.initializer;
  return ts.isShorthandPropertyAssignment(p) ? p.name : null;
}

const isSelection = (name: string | null) => name === 'include' || name === 'select';

/** What is wrong with one selected field of an encrypted model, or null. */
function unsafeField(name: string | null, model: string, schema: Schema) {
  if (name === null) return `selects from ${model} through a spread or computed key`;
  return schema.encrypted.get(model)!.includes(name)
    ? `selects the encrypted field ${model}.${name}`
    : null;
}

/** What is wrong with one `{ select }` of a relation to an encrypted model, or null. */
function unsafeObject(
  object: ts.ObjectLiteralExpression,
  model: string,
  schema: Schema,
  constants: Constants
): string | null {
  const select = object.properties.find((p) => propertyName(p) === 'select');
  const value = select && valueOf(select);
  const fields = value ? resolve(value, constants) : null;
  if (!fields) return `loads every column of ${model}; add a select of its public fields`;
  const reasons = fields
    .flatMap((list) => [...list.properties])
    .map((p) => unsafeField(propertyName(p), model, schema));
  return reasons.find(Boolean) ?? null;
}

/** Why this value of a relation to an encrypted model is unsafe, or null. */
function unsafe(value: ts.Expression, model: string, schema: Schema, constants: Constants) {
  if (value.kind === ts.SyntaxKind.FalseKeyword) return null;
  const objects = resolve(value, constants);
  if (!objects) return `loads ${model} rows; select its public fields only`;
  const reasons = objects.map((o) => unsafeObject(o, model, schema, constants));
  return reasons.find(Boolean) ?? null;
}

/** The model a property leads to. Without a known query model, only an unambiguous name counts. */
function related(name: string, model: string | null, schema: Schema): string | null {
  if (model) return schema.relations.get(model)?.get(name) ?? null;
  const owners = schema.fieldOwners.get(name) ?? [];
  const targets = new Set(owners.map((o) => schema.relations.get(o)?.get(name)));
  if (targets.size !== 1) return null;
  const [target] = targets;
  return target && schema.encrypted.has(target) ? target : null;
}

/** The nested include/select objects under a relation's value. */
function nestedSelections(value: ts.Expression, constants: Constants) {
  return (resolve(value, constants) ?? [])
    .flatMap((object) => [...object.properties])
    .filter((p) => isSelection(propertyName(p)))
    .flatMap((p) => resolve(valueOf(p)!, constants) ?? []);
}

export function findViolations(
  schema: Schema,
  file: string,
  text: string,
  constants = constantsOf([{ file, text }])
): Violation[] {
  const source = parse(file, text);
  const found: Violation[] = [];

  /** Checks one entry of an include/select object, then what is nested under it. */
  function check(p: ts.ObjectLiteralElementLike, model: string | null) {
    const name = propertyName(p);
    const value = valueOf(p);
    if (name === null || name === '_count' || !value) return;
    const next = related(name, model, schema);
    const reason =
      next && schema.encrypted.has(next) ? unsafe(value, next, schema, constants) : null;
    if (reason) {
      const { line } = source.getLineAndCharacterOfPosition(p.getStart(source));
      found.push({ file, line: line + 1, relation: name, reason });
    }
    for (const nested of nestedSelections(value, constants)) walk(nested, next);
  }

  function walk(object: ts.ObjectLiteralExpression, model: string | null) {
    for (const p of object.properties) check(p, model);
  }

  function walkAll(value: ts.Expression, model: string | null) {
    for (const object of resolve(value, constants) ?? []) walk(object, model);
  }

  /** Every outermost `include:` / `select:` of the file; nested ones are reached by check(). */
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      if (isSelection(propertyName(node))) {
        walkAll(valueOf(node)!, queriedModel(node, schema));
        return;
      }
    }
    // A shared include kept in a constant: const emailInclude = { mailbox: true }
    if (ts.isVariableDeclaration(node) && /include|select/i.test(node.name.getText(source))) {
      if (node.initializer) walkAll(node.initializer, null);
    }
    ts.forEachChild(node, visit);
  }

  visit(source);
  return found;
}
