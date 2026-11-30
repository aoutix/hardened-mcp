import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/*
 * The console's words can't drift back to the code's words.
 *
 * The console is read by people who have never seen a policy file, so its
 * copy modules (copy*.ts, every *words*.ts and the plain.ts translators) say
 * "toolbox" for the thing it manages, "server" for what sits behind it,
 * "customer" for a tenant, and "how careful the toolbox is" for the setting
 * the code calls a stance or posture. This reads every piece of text in those
 * files and fails on a code word.
 *
 * What counts as text: a string, template or JSX text that has a space in it
 * or starts with a capital, so a sentence or a label. Code names ("defaults.mode",
 * "egress-refused", `gateway.upstream.add`) have neither and are skipped, as
 * are object keys, type-only strings and the `technical` field, which exists to
 * show the code name in small grey text beside the plain one.
 */

const UI = fileURLToPath(new URL("../ui/src/", import.meta.url));

const CODE_WORDS = /\b(stances?|postures?|upstreams?|verdicts?|unclassified|egress|gateways?|tenants?)\b/i;

/*
 * Words for how it works rather than what it does: "guard" (say "recording
 * Claude Code's own actions"), "shell" (say "running commands") and "HTTPS"
 * (say "a public web address"). Case matters for HTTPS only: a lower-case
 * https:// in an address or an install command is the address itself.
 */
const MECHANISM_WORDS = /\b(?:[Gg]uard|[Ss]hell|HTTPS)\b/;

const BANNED = { test: (text: string) => CODE_WORDS.test(text) || MECHANISM_WORDS.test(text) };

/**
 * Exact pieces of text allowed to use a code word, each with its reason.
 * Keep it short: a new entry needs a reason a reviewer would accept.
 */
const ALLOWED: Record<string, string> = {
  "Your AI app connects to one toolbox instead of to each server. The toolbox holds your servers and checks every action before it happens. Technical pages sometimes call it a gateway.":
    "The glossary's one bridge from the plain word to the technical one, for someone who meets 'gateway' in the docs or the CLI."
};

function copyModules(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...copyModules(path));
    else if (/^copy.*\.ts$|words\.ts$|^plain\.ts$/.test(name)) out.push(path);
  }
  return out.sort();
}

/** Every piece of user-facing text in a module's source, with its line. */
function textsOf(code: string, name = "module.ts"): { line: number; text: string }[] {
  const src = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const found: { line: number; text: string }[] = [];
  const skip = (n: ts.Node): boolean => {
    const p = n.parent;
    if (!p) return false;
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isLiteralTypeNode(p)) return true;
    if (ts.isPropertyAssignment(p) && p.name === n) return true;
    if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "technical") return true;
    return false;
  };
  const visit = (n: ts.Node) => {
    let text: string | null = null;
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) text = skip(n) ? null : n.text;
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) text = n.text;
    if (text !== null && (/\s/.test(text.trim()) || /^[A-Z]/.test(text))) {
      found.push({ line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, text });
    }
    ts.forEachChild(n, visit);
  };
  visit(src);
  return found;
}

const texts = (path: string) => textsOf(readFileSync(path, "utf8"), path);
const flagged = (code: string) => textsOf(code).filter((t) => BANNED.test(t.text) && !(t.text in ALLOWED)).map((t) => t.text);

describe("the console's copy uses the console's words", () => {
  const files = copyModules(UI);

  it("finds the copy modules", () => {
    const names = files.map((f) => relative(UI, f));
    expect(names).toEqual(expect.arrayContaining(["copy.ts", "pages/tools/simple-words.ts", "pages/connections/words.ts", "pages/home/words.ts", "pages/connections/connect-app-words.ts"]));
  });

  it("never says stance, posture, upstream, verdict, unclassified, egress, gateway, tenant, guard, shell or HTTPS", () => {
    const hits: string[] = [];
    for (const file of files) {
      for (const { line, text } of texts(file)) {
        if (BANNED.test(text) && !(text in ALLOWED)) hits.push(`${relative(UI, file)}:${line}: ${JSON.stringify(text)}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("would have caught the old wording, and leaves code names alone", () => {
    const old = [
      'export const A = { "defaults.mode": "Default stance", technical: "egress" };',
      "export const B = (s: string) => `, because your default stance is “${s}”`;",
      'export const C = "Restart gateway";',
      'export const D = (k: string) => k === "defaults.on_unclassified" || k.startsWith("tenant.") || k === "egress-refused";',
      'export type E = "gateway" | "upstream";'
    ].join("\n");
    expect(flagged(old)).toEqual(["Default stance", ", because your default stance is “", "Restart gateway"]);
    // The app picker's first wording, and the words for how it works.
    const mechanism = [
      'export const F = "Also record its own actions (files, shell)";',
      'export const G = "turn on the guard to record them";',
      'export const H = "They need a public HTTPS address";',
      'export const I = "Open https://example.com and the limit guards nothing";'
    ].join("\n");
    expect(flagged(mechanism)).toEqual(["Also record its own actions (files, shell)", "turn on the guard to record them", "They need a public HTTPS address"]);
  });

  it("keeps every allowed exception in use, so the list can't go stale", () => {
    const all = new Set(files.flatMap((f) => texts(f).map((t) => t.text)));
    for (const text of Object.keys(ALLOWED)) expect(all.has(text), text).toBe(true);
  });
});
