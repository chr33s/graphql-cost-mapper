import { describe, expect, it } from "vitest";
import { estimateDocumentCost, type CostModel } from "../src/index.ts";

const costOf = (source: string, model: CostModel = "query") => {
  const result = estimateDocumentCost(source, { model });
  if (!result.ok) throw new Error(result.reason);
  return result.operations.map((operation) => operation.cost);
};

describe("estimateDocumentCost with the query model", () => {
  it("costs scalars at 0 and objects at 1", () => {
    expect(costOf("query { shop { id name primaryDomain { url } } }")).toEqual([2]);
  });

  it("costs a connection at 2 plus the page size times one node", () => {
    expect(
      costOf("query { products(first: 50) { nodes { id } pageInfo { hasNextPage } } }"),
    ).toEqual([52]);
    expect(costOf("query { products(last: 10) { edges { cursor node { id } } } }")).toEqual([12]);
  });

  it("multiplies nested connections", () => {
    const source = `query {
      inventoryItems(first: 25) {
        nodes { id inventoryLevels(first: 10) { nodes { quantities(names: ["available"]) { quantity } } } }
      }
    }`;
    expect(costOf(source)).toEqual([2 + 25 * (1 + 2 + 10 * 2)]);
  });

  it("costs a variable page size at Shopify's maximum of 250", () => {
    expect(costOf("query ($first: Int! = 5) { products(first: $first) { nodes { id } } }")).toEqual(
      [252],
    );
  });

  it("takes the most expensive inline fragment branch", () => {
    const source = `query {
      node(id: "1") { id ... on Product { title } ... on Order { totalPriceSet { shopMoney { amount } } } }
    }`;
    expect(costOf(source)).toEqual([3]);
  });

  it("adds named fragment spreads to the parent", () => {
    const source = `query { product(id: "1") { ...A ...B } }
      fragment A on Product { seo { title } }
      fragment B on Product { featuredMedia { id } }`;
    expect(costOf(source)).toEqual([3]);
  });

  it("costs each mutation root field at 10 plus its payload field, ignoring __typename", () => {
    expect(
      costOf("mutation { __typename a: productDelete(input: {}) { userErrors { message } } }"),
    ).toEqual([12]);
  });

  it("multiplies nodes selected through a fragment on the connection", () => {
    const node = "a { b } c { d } e { f } g { h }";
    expect(
      costOf(
        `query { products(first: 250) { ...PC } } fragment PC on ProductConnection { nodes { ${node} } }`,
      ),
    ).toEqual([2 + 250 * 5]);
    expect(
      costOf(
        `query { products(first: 250) { ... on ProductConnection { edges { node { ${node} } } } } }`,
      ),
    ).toEqual([2 + 250 * 5]);
  });

  it("costs mutation root fields reached through fragments", () => {
    const source = `mutation M { ...MF ... on Mutation { b(input: {}) { id } } }
      fragment MF on Mutation { a(first: 250) { nodes { b { c } d { e } } } }`;
    expect(costOf(source)).toEqual([10 + (2 + 250 * 3) + (10 + 1)]);
  });

  it("walks each shared fragment once", () => {
    const depth = 40;
    let source = "query { shop { ...F0 } }\n";
    for (let level = 0; level < depth; level += 1)
      source += `fragment F${level} on Shop { a { ...F${level + 1} } b { ...F${level + 1} } }\n`;
    source += `fragment F${depth} on Shop { id }`;
    // Without the memo, this walks 2^40 spreads and does not finish.
    let fragment = 0;
    for (let level = 0; level < depth; level += 1) fragment = 2 * (1 + fragment);
    expect(costOf(source)).toEqual([1 + fragment]);
    expect(estimateDocumentCost(source, { model: "function-input" }).ok).toBe(true);
  });

  it("refuses `edges` with no selection set", () => {
    expect(estimateDocumentCost("query E { products(first: 10) { edges } }")).toEqual({
      ok: false,
      reason: "`edges` has no selection set.",
    });
  });

  it("costs the larger of `first` and `last`, ignoring null page sizes", () => {
    expect(costOf("query { products(first: 5, last: 20) { nodes { id } } }")).toEqual([22]);
    expect(costOf("query { products(first: 10, last: null) { nodes { id } } }")).toEqual([12]);
  });

  it("costs a connection's other fields once, not per node", () => {
    expect(
      costOf("query { products(first: 10) { filters { id } nodes { id } pageInfo { a } } }"),
    ).toEqual([2 + 10 * 1 + 1]);
  });

  it("adds an inline fragment without a type condition to the parent", () => {
    expect(costOf("query { shop { ... @include(if: true) { a { b } } c { d } } }")).toEqual([3]);
  });

  it("refuses a page size that is not an integer", () => {
    expect(estimateDocumentCost('query { products(first: "10") { nodes { id } } }')).toEqual({
      ok: false,
      reason: "Page size of `first` is not an integer.",
    });
  });

  it("refuses text that does not parse", () => {
    expect(estimateDocumentCost("query { shop {").ok).toBe(false);
  });

  it("refuses an undefined or recursive fragment", () => {
    expect(estimateDocumentCost("query { shop { ...Missing } }").ok).toBe(false);
    expect(
      estimateDocumentCost("query { shop { ...A } } fragment A on Shop { parent { ...A } }").ok,
    ).toBe(false);
  });
});

