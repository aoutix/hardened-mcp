import {
  ApprovalStore,
  contractDigest,
  describeContractChange,
  TOOL_CHANGED_RULE,
  type ToolContract
} from "hmcp-core";
import { openGateway } from "./open.js";

/**
 * The operator's side of pinning: what changed, and saying it is fine.
 *
 * Without `accept`, a reported change can only be silenced by letting the
 * gateway record it quietly on the next start, which would mean a reviewer
 * could never say "I looked at this and it is all right" in a way that is
 * written down. With `on_tool_change: deny` it is also the only way to get a
 * changed tool served again.
 */

export class PinCommandError extends Error {}

export interface PinCommandOptions {
  readonly config: string;
  readonly action: "list" | "accept";
  readonly tool?: string | undefined;
  /** Accept every changed tool at once. */
  readonly all?: boolean | undefined;
  readonly by?: string | undefined;
  readonly json?: boolean | undefined;
  readonly write: (line: string) => void;
}

export async function runPinCommand(options: PinCommandOptions): Promise<void> {
  const { write } = options;
  const opened = openGateway(options.config);
  const { gateway, config, policy, base } = opened;
  const component = `gateway:${config.name}`;
  try {
    /*
     * Connecting is what makes this honest: the comparison is against what
     * the servers advertise now, not against a cached list. It also means the
     * pin check has just run, so `changedTools()` is this moment's answer.
     */
    await gateway.connectUpstreams();
    const changed = gateway.changedTools();
    const store = new ApprovalStore(policy.approvals.store_path, base);

    try {
      if (options.action === "list") {
        if (options.json) {
          write(JSON.stringify({ changed, pins: store.listPins(component) }, null, 2));
          return;
        }
        if (changed.length === 0) {
          write("Every tool matches what this gateway last saw it advertise.");
          write(`${store.listPins(component).length} tool(s) pinned.`);
          return;
        }
        write(`${changed.length} tool(s) advertise something different from what was pinned:`);
        write("");
        for (const entry of changed) {
          write(`  ${entry.localName}`);
          write(`    pinned ${new Date(entry.pinnedAt).toISOString()}`);
          write(`    was ${entry.was.slice(0, 16)}…  now ${entry.digest.slice(0, 16)}…`);
        }
        write("");
        write(`The audit log carries one ${TOOL_CHANGED_RULE} record per change, naming which part changed.`);
        write("Review them, then accept what is right: hmcp-gateway pin accept <tool>");
        return;
      }

      /*
       * Accepting takes the digest from this process's own look at the
       * upstream rather than from an argument. A reviewer who could pass a
       * digest could accept a contract they had never seen.
       */
      const targets = options.all
        ? [...gateway.inventory()]
        : gateway.inventory().filter((t: { localName: string }) => t.localName === options.tool);

      if (!options.all && options.tool === undefined) {
        throw new PinCommandError("say which tool to accept, or pass --all.");
      }
      if (targets.length === 0) {
        throw new PinCommandError(
          `this gateway does not serve a tool called "${options.tool}". ` +
            `hmcp-gateway pin list shows what changed.`
        );
      }

      let accepted = 0;
      for (const entry of targets) {
        const contract: ToolContract = {
          effect: entry.effect ?? null,
          description: entry.tool.description,
          inputSchema: entry.tool.inputSchema,
          annotations: entry.tool.annotations ?? null
        };
        const written = store.acceptPin(
          component,
          entry.localName,
          contractDigest(contract),
          options.by ?? "operator",
          Date.now(),
          contract
        );
        if (written) accepted++;
        const was = changed.find((c) => c.localName === entry.localName);
        write(
          was || written
            ? `Accepted ${entry.localName}: what it advertises now is what this gateway will expect.`
            : `Already pinned ${entry.localName} (it had not changed).`
        );
      }
      if (accepted > 0 && policy.on_tool_change === "deny") {
        write("");
        write("Restart the gateway for an accepted tool to be served again.");
      }
    } finally {
      store.close();
    }
  } finally {
    await gateway.close();
  }
}

/** For a caller that wants the change list without the printing. */
export function changeSummary(changed: readonly { localName: string }[]): string | undefined {
  if (changed.length === 0) return undefined;
  const names = changed.map((c) => c.localName);
  return (
    `${names.length} tool(s) advertise something different from what was pinned ` +
    `(${names.slice(0, 3).join(", ")}${names.length > 3 ? ", …" : ""}); hmcp-gateway pin list`
  );
}

export { describeContractChange };
