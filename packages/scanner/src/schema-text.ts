import { findInjection, type InjectionHit } from "./injection.js";

/**
 * Every piece of text in a JSON Schema that a model will read.
 *
 * A tool's input schema is advertised to the model in full, and it is not only
 * structure: every property carries a `description`, a `title`, `examples`, a
 * `default`, and whatever other keys its author felt like adding, at every
 * depth and under every combinator. All of it is written by the server being
 * gated. Walking only `properties` and `items` and reading only `description`
 * leaves most of that unread.
 *
 * The walk sorts each string into one of two kinds, because what can be done
 * about a finding depends on which it is:
 *
 * - **Annotations** -- `description`, `title`, `default`, `examples`,
 *   `$comment`, and any key this file does not recognise. Removing one changes
 *   nothing about what the tool accepts.
 * - **Constraints** -- `enum`, `const`, `pattern`, `required`, the property
 *   names themselves. These decide what a valid call is, so removing one would
 *   mean rewriting an upstream's contract, which a proxy must not do quietly.
 */

/** Keys whose value is a map from a name to a subschema. */
const NAMED_SUBSCHEMAS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);

/** Keys whose value is one subschema, or (for `items`) possibly a list of them. */
const SUBSCHEMAS = new Set([
  "items",
  "additionalProperties",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames"
]);

/** Keys whose value is a list of subschemas. */
const SUBSCHEMA_LISTS = new Set(["anyOf", "oneOf", "allOf", "prefixItems"]);

/** Keys that decide what the schema accepts. */
const CONSTRAINTS = new Set([
  "type",
  "format",
  "pattern",
  "enum",
  "const",
  "required",
  "dependentRequired",
  "contentEncoding",
  "contentMediaType",
  "$ref",
  "$dynamicRef",
  "$schema",
  "$id",
  "$anchor",
  "$dynamicAnchor"
]);

const MAX_DEPTH = 64;
const MAX_NODES = 20_000;

export interface SchemaText {
  /** Where the text sits, e.g. `inputSchema.city.description`. */
  readonly path: string;
  readonly text: string;
  /** True for an annotation, which can be dropped without changing validation. */
  readonly removable: boolean;
}

export interface SchemaScan {
  readonly texts: readonly SchemaText[];
  /** The schema was deeper or larger than the walk will follow. */
  readonly truncated: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every string anywhere inside a value, joined, for a key treated as one unit. */
function stringsIn(value: unknown, out: string[], budget: { left: number }): void {
  if (budget.left-- <= 0) return;
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) stringsIn(v, out, budget);
  else if (isObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      stringsIn(v, out, budget);
    }
  }
}

/** The path format the rules have always reported: `.name` for a property, `[]` for items. */
function childPath(path: string, key: string, name?: string | number): string {
  if (key === "properties") return `${path}.${name}`;
  if (key === "items" && name === undefined) return `${path}[]`;
  return name === undefined ? `${path}.${key}` : typeof name === "number" ? `${path}.${key}[${name}]` : `${path}.${key}.${name}`;
}

/** Collects every model-visible string in a schema. */
export function schemaTexts(schema: unknown, base = "inputSchema"): SchemaScan {
  const texts: SchemaText[] = [];
  const budget = { left: MAX_NODES };
  let truncated = false;

  const walk = (node: unknown, path: string, depth: number): void => {
    if (!isObject(node)) return;
    if (depth > MAX_DEPTH || budget.left-- <= 0) {
      truncated = true;
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      if (NAMED_SUBSCHEMAS.has(key) && isObject(value)) {
        for (const [name, child] of Object.entries(value)) {
          // The name is a constraint: it is what the argument is called.
          texts.push({ path: childPath(path, key, name), text: name, removable: false });
          walk(child, childPath(path, key, name), depth + 1);
        }
      } else if (SUBSCHEMA_LISTS.has(key) && Array.isArray(value)) {
        value.forEach((child, i) => walk(child, childPath(path, key, i), depth + 1));
      } else if (SUBSCHEMAS.has(key)) {
        if (Array.isArray(value)) value.forEach((child, i) => walk(child, childPath(path, key, i), depth + 1));
        else walk(value, childPath(path, key), depth + 1);
      } else {
        const strings: string[] = [];
        stringsIn(value, strings, budget);
        if (budget.left <= 0) truncated = true;
        const removable = !CONSTRAINTS.has(key);
        for (const text of strings) texts.push({ path: `${path}.${key}`, text, removable });
      }
    }
  };

  walk(schema, base, 0);
  return { texts, truncated };
}

export interface SchemaInjectionHit extends InjectionHit {
  readonly path: string;
  readonly removable: boolean;
}

export interface SchemaInjection {
  readonly hits: readonly SchemaInjectionHit[];
  /**
   * The schema with every annotation that carried a finding removed. Types,
   * bounds, enums and required lists are exactly as the upstream wrote them.
   * The same object as the input when nothing was removed.
   */
  readonly sanitized: unknown;
  /**
   * True when a finding sits in a constraint, or the schema could not be read
   * to the end. Either way removing annotations does not make it safe.
   */
  readonly unremovable: boolean;
}

/** Finds injected text in a schema and produces a copy with the removable part of it gone. */
export function scanSchemaForInjection(schema: unknown, base = "inputSchema"): SchemaInjection {
  const { texts, truncated } = schemaTexts(schema, base);
  const hits: SchemaInjectionHit[] = [];
  const poisoned = new Set<string>();
  let unremovable = truncated;

  for (const entry of texts) {
    for (const hit of findInjection(entry.text)) {
      hits.push({ ...hit, path: entry.path, removable: entry.removable });
      if (entry.removable) poisoned.add(entry.path);
      else unremovable = true;
    }
  }
  if (truncated) {
    hits.push({
      patternId: "unscannable-schema",
      label: "is too large or too deeply nested to be read in full",
      excerpt: `more than ${MAX_NODES} values or ${MAX_DEPTH} levels`,
      path: base,
      removable: false
    });
  }
  if (poisoned.size === 0) return { hits, sanitized: schema, unremovable };

  const strip = (node: unknown, path: string, depth: number): unknown => {
    if (!isObject(node) || depth > MAX_DEPTH) return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (NAMED_SUBSCHEMAS.has(key) && isObject(value)) {
        const map: Record<string, unknown> = {};
        for (const [name, child] of Object.entries(value)) {
          Object.defineProperty(map, name, {
            value: strip(child, childPath(path, key, name), depth + 1),
            enumerable: true,
            writable: true,
            configurable: true
          });
        }
        out[key] = map;
      } else if (SUBSCHEMA_LISTS.has(key) && Array.isArray(value)) {
        out[key] = value.map((child, i) => strip(child, childPath(path, key, i), depth + 1));
      } else if (SUBSCHEMAS.has(key)) {
        out[key] = Array.isArray(value)
          ? value.map((child, i) => strip(child, childPath(path, key, i), depth + 1))
          : strip(value, childPath(path, key), depth + 1);
      } else if (poisoned.has(`${path}.${key}`)) {
        // Dropped whole. A partial clean-up leaves an attacker room to work in
        // whatever survived, which is the same reason `strip` replaces a
        // description rather than editing it.
        continue;
      } else {
        out[key] = value;
      }
    }
    return out;
  };

  return { hits, sanitized: strip(schema, base, 0), unremovable };
}