describe("estimateDocumentCost with the function-input model", () => {
  it("costs leaves at 1, and containers and __typename at 0", () => {
    expect(
      costOf(
        "query { cart { lines { id quantity merchandise { __typename ... on ProductVariant { id } } } } }",
        "function-input",
      ),
    ).toEqual([3]);
  });

  it("counts a field once, however many lines a connection could return", () => {
    expect(costOf("query { products(first: 250) { nodes { id } } }", "function-input")).toEqual([
      1,
    ]);
  });

  it("costs each metafield at 3 and the fields on it at 0", () => {
    const source = `query {
      discount {
        r0: metafield(namespace: "$app", key: "a") { value jsonValue }
        r1: metafield(namespace: "$app", key: "b") { value }
      }
    }`;
    expect(costOf(source, "function-input")).toEqual([6]);
  });

  it("costs tag and collection predicates at 3 and the fields of their results at 0", () => {
    const source = `query {
      product {
        hasAnyTag(tags: ["a"])
        inAnyCollection(ids: ["1"])
        hasTags(tags: ["a"]) { tag hasTag }
        inCollections(ids: ["1"]) { collectionId isMember }
      }
    }`;
    expect(costOf(source, "function-input")).toEqual([12]);
  });

  it("costs a metaobject at 1, its field(key:) at 3, and its other fields at 0", () => {
    const source = `query {
      metaobject(handle: { type: "tier", handle: "gold" }) {
        handle type
        field(key: "price") { value jsonValue }
      }
    }`;
    expect(costOf(source, "function-input")).toEqual([4]);
  });

  it("adds every inline fragment branch", () => {
    const source = `query {
      cart { lines { merchandise { ... on ProductVariant { id sku } ... on CustomProduct { title } } } }
    }`;
    expect(costOf(source, "function-input")).toEqual([3]);
  });
});

describe("document size", () => {
  it("counts UTF-8 bytes without comments", () => {
    const result = estimateDocumentCost("# a comment\nquery { shop { name } } # é\n");
    expect(result.ok && result.bytes).toBe(
      new TextEncoder().encode("\nquery { shop { name } } \n").length,
    );
  });
});

describe("inline fragments on interfaces", () => {
  it("adds a fragment on a Shopify interface to the concrete branches", () => {
    const source = `query {
      node(id: "1") {
        ... on HasMetafields { metafields(first: 250) { nodes { id } } }
        ... on Product { variants(first: 250) { nodes { id } } }
      }
    }`;
    expect(costOf(source)).toEqual([1 + 252 + 252]);
  });

  it("still takes the most expensive of the concrete branches", () => {
    const source = `query {
      node(id: "1") {
        ... on Node { id }
        ... on Product { a { b } }
        ... on Order { a { b } c { d } }
      }
    }`;
    expect(costOf(source)).toEqual([1 + 2]);
  });

  it("costs fragments for the most expensive concrete type with a schema's possible types", () => {
    const possibleTypes = new Map([
      ["HasMetafields", new Set(["Product", "Collection"])],
      ["SearchResult", new Set(["Product", "Article"])],
    ]);
    const source = `query {
      node(id: "1") {
        ... on HasMetafields { a { b } }
        ... on SearchResult { c { d } e { f } }
        ... on Product { g { h } }
        ... on Article { i { j } k { l } m { n } }
      }
    }`;
    // Product: HasMetafields 1 + SearchResult 2 + Product 1. Article: SearchResult 2 + Article 3.
    expect(estimateDocumentCost(source, { possibleTypes })).toMatchObject({
      operations: [{ cost: 1 + 5 }],
    });
  });

  it("does not add an interface fragment to a type that does not implement it", () => {
    const possibleTypes = new Map([["HasMetafields", new Set(["Product"])]]);
    const source = `query {
      node(id: "1") {
        ... on HasMetafields { a { b } }
        ... on Order { c { d } e { f } g { h } }
      }
    }`;
    expect(estimateDocumentCost(source, { possibleTypes })).toMatchObject({
      operations: [{ cost: 1 + 3 }],
    });
  });

  it("costs named fragment spreads by concrete type when a schema's possible types are known", () => {
    const possibleTypes = new Map([["HasMetafields", new Set(["Product"])]]);
    const source = `query {
      node(id: "1") { ...Meta ...Prod ...Ord }
    }
    fragment Meta on HasMetafields { a { b } }
    fragment Prod on Product { c { d } }
    fragment Ord on Order { e { f } g { h } i { j } }`;
    // Product: Meta 1 + Prod 1 = 2. Order: Ord 3. Max is 3.
    expect(estimateDocumentCost(source, { possibleTypes })).toMatchObject({
      operations: [{ cost: 1 + 3 }],
    });
  });
});

describe("operation positions", () => {
  it("reports each operation's position in the document", () => {
    const result = estimateDocumentCost("query A { shop { id } }\n\n  query B { shop { id } }");
    expect(result).toMatchObject({
      operations: [
        { name: "A", line: 1, column: 1 },
        { name: "B", line: 3, column: 3 },
      ],
    });
  });
});
