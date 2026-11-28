import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { startHarness, type Harness } from "./fixtures/onboarding-harness.js";

/** The console's own settings, and the system routes beside them. */

let h: Harness;
beforeAll(async () => {
  h = await startHarness("settings");
});
afterAll(() => h.close());

describe("console settings", () => {
  it("starts from the defaults when there is no file", async () => {
    const { status, json } = await h.api("/api/v1/console/settings");
    expect(status).toBe(200);
    expect(json).toEqual({ version: 1, onboarding: { step: "welcome", done: [], dismissed: false }, registry: { enabled: true } });
  });

  it("saves a part and keeps the rest", async () => {
    let r = await h.api("/api/v1/console/settings", "PUT", { onboarding: { step: "computer", done: ["welcome"] } });
    expect(r.status).toBe(200);
    r = await h.api("/api/v1/console/settings", "PUT", { registry: { enabled: false } });
    expect(r.json).toEqual({ version: 1, onboarding: { step: "computer", done: ["welcome"], dismissed: false }, registry: { enabled: false } });
    const onDisk = JSON.parse(readFileSync(join(h.home, ".hmcp", "console.json"), "utf8"));
    expect(onDisk.registry.enabled).toBe(false);
  });

  it("refuses an unknown step", async () => {
    const r = await h.api("/api/v1/console/settings", "PUT", { onboarding: { step: "elsewhere" } });
    expect(r.status).toBe(422);
  });

  it("reads a broken file as the defaults", async () => {
    mkdirSync(join(h.home, ".hmcp"), { recursive: true });
    writeFileSync(join(h.home, ".hmcp", "console.json"), "{not json");
    const r = await h.api("/api/v1/console/settings");
    expect(r.json.onboarding.step).toBe("welcome");
  });
});

describe("system routes", () => {
  it("lists folders under home", async () => {
    mkdirSync(join(h.home, "Projects"), { recursive: true });
    const r = await h.api("/api/v1/fs/dirs");
    expect(r.status).toBe(200);
    expect(r.json.dirs.map((d: { name: string }) => d.name)).toContain("Projects");
    const missing = await h.api(`/api/v1/fs/dirs?path=${encodeURIComponent(join(h.home, "nope"))}`);
    expect(missing.status).toBe(404);
  });

  it("runs the machine check and finds the node running these tests", async () => {
    const r = await h.api("/api/v1/system/doctor");
    expect(r.status).toBe(200);
    const node = r.json.checks.find((c: { id: string }) => c.id === "node");
    expect(node.found).toBe(true);
    expect(existsSync(node.path)).toBe(true);
    expect(r.json.platform).toBe(process.platform);
  });
});
