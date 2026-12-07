import { Lexer, Source, TokenKind } from "graphql";
import {
  parseSync,
  Visitor,
  visitorKeys,
  type Argument,
  type ArrayExpression,
  type CallExpression,
  type Comment,
  type Expression,
  type Node,
  type Program,
  type VisitorObject,
} from "oxc-parser";
import { containsOperation, looksLikeOperation } from "./cost.ts";

// A GraphQL document found in a source file. `text` is null when part of the document is not
// static, so its cost cannot be known. `api` is the `graphql-api:` marker on the document, or
// null when it has none. `exact` is true when `text` is the whole file, so a position in the
// text is the same position in the file.
export type FoundDocument = {
  readonly line: number;
  readonly column: number;
  readonly api: string | null;
  readonly text: string | null;
  readonly exact: boolean;
};

// A source file that cannot be mapped, such as TypeScript that does not parse.
export class MapError extends Error {
  readonly line: number;
  readonly column: number;
  constructor(message: string, line: number, column: number) {
    super(message);
    this.name = "MapError";
    this.line = line;
    this.column = column;
  }
}

// Maps the content of one kind of source file to the GraphQL documents in it. Throws a
// `MapError` when the content cannot be read.
export type ContentMapper = (path: string, content: string) => readonly FoundDocument[];

const API_MARKER = /\bgraphql-api:\s*([A-Za-z][\w-]*)/u;

const markerIn = (comment: string): string | null => API_MARKER.exec(comment)?.[1] ?? null;

