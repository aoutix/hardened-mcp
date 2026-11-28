import { createHash } from "node:crypto";
import { canonicalJson } from "./canonical.js";
import type { Effect } from "./policy.js";

/**
 * What a server advertised the last time this gateway looked.
 *
 * A tool is not a fixed thing. The same name can come back with a different
 * description, a wider schema, or an annotation it did not have before -- and
 * a description is read by the model as instructions, which makes changing it
 * the whole of the "rug pull": be harmless while being wrapped, become
 * something else afterwards. The injection scan catches text that looks like
 * an instruction. It cannot catch a tool that was honest yesterday.
 *
 * Nothing detects that from a single listing, so the previous one is written
 * down and compared. A pin is per gateway, because two gateways may front
 * different servers under the same tool name, and it survives a restart,
 * which is the only condition under which it is worth anything at all.
 */

/**
 * The rule id on the audit record for a tool whose advertised contract
 * changed. A structural finding of this gateway's own, like HMCP005 for
 * injected text, so a reader can search for it.
 */
export const TOOL_CHANGED_RULE = "HMCP011";

/**
 * The rule id for a finding in what a tool *returned*, as opposed to what it
 * advertised. Separate from HMCP005 so a reader can tell the two apart: one
 * is about the server, the other about whatever the server was asked to
 * fetch.
 */
export const RESULT_SCAN_RULE = "HMCP012";

export const TOOL_PIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS tool_pins (
  component  TEXT NOT NULL,
  tool       TEXT NOT NULL,
  digest     TEXT NOT NULL,
  /*
   * The contract itself, canonicalised, so a change can be described rather
   * than merely detected. Two digests tell a reviewer nothing they can act
   * on, and "the description changed" tells them where to look. One version
   * only: this is a pin, not a history of every wording an upstream ever had.
   */
  contract   TEXT,
  pinned_at  INTEGER NOT NULL,
  pinned_by  TEXT NOT NULL,
  PRIMARY KEY (component, tool)
)
`;

/** The parts of a tool that the model is told, and that a pin covers. */
export interface ToolContract {
  readonly effect: Effect | null;
  /** The upstream's own text, before any rewriting: the pin is on what it said. */
  readonly description: string;
  readonly inputSchema: unknown;
  readonly annotations: unknown;
}

/**
 * A stable digest of one tool's advertised contract.
 *
 * Canonicalised first, because a server that serialises its schema in a
 * different key order between releases has not changed anything, and a pin
 * that reported that would be noise -- and a warning nobody reads protects
 * nothing.
 */
export function contractDigest(contract: ToolContract): string {
  return createHash("sha256")
    .update(
      canonicalJson({
        effect: contract.effect ?? null,
        description: contract.description,
        inputSchema: contract.inputSchema ?? null,
        annotations: contract.annotations ?? null
      })
    )
    .digest("hex");
}

export type PinOutcome =
  | { readonly kind: "first-seen" }
  | { readonly kind: "unchanged" }
  | {
      readonly kind: "changed";
      readonly was: string;
      /** The contract as it was pinned, when this build recorded it. */
      readonly wasContract: ToolContract | undefined;
      readonly pinnedAt: number;
      readonly pinnedBy: string;
    };

/**
 * Which parts of a contract differ, for a reader.
 *
 * Two digests tell a reviewer nothing they can act on. "description" and
 * "input schema" tell them where to look, and whether to care.
 */
export function describeContractChange(before: ToolContract, after: ToolContract): string[] {
  const parts: string[] = [];
  if (before.effect !== after.effect) parts.push("effect");
  if (before.description !== after.description) parts.push("description");
  if (canonicalJson(before.inputSchema ?? null) !== canonicalJson(after.inputSchema ?? null)) {
    parts.push("input schema");
  }
  if (canonicalJson(before.annotations ?? null) !== canonicalJson(after.annotations ?? null)) {
    parts.push("annotations");
  }
  return parts;
}

/**
 * Changes a running gateway is holding, published so the console can review
 * them.
 *
 * `checkPins` finds a changed contract in the gateway's own memory, and until
 * this table existed that was the only place the finding lived outside the
 * audit log. The console is a different process and never speaks MCP to an
 * upstream, so it had no way to show *what* changed or to accept it without a
 * terminal. The gateway now writes what it found here, beside its inventory,
 * and replaces the set wholesale each time it publishes.
 *
 * The contract a reviewer accepts is the one stored in this row -- the
 * gateway's own look at the upstream -- never one a client supplies. Both
 * contracts are kept because under `on_tool_change: warn` the pin has already
 * advanced, so the previous text exists nowhere else.
 */
export const TOOL_CHANGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS tool_changes (
  component     TEXT NOT NULL,
  tool          TEXT NOT NULL,
  pid           INTEGER NOT NULL,
  digest        TEXT NOT NULL,
  contract      TEXT NOT NULL,
  was_digest    TEXT NOT NULL,
  was_contract  TEXT,
  pinned_at     INTEGER NOT NULL,
  pinned_by     TEXT NOT NULL,
  withheld      INTEGER NOT NULL,
  detected_at   INTEGER NOT NULL,
  PRIMARY KEY (component, tool)
);
`;

/** One changed tool, as a gateway hands it to the store. */
export interface ToolChangeInput {
  readonly tool: string;
  /** What the upstream advertises now. */
  readonly digest: string;
  readonly contract: ToolContract;
  /** The pin it was compared against. */
  readonly was: string;
  readonly wasContract: ToolContract | undefined;
  readonly pinnedAt: number;
  readonly pinnedBy: string;
  /** True when `on_tool_change: deny` took the tool off the menu. */
  readonly withheld: boolean;
}

/** One published change, as a reader gets it back. */
export interface ToolChangeRow {
  readonly component: string;
  readonly tool: string;
  readonly pid: number;
  readonly digest: string;
  readonly contract: ToolContract;
  readonly wasDigest: string;
  readonly wasContract: ToolContract | null;
  readonly pinnedAt: number;
  readonly pinnedBy: string;
  readonly withheld: boolean;
  readonly detectedAt: number;
}

/**
 * The audit rule id for a person accepting a changed contract. Distinct from
 * HMCP011, which is the gateway's finding: one record says the tool changed,
 * the other says who looked at it and said it was fine.
 */
export const PIN_ACCEPT_RULE = "pin.accept";

/** The `pinned_by` a gateway writes for itself, as against a person. */
export const GATEWAY_PINNER = "gateway";
