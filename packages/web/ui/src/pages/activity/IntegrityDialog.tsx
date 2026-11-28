import { useEffect, useState } from "react";
import { api, type VerifyResult } from "../../api";
import { Banner, Button, Dialog, Field, IconButton, Skeleton, TextInput, fmt, useToast } from "../../kit";
import { copyText } from "./model";

/**
 * "Check log integrity": re-reads the whole log and checks every fingerprint.
 *
 * The chain catches an edited or removed entry anywhere in the middle, but it
 * cannot see the end being cut off, because what remains still checks out.
 * The only way to catch that is a fingerprint saved somewhere else earlier,
 * which is why the dialog hands over the latest one and offers to compare.
 */
export function IntegrityDialog({ open, onClose, serverId }: { open: boolean; onClose: () => void; serverId: string }) {
  const toast = useToast();
  const [result, setResult] = useState<VerifyResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState("");
  const [compared, setCompared] = useState<{ head: string; result: VerifyResult } | null>(null);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);

  const run = () => {
    setBusy(true);
    setError(null);
    api
      .verify(serverId)
      .then(setResult)
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(false));
  };

  useEffect(() => {
    if (!open) return;
    setResult(null);
    setCompared(null);
    setCompareError(null);
    run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, serverId]);

  const savedClean = saved.trim().toLowerCase();
  const savedValid = /^[0-9a-f]{16,128}$/.test(savedClean);

  const compare = () => {
    if (!savedValid) return;
    setComparing(true);
    setCompareError(null);
    api
      .verify(serverId, savedClean)
      .then((res) => setCompared({ head: savedClean, result: res }))
      .catch((e: Error) => setCompareError(e.message))
      .finally(() => setComparing(false));
  };

  const copyHead = async (head: string) => {
    const ok = await copyText(head);
    toast.show(ok ? "ok" : "bad", ok ? "Fingerprint copied" : "The browser did not allow copying");
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="Check log integrity"
      description="Reads every entry in the activity log and checks that each still matches its fingerprint."
      width={600}
      footer={
        <>
          <Button variant="ghost" icon="refresh" onClick={run} loading={busy}>
            Check again
          </Button>
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </>
      }
    >
      <div className="space-y-5 pb-1 text-[14px]">
        {error && (
          <Banner tone="danger" title="The check could not run" actions={<Button size="sm" onClick={run}>Try again</Button>}>
            {error}
          </Banner>
        )}
        {!result && !error && <Skeleton lines={3} height={18} />}

        {result && (
          <>
            {result.ok ? (
              <Banner tone="ok" role="status" title={`All ${fmt.num(result.count)} entries are intact`}>
                No entry has been edited, removed or put out of order.
              </Banner>
            ) : (
              <Banner tone="danger" role="alert" title={`${fmt.plural(result.problems.length, "problem")} found in ${fmt.plural(result.count, "entry", "entries")}`}>
                <ul className="mt-1 space-y-1">
                  {result.problems.slice(0, 8).map((p) => (
                    <li key={`${p.line}-${p.message}`}>
                      <span className="font-semibold">Entry {p.line}:</span> {integrityWords(p.message)}{" "}
                      <span className="mono text-[11.5px] opacity-80">({p.message})</span>
                    </li>
                  ))}
                </ul>
                {result.problems.length > 8 && <p className="mt-1">And {result.problems.length - 8} more.</p>}
              </Banner>
            )}

            {result.head ? (
              <div>
                <p className="mb-1.5 text-[13px] font-semibold">Fingerprint of the latest entry</p>
                <div className="flex items-center gap-2 rounded-2xl bg-sunken py-2 pr-2 pl-4">
                  <code className="mono min-w-0 flex-1 text-[12px] break-all">{result.head}</code>
                  <IconButton icon="copy" label="Copy fingerprint" variant="soft" size={36} onClick={() => copyHead(result.head!)} />
                </div>
                <p className="mt-2 text-[13px] text-soft">
                  Save this somewhere the toolbox cannot reach, such as a note or a ticket. The check above catches an
                  entry that was edited or removed, but not the newest entries being cut off the end, because what is
                  left still checks out. A fingerprint you saved earlier can prove nothing was cut.
                </p>
              </div>
            ) : (
              <p className="text-soft">The log has no entries yet, so there is no fingerprint to save.</p>
            )}

            <div className="border-t border-faint pt-5">
              <Field
                label="Compare with a fingerprint you saved earlier"
                help="Paste the fingerprint exactly as you saved it."
                error={saved.trim() && !savedValid ? "That does not look like a fingerprint. It is a long run of letters a–f and digits." : null}
              >
                <TextInput value={saved} onChange={setSaved} mono onEnter={compare} placeholder="e.g. 3f9a…" />
              </Field>
              <div className="mt-3">
                <Button onClick={compare} disabled={!savedValid} loading={comparing} icon="search">
                  Compare fingerprint
                </Button>
              </div>
              {compareError && (
                <p role="alert" className="mt-3 text-[13px] font-medium text-bad">
                  {compareError}
                </p>
              )}
              {compared && (
                <div className="mt-4">
                  {compared.result.headPosition !== undefined ? (
                    <Banner tone="ok" role="status" title={`Found at entry ${fmt.num(compared.result.headPosition + 1)} of ${fmt.num(compared.result.count)}`}>
                      Everything up to that entry is still in the log, so nothing written before you saved the fingerprint
                      was lost.{" "}
                      {compared.result.count - compared.result.headPosition - 1 > 0
                        ? `${fmt.plural(compared.result.count - compared.result.headPosition - 1, "entry has", "entries have")} been added since.`
                        : "No entries have been added since."}
                    </Banner>
                  ) : (
                    <Banner tone="danger" role="alert" title="Not found in this log">
                      The log may have been cut short or replaced, or the fingerprint came from a different toolbox's log.
                      Treat this as something to look into.
                    </Banner>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}

/** The check's finding in plain words; its own wording stays beside it in brackets (UT5). */
export function integrityWords(message: string): string {
  if (/^record altered/.test(message)) return "This entry was changed after it was written.";
  if (/^sequence gap/.test(message)) return "An entry before this one was removed, or entries were put out of order.";
  if (/^chain break/.test(message)) return "This entry doesn't follow on from the one before it: something was removed or put in between.";
  if (/^unparseable JSON/.test(message)) return "This entry can't be read; the file was edited or cut short.";
  return message;
}
