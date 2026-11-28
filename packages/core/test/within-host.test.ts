import { describe, expect, it } from "vitest";
import { checkArgConstraints } from "../src/decide.js";

/**
 * The two bounds people actually reach for, and the two that are worst to
 * write as a regular expression.
 *
 * A filesystem server wants "under this directory". A fetch server wants
 * "these hosts". Both are easy to write *nearly* right -- `startsWith` on a
 * path lets `/srv/project-evil` through for a bound of `/srv/project`, and
 * matching a host by substring lets `api.example.com.evil.test` through --
 * and a bound that is nearly right is the one nobody notices is open.
 */
const check = (args: Record<string, unknown>, constraints: Record<string, unknown>) =>
  checkArgConstraints(args, constraints as never).map((v) => v.message);

describe("within: a path must stay under a directory", () => {
  it("admits a path inside it, however it is written", () => {
    expect(check({ path: "/srv/project/notes/a.md" }, { path: { within: "/srv/project" } })).toEqual([]);
    expect(check({ path: "/srv/project/./notes/../a.md" }, { path: { within: "/srv/project" } })).toEqual([]);
    expect(check({ path: "/srv/project" }, { path: { within: "/srv/project" } })).toEqual([]);
  });

  it("refuses a climb out of it", () => {
    expect(check({ path: "/srv/project/../etc/shadow" }, { path: { within: "/srv/project" } })).toHaveLength(1);
    expect(check({ path: "/srv/project/../../etc/shadow" }, { path: { within: "/srv/project" } })).toHaveLength(1);
  });

  it("refuses a sibling whose name merely starts the same way", () => {
    // The `startsWith` bug, which is what makes this worth having as a bound
    // rather than leaving to everyone's own regular expression.
    expect(check({ path: "/srv/project-evil/secrets" }, { path: { within: "/srv/project" } })).toHaveLength(1);
    expect(check({ path: "/srv/projectile" }, { path: { within: "/srv/project" } })).toHaveLength(1);
  });

  it("refuses an absolute path when the bound is relative, rather than guessing a base", () => {
    expect(check({ path: "/etc/shadow" }, { path: { within: "./data" } })).toHaveLength(1);
  });

  it("resolves a relative path against the bound, not against the process", () => {
    expect(check({ path: "notes/a.md" }, { path: { within: "/srv/project" } })).toEqual([]);
    expect(check({ path: "../escape" }, { path: { within: "/srv/project" } })).toHaveLength(1);
  });

  it("refuses a path with a NUL byte, which truncates inside a C library", () => {
    expect(check({ path: "/srv/project/a\u0000/../../etc/shadow" }, { path: { within: "/srv/project" } })).toHaveLength(
      1
    );
  });

  it("refuses a value that is not a string", () => {
    expect(check({ path: 7 }, { path: { within: "/srv/project" } })).toHaveLength(1);
  });

  it("refuses a file: URL, which is a path wearing a scheme", () => {
    expect(check({ path: "file:///etc/shadow" }, { path: { within: "/srv/project" } })).toHaveLength(1);
  });
});

describe("host: a URL must name an allowed host", () => {
  it("admits an exact host", () => {
    expect(check({ url: "https://api.example.com/v1/x" }, { url: { host: ["api.example.com"] } })).toEqual([]);
  });

  it("is not fooled by a suffix, a prefix or userinfo", () => {
    const c = { url: { host: ["api.example.com"] } };
    expect(check({ url: "https://api.example.com.evil.test/" }, c)).toHaveLength(1);
    expect(check({ url: "https://evil-api.example.com/" }, c)).toHaveLength(1);
    // The host here is evil.test; the part before @ is a username.
    expect(check({ url: "https://api.example.com@evil.test/" }, c)).toHaveLength(1);
  });

  it("matches a subdomain only when the bound asks for one", () => {
    expect(check({ url: "https://eu.api.example.com/" }, { url: { host: ["api.example.com"] } })).toHaveLength(1);
    expect(check({ url: "https://eu.api.example.com/" }, { url: { host: [".example.com"] } })).toEqual([]);
    // A leading dot is "under this domain", and the domain itself counts.
    expect(check({ url: "https://example.com/" }, { url: { host: [".example.com"] } })).toEqual([]);
    expect(check({ url: "https://notexample.com/" }, { url: { host: [".example.com"] } })).toHaveLength(1);
  });

  it("ignores case and trailing dots, which resolve to the same host", () => {
    expect(check({ url: "https://API.Example.COM/" }, { url: { host: ["api.example.com"] } })).toEqual([]);
    expect(check({ url: "https://api.example.com./" }, { url: { host: ["api.example.com"] } })).toEqual([]);
  });

  it("refuses something that is not a URL at all", () => {
    expect(check({ url: "api.example.com" }, { url: { host: ["api.example.com"] } })).toHaveLength(1);
    expect(check({ url: 7 }, { url: { host: ["api.example.com"] } })).toHaveLength(1);
  });

  it("refuses a scheme that is not http or https", () => {
    // `file:` and `javascript:` have no host to bound, and a bound that
    // passes them is a bound that is not doing its job.
    expect(check({ url: "file:///etc/shadow" }, { url: { host: ["api.example.com"] } })).toHaveLength(1);
    expect(check({ url: "javascript:alert(1)" }, { url: { host: ["api.example.com"] } })).toHaveLength(1);
  });
});

describe("a within bound in a policy file", () => {
  it("must be absolute, because a relative one has no stated base", async () => {
    const { parsePolicy } = await import("../src/policy.js");
    const policy = (within: string) => () =>
      parsePolicy({
        version: 1,
        defaults: { mode: "approve-writes" },
        rules: [{ id: "fs", match: "write_file", effect: "write", decision: "allow", args: { path: { within } } }],
        approvals: { mode: "cli", store_path: "/tmp/a.sqlite" },
        audit: { path: "/tmp/a.jsonl" }
      });

    /*
     * The gateway is started by whatever launches it, from whatever directory
     * that happens to be. A relative bound would therefore mean a different
     * directory on different machines, and the one thing a bound must be is
     * the same everywhere it is read.
     */
    expect(policy("./data")).toThrow(/absolute/);
    expect(policy("data")).toThrow(/absolute/);
    expect(policy("/srv/project")).not.toThrow();
  });
});
