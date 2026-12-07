# graphql-cost-mapper

Finds the Shopify GraphQL documents in TypeScript and `.graphql`/`.gql` files and checks the
estimated requested cost of each operation against its API's limit, statically, without requiring
a schema.

## CLI

```sh
npx @chr33s/graphql-cost-mapper [check] [--list] [--skip <regexp>]... [--default-api <name>] [--config <file>] [directory]
npx @chr33s/graphql-cost-mapper schema [--check] [--config <file>] [directory]
```

Checks every tracked or untracked, non-ignored `.ts`, `.tsx`, `.mts`, `.cts`, `.graphql`, and
`.gql` file in the git repository (the current one by default). It exits 1 when an operation is
above its API's limit, cannot be costed, or a file does not parse, and 2 on bad options or config.
`--list` prints `cost`, `api`, `name`, and `path:line` for every operation.

Skipped by default: `node_modules/`, `dist/`, `*.test.ts(x)` / `*.test.[cm]ts`, `*.d.[cm]ts`
(codegen output repeats its sources' documents), `schema.graphql`, and `extensions/*/generated/`.
`--skip` adds to these.

## Schema

Without a schema, an inline fragment's type condition cannot be told apart as an interface,
union, or object. `graphql-cost-mapper schema` reads the interfaces and unions of the shop's
Admin API (and Storefront API, with a Storefront token) into `graphql-cost-mapper.schema.json`,
which the check then uses to cost fragments for the most expensive concrete type. Commit the file,
and run `graphql-cost-mapper schema --check` in CI to catch a stale one.

```sh
SHOPIFY_SHOP=example SHOPIFY_ACCESS_TOKEN=shpat_… npx @chr33s/graphql-cost-mapper schema
```

Each setting comes from the environment first, then `graphql-cost-mapper.config.json` in the
repository root (or `--config <file>`):

| Environment                       | Config file             | Default                                |
| --------------------------------- | ----------------------- | -------------------------------------- |
| `SHOPIFY_SHOP`                    | `shop`                  | required for `schema`                  |
| `SHOPIFY_ACCESS_TOKEN`            | `accessToken`           | required for `schema`                  |
| `SHOPIFY_STOREFRONT_ACCESS_TOKEN` | `storefrontAccessToken` | none: the Storefront schema is skipped |
| `SHOPIFY_API_VERSION`             | `apiVersion`            | `2026-07`                              |
|                                   | `schema`                | `graphql-cost-mapper.schema.json`      |

`SHOPIFY_ACCESS_TOKEN` is sent as `X-Shopify-Access-Token`, and the Storefront token as
`X-Shopify-Storefront-Access-Token`. Keep tokens in the environment rather than in a committed
config file.
Without a schema file, or for an API it does not cover (Customer Account), `Node` and `Has*`
fragments are taken for interfaces: they add to the other fields, and of the fragments on other
types only the most expensive counts.

## Naming the API

A `graphql-api:` comment names a document's API. It can sit before the document or a node around
it, or after it on the same line:

```ts
// graphql-api: storefront-private
export const PRODUCT = `query Product($handle: String!) { product(handle: $handle) { id } }`;

export const SHOP = `query Shop { shop { id } }`; // graphql-api: storefront-private
```

```graphql
# graphql-api: customer-account
query Customer {
  customer {
    id
  }
}
```

A document without a marker takes `function-input` when it is a `.graphql` or `.gql` file under
`extensions/*/src/` (at any depth, for monorepos), and `admin` otherwise. An unknown marker name is
reported.

| API                    | Model            | Limit                               |
| ---------------------- | ---------------- | ----------------------------------- |
| `admin`                | `query`          | 1,000 points                        |
| `storefront-tokenless` | `query`          | 1,000 points                        |
| `storefront-private`   | `query`          | none (costed, not capped)           |
| `customer-account`     | `query`          | none (costed, not capped)           |
| `function-input`       | `function-input` | 30 points, 3,000 bytes w/o comments |

## Content mapping

TypeScript documents are found with `oxc-parser`. A document may be built from string and
template literals, `gql`/`graphql`-tagged templates, `+` (numbers add, strings concatenate),
`.trim()`, `[...].join(sep)` or `X.join([...], sep)`, and module-level `const` strings and numbers
(including interpolated fragments). A name that a function parameter or local declaration shadows
is not resolved. A document with a runtime part is reported, since its cost cannot be known.

A module constant that another document reads, such as a query later joined with its fragments,
is checked only as part of that document. An anonymous shorthand query (`{ shop { id } }`) is
found in `.graphql` files, `gql` templates, and templates that start with `#graphql`.

## Cost models

- `query` (Admin, Storefront, Customer Account): Shopify's default costs. Scalars and enums 0,
  objects 1, connections 2 + page size × node, and 10 per mutation root field. Inline fragments
  (and named fragment spreads, with a schema file) on an interface or union cost what all fragments
  add up to for the most expensive concrete type (see [Schema](#schema)). A `first`/`last` from a
  variable is costed at 250. Fields with manual costs in Shopify are not known, so this is an
  estimate.
- `function-input`: Shopify's Function input query table. Leaves 1, containers 0, `metafield` 3,
  tag and collection predicates 3, `metaobject` 1 and its `field(key:)` 3. Each field counts once.

## API

```ts
import {
  checkContent,
  checkRepository,
  documentsOf,
  estimateDocumentCost,
  fetchSchema,
  loadConfig,
  readSchema,
} from "@chr33s/graphql-cost-mapper";

documentsOf("queries.ts", source); // [{ line, column, api, text, exact }], throws MapError
estimateDocumentCost(text, { model: "query" }); // { ok, operations: [{ name, cost, line, column }], bytes }
checkContent("queries.ts", source, { apis, apiByPath, defaultApi }); // { findings, costed }
checkRepository(directory, { skip, schema: readSchema(path) }); // { findings, costed }
await fetchSchema(loadConfig(directory)); // SchemaFile; throws ConfigError without a shop or token
```

`apis`, `apiByPath`, and `skip` replace their defaults (`APIS`, `DEFAULT_API_BY_PATH`,
`DEFAULT_SKIP`); spread a default to extend it. A `defaultApi` or path rule that names an API not
in `apis` throws.

The package's `.js` and `.d.ts` are built from `src/`. A `source` export condition points at the
TypeScript itself, for bundlers and test runners set to resolve it, such as Vite's
`resolve.conditions: ["source"]`. Plain Node only uses it for a linked checkout
(`npm install ../graphql-cost-mapper`): it does not strip types under `node_modules`.

## Development

```sh
npm install
npm run check # oxfmt, oxlint, tsc, vitest
npm run build
```