// The first `graphql-api:` marker in the comments of a GraphQL document. Text that does not lex
// falls back to whole-line `#` comments, so a `#` inside a string value is never read as one.
const graphqlMarker = (content: string): string | null => {
  const comments: string[] = [];
  try {
    const lexer = new Lexer(new Source(content));
    while (lexer.advance().kind !== TokenKind.EOF);
    for (let token = lexer.token.prev; token !== null; token = token.prev)
      if (token.kind === TokenKind.COMMENT) comments.unshift(token.value);
  } catch {
    for (const [, comment] of content.matchAll(/^[ \t]*#(.*)$/gmu)) comments.push(comment ?? "");
  }
  for (const comment of comments) {
    const api = markerIn(comment);
    if (api !== null) return api;
  }
  return null;
};

// An anonymous shorthand query (`{ ... }`), possibly after leading whitespace and `#` comments,
// even when incomplete or malformed.
const SHORTHAND_OPERATION = /^(?:[ \t\r\n]|#[^\r\n]*)*\{/u;

// A whole `.graphql` or `.gql` file is one document. A `# graphql-api:` comment anywhere in it
// names its API.
const graphqlFile: ContentMapper = (_path, content) => {
  if (
    !looksLikeOperation(content) &&
    !SHORTHAND_OPERATION.test(content) &&
    !containsOperation(content)
  )
    return [];
  return [{ line: 1, column: 1, api: graphqlMarker(content), text: content, exact: true }];
};

// Visits every node in source order. oxc-parser leaves `parent` unset, so the walk sets it before
// `enter` sees a node: the checks walk up from a document to the markers and scopes around it.
const walk = (program: Program, enter: (node: Node) => void): void => {
  const ancestors: Node[] = [];
  const handlers = Object.fromEntries(
    Object.keys(visitorKeys).flatMap((type) => [
      [
        type,
        (node: Node) => {
          const parent = ancestors.at(-1);
          if (parent !== undefined) node.parent = parent;
          ancestors.push(node);
          enter(node);
        },
      ],
      [`${type}:exit`, () => ancestors.pop()],
    ]),
  );
  // Every handler takes the node type its key names, so the record is a complete visitor.
  new Visitor(handlers as VisitorObject).visit(program);
};

// The direct child nodes of a node.
const childrenOf = (node: Node): readonly Node[] => {
  const children: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent") continue;
    for (const item of Array.isArray(value) ? value : [value])
      if (typeof item === "object" && item !== null && typeof item.type === "string")
        children.push(item as Node);
  }
  return children;
};

// The names a binding pattern declares.
const patternNames = (pattern: Node | null | undefined, names: Set<string>): void => {
  switch (pattern?.type) {
    case "Identifier":
      names.add(pattern.name);
      return;
    case "ObjectPattern":
      for (const property of pattern.properties)
        patternNames(property.type === "RestElement" ? property.argument : property.value, names);
      return;
    case "ArrayPattern":
      for (const element of pattern.elements) patternNames(element, names);
      return;
    case "AssignmentPattern":
      patternNames(pattern.left, names);
      return;
    case "RestElement":
      patternNames(pattern.argument, names);
      return;
    case "TSParameterProperty":
      patternNames(pattern.parameter, names);
      return;
    default:
  }
};

const FUNCTIONS: ReadonlySet<string> = new Set([
  "FunctionDeclaration",
  "FunctionExpression",
  "ArrowFunctionExpression",
]);

// Declarations directly in a statement list: `let`, `const`, `var`, functions, and classes.
const statementNames = (statements: readonly Node[], names: Set<string>): void => {
  for (const statement of statements) {
    if (statement.type === "VariableDeclaration")
      for (const declarator of statement.declarations) patternNames(declarator.id, names);
    else if (
      (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration") &&
      statement.id
    )
      names.add(statement.id.name);
  }
};

// Every name declared anywhere in a function body, outside nested functions. This over-counts
// block-scoped names, which only makes a reference look shadowed, the safe side.
const functionBodyNames = (node: Node, names: Set<string>): void => {
  for (const child of childrenOf(node)) {
    if (child.type === "VariableDeclaration")
      for (const declarator of child.declarations) patternNames(declarator.id, names);
    else if (child.type === "CatchClause") patternNames(child.param, names);
    if (FUNCTIONS.has(child.type) || child.type === "ClassDeclaration") {
      if ((child.type === "FunctionDeclaration" || child.type === "ClassDeclaration") && child.id)
        names.add(child.id.name);
      continue;
    }
    functionBodyNames(child, names);
  }
};

// The names a scope node declares, or null when the node opens no scope.
const scopeNames = (node: Node): ReadonlySet<string> | null => {
  const names = new Set<string>();
  switch (node.type) {
    case "FunctionDeclaration":
    case "FunctionExpression":
    case "ArrowFunctionExpression":
      for (const param of node.params) patternNames(param, names);
      if (node.type === "FunctionExpression" && node.id) names.add(node.id.name);
      if (node.body) functionBodyNames(node.body, names);
      return names;
    case "BlockStatement":
    case "StaticBlock":
    case "TSModuleBlock":
      statementNames(node.body, names);
      return names;
    case "SwitchStatement":
      for (const switchCase of node.cases) statementNames(switchCase.consequent, names);
      return names;
    case "ForStatement":
      if (node.init?.type === "VariableDeclaration") statementNames([node.init], names);
      return names;
    case "ForInStatement":
    case "ForOfStatement":
      if (node.left.type === "VariableDeclaration") statementNames([node.left], names);
      return names;
    case "CatchClause":
      patternNames(node.param, names);
      return names;
    case "ClassExpression":
      if (node.id) names.add(node.id.name);
      return names;
    default:
      return null;
  }
};

type Module = {
  readonly source: string;
  // In source order, so their ends are in order too.
  readonly comments: readonly Comment[];
  // Module-level `const` initializers by name. Only these are resolved: a name bound inside a
  // function or block shadows one, so the documents a check can trust are module constants.
  readonly constants: ReadonlyMap<string, Expression>;
  readonly scopes: WeakMap<Node, ReadonlySet<string> | null>;
};

const moduleConstants = (program: Program): ReadonlyMap<string, Expression> => {
  const constants = new Map<string, Expression>();
  const declared = new Set<string>();
  for (const statement of program.body) {
    const declaration =
      statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declaration?.type !== "VariableDeclaration") continue;
    for (const declarator of declaration.declarations) {
      if (declarator.id.type !== "Identifier") continue;
      const { name } = declarator.id;
      // A name declared twice cannot be resolved by name alone.
      if (declared.has(name)) constants.delete(name);
      else if (declaration.kind === "const" && declarator.init)
        constants.set(name, declarator.init);
      declared.add(name);
    }
  }
  return constants;
};

// True when a scope between the reference and the module declares the name.
const isShadowed = (module: Module, scopes: readonly Node[], name: string): boolean =>
  scopes.some((scope) => {
    let names = module.scopes.get(scope);
    if (names === undefined) {
      names = scopeNames(scope);
      module.scopes.set(scope, names);
    }
    return names?.has(name) === true;
  });

const enclosingScopes = (node: Node): readonly Node[] => {
  const scopes: Node[] = [];
  for (let current = node.parent; current; current = current.parent)
    if (current.type !== "Program") scopes.push(current);
  return scopes;
};

const isNamed = (node: Node, names: ReadonlySet<string>): boolean =>
  (node.type === "Identifier" && names.has(node.name)) ||
  (node.type === "MemberExpression" &&
    !node.computed &&
    node.property.type === "Identifier" &&
    names.has(node.property.name));

const GRAPHQL_TAGS: ReadonlySet<string> = new Set(["gql", "graphql"]);

// `gql` and `graphql` tags, such as graphql-tag's, hold a GraphQL document.
const isGraphqlTagged = (node: Node): boolean =>
  node.type === "TaggedTemplateExpression" && isNamed(node.tag, GRAPHQL_TAGS);

const isTrimCall = (node: Node | null | undefined): node is CallExpression =>
  node?.type === "CallExpression" &&
  node.arguments.length === 0 &&
  isNamed(node.callee, new Set(["trim"]));

// The array and separator of `array.join(separator)` or a data-first `X.join(array, separator)`,
// such as `Effect`'s `Array.join`.
const joinParts = (
  node: CallExpression,
): { readonly array: ArrayExpression; readonly separator: Argument | null } | null => {
  const { callee } = node;
  if (!isNamed(callee, new Set(["join"])) || callee.type !== "MemberExpression") return null;
  const [first, second] = node.arguments;
  if (callee.object.type === "ArrayExpression" && node.arguments.length <= 1)
    return { array: callee.object, separator: first ?? null };
  if (first?.type === "ArrayExpression" && node.arguments.length === 2)
    return { array: first, separator: second ?? null };
  return null;
};

// The static value of an expression. A part that is not static is `unknown`: it adds no text and
// makes a string incomplete, so the static parts can still show that it is a GraphQL operation.
type Value =
  | { readonly kind: "string"; readonly text: string; readonly complete: boolean }
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "unknown" };

const UNKNOWN: Value = { kind: "unknown" };

const textOf = (value: Value): string =>
  value.kind === "string" ? value.text : value.kind === "number" ? String(value.value) : "";

const isComplete = (value: Value): boolean =>
  value.kind === "string" ? value.complete : value.kind === "number";

type Evaluation = {
  readonly module: Module;
  // The scopes around the expression. Empty inside a module constant's initializer.
  readonly scopes: readonly Node[];
  readonly seen: Set<string>;
  // The module constants the expression reads.
  readonly used: Set<string>;
};

const WRAPPERS: ReadonlySet<string> = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
]);

