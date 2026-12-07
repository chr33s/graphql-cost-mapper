import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkContent,
  CONFIG_FILE,
  ConfigError,
  DEFAULT_API_VERSION,
  fetchSchema,
  loadConfig,
  readSchema,
  serializeSchema,
  type SchemaFile,
} from "../src/index.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const directoryWith = (config?: object): string => {
  const directory = mkdtempSync(join(tmpdir(), "graphql-cost-mapper-"));
  tempDirs.push(directory);
  if (config !== undefined) writeFileSync(join(directory, CONFIG_FILE), JSON.stringify(config));
  return directory;
};

describe("loadConfig", () => {
  it("defaults the API version to 2026-07", () => {
    expect(loadConfig(directoryWith(), {})).toMatchObject({
      apiVersion: DEFAULT_API_VERSION,
      shop: null,
      accessToken: null,
      storefrontAccessToken: null,
      schema: "graphql-cost-mapper.schema.json",
    });
    expect(DEFAULT_API_VERSION).toBe("2026-07");
  });

  it("reads the config file, and the environment wins over it", () => {
    const directory = directoryWith({
      shop: "file-shop",
      apiVersion: "2026-04",
      accessToken: "file-token",
      storefrontAccessToken: "file-storefront",
      schema: "schema/types.json",
    });
    expect(loadConfig(directory, {})).toMatchObject({
      shop: "file-shop",
      apiVersion: "2026-04",
      accessToken: "file-token",
      storefrontAccessToken: "file-storefront",
      schema: "schema/types.json",
      root: directory,
    });
    expect(
      loadConfig(directory, {
        SHOPIFY_SHOP: "env-shop",
        SHOPIFY_API_VERSION: "2026-10",
        SHOPIFY_ACCESS_TOKEN: "env-token",
        SHOPIFY_STOREFRONT_ACCESS_TOKEN: "env-storefront",
      }),
    ).toMatchObject({
      shop: "env-shop",
      apiVersion: "2026-10",
      accessToken: "env-token",
      storefrontAccessToken: "env-storefront",
    });
  });

  it("ignores empty environment and schema values", () => {
    const directory = directoryWith({ accessToken: "file-token", schema: "  " });
    expect(loadConfig(directory, { SHOPIFY_ACCESS_TOKEN: " " })).toMatchObject({
      accessToken: "file-token",
      schema: "graphql-cost-mapper.schema.json",
    });
  });

  it("refuses an API version Shopify does not publish, an unknown key, or a missing file", () => {
    expect(() => loadConfig(directoryWith(), { SHOPIFY_API_VERSION: "2026-08" })).toThrow(
      ConfigError,
    );
    expect(() => loadConfig(directoryWith({ token: "x" }), {})).toThrow("unknown key `token`");
    expect(() => loadConfig(directoryWith({ shop: 1 }), {})).toThrow("must be a string");
    const directory = directoryWith();
    writeFileSync(join(directory, CONFIG_FILE), "{");
    expect(() => loadConfig(directory, {})).toThrow("is not valid JSON");
    writeFileSync(join(directory, CONFIG_FILE), "[]");
    expect(() => loadConfig(directory, {})).toThrow("must hold a JSON object");
    expect(() => loadConfig(directoryWith(), {}, "missing.json")).toThrow("does not exist");
    expect(loadConfig(directoryWith(), { SHOPIFY_API_VERSION: "unstable" }).apiVersion).toBe(
      "unstable",
    );
  });
});

type Call = { readonly url: string; readonly headers: Record<string, string> };

const fakeFetch = (calls: Call[], types: object[]): typeof fetch =>
  (async (url: string, init?: RequestInit) => {
    calls.push({ url, headers: init?.headers as Record<string, string> });
    return new Response(JSON.stringify({ data: { __schema: { types } } }), { status: 200 });
  }) as typeof fetch;

const TYPES = [
  { kind: "OBJECT", name: "Product", possibleTypes: null },
  {
    kind: "UNION",
    name: "SearchResult",
    possibleTypes: [{ name: "Product" }, { name: "Article" }],
  },
  { kind: "INTERFACE", name: "HasMetafields", possibleTypes: [{ name: "Product" }] },
];

