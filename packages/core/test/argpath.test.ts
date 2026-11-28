import { describe, expect, it } from "vitest";
import { formatPath, isAtOrUnder, leafPaths, parseArgPath, resolveArgPath } from "../src/index.js";

function parse(spec: string) {
  const r = parseArgPath(spec);
  if (!r.ok) throw new Error(r.error);
  return r.segments;
}

function resolve(root: unknown, spec: string): Array<[string, unknown]> {
  return resolveArgPath(root, parse(spec)).map((m) => [formatPath(m.path), m.value]);
}

describe("parsing an argument path", () => {
  it("reads a flat name, a nested one and a fanned-out one", () => {
    expect(parse("amount")).toEqual([{ kind: "key", name: "amount" }]);
    expect(parse("transfer.amount")).toEqual([
      { kind: "key", name: "transfer" },
      { kind: "key", name: "amount" }
    ]);
    expect(parse("items[].qty")).toEqual([
      { kind: "key", name: "items" },
      { kind: "items" },
      { kind: "key", name: "qty" }
    ]);
  });

  it("refuses a specific index, which would leave the other elements unbounded", () => {
    const r = parseArgPath("items[0].qty");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/every element/);
  });

  it("refuses an empty path, a dangling dot and an unclosed bracket", () => {
    for (const bad of ["", "a.", ".a", "a..b", "a[", "a]b"]) {
      expect(parseArgPath(bad).ok, bad).toBe(false);
    }
  });
});

describe("resolving a path against arguments", () => {
  it("reaches a value nested below the top level", () => {
    expect(resolve({ transfer: { amount: 10 } }, "transfer.amount")).toEqual([["transfer.amount", 10]]);
  });

  it("fans out over every element and names the element it found", () => {
    const args = { items: [{ qty: 1 }, { qty: 2 }, { qty: 3 }] };
    expect(resolve(args, "items[].qty")).toEqual([
      ["items[0].qty", 1],
      ["items[1].qty", 2],
      ["items[2].qty", 3]
    ]);
  });

  it("matches nothing when an intermediate step is missing, rather than throwing", () => {
    expect(resolve({}, "transfer.amount")).toEqual([]);
    expect(resolve({ transfer: 5 }, "transfer.amount")).toEqual([]);
    expect(resolve({ items: "not an array" }, "items[].qty")).toEqual([]);
    expect(resolve({ items: [] }, "items[].qty")).toEqual([]);
  });

  it("treats an explicit null as a value that was sent, not as an absence", () => {
    // A tool where `filter: null` means "every record" is one where skipping
    // null leaves the widest possible call unbounded.
    expect(resolve({ filter: null }, "filter")).toEqual([["filter", null]]);
  });

  it("does not confuse a key with a prefix of another key", () => {
    expect(resolve({ item: 1, items: [{ qty: 9 }] }, "item")).toEqual([["item", 1]]);
  });
});

describe("enumerating leaves, which is what a closed world is checked against", () => {
  it("names every leaf with concrete indices", () => {
    const leaves = leafPaths({ a: 1, b: { c: "x" }, d: [{ e: true }, { e: false }] }).map((l) =>
      formatPath(l.path)
    );
    expect(leaves).toEqual(["a", "b.c", "d[0].e", "d[1].e"]);
  });

  it("treats an empty object or array as a leaf of its own", () => {
    // Otherwise `{options: {}}` would have no leaves and so nothing unclaimed,
    // quietly exempting it from a closed world.
    expect(leafPaths({ options: {}, tags: [] }).map((l) => formatPath(l.path))).toEqual(["options", "tags"]);
  });

  it("reports nothing for a call with no arguments", () => {
    expect(leafPaths({})).toEqual([]);
  });
});

describe("containment", () => {
  it("is segment-wise, so a constraint on `item` does not claim `items`", () => {
    expect(isAtOrUnder(["items", 0, "qty"], ["items"])).toBe(true);
    expect(isAtOrUnder(["items", 0, "qty"], ["item"])).toBe(false);
    expect(isAtOrUnder(["items"], ["items", 0])).toBe(false);
  });

  it("formats an index as a bracket and a key as a dot", () => {
    expect(formatPath(["items", 3, "qty"])).toBe("items[3].qty");
  });
});
