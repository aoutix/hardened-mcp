import { useEffect, useRef, useState } from "react";
import { Banner, Button, Checkbox, Dialog, Icon, useToast } from "../../kit";
import { connectApi, type ConnectClient, type ConnectRevertResult } from "../../api/connect";
import { Path } from "./shared";
import { appName, errorText, plain, sentence } from "./words";

let keptResult: ConnectRevertResult | null = null;

/**
 * Undo a connection: put the app's own server list back the way it was before
 * the toolbox took over, from the backup made when it was connected.
 */
export function UndoConnection({
  client,
  projectDir,
  onClose,
  onDone
}: {
  client: ConnectClient | null;
  projectDir?: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [purge, setPurge] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ConnectRevertResult | null>(keptResult);
  const first = useRef(true);
  useEffect(() => {
    // The first render may be a remount showing a kept result; later client changes start afresh.
    if (first.current) {
      first.current = false;
      return;
    }
    if (client) {
      keptResult = null;
      setPurge(false);
      setError(null);
      setResult(null);
    }
  }, [client]);
  if (!client) return null;
  // The gateway list is reloaded only once the result has been read: reloading
  // it can remount the page, which would take the result away.
  const finish = () => {
    keptResult = null;
    onClose();
    onDone();
  };
  const app = appName(client.scope);

  const run = () => {
    setBusy(true);
    setError(null);
    connectApi
      .revert(client.scope, purge, client.projectScoped ? projectDir : undefined)
      .then((r) => {
        keptResult = r;
        setResult(r);
        toast.show("ok", `${client.label} no longer uses your toolbox.`);
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };

  if (result) {
    // Newer engines also say how the app's file came back and what still uses the toolbox.
    const extra = result as ConnectRevertResult & { fileRestored?: "bytes" | "removed" | "rewritten"; copyLeft?: string | null; stillUsedBy?: string[]; keysKept?: string[] };
    return (
      <Dialog
        open
        onClose={finish}
        title="Connection undone"
        description={`Restart ${app} so it uses its own server list again.`}
        width={580}
        footer={
          <Button variant="primary" onClick={finish}>
            Close
          </Button>
        }
      >
        <div className="flex flex-col gap-4 text-[14px]">
          <p>
            {extra.fileRestored === "bytes"
              ? `Your toolbox was taken out of ${app}, and its settings file is back exactly as it was before.`
              : extra.fileRestored === "removed"
                ? `Your toolbox was taken out of ${app}. Its settings file didn't exist before, so it was removed again.`
                : `Your toolbox was taken out of ${app}.`}
          </p>
          {result.restored.length > 0 ? (
            <Outcome title={`Servers given back to ${app}`} items={result.restored} />
          ) : (
            <p className="text-soft">{app}'s own servers were never moved, so they keep working as before.</p>
          )}
          {extra.copyLeft && (
            <Banner tone="warn" title="A copy of the old settings is kept">
              {app}'s settings file changed since it was connected, so a copy of it as it was is kept at <Path>{extra.copyLeft}</Path>.
              It holds the old values, including any keys that were written in it. Delete it once you no longer need it.
            </Banner>
          )}
          {extra.keysKept && extra.keysKept.length > 0 && (
            <p className="text-soft">
              Its keys stay in your locked keys ({extra.keysKept.join(", ")}). Remove them under Settings & help, Locked keys, if nothing else uses them.
            </p>
          )}
          {result.importedNote && <p className="text-soft">{sentence(plain(result.importedNote))}</p>}
          {extra.stillUsedBy && extra.stillUsedBy.length > 0 && (
            <p className="text-soft">Your toolbox was kept, because {extra.stillUsedBy.join(" and ")} still {extra.stillUsedBy.length === 1 ? "uses" : "use"} it.</p>
          )}
          {result.deleted.length > 0 && <Outcome title="Files deleted" items={result.deleted} paths />}
          {result.leftInPlace.length > 0 && <Outcome title="Files kept" items={result.leftInPlace} paths />}
          {result.refusedToDelete.length > 0 && (
            <Banner tone="warn" title="Some files were not deleted">
              <ul className="mt-1 space-y-1">
                {result.refusedToDelete.map((r) => (
                  <li key={r.path}>
                    <Path>{r.path}</Path> {sentence(plain(r.why))}
                  </li>
                ))}
              </ul>
            </Banner>
          )}
          {result.registryRemoved && <p className="text-soft">The toolbox was also removed from this console.</p>}
          {result.clientAllowRemoved && <p className="text-soft">The “Don't ask me twice” setting was removed from Claude Code.</p>}
          {result.clientAllowError && <Banner tone="warn">{sentence(plain(result.clientAllowError))}</Banner>}
          {result.warning && <Banner tone="warn">{sentence(plain(result.warning))}</Banner>}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      open
      onClose={onClose}
      tone="danger"
      dismissable={!busy}
      title={`Undo the connection for ${client.label}?`}
      description={`${app} goes back to reaching its servers directly, without your toolbox checking each call.`}
      width={580}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={busy}>
            Keep it connected
          </Button>
          <Button variant="danger" onClick={run} loading={busy}>
            Undo connection
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4 text-[14px]">
        <ul className="space-y-2 text-muted">
          <li className="flex gap-2">
            <Icon name="refresh" size={17} className="mt-0.5 shrink-0 text-soft" />
            The app's original server list is put back from the backup made when it was connected.
          </li>
          <li className="flex gap-2">
            <Icon name="file" size={17} className="mt-0.5 shrink-0 text-soft" />
            <span>
              The file changed is <Path>{client.path}</Path>
            </span>
          </li>
        </ul>
        <Checkbox
          checked={purge}
          onChange={setPurge}
          label="Also delete the toolbox's files"
          description="Its settings file and protection settings. Your rules and choices in them are lost. Leave this off to keep them for later. They are kept anyway while another app still uses the toolbox."
        />
        {error && (
          <Banner tone="danger" role="alert">
            {error}
          </Banner>
        )}
      </div>
    </Dialog>
  );
}

function Outcome({ title, items, empty, paths }: { title: string; items: string[]; empty?: string; paths?: boolean }) {
  return (
    <div>
      <p className="font-semibold">{title}</p>
      {items.length === 0 ? (
        <p className="text-soft">{empty}</p>
      ) : (
        <ul className="mt-1 space-y-0.5">
          {items.map((i) => (
            <li key={i}>{paths ? <Path>{i}</Path> : <code className="mono text-[13px]">{i}</code>}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
