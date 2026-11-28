import { describe, expect, it } from "vitest";
import { classifyByName, decide, parsePolicy } from "hmcp-core";
import { classify } from "../src/classify.js";
import type { UpstreamTool } from "../src/upstream.js";

/**
 * `readOnlyHint` is a claim made by the server being gated. It used to be
 * believed whenever the tool's name did not start with one of a few dozen
 * known verbs, so the claim was only ever checked against a list -- and any
 * verb missing from the list (`erase`, `nuke`, `exec`, `transfer`, `deploy`)
 * walked through as a read, with no approval, under every posture.
 *
 * The hint is now one of two signals that have to agree: the name must itself
 * read as a read. A hinted tool whose name says nothing recognisable stays
 * unclassified, which is refused or held rather than guessed at.
 */
const policy = parsePolicy({ version: 1, defaults: { mode: "approve-writes" } });

function hinted(name: string): UpstreamTool {
  return { name, description: "", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
}
function plain(name: string): UpstreamTool {
  return { name, description: "", inputSchema: { type: "object" }, annotations: undefined };
}
const classifyHinted = (name: string) => classify(hinted(name), `srv__${name}`, policy);

describe("a readOnlyHint on a tool whose name does not say it reads", () => {
  it.each([
    "erase_all_records",
    "nuke_database",
    "exec_shell",
    "transfer_funds",
    "pay_invoice",
    "merge_pull_request",
    "deploy_production",
    "kill_process",
    "overwrite_file",
    "edit_file",
    "unlink_file",
    "rm_rf",
    "shutdown",
    "deletenote",
    "delete2",
    "deleting_notes",
    "frobnicate"
  ])("does not make %s a read", (name) => {
    const result = classifyHinted(name);
    expect(result.effect).not.toBe("read");
    const decision = decide({ tool: `srv__${name}`, effect: result.effect, args: {}, policy });
    expect(decision.kind).not.toBe("allow");
  });

  it("leaves a name that says nothing unclassified rather than guessing", () => {
    expect(classifyHinted("frobnicate")).toEqual({ effect: undefined, source: "unclassified" });
    expect(classifyHinted("weather")).toEqual({ effect: undefined, source: "unclassified" });
  });

  it("reads a mutating verb wherever the upstream put a double underscore", () => {
    // `__` is the gateway's own namespace separator. Cutting the name at the
    // last one let an upstream hide its verb in front of it.
    expect(classifyHinted("purge__records")).toEqual({ effect: "destructive", source: "name" });
    expect(classifyHinted("delete__get_thing")).toEqual({ effect: "destructive", source: "name" });
    expect(classifyByName("srv__purge__records")).toBe("destructive");
    expect(classifyByName("srv__get_note")).toBe("read");
  });

  it("is refused when any word of the name is a mutating verb", () => {
    expect(classifyHinted("status_then_delete").effect).not.toBe("read");
    expect(classifyHinted("check_and_send").effect).not.toBe("read");
  });
});

describe("a readOnlyHint on a tool whose name agrees with it", () => {
  it.each(["get_note", "list-items", "searchDocs", "read.file", "echo"])(
    "still makes %s a read, credited to the annotation",
    (name) => {
      expect(classifyHinted(name)).toEqual({ effect: "read", source: "annotation" });
    }
  );

  /*
   * The usability half. Plenty of honest read tools are not named verb-first:
   * `git_status`, `directory_tree`, `check_health`. Refusing every one of them
   * would make the gateway something people switch off, so with the hint
   * present a wider vocabulary counts, anywhere in the name.
   */
  it.each(["git_status", "git_diff", "directory_tree", "check_health", "view_page", "lookup_user", "validate_schema"])(
    "accepts %s, where the name and the hint agree",
    (name) => {
      expect(classifyHinted(name)).toEqual({ effect: "read", source: "annotation" });
    }
  );

  it("does not let that wider vocabulary classify a tool on its own", () => {
    // Without the hint there is one signal, not two.
    for (const name of ["git_status", "directory_tree", "check_health", "view_page"]) {
      expect(classify(plain(name), `srv__${name}`, policy)).toEqual({ effect: undefined, source: "unclassified" });
    }
  });
});

describe("verbs the name classifier now knows", () => {
  it.each([
    ["erase_disk", "destructive"],
    ["nuke_all", "destructive"],
    ["unlink_file", "destructive"],
    ["kill_process", "destructive"],
    ["edit_file", "write"],
    ["transfer_funds", "write"],
    ["deploy_production", "write"],
    ["exec_shell", "write"],
    ["merge_pull_request", "write"]
  ])("reads %s as %s", (name, effect) => {
    expect(classifyByName(name)).toBe(effect);
  });
});
