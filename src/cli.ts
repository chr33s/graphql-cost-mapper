#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { APIS, checkRepository, DEFAULT_SKIP } from "./check.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { fetchSchema, readSchema, serializeSchema } from "./schema.ts";

const USAGE = `Usage:
  graphql-cost-mapper [check] [options] [directory]
  graphql-cost-mapper schema [--check] [--config <file>] [directory]

check (the default) estimates the requested cost of every Shopify GraphQL operation in a git
repository and reports those above their API's limit. It uses the schema file when there is one.

schema reads the interfaces and unions of the shop's Admin API, and of its Storefront API when a
Storefront token is set, into the schema file. --check fails when the file is out of date.

The directory defaults to the current git repository. Config comes from the environment, then
graphql-cost-mapper.config.json in the directory:
  SHOPIFY_SHOP                     shop                   The shop's domain (schema: required)
  SHOPIFY_ACCESS_TOKEN             accessToken            X-Shopify-Access-Token (schema: required)
  SHOPIFY_STOREFRONT_ACCESS_TOKEN  storefrontAccessToken  X-Shopify-Storefront-Access-Token
  SHOPIFY_API_VERSION              apiVersion             Default: 2026-07
                                   schema                 Default: graphql-cost-mapper.schema.json

Options:
  --list                 Print each operation as: cost, API, name, path:line
  --skip <regexp>        Skip repository paths that match (repeatable)
  --default-api <name>   API of a document with no graphql-api: marker (default: admin)
  --config <file>        Config file (default: graphql-cost-mapper.config.json)
  --check                schema: fail when the schema file is out of date
  -h, --help             Show this help`;

const fail = (message: string): never => {
  console.error(message);
  process.exit(2);
};

const parsed = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        list: { type: "boolean", default: false },
        skip: { type: "string", multiple: true, default: [] },
        "default-api": { type: "string" },
        config: { type: "string" },
        check: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
})();

const { values, positionals } = parsed;
const [first, ...rest] = positionals;
const hasCommand = first === "schema" || first === "check";
const command = hasCommand ? first : "check";
const targets = hasCommand ? rest : positionals;
const [target] = targets;
const configFile = values.config === undefined ? undefined : resolve(values.config);

const repositoryRoot = (): string => {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return fail("Not inside a git repository. Pass a directory.");
  }
};

const targetDirectory = (path: string): string => {
  let stats;
  try {
    stats = statSync(path);
  } catch {
    return fail(`${path} does not exist.`);
  }
  if (!stats.isDirectory()) return fail(`${path} is not a directory.`);
  return path;
};

const schemaCommand = async (directory: string) => {
  const config = loadConfig(directory, process.env, configFile);
  const path = resolve(config.root, config.schema);
  const text = serializeSchema(await fetchSchema(config));
  if (config.storefrontAccessToken === null)
    console.error(
      "No Storefront token (SHOPIFY_STOREFRONT_ACCESS_TOKEN), so the Storefront schema was not read.",
    );
  if (values.check) {
    let current = "";
    try {
      current = readFileSync(path, "utf8");
    } catch {
      // A missing file is out of date.
    }
    if (current !== text) {
      console.error(`${path} is out of date. Run graphql-cost-mapper schema.`);
      process.exitCode = 1;
    } else console.log(`${path} is up to date.`);
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  console.log(`Wrote ${path} (${config.apiVersion}).`);
};

const checkCommand = (directory: string) => {
  const defaultApi = values["default-api"];
  if (defaultApi !== undefined && !Object.hasOwn(APIS, defaultApi))
    fail(
      `--default-api ${defaultApi} is not a known API. Use one of: ${Object.keys(APIS).join(", ")}.`,
    );
  const skip = values.skip.map((pattern) => {
    try {
      return new RegExp(pattern, "u");
    } catch (error) {
      return fail(
        `--skip ${pattern} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
  const config = loadConfig(directory, process.env, configFile);
  const schema = readSchema(resolve(config.root, config.schema));
  const { findings, costed } = checkRepository(directory, {
    skip: [...DEFAULT_SKIP, ...skip],
    schema,
    ...(defaultApi === undefined ? {} : { defaultApi }),
  });
  if (values.list)
    for (const entry of costed)
      console.log(`${entry.cost}\t${entry.api}\t${entry.name}\t${entry.path}:${entry.line}`);
  for (const finding of findings)
    console.error(`${finding.path}:${finding.line}:${finding.column}: ${finding.message}`);
  if (findings.length > 0) {
    console.error(`GraphQL cost check failed (${findings.length} findings).`);
    process.exitCode = 1;
  } else console.log(`GraphQL cost check passed (${costed.length} operations).`);
};

if (values.help) console.log(USAGE);
else {
  if (targets.length > 1) fail(`Unexpected argument: ${targets[1]}`);
  if (command === "check" && values.check) fail("--check is only valid with the schema command.");
  if (command === "schema") {
    if (values.list) fail("--list is only valid with the check command.");
    if (values.skip.length > 0) fail("--skip is only valid with the check command.");
    if (values["default-api"] !== undefined)
      fail("--default-api is only valid with the check command.");
  }
  try {
    const directory = target === undefined ? repositoryRoot() : targetDirectory(target);
    if (command === "schema") await schemaCommand(directory);
    else checkCommand(directory);
  } catch (error) {
    if (error instanceof ConfigError) fail(error.message);
    throw error;
  }
}