// The value of a string expression built from literals, templates, `gql` templates, `+`,
// `.trim()`, joins, and module `const` strings and numbers.
const evaluate = (node: Node, context: Evaluation): Value => {
  switch (node.type) {
    case "Literal":
      if (typeof node.value === "string")
        return { kind: "string", text: node.value, complete: true };
      if (typeof node.value === "number") return { kind: "number", value: node.value };
      return UNKNOWN;
    case "TemplateLiteral": {
      let text = "";
      let complete = true;
      for (const [index, quasi] of node.quasis.entries()) {
        if (quasi.value.cooked == null) complete = false;
        else text += quasi.value.cooked;
        const expression = node.expressions[index];
        if (expression === undefined) continue;
        const part = evaluate(expression, context);
        text += textOf(part);
        complete &&= isComplete(part);
      }
      return { kind: "string", text, complete };
    }
    case "TaggedTemplateExpression":
      return isGraphqlTagged(node) ? evaluate(node.quasi, context) : UNKNOWN;
    case "BinaryExpression": {
      if (node.operator !== "+") return UNKNOWN;
      const left = evaluate(node.left, context);
      const right = evaluate(node.right, context);
      if (left.kind === "number" && right.kind === "number")
        return { kind: "number", value: left.value + right.value };
      return {
        kind: "string",
        text: textOf(left) + textOf(right),
        complete: isComplete(left) && isComplete(right),
      };
    }
    case "CallExpression": {
      const join = joinParts(node);
      if (join !== null) {
        const separator: Value =
          join.separator === null
            ? { kind: "string", text: ",", complete: true }
            : evaluate(join.separator, context);
        let complete = isComplete(separator);
        const parts: string[] = [];
        for (const element of join.array.elements) {
          const part =
            element === null || element.type === "SpreadElement"
              ? UNKNOWN
              : evaluate(element, context);
          parts.push(textOf(part));
          complete &&= isComplete(part);
        }
        return { kind: "string", text: parts.join(textOf(separator)), complete };
      }
      if (!isTrimCall(node) || node.callee.type !== "MemberExpression") return UNKNOWN;
      const inner = evaluate(node.callee.object, context);
      return inner.kind === "string" ? { ...inner, text: inner.text.trim() } : UNKNOWN;
    }
    case "Identifier": {
      const { name } = node;
      const init = context.module.constants.get(name);
      if (
        init === undefined ||
        context.seen.has(name) ||
        isShadowed(context.module, context.scopes, name)
      )
        return UNKNOWN;
      context.seen.add(name);
      context.used.add(name);
      const value = evaluate(init, { ...context, scopes: [] });
      context.seen.delete(name);
      return value;
    }
    default:
      if (WRAPPERS.has(node.type) && "expression" in node)
        return evaluate(node.expression as Node, context);
      return UNKNOWN;
  }
};

