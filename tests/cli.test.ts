import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const tempDirs: string[] = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

// 1,002 points: over the 1,000 limit of the Admin API.
const OVER = "query Over { products(first: 250) { nodes { a { b } c { d } e { f } } } }";
const UNDER = "query Under { shop { id } }";

const repository = (files: Record<string, string>): string => {
  const directory = mkdtempSync(join(tmpdir(), "graphql-cost-mapper-cli-"));
  tempDirs.push(directory);
  execFileSync("git", ["init", "-q"], { cwd: directory });
  for (const [path, content] of Object.entries(files))
    writeFileSync(join(directory, path), content);
  return directory;
};

// Runs the CLI without the caller's Shopify environment.
const run = (cwd: string, args: readonly string[], env: Record<string, string> = {}) => {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("SHOPIFY_")),
  );
  const result = spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...clean, ...env },
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

describe("graphql-cost-mapper check", () => {
  it("passes a repository under its limits and checks the current repository by default", () => {
    const directory = repository({ "a.graphql": UNDER });
    expect(run(directory, [])).toMatchObject({
      status: 0,
      stdout: "GraphQL cost check passed (1 operations).\n",
    });
    expect(run(directory, ["check", directory]).status).toBe(0);
  });

  it("fails with each finding at its position", () => {
    const directory = repository({ "a.graphql": `${UNDER}\n${OVER}` });
    const result = run(directory, []);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "a.graphql:2:1: GraphQL operation `Over` has an estimated requested cost of 1002 points.",
    );
    expect(result.stderr).toContain("GraphQL cost check failed (1 findings).");
  });

  it("lists every operation with --list", () => {
    const directory = repository({ "a.graphql": UNDER });
    expect(run(directory, ["--list"]).stdout).toContain("1\tadmin\tUnder\ta.graphql:1\n");
  });

  it("skips paths with --skip, in addition to the default skips", () => {
    const directory = repository({ "a.graphql": OVER });
    expect(run(directory, ["--skip", "^a\\.graphql$"]).status).toBe(0);
  });

  it("takes the API of unmarked documents from --default-api", () => {
    const directory = repository({ "a.graphql": OVER });
    expect(run(directory, ["--default-api", "storefront-private"]).status).toBe(0);
    expect(run(directory, ["--default-api", "nope"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("--default-api nope is not a known API"),
    });
  });

  it("uses the schema file the config names", () => {
    const source = `query Q { node(id: "1") { ... on HasMetafields { a { b } } ... on Order { c { d } } } }`;
    const directory = repository({ "a.graphql": source });
    expect(run(directory, ["--list"]).stdout).toMatch(/^3\t/u);
    writeFileSync(
      join(directory, "graphql-cost-mapper.config.json"),
      JSON.stringify({ schema: "types.json" }),
    );
    writeFileSync(
      join(directory, "types.json"),
      JSON.stringify({ apiVersion: "2026-07", schemas: { admin: { HasMetafields: ["Product"] } } }),
    );
    expect(run(directory, ["--list"]).stdout).toMatch(/^2\t/u);
  });

  it("resolves --config relative to the current directory", () => {
    const source = `query Q { node(id: "1") { ... on HasMetafields { a { b } } ... on Order { c { d } } } }`;
    const repo = repository({ "a.graphql": source });
    const caller = repository({
      "custom.json": JSON.stringify({ schema: "types.json" }),
      "types.json": JSON.stringify({
        apiVersion: "2026-07",
        schemas: { admin: { HasMetafields: ["Product"] } },
      }),
    });
    expect(run(caller, ["--list", "--config", "custom.json", repo]).stdout).toMatch(/^2\t/u);
  });

  it("exits 2 on bad options, regexes, arguments, or config", () => {
    const directory = repository({});
    expect(run(directory, [], { SHOPIFY_API_VERSION: "2026-08" })).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("`2026-08` is not one Shopify publishes"),
    });
    expect(run(directory, ["--unknown-flag"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("--unknown-flag"),
    });
    expect(run(directory, ["--skip", "["])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("not a valid regular expression"),
    });
    expect(run(directory, ["check", directory, directory])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("Unexpected argument"),
    });
    expect(run(directory, ["schem"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("schem does not exist"),
    });
    writeFileSync(join(directory, "a.graphql"), UNDER);
    expect(run(directory, ["a.graphql"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("a.graphql is not a directory"),
    });
    expect(run(directory, ["check", "--check"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("--check is only valid with the schema command"),
    });
    expect(run(directory, ["schema", "--list"])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("--list is only valid with the check command"),
    });
    const nonGit = mkdtempSync(join(tmpdir(), "graphql-cost-mapper-nongit-"));
    tempDirs.push(nonGit);
    expect(run(nonGit, [])).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("Not inside a git repository"),
    });
  });

  it("prints help", () => {
    expect(run(repository({}), ["--help"]).stdout).toContain("Usage:");
  });
});

describe("graphql-cost-mapper schema", () => {
  it("exits 2 before any request without the shop or X-Shopify-Access-Token", () => {
    const directory = repository({});
    expect(run(directory, ["schema"], { SHOPIFY_SHOP: "example" })).toMatchObject({
      status: 2,
      stderr: expect.stringContaining(
        "X-Shopify-Access-Token is required. Set SHOPIFY_ACCESS_TOKEN or `accessToken`",
      ),
    });
    expect(run(directory, ["schema"], { SHOPIFY_ACCESS_TOKEN: "t" })).toMatchObject({
      status: 2,
      stderr: expect.stringContaining("The shop is required"),
    });
  });
});
