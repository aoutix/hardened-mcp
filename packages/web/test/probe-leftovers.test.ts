import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { MAX_CACHED_PROBES, clearProbes, recallProbe, rememberProbe, sweepTestLeftovers } from "../src/model/probe.js";

/*
 * R2: a console killed during Test it left the typed key in a scratch file and
 * the server running; a loop of tests grew the result cache without limit.
 */
describe("crash leftovers", () => {
  const base = () => mkdtempSync(join(tmpdir(), "hmcp-sweep-"));
  const deadPid = () => {
    const p = spawn(process.execPath, ["-e", "0"]);
    return new Promise<number>((done) => p.on("exit", () => done(p.pid!)));
  };

  it("removes a scratch folder whose console is gone, with its key file", async () => {
    const dir = base();
    const left = join(dir, "hmcp-test-it-AbC123");
    mkdirSync(left);
    writeFileSync(join(left, "secrets.json"), '{"secrets":{"x":{"value":"sk_live_KEY"}}}');
    writeFileSync(join(left, "owner"), String(await deadPid()));
    const out = sweepTestLeftovers({ dir });
    expect(out.removed).toEqual([left]);
    expect(existsSync(left)).toBe(false);
  });

  it("leaves a running console's fresh test alone, and removes an old one", () => {
    const dir = base();
    const mine = join(dir, "hmcp-probe-Xyz789");
    mkdirSync(mine);
    writeFileSync(join(mine, "owner"), String(process.pid));
    const other = join(dir, "hmcp-test-it-Qwe456");
    mkdirSync(other);
    writeFileSync(join(other, "owner"), String(process.ppid)); // alive, not us
    expect(sweepTestLeftovers({ dir }).removed).toEqual([]);
    const past = (Date.now() - 10 * 60_000) / 1000;
    utimesSync(other, past, past);
    expect(sweepTestLeftovers({ dir }).removed).toEqual([other]);
    expect(existsSync(mine)).toBe(true);
    // Something that only looks similar is never touched.
    mkdirSync(join(dir, "hmcp-test-it-keep-me-please"));
    utimesSync(join(dir, "hmcp-test-it-keep-me-please"), past, past);
    expect(sweepTestLeftovers({ dir }).removed).toEqual([]);
  });

  it("stops the orphaned server the test recorded, and only that one", async () => {
    if (process.platform === "win32") return;
    const dir = base();
    const left = join(dir, "hmcp-probe-Orph01");
    mkdirSync(left);
    writeFileSync(join(left, "owner"), String(await deadPid()));
    // An orphan: started detached through a shell that exits at once.
    const pidText = execFileSync("sh", ["-c", `${process.execPath} -e "setTimeout(()=>{},60000)" >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).trim();
    const pid = Number(pidText);
    await new Promise((r) => setTimeout(r, 300));
    const lstart = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    writeFileSync(join(left, "children"), `${pid}\t${lstart}\n99999999\tMon Jan  1 00:00:00 2001\n`);
    const out = sweepTestLeftovers({ dir });
    try {
      expect(out.stopped).toEqual([pid]);
    } finally {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* stopped */
      }
    }
  });

  it("stops the real server under an orphaned wrapper command too, and nothing with a live parent (R2 N1, round 3)", async () => {
    if (process.platform === "win32") return;
    const dir = base();
    const left = join(dir, "hmcp-probe-Wrap01");
    mkdirSync(left);
    writeFileSync(join(left, "owner"), String(await deadPid()));
    // An orphaned wrapper (`sh -c "server & wait"`) whose server is its own child.
    const wrapper = Number(
      execFileSync("sh", ["-c", `sh -c '${process.execPath} -e "setTimeout(()=>{},60000)" & wait' >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).trim()
    );
    await new Promise((r) => setTimeout(r, 400));
    const server = Number(execFileSync("pgrep", ["-P", String(wrapper)], { encoding: "utf8" }).trim().split(/\s+/)[0]);
    // A recorded process whose parent is alive and not recorded (this test runner's own child) is left alone.
    const bystander = spawn(process.execPath, ["-e", "setTimeout(()=>{},60000)"]);
    await new Promise((r) => setTimeout(r, 200));
    const lstart = (pid: number) => execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
    writeFileSync(join(left, "children"), [wrapper, server, bystander.pid!].map((p) => `${p}\t${lstart(p)}`).join("\n") + "\n");
    const out = sweepTestLeftovers({ dir });
    try {
      expect(out.stopped.sort()).toEqual([wrapper, server].sort());
      expect(bystander.exitCode).toBeNull();
    } finally {
      for (const pid of [wrapper, server]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* stopped */
        }
      }
      bystander.kill("SIGKILL");
    }
  });
});

describe("the Test it result cache", () => {
  it("keeps at most MAX_CACHED_PROBES results, dropping the oldest", () => {
    clearProbes();
    const ids: string[] = [];
    for (let i = 0; i < MAX_CACHED_PROBES + 5; i++) {
      ids.push(
        rememberProbe({
          gatewayId: null,
          draft: {} as never,
          values: {},
          materialized: {} as never,
          outcome: { ok: true, tools: [], resources: 0, prompts: 0, findings: [], elapsedMs: 0 }
        }).probeId
      );
    }
    expect(recallProbe(ids[0]!)).toBeUndefined();
    expect(recallProbe(ids[4]!)).toBeUndefined();
    expect(recallProbe(ids[5]!)).toBeDefined();
    expect(recallProbe(ids.at(-1)!)).toBeDefined();
    clearProbes();
  });
});
