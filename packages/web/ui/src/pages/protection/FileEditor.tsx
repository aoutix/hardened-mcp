import { useState } from "react";
import { api, type PolicyFilePreview, type PolicyFileView } from "../../api";
import { Banner, Button, DiffView, Skeleton, YamlEditor } from "../../kit";
import { ChangeList, Section } from "./controls";
import { plainError, plainReason, useWriter } from "./writer";

/**
 * The whole settings file as text. Opened on request, because most people
 * never need it and it is the one place a typo can break the file; the
 * preview is the gate between the two.
 */
export function FileEditorSection({ live }: { live: boolean }) {
  const writer = useWriter();
  const [view, setView] = useState<PolicyFileView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [text, setText] = useState("");
  const [preview, setPreview] = useState<{
    text: string;
    result: PolicyFilePreview;
  } | null>(null);
  const [busy, setBusy] = useState<"preview" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const open = async () => {
    setOpening(true);
    setLoadError(null);
    try {
      const v = await api.policyFile(writer.serverId, writer.tenant);
      setView(v);
      setText(v.text ?? "");
      setPreview(null);
    } catch (e) {
      setLoadError(plainError((e as Error).message));
    } finally {
      setOpening(false);
    }
  };

  const original = view?.text ?? "";
  const edited = text !== original;
  const previewed = preview?.text === text ? preview.result : null;
  const readOnly = !writer.canWrite || !view?.writable.ok;

  const runPreview = async () => {
    setBusy("preview");
    setError(null);
    try {
      setPreview({
        text,
        result: await api.previewPolicyFile(
          writer.serverId,
          text,
          writer.tenant,
        ),
      });
    } catch (e) {
      setError(plainError((e as Error).message));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if (!previewed || !view) return;
    setBusy("save");
    const ok = await writer.guarded(
      (ack) =>
        api.writePolicyFile(
          writer.serverId,
          text,
          previewed.expectedDigest,
          ack,
          writer.tenant,
        ),
      {
        title: "Save a settings file that lets more through?",
        body: "After this change, some calls that are blocked or held today would run.",
        consequences: previewed.loosenReasons.length
          ? previewed.loosenReasons.map(plainReason)
          : ["Some settings would be less strict."],
        confirmLabel: "Save file",
      },
      { knownLoosens: previewed.loosens },
    );
    setBusy(null);
    if (ok) await open();
  };

  return (
    <Section
      id="file"
      title="Edit settings file (advanced)"
      intro="Every setting on this page lives in one file. Edit it as text when you need something the controls above don't offer. The console checks your edit before saving, and a file with a mistake is never saved."
    >
      {!view ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button icon="file" onClick={open} loading={opening}>
            Open settings file
          </Button>
          {loadError && (
            <div className="basis-full">
              <Banner
                tone="danger"
                actions={
                  <Button size="sm" onClick={open}>
                    Try again
                  </Button>
                }
              >
                {loadError}
              </Banner>
            </div>
          )}
        </div>
      ) : view.text === null ? (
        <Banner tone="danger" title="The settings file could not be read">
          {view.readError
            ? plainError(view.readError)
            : "The toolbox's settings are written inside its own configuration, so there is no separate file to edit."}
        </Banner>
      ) : (
        <div className="space-y-4">
          <p className="text-[13px] text-soft">
            Text patterns (regular expressions) can't be added from here,
            because a badly written one can slow every call down. Patterns
            already in the file can stay or be removed.
          </p>
          <YamlEditor
            label="Settings file"
            value={text}
            onChange={setText}
            readOnly={readOnly}
            rows={20}
          />
          {!readOnly && (
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={runPreview}
                loading={busy === "preview"}
                disabled={!edited || busy !== null}
                icon="eye"
              >
                Preview changes
              </Button>
              <Button
                variant="primary"
                icon="check"
                onClick={save}
                loading={busy === "save"}
                disabled={!previewed?.valid || busy !== null}
              >
                Save file
              </Button>
              <Button
                variant="ghost"
                onClick={() => setText(original)}
                disabled={!edited || busy !== null}
              >
                Discard edits
              </Button>
            </div>
          )}
          {error && <Banner tone="danger">{error}</Banner>}
          {busy === "preview" && <Skeleton lines={4} height={16} />}
          {previewed && (
            <div className="space-y-4 rounded-2xl border border-line p-4">
              {!previewed.valid ? (
                <Banner
                  tone="danger"
                  title="This file has a mistake, so it can't be saved"
                  role="alert"
                >
                  <pre className="mt-1 font-mono text-[12.5px] whitespace-pre-wrap">
                    {plainError(previewed.error ?? "")}
                  </pre>
                </Banner>
              ) : (
                <>
                  <div>
                    <h3 className="mb-2 text-[14px] font-semibold">
                      Lines you changed
                    </h3>
                    <DiffView
                      before={original}
                      after={text}
                      label="Lines you changed"
                    />
                  </div>
                  <div>
                    <h3 className="mb-2 text-[14px] font-semibold">
                      What changes for your tools
                    </h3>
                    <ChangeList
                      changes={previewed.changes}
                      reasons={previewed.loosenReasons}
                      live={live}
                    />
                  </div>
                </>
              )}
            </div>
          )}
          {edited && !previewed && busy === null && (
            <p className="text-[12.5px] text-soft">
              Preview your changes to save them.
            </p>
          )}
        </div>
      )}
    </Section>
  );
}
