/* binding.ts — the approval binding hash, computed the way the product computes it.

   core/src/canonical.ts is sha256(tool, "\n", canonicalJson(args ?? {})). canonicalJson is
   pure and is reproduced here exactly; sha256 there uses node:crypto, so in the browser we
   use crypto.subtle, which is async. The value is the same.

   This is what an approval is bound to. An approval issued for one set of arguments cannot
   release a different set, because the hash does not match and the second call is a
   different request. */

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (typeof value === "number") return Number.isFinite(value) ? JSON.stringify(value) : JSON.stringify(String(value));
  if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return "null";
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function bindingHash(tool: string, args: unknown): Promise<string> {
  return sha256Hex(`${tool}\n${canonicalJson(args ?? {})}`);
}
