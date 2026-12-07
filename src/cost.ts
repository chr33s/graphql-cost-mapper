import {
  Kind,
  Lexer,
  parse,
  Source,
  TokenKind,
  type ArgumentNode,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionNode,
  type SelectionSetNode,
} from "graphql";

// Shopify's maximum page size. A `first`/`last` set from a variable is costed at
// this size, even when the variable has a default, because the caller can send
// any value up to it.
export const SHOPIFY_MAX_PAGE_SIZE = 250;

// Shopify's default cost for a mutation root field.
const MUTATION_COST = 10;

// `query` is the Admin and Storefront model, which multiplies connections by their page size.
// `function-input` is the Function input query model, which counts each selected field once.
export type CostModel = "query" | "function-input";

export type OperationCost = {
  readonly name: string;
  readonly cost: number;
  // The 1-based position of the operation in the document text.
  readonly line: number;
  readonly column: number;
};

export type DocumentCost =
  | {
      readonly ok: true;
      readonly operations: readonly OperationCost[];
      // UTF-8 bytes of the document without its comments, or null when not measured.
      readonly bytes: number | null;
    }
  | { readonly ok: false; readonly reason: string };

type ConnectionCost = { readonly perNode: number; readonly once: number };

// The type a Function input field is selected on, as far as the cost table needs it.
type InputParent = "object" | "metafield" | "metaobject" | "free";

type Context = {
  readonly fragments: ReadonlyMap<string, FragmentDefinitionNode>;
  readonly pageSize: number;
  readonly possibleTypes: PossibleTypes | undefined;
  readonly active: Set<string>;
  // A fragment's cost depends only on the document, the page size, and the role it is
  // spread in, so each fragment is walked once per role, however often it is spread.
  readonly memo: Map<string, unknown>;
};

class CostError extends Error {}

