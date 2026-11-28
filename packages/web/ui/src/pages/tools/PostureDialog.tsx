import { useState } from "react";
import { api, type ServerProtection } from "../../api";
import { Banner, Button, Dialog, Icon, cx, useToast } from "../../kit";
import { STALE_TEXT, errorText, isStale, plainMessage } from "./model";

const CHOICES = [
  {
    value: "deny" as const,
    label: "Block them",
    hint: "A tool nobody has labelled can't run at all until someone says what it does.",
    icon: "x" as const
  },
  {
    value: "approve" as const,
    label: "Ask me first",
    hint: "Each call to an unlabelled tool waits for you to approve it, so a new tool is a question rather than a wall.",
    icon: "clock" as const
  }
];

/**
 * What happens to a tool nobody has labelled (`defaults.on_unclassified`).
 *
 * Nothing runs unasked under either choice, which is why the server takes this
 * without a loosening acknowledgement; the dialog still says so plainly.
 */
export function PostureDialog({
  open,
  serverId,
  tenant,
  protection,
  onClose,
  onSaved,
  onReload
}: {
  open: boolean;
  serverId: string;
  tenant: string | null;
  protection: ServerProtection;
  onClose: () => void;
  onSaved: () => void;
  onReload: () => void;
}) {
  const toast = useToast();
  const current = protection.onUnclassified === "approve" ? "approve" : "deny";
  const [value, setValue] = useState<"deny" | "approve">(current);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; stale: boolean } | null>(null);
  const write = protection.policyWrite;
  const count = protection.surface.unclassifiedCount;

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const res = await api.setUnclassifiedPosture(serverId, value, write.digest, tenant);
      toast.show(
        "ok",
        value === "approve"
          ? "Unlabelled tools now ask you first. The toolbox applies this within about a second."
          : "Unlabelled tools are now blocked. The toolbox applies this within about a second."
      );
      if (res.warning) toast.show("warn", plainMessage(res.warning));
      onSaved();
      onClose();
    } catch (err) {
      setError({ text: isStale(err) ? STALE_TEXT : errorText(err), stale: isStale(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="What happens to unlabelled tools"
      description={
        <>
          A tool is unlabelled when nobody has said whether it looks, makes changes or deletes.{" "}
          {count > 0
            ? `${count === 1 ? "One tool on this toolbox is" : `${count} tools on this toolbox are`} unlabelled right now.`
            : "Every tool on this toolbox is labelled right now, so this only affects tools that appear later."}
        </>
      }
      width={560}
      footer={
        <>
          {error?.stale && (
            <Button
              variant="ghost"
              icon="refresh"
              className="mr-auto"
              onClick={() => {
                setError(null);
                onReload();
              }}
            >
              Reload
            </Button>
          )}
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="primary" onClick={() => void save()} disabled={!write.ok || value === current} loading={busy}>
            Save setting
          </Button>
        </>
      }
    >
      <div className="space-y-4 text-[14px]">
        <div role="radiogroup" aria-label="What happens to unlabelled tools" className="space-y-2">
          {CHOICES.map((c) => {
            const on = value === c.value;
            return (
              <label
                key={c.value}
                className={cx(
                  "flex cursor-pointer gap-3 rounded-[18px] border-[1.5px] p-4 transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-[var(--focus)]",
                  on ? "border-primary bg-ok-tint" : "border-line hover:border-[var(--soft)]"
                )}
              >
                <input
                  type="radio"
                  name="unlabelled"
                  checked={on}
                  onChange={() => setValue(c.value)}
                  className="sr-only"
                />
                <Icon name={c.icon} size={20} strokeWidth={2} className={cx("mt-0.5 shrink-0", on ? "text-ok" : "text-soft")} />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 font-semibold">
                    {c.label}
                    {c.value === current && <span className="text-[12px] font-medium text-soft">current setting</span>}
                  </span>
                  <span className="mt-0.5 block text-[13px] text-soft">{c.hint}</span>
                </span>
              </label>
            );
          })}
        </div>
        <p className="text-[13px] text-soft">
          Either way, nothing unlabelled runs without you. Labelling a tool, from its panel, is how it starts following
          your normal rules. <code className="font-mono text-[11.5px]">defaults.on_unclassified</code>
        </p>
        {!write.ok && (
          <Banner tone="warn" title="This toolbox's settings can't be changed from here">
            {plainMessage(write.why ?? "The settings file is not writable.")}
          </Banner>
        )}
        {error && (
          <p role="alert" className="text-[13.5px] font-medium text-bad">
            {error.text}
          </p>
        )}
      </div>
    </Dialog>
  );
}
