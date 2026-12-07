import { existsSync, readFileSync } from "node:fs";
import { ConfigError, requireAdminAccess, type Config } from "./config.ts";
import type { PossibleTypes } from "./cost.ts";

// The schema data the cost estimate uses: the concrete types of each interface and union, by
// schema. `admin` is the Admin API and `storefront` the Storefront API.
export type SchemaFile = {
  readonly apiVersion: string;
  readonly schemas: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>;
};

type Fetch = typeof globalThis.fetch;

const POSSIBLE_TYPES_QUERY = `query GraphqlCostMapperPossibleTypes {
  __schema { types { kind name possibleTypes { name } } }
}`;

type IntrospectionResponse = {
  readonly data?: {
    readonly __schema?: {
      readonly types?: readonly {
        readonly kind: string;
        readonly name: string;
        readonly possibleTypes: readonly { readonly name: string }[] | null;
      }[];
    };
  };
  readonly errors?: readonly { readonly message: string }[];
};

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const possibleTypesOf = async (
  fetch: Fetch,
  label: string,
  url: string,
  headers: Readonly<Record<string, string>>,
): Promise<Record<string, string[]>> => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", ...headers },
    body: JSON.stringify({ query: POSSIBLE_TYPES_QUERY }),
  });
  if (!response.ok)
    throw new Error(
      `The ${label} schema request failed: ${response.status} ${response.statusText}`,
    );
  const body = (await response.json()) as IntrospectionResponse;
  if (body.errors !== undefined && body.errors.length > 0)
    throw new Error(
      `The ${label} schema request failed: ${body.errors.map((error) => error.message).join("; ")}`,
    );
  const types = body.data?.__schema?.types;
  if (types === undefined) throw new Error(`The ${label} schema response holds no types.`);
  const result: Record<string, string[]> = {};
  for (const type of [...types].sort((a, b) => byCodeUnit(a.name, b.name)))
    if ((type.kind === "INTERFACE" || type.kind === "UNION") && type.possibleTypes !== null)
      result[type.name] = type.possibleTypes.map((possible) => possible.name).sort(byCodeUnit);
  return result;
};

// Reads the interfaces and unions of the shop's Admin API, and of its Storefront API when the
// config has a Storefront token. Throws a `ConfigError` without a shop or an Admin token.
export const fetchSchema = async (
  config: Config,
  fetch: Fetch = globalThis.fetch,
): Promise<SchemaFile> => {
  const { shop, accessToken } = requireAdminAccess(config);
  const schemas: Record<string, Record<string, string[]>> = {
    admin: await possibleTypesOf(
      fetch,
      "Admin API",
      `https://${shop}/admin/api/${config.apiVersion}/graphql.json`,
      { "X-Shopify-Access-Token": accessToken },
    ),
  };
  if (config.storefrontAccessToken !== null)
    schemas.storefront = await possibleTypesOf(
      fetch,
      "Storefront API",
      `https://${shop}/api/${config.apiVersion}/graphql.json`,
      { "X-Shopify-Storefront-Access-Token": config.storefrontAccessToken },
    );
  return { apiVersion: config.apiVersion, schemas };
};

export const serializeSchema = (schema: SchemaFile): string =>
  `${JSON.stringify(schema, null, 2)}\n`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isSchemaMap = (value: unknown): value is SchemaFile["schemas"] =>
  isRecord(value) &&
  Object.values(value).every(
    (types) =>
      isRecord(types) &&
      Object.values(types).every(
        (names) => Array.isArray(names) && names.every((name) => typeof name === "string"),
      ),
  );

// Reads a schema file, or returns null when there is none.
export const readSchema = (path: string): SchemaFile | null => {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(
      `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isRecord(parsed) || typeof parsed.apiVersion !== "string" || !isSchemaMap(parsed.schemas))
    throw new ConfigError(`${path} is not a graphql-cost-mapper schema file.`);
  return parsed as SchemaFile;
};

// The possible types of one schema in a schema file, as the cost estimate takes them.
export const possibleTypesIn = (schema: SchemaFile, name: string): PossibleTypes | undefined => {
  const types = Object.hasOwn(schema.schemas, name) ? schema.schemas[name] : undefined;
  if (types === undefined) return undefined;
  return new Map(Object.entries(types).map(([type, names]) => [type, new Set(names)]));
};
