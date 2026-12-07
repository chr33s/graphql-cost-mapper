import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { estimateDocumentCost, type CostModel, type PossibleTypes } from "./cost.ts";
import { documentsOf, MAPPED_EXTENSIONS, MapError } from "./documents.ts";
import { possibleTypesIn, type SchemaFile } from "./schema.ts";

export type Api = {
  readonly model: CostModel;
  // Null when Shopify sets no single-query limit for the API.
  readonly maxCost: number | null;
  readonly maxBytes?: number;
  // The schema in a schema file whose interfaces and unions the API's documents use.
  readonly schema?: string;
};

// Shopify's Function input query limits: a requested cost of 30, and 3,000 bytes of query text
// excluding comments.
export const SHOPIFY_FN_QUERY_MAX_COST = 30;
export const SHOPIFY_FN_QUERY_MAX_BYTES = 3_000;

// Shopify rejects a single query above 1,000 requested points before it runs: on the Admin API
// always, and on the Storefront API for tokenless access. A document of an API with no
// single-query limit is parsed and costed, but not capped. A Function input query has its own
// cost table, a cap of 30, and a size limit.
export const APIS = {
  admin: { model: "query", maxCost: 1000, schema: "admin" },
  "storefront-tokenless": { model: "query", maxCost: 1000, schema: "storefront" },
  "storefront-private": { model: "query", maxCost: null, schema: "storefront" },
  // Shopify documents no single-query limit for the Customer Account API either.
  "customer-account": { model: "query", maxCost: null },
  "function-input": {
    model: "function-input",
    maxCost: SHOPIFY_FN_QUERY_MAX_COST,
    maxBytes: SHOPIFY_FN_QUERY_MAX_BYTES,
  },
} satisfies Record<string, Api>;

export type PathRule = { readonly path: RegExp; readonly api: string };

export type CheckOptions = {
  // The APIs a `graphql-api:` marker can name. Replaces `APIS`; spread it to extend it.
  readonly apis?: Readonly<Record<string, Api>>;
  // A document with no `graphql-api:` marker takes the API of the first path that matches.
  // Replaces `DEFAULT_API_BY_PATH`.
  readonly apiByPath?: readonly PathRule[];
  // The API of a document with no marker and no matching path.
  readonly defaultApi?: string;
  // Repository paths that are not checked. Replaces `DEFAULT_SKIP`; spread it to extend it.
  readonly skip?: readonly RegExp[];
  // The interfaces and unions from `graphql-cost-mapper schema`. Without them, or for an API
  // whose schema the file does not hold, `Node` and `Has*` names are taken for the interfaces.
  readonly schema?: SchemaFile | null;
};

// Shopify Function extensions keep their input queries in `extensions/<name>/src/`, at the root
// of an app or in a subdirectory of a monorepo.
export const DEFAULT_API_BY_PATH: readonly PathRule[] = [
  { path: /(?:^|\/)extensions\/[^/]+\/src\/.+\.(?:graphql|gql)$/u, api: "function-input" },
];

export const DEFAULT_API = "admin";

// Tests hold partial or synthetic documents that are never sent, a schema file holds no
// operations, and declaration files and generated code repeat the documents of their sources.
export const DEFAULT_SKIP: readonly RegExp[] = [
  /(?:^|\/)node_modules\//u,
  /(?:^|\/)dist\//u,
  /\.test\.(?:tsx?|[cm]ts)$/u,
  /\.d\.[cm]?ts$/u,
  /(?:^|\/)schema\.graphql$/u,
  /(?:^|\/)extensions\/[^/]+\/generated\//u,
];

export type Finding = {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly message: string;
};

export type Costed = {
  readonly path: string;
  readonly line: number;
  readonly api: string;
  readonly name: string;
  readonly cost: number;
};

export type CheckResult = {
  readonly findings: readonly Finding[];
  readonly costed: readonly Costed[];
};

type Resolved = {
  readonly apis: Readonly<Record<string, Api>>;
  readonly apiByPath: readonly PathRule[];
  readonly defaultApi: string;
  readonly possibleTypes: (api: Api) => PossibleTypes | undefined;
};

const apiIn = (apis: Readonly<Record<string, Api>>, name: string): Api | undefined =>
  Object.hasOwn(apis, name) ? apis[name] : undefined;

