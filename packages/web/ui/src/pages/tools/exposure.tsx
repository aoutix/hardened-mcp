import { useState } from "react";
import { api, type ServerProtection, type ToolProtection } from "../../api";
import { decisionLabel } from "../../copy";
import { Button, Dialog, useToast } from "../../kit";
import { effectOf, errorText } from "./model";

/**
 * Why the turn-off switch cannot be used right now, or null when it can.
 *
 * The switch names a tool, and a name read from a list no running gateway
 * confirms could write a row that looks like protection and guards nothing.
 * The server refuses that with a 422; this says the same thing before anyone
 * clicks, in words.
 */
export function switchBlockedReason(protection: ServerProtection | null): string | null {
  if (!protection) return null;
  if (protection.surface.neverPublished)
    return "This toolbox hasn't reported its tools yet. Start it once, then you can turn tools off here.";
  if (!protection.surface.live)
    return "The toolbox isn't running, so this list can't be confirmed as current. Start the toolbox to turn tools on or off.";
  return null;
}

/**
 * The turn-off switch, shared by the list and the drawer so the one
 * confirmation rule lives in one place.
 *
 * Turning a tool off only narrows what your AI can reach, so it goes through
 * at once. Turning one that changes or deletes things back on hands it back to
 * the normal rules, which is worth one pause that says where it lands.
 */
export function useExposure(opts: {
  serverId: string;
  tenant: string | null;
  protection: ServerProtection | null;
  onChanged: () => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<{ tool: ToolProtection; reason: string } | null>(null);
  const blocked = switchBlockedReason(opts.protection);

  async function apply(tool: ToolProtection, disabled: boolean, reason: string): Promise<boolean> {
    setBusy(tool.name);
    try {
      const res = await api.setExposure(opts.serverId, tool.name, disabled, reason, opts.tenant);
      toast.show(
        "ok",
        disabled
          ? `${tool.name} is turned off. Your AI can't see it or use it.`
          : `${tool.name} is back on. The normal rules decide what it may do.`
      );
      if (res.warning) toast.show("warn", errorText(res.warning));
      opts.onChanged();
      return true;
    } catch (err) {
      toast.show("bad", `${tool.name} was not changed. ${errorText(err)}`);
      return false;
    } finally {
      setBusy(null);
    }
  }

  function set(tool: ToolProtection, disabled: boolean, reason = "") {
    const effect = effectOf(tool);
    if (!disabled && (effect === "write" || effect === "destructive")) {
      setConfirming({ tool, reason });
      return;
    }
    void apply(tool, disabled, reason);
  }

  const c = confirming;
  const landsOn = c
    ? c.tool.verdict.kind === "allow"
      ? "run freely, without asking anyone"
      : c.tool.verdict.kind === "approve"
        ? "ask you first every time"
        : "still be blocked"
    : "";

  const dialog = (
    <Dialog
      open={c !== null}
      onClose={() => setConfirming(null)}
      title={c ? `Turn ${c.tool.name} back on?` : ""}
      description="Turning a tool on doesn't allow it. It goes back to following your normal rules."
      footer={
        <>
          <Button variant="secondary" onClick={() => setConfirming(null)}>
            Keep it off
          </Button>
          <Button
            variant="primary"
            icon="power"
            loading={busy === c?.tool.name}
            onClick={async () => {
              if (!c) return;
              if (await apply(c.tool, false, c.reason)) setConfirming(null);
            }}
          >
            Turn tool on
          </Button>
        </>
      }
    >
      {c && (
        <div className="space-y-3 text-[14px] text-muted">
          <p>
            This tool {effectOf(c.tool) === "destructive" ? "deletes things" : "makes changes"}. Under your rules
            today it would <strong className="text-ink">{landsOn}</strong> ({decisionLabel(c.tool.verdict.kind)}).
          </p>
          <p>The change is written to the activity log and takes effect on the next call.</p>
        </div>
      )}
    </Dialog>
  );

  return {
    /** null when the switch may be used; otherwise why not. */
    blocked,
    busy: (name: string) => busy === name,
    set,
    dialog
  };
}

export type ExposureControl = ReturnType<typeof useExposure>;
