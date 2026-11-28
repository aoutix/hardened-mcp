import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EgressDenied, EgressGuard, SecretMissing, UPSTREAM_PROBLEM_CODES, parsePolicy } from "hmcp-core";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UpstreamSchema, type Upstream } from "../src/config.js";
import { NeedsSignIn } from "../src/contracts.js";
import { UpstreamConnection } from "../src/upstream.js";
import {
  UpstreamExited,
  UpstreamSseOnly,
  UpstreamTimeout,
  classifyUpstreamError,
  scrub
} from "../src/upstream-errors.js";

/**
 * Every code the console has words for is reachable from a real-shaped
 * failure. Most cases build the error the way the SDK, Node or the egress
 * guard actually throws it; the spawn cases go through a real spawn, because
 * a missing cwd and a missing command produce the same error and the
 * classifier has to tell them apart from the outside.
 */
const stdio = (over: Partial<Record<string, unknown>> = {}): Upstream =>
  UpstreamSchema.parse({ name: "s", transport: "stdio", command: "npx", args: ["-y", "pkg"], ...over });
const http = (over: Partial<Record<string, unknown>> = {}): Upstream =>
  UpstreamSchema.parse({ name: "h", transport: "http", url: "https://mcp.example.com/mcp", ...over });

const withCode = (message: string, code: string, extra: Record<string, unknown> = {}): Error =>
  Object.assign(new Error(message), { code, ...extra });

const guard = () =>
  new EgressGuard(parsePolicy({ version: 1, defaults: { mode: "read-only" }, egress: { allow: ["x.example"] } }).egress);