describe("fetchSchema", () => {
  const config = {
    ...loadConfig(directoryWith(), {}),
    shop: "example",
    accessToken: "admin-token",
  };

  it("reads the Admin API's interfaces and unions with X-Shopify-Access-Token", async () => {
    const calls: Call[] = [];
    const schema = await fetchSchema(config, fakeFetch(calls, TYPES));
    expect(calls).toEqual([
      {
        url: "https://example.myshopify.com/admin/api/2026-07/graphql.json",
        headers: expect.objectContaining({ "X-Shopify-Access-Token": "admin-token" }),
      },
    ]);
    expect(schema).toEqual({
      apiVersion: "2026-07",
      schemas: {
        admin: { HasMetafields: ["Product"], SearchResult: ["Article", "Product"] },
      },
    });
  });

  it("reads the Storefront API too with a Storefront token, at the configured version", async () => {
    const calls: Call[] = [];
    const schema = await fetchSchema(
      { ...config, apiVersion: "2026-10", storefrontAccessToken: "sf-token" },
      fakeFetch(calls, TYPES),
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://example.myshopify.com/admin/api/2026-10/graphql.json",
      "https://example.myshopify.com/api/2026-10/graphql.json",
    ]);
    expect(calls[1]?.headers).toMatchObject({ "X-Shopify-Storefront-Access-Token": "sf-token" });
    expect(Object.keys(schema.schemas)).toEqual(["admin", "storefront"]);
  });

  it("does not send a request without the shop or X-Shopify-Access-Token", async () => {
    const calls: Call[] = [];
    await expect(
      fetchSchema({ ...config, accessToken: null }, fakeFetch(calls, TYPES)),
    ).rejects.toThrow(
      new ConfigError(
        "X-Shopify-Access-Token is required. Set SHOPIFY_ACCESS_TOKEN or `accessToken` in graphql-cost-mapper.config.json.",
      ),
    );
    await expect(fetchSchema({ ...config, shop: null }, fakeFetch(calls, TYPES))).rejects.toThrow(
      "The shop is required",
    );
    await expect(
      fetchSchema({ ...config, shop: "bad shop" }, fakeFetch(calls, TYPES)),
    ).rejects.toThrow("is not a domain");
    expect(calls).toEqual([]);
  });

  it.each([
    ["Example", "example.myshopify.com"],
    ["https://example.myshopify.com/admin", "example.myshopify.com"],
    ["  HTTPS://Example.myshopify.com/admin  ", "example.myshopify.com"],
    ["shop.example.com", "shop.example.com"],
  ])("sends the request for shop %s to %s", async (shop, host) => {
    const calls: Call[] = [];
    await fetchSchema({ ...config, shop }, fakeFetch(calls, TYPES));
    expect(calls[0]?.url).toBe(`https://${host}/admin/api/2026-07/graphql.json`);
  });

  it("reports a failed request and GraphQL errors", async () => {
    const status = (async () =>
      new Response("", { status: 401, statusText: "Unauthorized" })) as typeof fetch;
    await expect(fetchSchema(config, status)).rejects.toThrow("401 Unauthorized");
    const errors = (async () =>
      new Response(JSON.stringify({ errors: [{ message: "Access denied" }] }), {
        status: 200,
      })) as typeof fetch;
    await expect(fetchSchema(config, errors)).rejects.toThrow("Access denied");
    const empty = (async () => new Response("{}", { status: 200 })) as typeof fetch;
    await expect(fetchSchema(config, empty)).rejects.toThrow("holds no types");
  });

  it("serializes deterministically in code-unit order", async () => {
    const types = [
      ...TYPES,
      { kind: "INTERFACE", name: "Has_Events", possibleTypes: [{ name: "Product" }] },
      { kind: "INTERFACE", name: "hasLower", possibleTypes: [{ name: "Product" }] },
    ];
    const schema = await fetchSchema(config, fakeFetch([], [...types].reverse()));
    expect(serializeSchema(schema)).toBe(
      serializeSchema(await fetchSchema(config, fakeFetch([], types))),
    );
    expect(Object.keys(schema.schemas.admin ?? {})).toEqual([
      "HasMetafields",
      "Has_Events",
      "SearchResult",
      "hasLower",
    ]);
  });
});

describe("readSchema", () => {
  it("reads a written schema file, and returns null without one", async () => {
    const directory = directoryWith();
    const path = join(directory, "schema.json");
    expect(readSchema(path)).toBeNull();
    const schema = await fetchSchema(
      { ...loadConfig(directory, {}), shop: "example", accessToken: "t" },
      fakeFetch([], TYPES),
    );
    writeFileSync(path, serializeSchema(schema));
    expect(readSchema(path)).toEqual(schema);
    for (const bad of [
      "{}",
      "null",
      "[]",
      JSON.stringify({ apiVersion: "2026-07", schemas: null }),
      JSON.stringify({ apiVersion: "2026-07", schemas: [] }),
      JSON.stringify({ apiVersion: "2026-07", schemas: { admin: { Node: [1] } } }),
    ]) {
      writeFileSync(path, bad);
      expect(() => readSchema(path)).toThrow(ConfigError);
    }
    writeFileSync(path, "{");
    expect(() => readSchema(path)).toThrow("is not valid JSON");
  });
});

describe("checkContent with a schema file", () => {
  // Order does not implement HasMetafields, so only the larger fragment counts with the schema.
  // Without it, HasMetafields is taken for an interface every type implements, so both count.
  const source =
    'query Q { node(id: "1") { ... on HasMetafields { a { b } } ... on Order { c { d } e { f } } } }';
  const types = { HasMetafields: ["Product"], Node: ["Product", "Order"] };
  const costWith = (schema: SchemaFile | null, marker = "") =>
    checkContent("q.graphql", `${marker}${source}`, { schema }).costed[0]?.cost;

  it("uses the Admin schema for Admin documents", () => {
    expect(costWith(null)).toBe(1 + 1 + 2);
    expect(costWith({ apiVersion: "2026-07", schemas: { admin: types } })).toBe(1 + 2);
  });

  it("uses the Storefront schema for both Storefront APIs", () => {
    const schema = { apiVersion: "2026-07", schemas: { storefront: types } };
    expect(costWith(schema)).toBe(1 + 1 + 2);
    expect(costWith(schema, "# graphql-api: storefront-private\n")).toBe(1 + 2);
    expect(costWith(schema, "# graphql-api: storefront-tokenless\n")).toBe(1 + 2);
  });

  it("falls back without a schema for Customer Account documents", () => {
    const schema = { apiVersion: "2026-07", schemas: { admin: types, storefront: types } };
    expect(costWith(schema, "# graphql-api: customer-account\n")).toBe(1 + 1 + 2);
  });
});
