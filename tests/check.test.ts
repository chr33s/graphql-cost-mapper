import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkContent, checkRepository, documentsOf } from "../src/index.ts";

const F250 = "const F = `fragment F on Product { variants(first: 250) { nodes { id } } }`;";

const sources = [
  {
    name: "a template under the limit",
    source: "export const Q = `query Small { products(first: 50) { nodes { id } } }`;",
    finding: null,
  },
  {
    name: "a template over the limit",
    source:
      "export const Q = `query Large { products(first: 250) { nodes { id variants(first: 10) { nodes { id } } } } }`;",
    finding: "estimated requested cost of 3252 points",
  },
  {
    name: "a fragment interpolated from a module constant",
    source: `${F250}\nexport const Q = \`query Q { products(first: 10) { nodes { ...F } } }\n\${F}\`.trim();`,
    finding: "estimated requested cost of 2532 points",
  },
  {
    name: "a document that opens with an interpolated fragment",
    source: `${F250}\nexport const Q = \`\${F}\nquery FragFirst { products(first: 10) { nodes { ...F } } }\`;`,
    finding: "estimated requested cost of 2532 points",
  },
  {
    name: "a page size interpolated from a numeric module constant",
    source:
      "const PAGE = 250;\nexport const Q = `query P { products(first: ${PAGE}) { nodes { a { b } c { d } e { f } } } }`;",
    finding: "estimated requested cost of 1002 points",
  },
  {
    name: "a document that opens with a comment",
    source:
      "export const Q = `# list\nquery C { products(first: 250) { nodes { a { b } c { d } e { f } } } }`;",
    finding: "estimated requested cost of 1002 points",
  },
  {
    name: "string concatenation",
    source:
      'export const Q =\n  "query Q {\\n" +\n  "  discountNodes(first: 250) { nodes { id discount { __typename } metafield(key: \\"a\\") { value } x { y } } }\\n" +\n  "}";',
    finding: "estimated requested cost of 1002 points",
  },
  {
    name: "a data-first joined array",
    source:
      'import * as A from "effect/Array";\nexport const Q = A.join(["query Q {", "  products(first: 250) { nodes { a { b } c { d } e { f } } }", "}"], "\\n");',
    finding: "estimated requested cost of 1002 points",
  },
  {
    name: "a joined array",
    source:
      'export const Q = ["query Q {", "  products(first: 250) { nodes { a { b } c { d } e { f } } }", "}"].join("\\n");',
    finding: "estimated requested cost of 1002 points",
  },
  {
    name: "a joined array with the default separator",
    source:
      'export const Q = ["query Q { products(first: 250) { nodes { a { b } c { d } e { f } } } }"].join();',
    finding: "estimated requested cost of 1002 points",
  },
  {
    name: "a joined array with a spread",
    source:
      'const PARTS: string[] = [];\nexport const Q = ["query Q {", ...PARTS, "}"].join("\\n");',
    finding: "not built from static strings",
  },
  {
    name: "a document built with an operator other than +",
    source:
      "const N = 5;\nexport const Q = `query Q { products(first: ${N * 50}) { nodes { id } } }`;",
    finding: "not built from static strings",
  },
  {
    name: "a document built with a call other than trim or join",
    source: "export const Q = `query Q { products(first: ${String(5)}) { nodes { id } } }`;",
    finding: "not built from static strings",
  },
  {
    name: "a document with a boolean part",
    source: "export const Q = `query Q { products(first: ${true}) { nodes { id } } }`;",
    finding: "not built from static strings",
  },
  {
    name: "a destructured module constant",
    source:
      "const { PAGE } = { PAGE: 10 };\nexport const Q = `query Q { products(first: ${PAGE}) { nodes { id } } }`;",
    finding: "not built from static strings",
  },
  {
    name: "a document with a runtime part",
    source: "export const q = (n: string) => `query Q { products(first: ${n}) { nodes { id } } }`;",
    finding: "not built from static strings",
  },
  {
    name: "a constant whose name is declared twice in the module",
    source:
      "let F = `fragment F on Shop { id }`;\nconst F = `x`;\nexport const Q = `query Q { shop { ...F } }\n${F}`;",
    finding: "not built from static strings",
  },
  {
    name: "an edges field with no selection set",
    source: "export const Q = `query E { products(first: 10) { edges } }`;",
    finding: "`edges` has no selection set",
  },
  {
    name: "a document that does not parse",
    source: "export const Q = `query Q { shop {`;",
    finding: "cannot be costed: Syntax Error",
  },
  {
    name: "a template with another tag",
    source: 'export const Q = sql`query Q { ${"x"} }`;',
    finding: null,
  },
  {
    name: "a JSON template",
    source: 'export const J = `{ "json": true }`;',
    finding: null,
  },
  {
    name: "prose with a keyword before parentheses",
    source: "export const msg = (n: string) => `subscription (${n}) was cancelled`;",
    finding: null,
  },
  {
    name: "prose that starts with the word query",
    source: 'export const message = "query failed: try again";',
    finding: null,
  },
  {
    name: "interpolated prose that starts with the word query",
    source: "export const message = (shop: string) => `query failed for ${shop}`;",
    finding: null,
  },
  {
    name: "a private-token Storefront document",
    source:
      "// graphql-api: storefront-private\nexport const Q = `query P { products(first: 250) { nodes { a { b } c { d } e { f } } } }`;",
    finding: null,
  },
  {
    name: "a tokenless Storefront document",
    source:
      "// graphql-api: storefront-tokenless\nexport const Q = `query T { products(first: 250) { nodes { a { b } c { d } e { f } } } }`;",
    finding: "The storefront-tokenless limit is 1000",
  },
  {
    name: "a marker on a property that holds the document",
    source:
      "export const QUERIES = {\n  // graphql-api: storefront-private\n  list: `query L { products(first: 250) { nodes { a { b } c { d } e { f } } } }`,\n};",
    finding: null,
  },
  {
    name: "an unknown API marker",
    source: "// graphql-api: storefrnt\nexport const Q = `query U { shop { id } }`;",
    finding: "`graphql-api: storefrnt` names no known API",
  },
];