describe("classifyUpstreamError", () => {
  const seen = new Set<string>();
  const check = (problem: { code: string }, code: string) => {
    expect(problem.code).toBe(code);
    seen.add(code);
  };

  it("runtime-missing: a known runtime that is not installed, with which one", () => {
    const p = classifyUpstreamError(withCode("spawn npx ENOENT", "ENOENT", { syscall: "spawn npx" }), stdio());
    check(p, "runtime-missing");
    expect(p.detail?.runtime).toBe("npx");
    for (const [command, runtime] of [["uvx", "uvx"], ["docker", "docker"], ["python3", "python"], ["/usr/bin/node", "node"]]) {
      const q = classifyUpstreamError(withCode(`spawn ${command} ENOENT`, "ENOENT"), stdio({ command }));
      expect(q.detail?.runtime).toBe(runtime);
    }
  });

  it("command-not-found: any other program, through a real spawn", async () => {
    const spec = stdio({ command: "/definitely/not/here-hmcp" });
    const err = await UpstreamConnection.connect(spec, guard()).catch((e: unknown) => e);
    const p = classifyUpstreamError(err, spec);
    check(p, "command-not-found");
    expect(p.detail?.command).toBe("/definitely/not/here-hmcp");
  });

  it("folder-missing: a cwd that is gone, even though Node blames the command", async () => {
    const spec = stdio({ command: process.execPath, args: ["-e", "1"], cwd: "/no/such/folder/hmcp" });
    const err = await UpstreamConnection.connect(spec, guard()).catch((e: unknown) => e);
    const p = classifyUpstreamError(err, spec);
    check(p, "folder-missing");
    expect(p.detail?.path).toBe("/no/such/folder/hmcp");
  });

  it("folder-missing: a folder argument that is gone, when the server quits over it", () => {
    const spec = stdio({ args: ["-y", "@modelcontextprotocol/server-filesystem", "/no/such/projects"] });
    const p = classifyUpstreamError(new UpstreamExited("s", 1, ["Error: ENOENT /no/such/projects"]), spec);
    check(p, "folder-missing");
    expect(p.detail?.path).toBe("/no/such/projects");
  });

  it("an argument that exists, or a file the server may create, is not blamed", () => {
    const dir = mkdtempSync(join(tmpdir(), "hmcp-classify-"));
    const spec = stdio({ args: [dir, join(dir, "new.db")] });
    expect(classifyUpstreamError(new UpstreamExited("s", 1, []), spec).code).toBe("exited");
  });

  it("runtime-not-running: docker present but its daemon is not", () => {
    const p = classifyUpstreamError(
      new UpstreamExited("s", 125, ["docker: Cannot connect to the Docker daemon at unix:///var/run/docker.sock."]),
      stdio({ command: "docker", args: ["run", "-i", "--rm", "img"] })
    );
    check(p, "runtime-not-running");
    expect(p.detail?.runtime).toBe("docker");
  });

  it("runtime-not-running: the wordings current Docker CLIs print (R3: 29.x)", () => {
    const recorded = [
      // Docker CLI 29.5.3 on macOS with Docker Desktop closed.
      "failed to connect to the docker API at unix:///var/run/docker.sock; check if the path is correct and if the daemon is running: dial unix /var/run/docker.sock: connect: no such file or directory",
      "docker: Cannot connect to the Docker daemon at unix:///Users/me/.docker/run/docker.sock. Is the docker daemon running?",
      "error during connect: Head \"http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/_ping\": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.",
      "failed to connect to the docker API at npipe:////./pipe/docker_engine; check if the path is correct and if the daemon is running: open //./pipe/docker_engine: The system cannot find the file specified."
    ];
    for (const line of recorded) {
      const p = classifyUpstreamError(new UpstreamExited("s", 1, [line]), stdio({ command: "/usr/local/bin/docker", args: ["run", "-i", "--rm", "img"] }));
      expect(p.code, line).toBe("runtime-not-running");
      expect(p.detail?.runtime).toBe("docker");
    }
    // Through the SDK's "Connection closed" with the tail passed separately, as the probe does.
    const viaTail = classifyUpstreamError(new Error("MCP error -32000: Connection closed"), stdio({ command: "docker", args: ["run", "img"] }), [recorded[0]!]);
    expect(viaTail.code).toBe("runtime-not-running");
  });

  it("timeout: leaves out the log's advice to run programs or edit gateway.yaml (UT6)", () => {
    const p = classifyUpstreamError(
      new UpstreamTimeout(
        'upstream "s" did not finish connecting within 20000ms (connect_timeout_ms). It was started as: sleep 600. Run that by hand to see what it is waiting for -- a credential prompt and a missing argument both look like this. Raise connect_timeout_ms if it is merely slow, or remove it from gateway.yaml to start without it.',
        "s",
        20000
      ),
      stdio({ command: "sleep", args: ["600"] })
    );
    expect(p.code).toBe("timeout");
    expect(p.message).not.toMatch(/by hand|gateway\.yaml|Raise/);
    expect(p.message).toMatch(/did not finish connecting/);
  });

  it("never repeats a name and password or a key-named query value from an address (R2 P3)", () => {
    const url = "https://user:sk_live_R2typedKEY_0123456789@127.0.0.1:1/mcp?api_key=abc123secret&x=1";
    const p = classifyUpstreamError(
      new EgressDenied(`upstream "urlk" at ${url} is not permitted by egress policy: credentials embedded in the URL are refused`, "host"),
      http({ url: "https://127.0.0.1:1/mcp" })
    );
    expect(p.message).not.toContain("sk_live_R2typedKEY");
    expect(p.message).not.toContain("abc123secret");
    expect(p.message).toContain("https://127.0.0.1:1/mcp");
  });

  it("secret-missing and needs-sign-in name the key, never a value", () => {
    const a = classifyUpstreamError(new SecretMissing("github_token"), stdio());
    check(a, "secret-missing");
    expect(a.detail?.secret).toBe("github_token");
    const b = classifyUpstreamError(new NeedsSignIn("notion", "invalid_grant"), http());
    check(b, "needs-sign-in");
    expect(b.detail?.secret).toBe("notion");
  });

  it("auth-rejected: 401 and 403", () => {
    const a = classifyUpstreamError(new StreamableHTTPError(401, "Error POSTing to endpoint: nope"), http());
    check(a, "auth-rejected");
    expect(a.detail?.status).toBe(401);
    expect(classifyUpstreamError(new StreamableHTTPError(403, "forbidden"), http()).detail?.status).toBe(403);
  });

  it("timeout", () => {
    check(classifyUpstreamError(new UpstreamTimeout("slow", "s", 10), stdio()), "timeout");
  });

  it("egress-refused, and the egress guard's own DNS and network failures", () => {
    const p = classifyUpstreamError(new EgressDenied("host not in egress.allow", "host"), http());
    check(p, "egress-refused");
    expect(p.detail?.host).toBe("mcp.example.com");
    expect(classifyUpstreamError(new EgressDenied("DNS lookup failed", "dns"), http()).code).toBe("network");
  });

  it("network: refused, unknown host, reset -- through a cause chain", () => {
    for (const code of ["ENOTFOUND", "ECONNREFUSED", "ECONNRESET"]) {
      const err = new TypeError("fetch failed", { cause: withCode(`connect ${code}`, code) });
      check(classifyUpstreamError(err, http()), "network");
    }
  });

  it("tls", () => {
    const err = new TypeError("fetch failed", { cause: withCode("self-signed certificate", "DEPTH_ZERO_SELF_SIGNED_CERT") });
    check(classifyUpstreamError(err, http()), "tls");
  });

  it("exited: with the exit code and the last lines", () => {
    const p = classifyUpstreamError(new UpstreamExited("s", 3, ["starting", "fatal: bad config"]), stdio());
    check(p, "exited");
    expect(p.detail?.exitCode).toBe(3);
    expect(p.detail?.stderrTail).toEqual(["starting", "fatal: bad config"]);
  });

  it("not-mcp: a web page, or nothing at the path", () => {
    check(classifyUpstreamError(new StreamableHTTPError(-1, "Unexpected content type: text/html"), http()), "not-mcp");
    expect(classifyUpstreamError(new StreamableHTTPError(404, "Error POSTing to endpoint: Not Found"), http()).code).toBe(
      "not-mcp"
    );
    expect(classifyUpstreamError(new StreamableHTTPError(405, "Method Not Allowed"), http()).detail?.status).toBe(405);
  });

  it("sse-only", () => {
    check(classifyUpstreamError(new UpstreamSseOnly("https://mcp.example.com/sse"), http()), "sse-only");
  });

  it("unknown, for anything else", () => {
    check(classifyUpstreamError(new Error("something odd"), stdio()), "unknown");
  });

  it("covered every code", () => {
    expect([...seen].sort()).toEqual([...UPSTREAM_PROBLEM_CODES].sort());
  });
});

describe("secret values stay out of a problem", () => {
  it("scrubs literal env values and resolved keys from the message and the tail", () => {
    const spec = stdio({ env: { API_KEY: "sk-literal-abcdef", DEBUG: "1" } });
    const p = classifyUpstreamError(
      new UpstreamExited("s", 1, ["using sk-literal-abcdef", "token ghp_RESOLVED", "level 1"]),
      spec,
      [],
      { redact: ["ghp_RESOLVED"] }
    );
    const all = JSON.stringify(p);
    expect(all).not.toContain("sk-literal-abcdef");
    expect(all).not.toContain("ghp_RESOLVED");
    // Short literals are not credentials and are not mangled.
    expect(p.detail?.stderrTail).toContain("level 1");
  });

  it("scrub replaces longest values first", () => {
    expect(scrub("abcdefgh-ij", ["abcdefgh", "abcdefgh-ij"])).toBe("[redacted]");
  });
});