// An operation keyword, an optional name, then variable definitions (`($`), a directive, or the
// selection set.
const OPERATION_LINE =
  /^[ \t]*(?:query|mutation|subscription)(?:\s+[_A-Za-z]\w*)?\s*(?:\(\s*\$|[{@])/mu;

// True when a line of the text starts an executable GraphQL operation. A line
// match, not a prefix match, so documents that open with a comment, a fragment
// definition, or an interpolated fragment are still found. Prose such as
// "query failed for x" or "subscription (x) was cancelled" does not match.
export const looksLikeOperation = (text: string): boolean => OPERATION_LINE.test(text);

// True when the text parses as GraphQL with at least one operation, including an anonymous
// shorthand query (`{ shop { id } }`), which `looksLikeOperation` cannot tell from other text.
export const containsOperation = (text: string): boolean => {
  try {
    return parse(text).definitions.some(
      (definition) => definition.kind === Kind.OPERATION_DEFINITION,
    );
  } catch {
    return false;
  }
};

// The concrete types of each interface and union of a schema, by name. A type condition that is
// not a key is a concrete type. `graphql-cost-mapper schema` reads them from Shopify.
export type PossibleTypes = ReadonlyMap<string, ReadonlySet<string>>;

// Without a schema, `Node` and the `Has*` interfaces stand in for the interfaces: their inline
// fragments add to the other fields.
const FALLBACK_INTERFACE = /^(?:Node|Has[A-Z]\w*)$/u;

// The cost of inline fragments with type conditions, for the most expensive concrete type. With a
// schema, a fragment applies to a type when its condition is that type or an interface or union
// that holds it. Without one, the fallback interfaces apply to every type and each other condition
// is a type of its own.
const branchesCost = (branches: ReadonlyMap<string, number>, context: Context): number => {
  const { possibleTypes } = context;
  if (possibleTypes === undefined) {
    let always = 0;
    let most = 0;
    for (const [type, cost] of branches)
      if (FALLBACK_INTERFACE.test(type)) always += cost;
      else most = Math.max(most, cost);
    return always + most;
  }
  const concrete = new Set<string>();
  for (const type of branches.keys())
    for (const name of possibleTypes.get(type) ?? [type]) concrete.add(name);
  let most = 0;
  for (const name of concrete) {
    let cost = 0;
    for (const [type, branch] of branches)
      if (type === name || possibleTypes.get(type)?.has(name) === true) cost += branch;
    most = Math.max(most, cost);
  }
  return most;
};

const sizeOf = (argument: ArgumentNode, context: Context): number => {
  const { value } = argument;
  if (value.kind === Kind.INT) return Number.parseInt(value.value, 10);
  if (value.kind === Kind.VARIABLE) return context.pageSize;
  throw new CostError(`Page size of \`${argument.name.value}\` is not an integer.`);
};

const pageSizeOf = (field: FieldNode, context: Context): number | null => {
  let size: number | null = null;
  for (const argument of field.arguments ?? []) {
    if (argument.name.value !== "first" && argument.name.value !== "last") continue;
    if (argument.value.kind === Kind.NULL) continue;
    size = Math.max(size ?? 0, sizeOf(argument, context));
  }
  return size;
};

// Walks a fragment spread once per role, with cycle detection and a memo.
const viaFragment = <A>(
  name: string,
  role: string,
  context: Context,
  walk: (set: SelectionSetNode) => A,
): A => {
  const key = `${role}\u0000${name}`;
  if (context.memo.has(key)) return context.memo.get(key) as A;
  const fragment = context.fragments.get(name);
  if (!fragment) throw new CostError(`Fragment \`${name}\` is not defined in the document.`);
  if (context.active.has(name)) throw new CostError(`Fragment \`${name}\` spreads itself.`);
  context.active.add(name);
  const cost = walk(fragment.selectionSet);
  context.active.delete(name);
  context.memo.set(key, cost);
  return cost;
};

// Default Shopify costs: scalars and enums 0, objects 1, unions and interfaces
// the maximum of their branches, connections 2 + size × node. Without a schema,
// a field with a selection set is an object and a field with `first`/`last` is
// a connection. Inline fragments with type conditions (and named fragment spreads
// when a schema's possible types are known) cost what they add up to for the most
// expensive concrete type (see `branchesCost`). Without a schema, named spreads
// add to the parent.
const selectionCost = (set: SelectionSetNode, context: Context): number => {
  let base = 0;
  const branches = new Map<string, number>();
  for (const selection of set.selections) {
    if (selection.kind === Kind.FIELD) {
      base += fieldCost(selection, context);
    } else if (selection.kind === Kind.FRAGMENT_SPREAD) {
      const cost = viaFragment(selection.name.value, "selection", context, (fragment) =>
        selectionCost(fragment, context),
      );
      const type = context.fragments.get(selection.name.value)?.typeCondition.name.value;
      if (context.possibleTypes === undefined || type === undefined) base += cost;
      else branches.set(type, (branches.get(type) ?? 0) + cost);
    } else {
      const cost = selectionCost(selection.selectionSet, context);
      const type = selection.typeCondition?.name.value;
      if (type === undefined) base += cost;
      else branches.set(type, (branches.get(type) ?? 0) + cost);
    }
  }
  return base + branchesCost(branches, context);
};

// Fragments inside a connection are on the connection type, so their `nodes`
// and `edges` are per node too. Their costs add (no branch maximum), which can
// only over-estimate.
const connectionParts = (set: SelectionSetNode, context: Context): ConnectionCost => {
  let perNode = 0;
  let once = 0;
  const add = (part: ConnectionCost) => {
    perNode += part.perNode;
    once += part.once;
  };
  for (const selection of set.selections) {
    if (selection.kind === Kind.FRAGMENT_SPREAD) {
      add(
        viaFragment(selection.name.value, "connection", context, (fragment) =>
          connectionParts(fragment, context),
        ),
      );
      continue;
    }
    if (selection.kind === Kind.INLINE_FRAGMENT) {
      add(connectionParts(selection.selectionSet, context));
      continue;
    }
    const name = selection.name.value;
    if (name === "pageInfo") continue;
    if (name === "nodes") perNode += fieldCost(selection, context);
    else if (name === "edges") {
      if (!selection.selectionSet) throw new CostError("`edges` has no selection set.");
      perNode += selectionCost(selection.selectionSet, context);
    } else once += fieldCost(selection, context);
  }
  return { perNode, once };
};

const fieldCost = (field: FieldNode, context: Context): number => {
  if (!field.selectionSet) return 0;
  const size = pageSizeOf(field, context);
  if (size === null) return 1 + selectionCost(field.selectionSet, context);
  const { perNode, once } = connectionParts(field.selectionSet, context);
  return 2 + size * perNode + once;
};

// The payload is costed like a query field on top of the mutation cost. This
// over-estimates a little, which is the safe side for a cap enforced before the run.
const mutationRootCost = (selections: readonly SelectionNode[], context: Context): number => {
  let cost = 0;
  for (const selection of selections) {
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value === "__typename") continue;
      cost += MUTATION_COST + fieldCost(selection, context);
    } else if (selection.kind === Kind.INLINE_FRAGMENT)
      cost += mutationRootCost(selection.selectionSet.selections, context);
    else
      cost += viaFragment(selection.name.value, "mutation", context, (fragment) =>
        mutationRootCost(fragment.selections, context),
      );
  }
  return cost;
};

// Shopify's Function input query cost table, by field name because there is no schema here.
// Each selected field counts once, however many lines or products the input returns.
const INPUT_METAFIELD_FIELDS: ReadonlySet<string> = new Set(["metafield", "metafields"]);
const INPUT_PREDICATE_FIELDS: ReadonlySet<string> = new Set(["hasAnyTag", "inAnyCollection"]);
const INPUT_MEMBERSHIP_FIELDS: ReadonlySet<string> = new Set(["hasTags", "inCollections"]);
const INPUT_METAFIELD_COST = 3;
const INPUT_PREDICATE_COST = 3;
const INPUT_METAOBJECT_ROOT_COST = 1;
const INPUT_METAOBJECT_FIELD_KEY_COST = 3;
const INPUT_LEAF_COST = 1;

