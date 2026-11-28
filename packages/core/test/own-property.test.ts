import { describe, expect, it } from "vitest";
import { resolveArgPath, parseArgPath } from "../src/argpath.js";
import { checkArgConstraints } from "../src/decide.js";

const path = (spec: string) => {
  const parsed = parseArgPath(spec);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.segments;
};

/**
 * An argument is present when the caller sent it. Every object also answers
 * to `constructor`, `toString` and the rest of `Object.prototype`, and a path
 * lookup that used `in` found those too -- so a bound on an argument with one
 * of those names was satisfied by an empty call.
 */
describe("an argument path that names something every object inherits", () => {
  it.each(["constructor", "toString", "hasOwnProperty", "valueOf", "__proto__"])(
    "does not find %s in a call that did not send it",
    (name) => {
      expect(resolveArgPath({}, path(name))).toEqual([]);
      expect(resolveArgPath({ nested: {} }, path(`nested.${name}`))).toEqual([]);
    }
  );

  it("treats required as unmet, and a bound as unmet, when only the prototype has the name", () => {
    expect(checkArgConstraints({}, { constructor: { required: true } })).toHaveLength(1);
    expect(checkArgConstraints({}, { toString: { enum: ["a"] } })).toHaveLength(1);
  });

  it("still finds the argument when the caller really sent it", () => {
    const sent = JSON.parse('{"constructor":"x","toString":"a"}') as Record<string, unknown>;
    expect(resolveArgPath(sent, path("constructor"))).toEqual([{ path: ["constructor"], value: "x" }]);
    expect(checkArgConstraints(sent, { toString: { enum: ["a"] }, constructor: { required: true } })).toEqual([]);
  });
});
