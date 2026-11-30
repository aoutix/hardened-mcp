import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startHarness, type Harness } from "./fixtures/onboarding-harness.js";
import { writeGatewayFixture } from "./fixtures/gateway.js";
import { nameInWords } from "../src/model/toolbox-label.js";

/*
 * A toolbox added from a settings file with the label left empty was titled
 * with its full file path ("/Users/…/gateways/main/gateway.yaml settings").
 * The name a person reads comes from the toolbox itself instead.
 */

let h: Harness;
beforeAll(async () => {
  h = await startHarness("toolbox-label");
});
afterAll(() => h.close());

const onDisk = () => JSON.parse(readFileSync(h.registryPath, "utf8")) as { servers: { id: string; label: string }[] };

describe("a toolbox's name in words", () => {
  it.each([
    ["main", "Main"],
    ["work-tools", "Work tools"],
    ["my_box", "My box"],
    ["  spaced--out__name ", "Spaced out name"],
    ["", ""]
  ])("%j reads as %j", (name, words) => {
    expect(nameInWords(name)).toBe(words);
  });
});

describe("adding a toolbox settings file with no label", () => {
  it("names it after the toolbox's own name, not its path", async () => {
    const gw = writeGatewayFixture(join(h.root, "gateways", "anything"), { name: "work-tools" });
    const r = await h.api("/api/v1/servers", "POST", { id: "named", kind: "gateway", config_path: gw.configPath });
    expect(r.status).toBe(200);
    expect(onDisk().servers.find((s) => s.id === "named")?.label).toBe("Work tools");
  });

  it("treats an empty label as no label", async () => {
    const gw = writeGatewayFixture(join(h.root, "gateways", "other"), { name: "main" });
    const r = await h.api("/api/v1/servers", "POST", { id: "blank", kind: "gateway", label: "  ", config_path: gw.configPath });
    expect(r.status).toBe(200);
    expect(onDisk().servers.find((s) => s.id === "blank")?.label).toBe("Main");
  });

  it("uses the folder's name when the settings file has no name of its own", async () => {
    const gw = writeGatewayFixture(join(h.root, "gateways", "home-lab"));
    writeFileSync(gw.configPath, readFileSync(gw.configPath, "utf8").replace(/^name: .*\n/m, ""));
    const r = await h.api("/api/v1/servers", "POST", { id: "unnamed", kind: "gateway", config_path: gw.configPath });
    expect(r.status).toBe(200);
    expect(onDisk().servers.find((s) => s.id === "unnamed")?.label).toBe("Home lab");
  });

  it("keeps a label the person typed", async () => {
    const gw = writeGatewayFixture(join(h.root, "gateways", "typed"), { name: "typed" });
    await h.api("/api/v1/servers", "POST", { id: "typed", kind: "gateway", label: "My laptop tools", config_path: gw.configPath });
    expect(onDisk().servers.find((s) => s.id === "typed")?.label).toBe("My laptop tools");
  });
});

describe("an entry saved earlier with its path as its label", () => {
  it("is listed under the toolbox's name, with the path beside it, and the file is left alone", async () => {
    const gw = writeGatewayFixture(join(h.root, "gateways", "main"), { name: "main" });
    const missing = join(h.root, "gateways", "gone-away", "gateway.yaml");
    const reg = onDisk();
    const stored = {
      ...reg,
      servers: [
        ...reg.servers,
        { id: "old", kind: "gateway", label: gw.configPath, config_path: gw.configPath, added_at: new Date().toISOString() },
        { id: "old-broken", kind: "gateway", label: missing, config_path: missing, added_at: new Date().toISOString() }
      ]
    };
    writeFileSync(h.registryPath, JSON.stringify(stored));
    const before = readFileSync(h.registryPath, "utf8");

    const list = (await h.api("/api/v1/servers")).json as { id: string; label: string; ok: boolean; configPath?: string }[];
    const old = list.find((s) => s.id === "old")!;
    expect(old.label).toBe("Main");
    expect(old.configPath).toBe(gw.configPath);
    // One that cannot be read still gets a name, from its folder.
    const broken = list.find((s) => s.id === "old-broken")!;
    expect(broken.ok).toBe(false);
    expect(broken.label).toBe("Gone away");
    expect(broken.configPath).toBe(missing);

    expect(readFileSync(h.registryPath, "utf8")).toBe(before);
  });
});