// The index of the last comment that ends at or before an offset, or -1.
const lastCommentBefore = (comments: readonly Comment[], offset: number): number => {
  let low = 0;
  let high = comments.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (comments[middle]!.end <= offset) low = middle + 1;
    else high = middle;
  }
  return low - 1;
};

const hasCodeBefore = (source: string, offset: number): boolean =>
  source.slice(source.lastIndexOf("\n", offset - 1) + 1, offset).trim() !== "";

// The comments directly before a node: only whitespace or other comments lie between them. A
// comment after code on its own line, with a line break before the node, trails that code.
const leadingComments = (module: Module, node: Node): readonly Comment[] => {
  const found: Comment[] = [];
  let cursor = node.start;
  for (let index = lastCommentBefore(module.comments, cursor); index >= 0; index -= 1) {
    const comment = module.comments[index]!;
    const gap = module.source.slice(comment.end, cursor);
    if (gap.trim() !== "") break;
    if (gap.includes("\n") && hasCodeBefore(module.source, comment.start)) break;
    found.push(comment);
    cursor = comment.start;
  }
  return found;
};

// The comment after a node on the same line, with only `;` or `,` between them.
const trailingComment = (module: Module, node: Node): Comment | null => {
  const comment = module.comments[lastCommentBefore(module.comments, node.end) + 1];
  if (comment === undefined) return null;
  return /^[ \t;,]*$/u.test(module.source.slice(node.end, comment.start)) ? comment : null;
};

// The API a document names with a `graphql-api:` comment before it, after it on the same line,
// or around a node that holds it.
const apiOf = (module: Module, node: Node): string | null => {
  for (let current: Node | undefined = node; current; current = current.parent) {
    if (current.type === "Program") break;
    for (const comment of leadingComments(module, current)) {
      const api = markerIn(comment.value);
      if (api !== null) return api;
    }
    const trailing = trailingComment(module, current);
    const api = trailing === null ? null : markerIn(trailing.value);
    if (api !== null) return api;
  }
  return null;
};

// The node a value flows into, past what keeps its text: parentheses, type assertions, and
// `.trim()`.
const outerOf = (node: Node): Node => {
  let current = node;
  for (;;) {
    const { parent } = current;
    if (parent != null && WRAPPERS.has(parent.type)) current = parent;
    else if (
      parent?.type === "MemberExpression" &&
      parent.object === current &&
      isTrimCall(parent.parent)
    )
      current = parent.parent;
    else return current;
  }
};

const isJoinedArray = (array: Node): boolean => {
  const holder = array.parent;
  if (holder?.type === "CallExpression") return joinParts(holder)?.array === array;
  const call = holder?.type === "MemberExpression" ? holder.parent : undefined;
  return call?.type === "CallExpression" && joinParts(call)?.array === array;
};

// A part of a larger string expression is checked once, as the whole expression.
const isNestedPart = (node: Node): boolean => {
  const { parent } = outerOf(node);
  if (parent?.type === "BinaryExpression" && parent.operator === "+") return true;
  if (parent?.type === "TemplateLiteral") return true;
  if (parent != null && isGraphqlTagged(parent)) return true;
  return parent?.type === "ArrayExpression" && isJoinedArray(parent);
};

// A string expression that may hold a whole document.
const documentRoot = (node: Node): Node | null => {
  switch (node.type) {
    case "Literal":
      return typeof node.value === "string" ? node : null;
    case "TemplateLiteral":
    case "BinaryExpression":
      return node.type === "TemplateLiteral" || node.operator === "+" ? node : null;
    case "TaggedTemplateExpression":
      return isGraphqlTagged(node) ? node : null;
    case "CallExpression":
      return joinParts(node) === null ? null : node;
    default:
      return null;
  }
};

