import { describe, expect, it } from "vitest";
import { UPSTREAM_PROBLEM_CODES } from "../../core/src/live-state";
import { INSTALL, PROBLEM, RUNTIME_ORDER, problemWords, runtimeFor } from "../ui/src/copy-onboarding";
import { GLOSSARY } from "../ui/src/copy";

/*
 * The words a person sees when a server breaks, checked against the server's
 * own list of problem codes (core, not the UI copy of it), so a code added on
 * the server side without words fails here instead of showing an empty box.
 */
describe("problem words", () => {
  it("covers every problem code with a title and an explanation", () => {
    for (const code of UPSTREAM_PROBLEM_CODES) {
      const w = PROBLEM[code];
      expect(w, code).toBeDefined();
      expect(w.title.trim(), code).not.toBe("");
      expect(w.explain.trim().length, code).toBeGreaterThan(20);
      if (w.fix) expect(w.fix.label.trim(), code).not.toBe("");
    }
    expect(Object.keys(PROBLEM).sort()).toEqual([...UPSTREAM_PROBLEM_CODES].sort());
  });

  it("keeps jargon out of the main text", () => {
    for (const [code, w] of Object.entries(PROBLEM)) {
      for (const word of [/upstream/i, /stdio/i, /egress/i, /oauth/i]) {
        expect(`${w.title} ${w.explain}`, code).not.toMatch(word);
      }
    }
  });

  it("fills in the details it knows", () => {
    expect(problemWords({ code: "runtime-missing", detail: { runtime: "npx" } }).title).toBe("Node.js isn't installed");
    expect(problemWords({ code: "egress-refused", detail: { host: "api.github.com" } }).explain).toContain("api.github.com");
    expect(problemWords({ code: "folder-missing", detail: { path: "/x/y" } }).explain).toContain("/x/y");
    expect(problemWords({ code: "timeout" })).toEqual(PROBLEM.timeout);
    expect(runtimeFor("uvx")).toBe("uv");
    expect(runtimeFor("ruby")).toBeNull();
  });
});

describe("install steps", () => {
  it("has steps with an https link for every runtime on every OS", () => {
    expect([...RUNTIME_ORDER].sort()).toEqual(Object.keys(INSTALL).sort());
    for (const [rt, entry] of Object.entries(INSTALL)) {
      expect(entry.why.trim(), rt).not.toBe("");
      for (const os of ["darwin", "win32", "linux"] as const) {
        const steps = entry.steps[os];
        expect(steps.length, `${rt} ${os}`).toBeGreaterThan(0);
        const links = steps.flatMap((s) => (s.link ? [s.link.url] : []));
        expect(links.length, `${rt} ${os}`).toBeGreaterThan(0);
        for (const url of links) expect(url, `${rt} ${os}`).toMatch(/^https:\/\//);
        expect(steps.at(-1)!.text, `${rt} ${os}`).toMatch(/Check again/);
      }
    }
  });

  it("walks a Mac through uv's one-line installer click by click, with the line on a Copy button", () => {
    const steps = INSTALL.uv.steps.darwin;
    expect(steps[0]!.copy).toBe("curl -LsSf https://astral.sh/uv/install.sh | sh");
    expect(steps[0]!.text).toMatch(/Press \*\*Copy\*\*/);
    expect(steps[1]!.text).toMatch(/Open \*\*Terminal\*\*/);
    expect(steps[2]!.text).toMatch(/paste/);
    expect(steps[2]!.text).toMatch(/\*\*Return\*\*/);
    // No step asks the person to type a command themselves.
    for (const s of steps) expect(s.text, s.text).not.toMatch(/`/);
  });
});

describe("glossary", () => {
  it("explains the new onboarding terms", () => {
    for (const key of ["mcp", "toolbox", "lockedKey", "signIn", "publicList"] as const) {
      expect(GLOSSARY[key].explain.length).toBeGreaterThan(20);
    }
  });
});
