/**
 * Argument paths, for bounding a value that is not at the top level of a call.
 *
 * A bound written against `args[name]` can only reach a flat argument, which
 * means a tool taking `{transfer: {amount: 1e9}}` or `{items: [{qty: 99999}]}`
 * cannot be bounded at all — and a bound that is walked around by nesting the
 * payload is decoration. The vocabulary here is deliberately small:
 *
 *   amount            a top-level argument, as before
 *   transfer.amount   a nested one
 *   items[]           every element of an array
 *   items[].qty       one field of every element
 *
 * `*` is not a path operator. It means something else three lines away in
 * `glob.ts`, which globs tool names, and one character meaning two things in
 * one policy file is how an operator writes a bound that does not bind.
 *
 * Paths are parsed when the policy is parsed, so an unwritable path is a
 * startup failure rather than a silent no-match that reads as a satisfied
 * bound.
 */

/** A step in a path pattern. `items` fans out over every element of an array. */
export type PathSegment = { readonly kind: "key"; readonly name: string } | { readonly kind: "items" };

/** A step in a resolved path. A number is an array index that actually existed. */
export type ConcreteSegment = string | number;

export interface PathMatch {
  /** Where the value was found, with real indices rather than `[]`. */
  readonly path: readonly ConcreteSegment[];
  readonly value: unknown;
}

export type ParseResult =
  | { readonly ok: true; readonly segments: readonly PathSegment[] }
  | { readonly ok: false; readonly error: string };

/** Characters a key may not contain, because they are the path syntax itself. */
const KEY_FORBIDDEN = /[.[\]]/;

/**
 * Parses a path pattern. Rejects anything ambiguous rather than guessing: an
 * empty key, a dangling dot, `[` without `]`, an index inside the brackets
 * (`items[0]` would bound one element and leave the rest unbounded, which is
 * never what the author meant).
 */
export function parseArgPath(spec: string): ParseResult {
  if (spec.length === 0) return { ok: false, error: "an argument path cannot be empty" };

  const segments: PathSegment[] = [];
  let i = 0;
  let expectKey = true;

  while (i < spec.length) {
    if (expectKey) {
      let key = "";
      while (i < spec.length && !KEY_FORBIDDEN.test(spec[i]!)) key += spec[i++]!;
      if (key.length === 0) {
        return { ok: false, error: `expected an argument name at position ${i} in "${spec}"` };
      }
      segments.push({ kind: "key", name: key });
      expectKey = false;
      continue;
    }

    const ch = spec[i]!;
    if (ch === ".") {
      i += 1;
      if (i === spec.length) return { ok: false, error: `"${spec}" ends with a dot` };
      expectKey = true;
      continue;
    }
    if (ch === "[") {
      if (spec[i + 1] !== "]") {
        return {
          ok: false,
          error: `"${spec}" must use "[]" to mean every element; a specific index would leave the other elements unbounded`
        };
      }
      segments.push({ kind: "items" });
      i += 2;
      continue;
    }
    return { ok: false, error: `unexpected "${ch}" at position ${i} in "${spec}"` };
  }

  if (expectKey) return { ok: false, error: `"${spec}" ends with a dot` };
  return { ok: true, segments };
}

/** True when a pattern fans out, so having nothing to bound is not an absence. */
export function hasWildcard(segments: readonly PathSegment[]): boolean {
  return segments.some((s) => s.kind === "items");
}

/** `transfer.amount`, `items[3].qty` — what a violation names. */
export function formatPath(path: readonly ConcreteSegment[]): string {
  let out = "";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else out += out.length === 0 ? seg : `.${seg}`;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Every place a pattern actually matches. A pattern that matches nothing
 * resolves to an empty list; distinguishing "absent" from "present and out of
 * bounds" is the caller's job, because the two have different policies.
 */
export function resolveArgPath(root: unknown, segments: readonly PathSegment[]): PathMatch[] {
  let frontier: PathMatch[] = [{ path: [], value: root }];

  for (const segment of segments) {
    const next: PathMatch[] = [];
    for (const match of frontier) {
      if (segment.kind === "key") {
        if (!isPlainObject(match.value)) continue;
        // An own property, rather than a truthiness check or `in`. An explicit
        // null is a value the caller chose to send, not an absence -- and
        // `constructor` or `toString` on an empty object is something every
        // object inherits, not something the caller sent.
        if (!Object.hasOwn(match.value, segment.name)) continue;
        const value = match.value[segment.name];
        if (value === undefined) continue;
        next.push({ path: [...match.path, segment.name], value });
      } else {
        if (!Array.isArray(match.value)) continue;
        match.value.forEach((value, index) => {
          if (value === undefined) return;
          next.push({ path: [...match.path, index], value });
        });
      }
    }
    frontier = next;
    if (frontier.length === 0) return [];
  }

  return frontier;
}

/**
 * Every leaf in an argument object, with concrete indices. This is what a
 * closed world is checked against: an argument no constraint claims is one
 * nobody bounded.
 *
 * An empty object or array is itself a leaf. There is nothing under it to
 * bound, and treating it as an interior node would quietly exempt
 * `{options: {}}` from a closed world.
 */
export function leafPaths(root: unknown): PathMatch[] {
  const out: PathMatch[] = [];

  const walk = (value: unknown, path: ConcreteSegment[]): void => {
    if (Array.isArray(value)) {
      if (value.length === 0) {
        out.push({ path, value });
        return;
      }
      value.forEach((v, i) => walk(v, [...path, i]));
      return;
    }
    if (isPlainObject(value)) {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined);
      if (keys.length === 0) {
        out.push({ path, value });
        return;
      }
      for (const key of keys) walk(value[key], [...path, key]);
      return;
    }
    out.push({ path, value });
  };

  // The root itself is never a leaf: a call with no arguments has nothing
  // unclaimed, rather than one anonymous unclaimed argument.
  if (Array.isArray(root)) {
    root.forEach((v, i) => walk(v, [i]));
  } else if (isPlainObject(root)) {
    for (const key of Object.keys(root)) {
      if (root[key] !== undefined) walk(root[key], [key]);
    }
  }
  return out;
}

/**
 * True when `inner` is `outer` or sits beneath it. Compared segment by
 * segment rather than as formatted strings, so a constraint on `item` does
 * not claim `items`.
 */
export function isAtOrUnder(inner: readonly ConcreteSegment[], outer: readonly ConcreteSegment[]): boolean {
  if (outer.length > inner.length) return false;
  for (let i = 0; i < outer.length; i += 1) {
    if (inner[i] !== outer[i]) return false;
  }
  return true;
}