// The module constant whose initializer is the root, past parentheses, assertions, and `.trim()`.
const constantOf = (module: Module, root: Node): string | null => {
  const outer = outerOf(root);
  const declarator = outer.parent;
  if (declarator?.type !== "VariableDeclarator" || declarator.id.type !== "Identifier") return null;
  return module.constants.get(declarator.id.name) === outer ? declarator.id.name : null;
};

const lineStarts = (source: string): readonly number[] => {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1)
    if (source[index] === "\n") starts.push(index + 1);
  return starts;
};

const positionOf = (starts: readonly number[], offset: number) => {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (starts[middle]! <= offset) low = middle;
    else high = middle - 1;
  }
  return { line: low + 1, column: offset - starts[low]! + 1 };
};

// Cheap test before a parse: a document needs one of these words, or a GraphQL tag, somewhere in
// the file.
const MAY_HOLD_OPERATION = /\b(?:query|mutation|subscription|gql|graphql)\b/u;

// Shopify's convention for a GraphQL template without a tag.
const GRAPHQL_COMMENT = /^\s*#graphql\b/u;

type Candidate = {
  readonly root: Node;
  readonly value: Value;
  readonly used: ReadonlySet<string>;
  readonly constant: string | null;
};

const typescriptFile: ContentMapper = (path, content) => {
  if (!MAY_HOLD_OPERATION.test(content)) return [];
  const parsed = parseSync(path, content, { sourceType: "module" });
  const starts = lineStarts(content);
  const [error] = parsed.errors;
  if (error !== undefined) {
    const at = positionOf(starts, error.labels[0]?.start ?? 0);
    throw new MapError(`${path} does not parse: ${error.message}`, at.line, at.column);
  }
  const { program } = parsed;
  const module: Module = {
    source: content,
    comments: parsed.comments,
    constants: moduleConstants(program),
    scopes: new WeakMap(),
  };
  const candidates: Candidate[] = [];
  walk(program, (node) => {
    const root = documentRoot(node);
    if (root === null || isNestedPart(root)) return;
    const constant = constantOf(module, root);
    const used = new Set<string>();
    const value = evaluate(root, {
      module,
      scopes: enclosingScopes(root),
      seen: new Set(constant === null ? [] : [constant]),
      used,
    });
    if (value.kind !== "string") return;
    const tagged = isGraphqlTagged(root) || GRAPHQL_COMMENT.test(value.text);
    if (
      !looksLikeOperation(value.text) &&
      !(
        tagged &&
        (SHORTHAND_OPERATION.test(value.text) || (value.complete && containsOperation(value.text)))
      )
    )
      return;
    candidates.push({ root, value, used, constant });
  });
  // A constant that another document reads is a piece of that document, checked as part of it,
  // unless the two form a cycle (in which case neither is an outer document).
  const isPiece = (candidate: Candidate): boolean => {
    if (candidate.constant === null) return false;
    const { constant } = candidate;
    return candidates.some(
      (other) =>
        other !== candidate &&
        other.used.has(constant) &&
        (other.constant === null || !candidate.used.has(other.constant)),
    );
  };
  return candidates
    .filter((candidate) => !isPiece(candidate))
    .map(({ root, value }) => ({
      ...positionOf(starts, root.start),
      api: apiOf(module, root),
      text: value.kind === "string" && value.complete ? value.text : null,
      exact: false,
    }));
};

const MAPPERS: ReadonlyMap<string, ContentMapper> = new Map([
  [".graphql", graphqlFile],
  [".gql", graphqlFile],
  [".ts", typescriptFile],
  [".tsx", typescriptFile],
  [".mts", typescriptFile],
  [".cts", typescriptFile],
]);

export const MAPPED_EXTENSIONS: readonly string[] = [...MAPPERS.keys()];

// The GraphQL documents in a file, chosen by its extension. A file of another kind has none.
// Throws a `MapError` when the file cannot be read as its kind.
export const documentsOf = (path: string, content: string): readonly FoundDocument[] => {
  const extension = /\.[^./]+$/u.exec(path)?.[0] ?? "";
  return MAPPERS.get(extension)?.(path, content) ?? [];
};