const findingsOf = (path: string, source: string) =>
  checkContent(path, source).findings.map((finding) => finding.message);

describe("checkContent for TypeScript", () => {
  it.each(sources.filter((entry) => entry.finding === null))("accepts $name", ({ source }) => {
    expect(findingsOf("input.ts", source)).toEqual([]);
  });

  it.each(
    sources.flatMap(({ finding, ...entry }) => (finding === null ? [] : [{ ...entry, finding }])),
  )("reports $name", ({ source, finding }) => {
    const findings = findingsOf("input.ts", source);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toContain(finding);
  });

  it("reports the line and column of the document", () => {
    const source = "const a = 1;\n\nexport const Q = `query E { products(first: 10) { edges } }`;";
    expect(checkContent("input.ts", source).findings[0]).toMatchObject({ line: 3, column: 18 });
  });
});

const INPUT = (fields: string) =>
  `query RunInput {\n  cart { lines { id } }\n  discount {\n${fields}  }\n}\n`;

const metafields = (count: number) =>
  Array.from(
    { length: count },
    (_, index) => `    r${index}: metafield(namespace: "$app", key: "k${index}") { value }\n`,
  ).join("");

describe("checkContent for GraphQL files", () => {
  it("maps a whole .graphql or .gql file to one document", () => {
    expect(documentsOf("a.graphql", "query A { shop { id } }")).toHaveLength(1);
    expect(documentsOf("a.gql", "query A { shop { id } }")).toHaveLength(1);
    expect(documentsOf("schema.graphql", "type Query { shop: Shop }")).toEqual([]);
  });

  it("costs a Function input query by its path", () => {
    const path = "extensions/discount-function/src/run.graphql";
    expect(checkContent(path, INPUT(metafields(9))).costed[0]).toMatchObject({
      api: "function-input",
      cost: 28,
    });
    expect(checkContent(path, INPUT(metafields(10))).findings).toEqual([
      expect.objectContaining({
        line: 1,
        message: expect.stringContaining(
          "estimated requested cost of 31 points. The function-input limit is 30",
        ),
      }),
    ]);
  });

  it("reports a Function input query above the size limit, without counting comments", () => {
    const path = "extensions/discount-function/src/run.graphql";
    const comment = `# ${"x".repeat(3000)}\n`;
    expect(checkContent(path, comment + INPUT("")).findings).toEqual([]);
    const long = `query RunInput { cart { lines { id ${"a".repeat(3000)} } } }`;
    expect(checkContent(path, long).findings.map((finding) => finding.message)).toEqual([
      expect.stringContaining("The function-input limit is 3000"),
    ]);
  });

  it("lets a # graphql-api: comment name the API of a GraphQL file", () => {
    const source =
      "# graphql-api: storefront-private\nquery P { products(first: 250) { nodes { a { b } c { d } e { f } } } }";
    expect(checkContent("queries/products.graphql", source).findings).toEqual([]);
    expect(findingsOf("queries/products.graphql", source.replace(/^#.*\n/u, ""))).toEqual([
      expect.stringContaining("The admin limit is 1000"),
    ]);
  });
});

describe("checkContent options", () => {
  it("takes the APIs, path rules, and default API from options", () => {
    const source = "query Q { products(first: 10) { nodes { id } } }";
    const apis = { tight: { model: "query", maxCost: 5 } } as const;
    expect(checkContent("a.graphql", source, { apis, defaultApi: "tight" }).findings).toEqual([
      expect.objectContaining({ message: expect.stringContaining("The tight limit is 5") }),
    ]);
    expect(
      checkContent("ok/a.graphql", source, {
        apis: { ...apis, loose: { model: "query", maxCost: null } },
        apiByPath: [{ path: /^ok\//u, api: "loose" }],
        defaultApi: "tight",
      }).findings,
    ).toEqual([]);
  });
});

// 1,002 points: over the 1,000 limit of the Admin API.
const OVER = "products(first: 250) { nodes { a { b } c { d } e { f } } }";

const costedOf = (path: string, source: string) =>
  checkContent(path, source).costed.map(({ name, api, cost, line }) => ({ name, api, cost, line }));

describe("API markers", () => {
  it("applies a same-line trailing marker to the document it follows, not the next one", () => {
    const source = `export const A = \`query A { ${OVER} }\`; // graphql-api: storefront-private\nexport const B = \`query B { ${OVER} }\`;`;
    expect(costedOf("input.ts", source)).toMatchObject([
      { name: "A", api: "storefront-private" },
      { name: "B", api: "admin" },
    ]);
    expect(findingsOf("input.ts", source)).toEqual([
      expect.stringContaining("`B` has an estimated requested cost of 1002"),
    ]);
  });

  it("applies an inline block comment marker to the document after it", () => {
    const source = `export const A = /* graphql-api: storefront-private */ \`query A { ${OVER} }\`;`;
    expect(costedOf("input.ts", source)).toMatchObject([{ api: "storefront-private" }]);
  });

  it("reads the whole marker name, so a misspelled or custom name is not cut short", () => {
    expect(
      findingsOf("input.ts", "// graphql-api: admin2\nexport const Q = `query Q { shop { id } }`;"),
    ).toEqual([expect.stringContaining("`graphql-api: admin2` names no known API")]);
    expect(
      findingsOf(
        "input.ts",
        "// graphql-api: Storefront-private\nexport const Q = `query Q { shop { id } }`;",
      ),
    ).toEqual([expect.stringContaining("`graphql-api: Storefront-private` names no known API")]);
  });

  it("does not read a marker from a string value in a GraphQL file", () => {
    const source = `query Q { products(first: 250, query: "# graphql-api: storefront-private") { nodes { a { b } c { d } e { f } } } }`;
    expect(costedOf("q.graphql", source)).toMatchObject([{ api: "admin" }]);
  });
});

describe("static evaluation", () => {
  it("does not resolve a parameter that shadows a module constant", () => {
    const source =
      "const PAGE = 10;\nexport const q = (PAGE: number) => `query Q { products(first: ${PAGE}) { nodes { id } } }`;";
    expect(findingsOf("input.ts", source)).toEqual([
      expect.stringContaining("not built from static strings"),
    ]);
  });

  it("does not resolve a local that shadows a module constant", () => {
    const source =
      "const PAGE = 10;\nexport function q(n: number) {\n  { const PAGE = n; return `query Q { products(first: ${PAGE}) { nodes { id } } }`; }\n}";
    expect(findingsOf("input.ts", source)).toEqual([
      expect.stringContaining("not built from static strings"),
    ]);
  });

  it.each([
    ["a destructured parameter", "({ PAGE }: { PAGE: number }) => QUERY"],
    ["an array-destructured parameter with a default", "([PAGE = 1]: number[]) => QUERY"],
    ["a rest parameter", "(...PAGE: number[]) => QUERY"],
    ["a named function expression", "function PAGE() { return QUERY; }"],
    ["a catch clause", "() => { try {} catch (PAGE) { return QUERY; } }"],
    ["a for-of loop", "() => { for (const PAGE of [1]) return QUERY; }"],
    ["a switch case", "(n: number) => { switch (n) { case 1: const PAGE = n; return QUERY; } }"],
    ["a nested function declaration", "() => { function PAGE() {} return QUERY; }"],
    [
      "a var hoisted out of a nested block",
      "(n: number) => { if (n) { var PAGE = n; } return QUERY; }",
    ],
    ["a for loop", "() => { for (let PAGE = 0; ; ) return QUERY; }"],
    ["a class expression's name", "class PAGE { static q = QUERY; }"],
  ])("does not resolve a module constant shadowed by %s", (_, body) => {
    const query = "`query Q { products(first: ${PAGE}) { nodes { id } } }`";
    const source = `const PAGE = 10;\nexport const q = ${body.replace("QUERY", query)};`;
    expect(findingsOf("input.ts", source)).toEqual([
      expect.stringContaining("not built from static strings"),
    ]);
  });

  it("still resolves a module constant used inside a function", () => {
    const source =
      "const PAGE = 10;\nexport const q = (n: number) => `query Q { products(first: ${PAGE}) { nodes { id } } }`;";
    expect(costedOf("input.ts", source)).toMatchObject([{ cost: 12 }]);
  });

  it("adds numbers and concatenates strings like JavaScript", () => {
    const source =
      "const PAGE = 20 + 30;\nexport const Q = `query Q { products(first: ${PAGE}) { nodes { id } } }`;";
    expect(costedOf("input.ts", source)).toMatchObject([{ cost: 52 }]);
    expect(
      costedOf(
        "input.ts",
        'export const Q = "query Q { products(first: " + (1 + 2) + ") { nodes { id } } }";',
      ),
    ).toMatchObject([{ cost: 5 }]);
  });

  it("checks a parenthesized or trimmed part only as part of the whole expression", () => {
    expect(
      findingsOf("input.ts", 'export const Q = ("query Q { shop { " + "id ") + "} }";'),
    ).toEqual([]);
    expect(
      findingsOf(
        "input.ts",
        "const F = `fragment F on Shop { id }`;\nexport const Q = `query Q { shop { ...F } }`.trim() + F;",
      ),
    ).toEqual([]);
  });

  it("checks a constant that another document reads only as part of that document", () => {
    const source =
      "const F = `fragment F on Shop { id }`;\nconst QUERY = `query Q { shop { ...F } }`;\nexport const DOC = QUERY + F;";
    expect(findingsOf("input.ts", source)).toEqual([]);
    expect(costedOf("input.ts", source)).toMatchObject([{ name: "Q", line: 3 }]);
  });

  it("reads gql-tagged templates, including interpolated gql fragments", () => {
    const source = `import gql from "graphql-tag";\nconst F = gql\`fragment F on Product { ${OVER.replace("products", "variants")} }\`;\nexport const Q = gql\`query Q { product(id: "1") { ...F } } \${F}\`;`;
    expect(costedOf("input.ts", source)).toMatchObject([{ name: "Q", cost: 1 + 1002 }]);
  });

  it("finds an anonymous shorthand query in a gql template or a #graphql template", () => {
    expect(costedOf("input.ts", "export const Q = gql`{ shop { id } }`;")).toMatchObject([
      { name: "(anonymous)", cost: 1 },
    ]);
    expect(costedOf("input.ts", "export const Q = `#graphql\n{ shop { id } }`;")).toMatchObject([
      { name: "(anonymous)" },
    ]);
  });

  it("reports dynamic or malformed shorthand queries in gql and #graphql templates", () => {
    expect(
      findingsOf(
        "input.ts",
        "export const q = (n: number) => gql`{ products(first: ${n}) { nodes { id } } }`;",
      ),
    ).toEqual([expect.stringContaining("not built from static strings")]);
    expect(
      findingsOf(
        "input.ts",
        "export const q = (n: number) => `#graphql\n{ products(first: ${n}) { nodes { id } } }`;",
      ),
    ).toEqual([expect.stringContaining("not built from static strings")]);
    expect(findingsOf("input.ts", "export const Q = gql`{ shop {`;")).toEqual([
      expect.stringContaining("cannot be costed: Syntax Error"),
    ]);
    expect(findingsOf("input.ts", "export const F = gql`fragment F on Product { id }`;")).toEqual(
      [],
    );
  });

  it("reports self-referential and mutually recursive document constants", () => {
    expect(findingsOf("input.ts", "export const Q = `query Q { shop { id } }${Q}`;")).toEqual([
      expect.stringContaining("not built from static strings"),
    ]);
    expect(
      findingsOf(
        "input.ts",
        "const A = `query A { shop { id } }${B}`;\nexport const B = `query B { shop { id } }${A}`;",
      ),
    ).toHaveLength(2);
  });

  it("reports a file that does not parse instead of throwing", () => {
    const source = "export const Q = `query Q { shop { id } }`;\n<<<<<<< HEAD\nconst a = 1;";
    expect(checkContent("input.ts", source).findings).toEqual([
      expect.objectContaining({ line: 2, message: expect.stringContaining("does not parse") }),
    ]);
  });
});

describe("GraphQL file positions and detection", () => {
  it("reports each operation of a file at its own line", () => {
    const source = `query A { shop { id } }\n\nquery B { ${OVER} }`;
    expect(checkContent("q.graphql", source).findings).toEqual([
      expect.objectContaining({ line: 3, column: 1 }),
    ]);
    expect(costedOf("q.graphql", source)).toMatchObject([{ line: 1 }, { line: 3 }]);
  });

  it("finds an anonymous shorthand query and reports malformed ones", () => {
    expect(findingsOf("q.graphql", `{ ${OVER} }`)).toEqual([
      expect.stringContaining("`(anonymous)` has an estimated requested cost of 1002"),
    ]);
    expect(findingsOf("q.graphql", "# comment\n{ shop {")).toEqual([
      expect.stringContaining("cannot be costed: Syntax Error"),
    ]);
  });
});

describe("default path rules", () => {
  it("maps a Function input query in a monorepo subdirectory to function-input", () => {
    expect(
      checkContent("apps/shop/extensions/fn/src/run.graphql", INPUT(metafields(10))).findings,
    ).toEqual([
      expect.objectContaining({
        message: expect.stringContaining("The function-input limit is 30"),
      }),
    ]);
  });
});

describe("option validation", () => {
  it("throws on a default API or path rule that names no known API", () => {
    expect(() => checkContent("a.ts", "", { defaultApi: "nope" })).toThrow("`nope` is not known");
    expect(() => checkContent("a.ts", "", { apiByPath: [{ path: /x/u, api: "nope" }] })).toThrow(
      "`nope` is not known",
    );
  });
});

describe("checkRepository", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      stdio: "pipe",
    });

  const repository = (files: Record<string, string>) => {
    const directory = mkdtempSync(join(tmpdir(), "graphql-cost-mapper-"));
    tempDirs.push(directory);
    git(directory, "init", "-q", "-b", "main");
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(join(directory, path, ".."), { recursive: true });
      writeFileSync(join(directory, path), content);
    }
    return directory;
  };

  const pathsOf = (directory: string) =>
    checkRepository(directory).costed.map((entry) => entry.path);

  it("checks tracked and new files, but not ignored, test, declaration, or dependency files", () => {
    const query = "query A { shop { id } }";
    const directory = repository({
      ".gitignore": "ignored/\n",
      "tracked.graphql": query,
      "ignored/a.graphql": query,
      "a.test.ts": `export const Q = \`${query}\`;`,
      "b.test.mts": `export const Q = \`${query}\`;`,
      "types.generated.d.ts": `interface Q { "#graphql\\n ${query}": {} }`,
      "packages/x/node_modules/y/a.graphql": query,
      "README.md": query,
    });
    git(directory, "add", "tracked.graphql");
    git(directory, "commit", "-qm", "base");
    writeFileSync(join(directory, "new.ts"), `export const Q = \`${query}\`;`);
    expect(pathsOf(directory).sort()).toEqual(["new.ts", "tracked.graphql"]);
  });

  it("skips a tracked file deleted in the working tree", () => {
    const directory = repository({ "a.graphql": "query A { shop { id } }" });
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "base");
    rmSync(join(directory, "a.graphql"));
    expect(pathsOf(directory)).toEqual([]);
  });

  it("checks a file with a merge conflict once", () => {
    const directory = repository({ "a.graphql": "query A { shop { id } }" });
    const write = (body: string) =>
      writeFileSync(join(directory, "a.graphql"), `query A { ${body} }`);
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "base");
    git(directory, "checkout", "-qb", "other");
    write("shop { name }");
    git(directory, "commit", "-qam", "other");
    git(directory, "checkout", "-q", "main");
    write("shop { email }");
    git(directory, "commit", "-qam", "main");
    expect(() => git(directory, "merge", "-q", "other")).toThrow("Command failed");
    write("shop { id }");
    expect(pathsOf(directory)).toEqual(["a.graphql"]);
  });
});