// Options that name an unknown API are a mistake in the caller, not in a checked file.
const resolve = (options: CheckOptions): Resolved => {
  const apis = options.apis ?? APIS;
  // A default path rule for an API that custom `apis` leave out does not apply.
  const apiByPath =
    options.apiByPath ?? DEFAULT_API_BY_PATH.filter((rule) => apiIn(apis, rule.api) !== undefined);
  const defaultApi = options.defaultApi ?? DEFAULT_API;
  for (const name of [defaultApi, ...apiByPath.map((rule) => rule.api)])
    if (apiIn(apis, name) === undefined)
      throw new Error(
        `The API \`${name}\` is not known. Use one of: ${Object.keys(apis).join(", ")}.`,
      );
  const schema = options.schema ?? null;
  const cache = new Map<string, PossibleTypes | undefined>();
  const possibleTypes = (api: Api): PossibleTypes | undefined => {
    if (schema === null || api.schema === undefined) return undefined;
    if (!cache.has(api.schema)) cache.set(api.schema, possibleTypesIn(schema, api.schema));
    return cache.get(api.schema);
  };
  return { apis, apiByPath, defaultApi, possibleTypes };
};

const contentFindings = (path: string, content: string, options: Resolved): CheckResult => {
  const findings: Finding[] = [];
  const costed: Costed[] = [];
  let documents;
  try {
    documents = documentsOf(path, content);
  } catch (error) {
    if (!(error instanceof MapError)) throw error;
    findings.push({ path, line: error.line, column: error.column, message: error.message });
    return { findings, costed };
  }
  for (const document of documents) {
    const at = { path, line: document.line, column: document.column };
    const report = (message: string, where = at) => findings.push({ ...where, message });
    const name =
      document.api ??
      options.apiByPath.find((rule) => rule.path.test(path))?.api ??
      options.defaultApi;
    const api = apiIn(options.apis, name);
    if (api === undefined) {
      report(
        `\`graphql-api: ${name}\` names no known API. Use one of: ${Object.keys(options.apis).join(", ")}.`,
      );
      continue;
    }
    if (document.text === null) {
      report(
        "This GraphQL operation is not built from static strings in this module, so its cost cannot be checked.",
      );
      continue;
    }
    const possibleTypes = options.possibleTypes(api);
    const result = estimateDocumentCost(document.text, {
      model: api.model,
      bytes: api.maxBytes !== undefined,
      ...(possibleTypes === undefined ? {} : { possibleTypes }),
    });
    if (!result.ok) {
      report(`This GraphQL operation cannot be costed: ${result.reason}`);
      continue;
    }
    if (api.maxBytes !== undefined && result.bytes !== null && result.bytes > api.maxBytes)
      report(
        `GraphQL document is ${result.bytes} bytes without comments. The ${name} limit is ${api.maxBytes}.`,
      );
    for (const operation of result.operations) {
      // A position in the text of a whole-file document is the same position in the file.
      const where = document.exact ? { path, line: operation.line, column: operation.column } : at;
      costed.push({
        path,
        line: where.line,
        api: name,
        name: operation.name,
        cost: operation.cost,
      });
      if (api.maxCost !== null && operation.cost > api.maxCost)
        report(
          `GraphQL operation \`${operation.name}\` has an estimated requested cost of ${operation.cost} points. ` +
            `The ${name} limit is ${api.maxCost}. ` +
            (api.model === "function-input"
              ? "Select fewer fields or metafields."
              : "Request fewer nodes per page, or read nested connections in a separate query."),
          where,
        );
    }
  }
  return { findings, costed };
};

// Checks the GraphQL documents of one file against the limit of the API each one names. A file
// that cannot be read as its kind is reported as a finding.
export const checkContent = (
  path: string,
  content: string,
  options: CheckOptions = {},
): CheckResult => contentFindings(path, content, resolve(options));

// Tracked files and untracked files that are not ignored, so a new file is checked before it is
// added. A file with a merge conflict is listed once per stage, so the list is deduplicated.
const repositoryFiles = (directory: string, skip: readonly RegExp[]): readonly string[] => [
  ...new Set(
    execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: directory,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    })
      .split("\0")
      .filter(
        (path) =>
          path !== "" &&
          MAPPED_EXTENSIONS.some((extension) => path.endsWith(extension)) &&
          !skip.some((pattern) => pattern.test(path)),
      ),
  ),
];

// Checks every mapped file of the git repository at `directory`.
export const checkRepository = (directory: string, options: CheckOptions = {}): CheckResult => {
  const resolved = resolve(options);
  const findings: Finding[] = [];
  const costed: Costed[] = [];
  for (const path of repositoryFiles(directory, options.skip ?? DEFAULT_SKIP)) {
    let content;
    try {
      content = readFileSync(join(directory, path), "utf8");
    } catch (error) {
      // A tracked file deleted in the working tree.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    const result = contentFindings(path, content, resolved);
    findings.push(...result.findings);
    costed.push(...result.costed);
  }
  return { findings, costed };
};
