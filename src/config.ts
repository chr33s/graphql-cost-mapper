import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const CONFIG_FILE = "graphql-cost-mapper.config.json";
export const DEFAULT_API_VERSION = "2026-07";
export const DEFAULT_SCHEMA_FILE = "graphql-cost-mapper.schema.json";

// What `graphql-cost-mapper schema` reads the shop's schema with, and where the schema file is.
// Each value comes from the environment first, then the config file. Prefer the environment for
// the tokens, so they are not committed.
export type Config = {
  // `SHOPIFY_SHOP` or `shop`: the shop's domain, such as `example.myshopify.com`.
  readonly shop: string | null;
  // `SHOPIFY_API_VERSION` or `apiVersion`, such as `2026-07`.
  readonly apiVersion: string;
  // `SHOPIFY_ACCESS_TOKEN` or `accessToken`: the Admin API's `X-Shopify-Access-Token`.
  readonly accessToken: string | null;
  // `SHOPIFY_STOREFRONT_ACCESS_TOKEN` or `storefrontAccessToken`: the Storefront API's
  // `X-Shopify-Storefront-Access-Token`. Without it, the Storefront schema is not read.
  readonly storefrontAccessToken: string | null;
  // `schema`: the schema file, relative to the config file's directory.
  readonly schema: string;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

type ConfigFile = {
  readonly shop?: string;
  readonly apiVersion?: string;
  readonly accessToken?: string;
  readonly storefrontAccessToken?: string;
  readonly schema?: string;
};

const FILE_KEYS: ReadonlySet<string> = new Set([
  "shop",
  "apiVersion",
  "accessToken",
  "storefrontAccessToken",
  "schema",
]);

const readConfigFile = (path: string): ConfigFile => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ConfigError(
      `${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new ConfigError(`${path} must hold a JSON object.`);
  for (const [key, value] of Object.entries(parsed)) {
    if (!FILE_KEYS.has(key))
      throw new ConfigError(
        `${path} has an unknown key \`${key}\`. Use: ${[...FILE_KEYS].join(", ")}.`,
      );
    if (typeof value !== "string") throw new ConfigError(`${path}: \`${key}\` must be a string.`);
  }
  return parsed as ConfigFile;
};

// A stable version such as `2026-07`, or `unstable`.
const API_VERSION = /^(?:\d{4}-(?:01|04|07|10)|unstable)$/u;

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

// Reads the config from the environment and from `graphql-cost-mapper.config.json` in the
// directory, or from the file at `file`. The environment wins.
export const loadConfig = (
  directory: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  file?: string,
): Config & { readonly root: string } => {
  const path = file === undefined ? join(directory, CONFIG_FILE) : resolve(directory, file);
  if (file !== undefined && !existsSync(path)) throw new ConfigError(`${path} does not exist.`);
  const fromFile = existsSync(path) ? readConfigFile(path) : {};
  const apiVersion =
    nonEmpty(env.SHOPIFY_API_VERSION) ?? nonEmpty(fromFile.apiVersion) ?? DEFAULT_API_VERSION;
  if (!API_VERSION.test(apiVersion))
    throw new ConfigError(
      `The API version \`${apiVersion}\` is not one Shopify publishes, such as ${DEFAULT_API_VERSION}.`,
    );
  return {
    shop: nonEmpty(env.SHOPIFY_SHOP) ?? nonEmpty(fromFile.shop) ?? null,
    apiVersion,
    accessToken: nonEmpty(env.SHOPIFY_ACCESS_TOKEN) ?? nonEmpty(fromFile.accessToken) ?? null,
    storefrontAccessToken:
      nonEmpty(env.SHOPIFY_STOREFRONT_ACCESS_TOKEN) ??
      nonEmpty(fromFile.storefrontAccessToken) ??
      null,
    schema: nonEmpty(fromFile.schema) ?? DEFAULT_SCHEMA_FILE,
    root: dirname(path),
  };
};

// The shop's `myshopify.com` domain from a domain, a URL, or a bare shop name.
export const shopDomain = (shop: string): string => {
  const host = shop
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, "")
    .replace(/\/.*$/u, "");
  if (!/^[a-z0-9][a-z0-9.-]*$/u.test(host))
    throw new ConfigError(`The shop \`${shop}\` is not a domain.`);
  return host.includes(".") ? host : `${host}.myshopify.com`;
};

// The shop and Admin access token that reading a schema needs.
export const requireAdminAccess = (
  config: Config,
): { readonly shop: string; readonly accessToken: string } => {
  if (config.shop === null)
    throw new ConfigError(`The shop is required. Set SHOPIFY_SHOP or \`shop\` in ${CONFIG_FILE}.`);
  if (config.accessToken === null)
    throw new ConfigError(
      `X-Shopify-Access-Token is required. Set SHOPIFY_ACCESS_TOKEN or \`accessToken\` in ${CONFIG_FILE}.`,
    );
  return { shop: shopDomain(config.shop), accessToken: config.accessToken };
};