// The cost of a field itself and the type its selection set is on. A null cost is the default:
// 0 for a container field and 1 for a leaf.
type InputRole = { readonly own: number | null; readonly children: InputParent };

const inputFieldRole = (name: string, parent: InputParent): InputRole => {
  // Fields on Metafield, HasTagResponse, CollectionMembership, and MetaobjectField are free.
  if (parent === "metafield" || parent === "free") return { own: 0, children: "object" };
  if (parent === "metaobject")
    return name === "field"
      ? { own: INPUT_METAOBJECT_FIELD_KEY_COST, children: "free" }
      : { own: 0, children: "free" };
  if (INPUT_METAFIELD_FIELDS.has(name)) return { own: INPUT_METAFIELD_COST, children: "metafield" };
  if (name === "metaobject") return { own: INPUT_METAOBJECT_ROOT_COST, children: "metaobject" };
  if (INPUT_PREDICATE_FIELDS.has(name)) return { own: INPUT_PREDICATE_COST, children: "object" };
  if (INPUT_MEMBERSHIP_FIELDS.has(name)) return { own: INPUT_PREDICATE_COST, children: "free" };
  return { own: null, children: "object" };
};

// Container fields cost 0 and other leaf fields 1. Inline fragments and named spreads all add:
// Shopify counts the document, not the branch the input takes.
const inputSelectionCost = (
  set: SelectionSetNode,
  parent: InputParent,
  context: Context,
): number => {
  let cost = 0;
  for (const selection of set.selections) {
    if (selection.kind === Kind.INLINE_FRAGMENT) {
      cost += inputSelectionCost(selection.selectionSet, parent, context);
      continue;
    }
    if (selection.kind === Kind.FRAGMENT_SPREAD) {
      cost += viaFragment(selection.name.value, `input:${parent}`, context, (fragment) =>
        inputSelectionCost(fragment, parent, context),
      );
      continue;
    }
    const name = selection.name.value;
    if (name === "__typename") continue;
    const role = inputFieldRole(name, parent);
    cost += role.own ?? (selection.selectionSet === undefined ? INPUT_LEAF_COST : 0);
    if (selection.selectionSet !== undefined)
      cost += inputSelectionCost(selection.selectionSet, role.children, context);
  }
  return cost;
};

const operationCost = (
  operation: OperationDefinitionNode,
  model: CostModel,
  context: Context,
): number => {
  if (model === "function-input")
    return inputSelectionCost(operation.selectionSet, "object", context);
  return operation.operation === "mutation"
    ? mutationRootCost(operation.selectionSet.selections, context)
    : selectionCost(operation.selectionSet, context);
};

const encoder = new TextEncoder();

// Shopify measures a Function input query without its comments.
export const bytesWithoutComments = (source: string): number => {
  const lexer = new Lexer(new Source(source));
  while (lexer.advance().kind !== TokenKind.EOF);
  let comments = 0;
  for (let token = lexer.token.prev; token !== null; token = token.prev)
    if (token.kind === TokenKind.COMMENT)
      comments += encoder.encode(source.slice(token.start, token.end)).length;
  return encoder.encode(source).length - comments;
};

// Estimates the requested cost of each operation in a GraphQL document from
// Shopify's default field costs. Shopify can set manual costs on some fields,
// so the `query` model is a static estimate, not the value Shopify reports.
export type EstimateOptions = {
  readonly model?: CostModel;
  // The page size of a `first`/`last` set from a variable. Defaults to Shopify's maximum.
  readonly pageSize?: number;
  // The schema's interfaces and unions. Without them, `Node` and `Has*` names are taken for the
  // interfaces.
  readonly possibleTypes?: PossibleTypes;
  // Whether to measure `bytes`. Defaults to true.
  readonly bytes?: boolean;
};

export const estimateDocumentCost = (
  source: string,
  options: EstimateOptions = {},
): DocumentCost => {
  let document;
  try {
    document = parse(source);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of document.definitions)
    if (definition.kind === Kind.FRAGMENT_DEFINITION)
      fragments.set(definition.name.value, definition);
  const context: Context = {
    fragments,
    pageSize: options.pageSize ?? SHOPIFY_MAX_PAGE_SIZE,
    possibleTypes: options.possibleTypes,
    active: new Set(),
    memo: new Map(),
  };
  const model = options.model ?? "query";
  const operations: OperationCost[] = [];
  try {
    for (const definition of document.definitions) {
      if (definition.kind !== Kind.OPERATION_DEFINITION) continue;
      operations.push({
        name: definition.name?.value ?? "(anonymous)",
        cost: operationCost(definition, model, context),
        line: definition.loc?.startToken.line ?? 1,
        column: definition.loc?.startToken.column ?? 1,
      });
    }
  } catch (error) {
    if (error instanceof CostError) return { ok: false, reason: error.message };
    throw error;
  }
  return {
    ok: true,
    operations,
    bytes: options.bytes === false ? null : bytesWithoutComments(source),
  };
};
