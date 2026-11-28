/**
 * Pieces for adding servers: the click-by-click guide, the key field, the
 * folder picker and the status dot. Used by the add-a-server flow, the
 * Connections page and /start.
 */
import { Fragment, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { onboardingApi, type DirListing, type GuideStep, type UpstreamLiveStateName } from "../api/onboarding";
import { Button, IconButton, Spinner } from "./Button";
import { Banner, Skeleton } from "./Data";
import { Checkbox } from "./Form";
import { Icon } from "./Icon";
import { Dialog } from "./Overlay";
import { parseInline, paragraphs, pathCrumbs } from "./richText";
import { cx } from "./util";

/* ------------------------------------------------------------------ text */

/** Guide text with **bold** and `code`, built as elements (never as HTML). */
export function RichText({ text, className }: { text: string; className?: string }) {
  return (
    <span className={className}>
      {parseInline(text).map((p, i) =>
        p.kind === "bold" ? (
          <strong key={i} className="font-semibold text-ink">
            {p.text}
          </strong>
        ) : p.kind === "code" ? (
          <code key={i} className="mono rounded-md bg-sunken px-1.5 py-0.5 text-[12.5px] break-all text-ink">
            {p.text}
          </code>
        ) : (
          <Fragment key={i}>{p.text}</Fragment>
        )
      )}
    </span>
  );
}

/* ----------------------------------------------------------------- guide */

/** Numbered steps with link buttons that open in a new tab. */
export function GuidePanel(props: { steps: GuideStep[]; title?: string; className?: string }) {
  const { steps, title = "How to set it up" } = props;
  if (steps.length === 0) return null;
  return (
    <section aria-label={title} className={cx("rounded-[18px] bg-sunken/60 p-5", props.className)}>
      <h3 className="text-[15px] font-semibold">{title}</h3>
      <ol className="mt-4 flex flex-col gap-5">
        {steps.map((s, i) => (
          <li key={`${i}-${s.title}`} className="flex gap-3.5">
            <span className="tnum grid h-8 w-8 shrink-0 place-items-center rounded-full bg-ok-tint text-[13.5px] font-bold text-ok" aria-hidden>
              {i + 1}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[14.5px] font-medium">
                <span className="sr-only">Step {i + 1}: </span>
                {s.title}
              </p>
              {paragraphs(s.body).map((para, j) => (
                <p key={j} className="mt-1 text-[13.5px] text-muted">
                  <RichText text={para} />
                </p>
              ))}
              {s.link && /^https?:\/\//.test(s.link.url) && (
                <a
                  href={s.link.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="btn btn-sm btn-secondary mt-2.5"
                >
                  <span>{s.link.label}</span>
                  <Icon name="external" size={16} strokeWidth={2} />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

/* ------------------------------------------------------------ secret input */

/** A key/password field. Never echoes a stored value; shows "Saved in your locked keys" instead. */
export function SecretInput(props: {
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  /** When editing: a key is already stored under this name. */
  storedAs?: string;
  id?: string;
  /** Accessible name when not inside a labelled Field. */
  "aria-label"?: string;
  "aria-describedby"?: string;
  invalid?: boolean;
}) {
  const auto = useId();
  const id = props.id ?? auto;
  const [shown, setShown] = useState(false);
  const [replacing, setReplacing] = useState(false);
  if (props.storedAs && !replacing) {
    return (
      <div className="field flex min-h-[44px] items-center gap-3 py-1.5">
        <Icon name="lock" size={17} className="shrink-0 text-ok" />
        <span className="min-w-0 flex-1 text-[14px]">
          Saved in your locked keys
          <code className="mono ml-2 text-[11.5px] text-soft">{props.storedAs}</code>
        </span>
        <Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
          Replace
        </Button>
      </div>
    );
  }
  return (
    <span className="relative flex items-center">
      <input
        id={id}
        type={shown ? "text" : "password"}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        placeholder={props.placeholder ?? "Paste it here"}
        autoComplete="off"
        spellCheck={false}
        aria-label={props["aria-label"]}
        aria-describedby={props["aria-describedby"]}
        aria-invalid={props.invalid || undefined}
        className="field pr-24 font-mono text-[13px]"
      />
      <span className="absolute right-1.5 flex items-center gap-1">
        {props.storedAs && (
          <IconButton
            icon="x"
            size={30}
            label="Keep the saved key"
            onClick={() => {
              props.onChange("");
              setReplacing(false);
            }}
          />
        )}
        <IconButton icon={shown ? "eye-off" : "eye"} size={32} label={shown ? "Hide the key" : "Show the key"} aria-pressed={shown} onClick={() => setShown(!shown)} />
      </span>
    </span>
  );
}

/* ----------------------------------------------------------- folder picker */

/** Choose one folder (or several) with the console's folder browser. */
export function FolderPicker(props: {
  value: string[];
  onChange: (v: string[]) => void;
  multiple?: boolean;
  /** Open the browser when this number changes (a "Choose the folder again" fix button). */
  openNonce?: number;
  id?: string;
  "aria-describedby"?: string;
}) {
  const { value, onChange, multiple } = props;
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (props.openNonce) setOpen(true);
  }, [props.openNonce]);
  return (
    <div className="flex flex-col gap-2" aria-describedby={props["aria-describedby"]}>
      {value.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {value.map((p) => (
            <li key={p} className="flex items-center gap-2 rounded-2xl bg-sunken/60 py-1.5 pr-1.5 pl-3">
              <Icon name="folder" size={16} className="shrink-0 text-muted" />
              <code className="mono min-w-0 flex-1 text-[12.5px] break-all">{p}</code>
              <IconButton icon="x" size={30} label={`Remove ${p}`} onClick={() => onChange(value.filter((v) => v !== p))} />
            </li>
          ))}
        </ul>
      )}
      <div>
        <Button id={props.id} size="sm" icon={value.length ? (multiple ? "plus" : "refresh") : "search"} onClick={() => setOpen(true)}>
          {value.length === 0 ? (multiple ? "Choose folders" : "Choose a folder") : multiple ? "Add another folder" : "Choose a different folder"}
        </Button>
      </div>
      <FolderDialog
        open={open}
        multiple={!!multiple}
        start={value[value.length - 1]}
        onClose={() => setOpen(false)}
        onPick={(picked) => {
          onChange(multiple ? [...value, ...picked.filter((p) => !value.includes(p))] : picked.slice(0, 1));
          setOpen(false);
        }}
      />
    </div>
  );
}

function FolderDialog({
  open,
  multiple,
  start,
  onClose,
  onPick
}: {
  open: boolean;
  multiple: boolean;
  start?: string;
  onClose: () => void;
  onPick: (paths: string[]) => void;
}) {
  const [path, setPath] = useState<string | undefined>(start);
  const [listing, setListing] = useState<DirListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [checked, setChecked] = useState<string[]>([]);

  useEffect(() => {
    if (open) {
      setPath(start);
      setChecked([]);
    }
  }, [open]);
  // Nothing chosen yet: start in Documents, not on the whole home folder (and its warning).
  useEffect(() => {
    if (!open || start || path !== undefined || !listing) return;
    const docs = listing.shortcuts.find((x) => x.label === "Documents");
    if (docs && docs.path !== listing.path) setPath(docs.path);
  }, [open, listing, start, path]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    setLoading(true);
    setError(null);
    onboardingApi
      .dirs(path)
      .then((l) => live && setListing(l))
      .catch((err: Error) => live && setError(err.message))
      .finally(() => live && setLoading(false));
    return () => {
      live = false;
    };
  }, [open, path]);

  const here = listing?.path;
  const hereName = here ? (pathCrumbs(here).at(-1)?.label ?? here) : "";
  const toggle = (p: string, on: boolean) => setChecked(on ? [...checked, p] : checked.filter((c) => c !== p));
  // Ticked folders when there are any; otherwise the folder that is open.
  const chosen = multiple && checked.length ? checked : here ? [here] : [];
  // The open folder shares too much (the home folder, the whole disk, a system folder): using it is never the default (UT4).
  const risky = !!listing?.warning && !(multiple && checked.length);
  const listRef = useRef<HTMLUListElement>(null);
  const useLabel =
    multiple && checked.length
      ? `Use ${checked.length} ticked ${checked.length === 1 ? "folder" : "folders"}`
      : `Use ${hereName ? `“${hereName}”` : "this folder"}${listing?.warning ? " anyway" : ""}`;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={multiple ? "Choose folders" : "Choose a folder"}
      description={
        multiple
          ? "Open the folder you want and press its Use button, or tick several. Only the folders you choose are shared with this server, so pick the smallest one that has what you need."
          : "Open the folder you want, then press its Use button. Only that folder is shared with this server, so pick the smallest one that has what you need."
      }
      width={640}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          {risky ? (
            <>
              <Button variant="secondary" disabled={chosen.length === 0} onClick={() => onPick(chosen)}>
                {useLabel}
              </Button>
              <Button variant="primary" icon="folder" onClick={() => listRef.current?.querySelector<HTMLButtonElement>("button[data-dir]")?.focus()}>
                Choose a smaller folder
              </Button>
            </>
          ) : (
            <Button variant="primary" icon="check" disabled={chosen.length === 0} onClick={() => onPick(chosen)}>
              {useLabel}
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {listing && listing.shortcuts.length > 0 && (
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Shortcuts">
            {listing.shortcuts.map((s) => (
              <Button key={s.path} size="sm" variant={s.path === here ? "primary" : "secondary"} onClick={() => setPath(s.path)}>
                {s.label}
              </Button>
            ))}
          </div>
        )}
        {here && (
          <nav aria-label="Folder path" className="flex flex-wrap items-center gap-0.5 text-[13px]">
            {pathCrumbs(here).map((c, i, all) => (
              <Fragment key={c.path}>
                {i > 0 && c.label !== "/" && <Icon name="chevron-right" size={14} className="text-soft" />}
                {i === all.length - 1 ? (
                  <span aria-current="location" className="mono rounded-md px-1.5 py-0.5 font-semibold">
                    {c.label}
                  </span>
                ) : (
                  <button type="button" onClick={() => setPath(c.path)} className="mono rounded-md px-1.5 py-0.5 text-soft hover:bg-faint hover:text-ink">
                    {c.label}
                  </button>
                )}
              </Fragment>
            ))}
          </nav>
        )}
        {listing?.warning && (
          <Banner tone="danger" role="status" title="This folder shares too much">
            {listing.warning}
          </Banner>
        )}
        {error ? (
          <Banner tone="danger" role="alert" title="This folder could not be opened" actions={listing?.parent ? <Button size="sm" onClick={() => setPath(listing.parent!)}>Go up</Button> : undefined}>
            {error}
          </Banner>
        ) : !listing && loading ? (
          <Skeleton lines={6} height={20} />
        ) : listing ? (
          <div className="rounded-[18px] border border-line">
            <div role="status" aria-live="polite" className="sr-only">
              {loading ? "Opening folder" : `${listing.dirs.length} folders in ${listing.path}`}
            </div>
            <ul ref={listRef} className="scrollbar-thin max-h-[46vh] overflow-y-auto p-1.5">
              {listing.parent && (
                <li>
                  <button type="button" onClick={() => setPath(listing.parent!)} className="flex w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left text-[14px] text-muted hover:bg-faint">
                    <Icon name="arrow-left" size={16} /> Up one folder
                  </button>
                </li>
              )}
              {listing.dirs.length === 0 && <li className="px-3 py-4 text-[13.5px] text-soft">No folders inside this one.</li>}
              {listing.dirs.map((d) => (
                <li key={d.path} className="flex items-center gap-1 rounded-xl hover:bg-faint">
                  {multiple && (
                    <span className="pl-2.5">
                      <Checkbox checked={checked.includes(d.path)} onChange={(on) => toggle(d.path, on)} label={<span className="sr-only">Choose {d.name}</span>} />
                    </span>
                  )}
                  <button type="button" data-dir onClick={() => setPath(d.path)} className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left text-[14px]">
                    <Icon name="folder" size={16} className="shrink-0 text-muted" />
                    <span className="min-w-0 flex-1 truncate">{d.name}</span>
                    {d.symlinkTo && <span className="truncate text-[12px] text-muted">points to {d.symlinkTo}</span>}
                    <Icon name="chevron-right" size={16} className="shrink-0 text-soft" />
                  </button>
                </li>
              ))}
            </ul>
            {listing.truncated && <p className="border-t border-faint px-4 py-2 text-[12.5px] text-soft">Only the first 500 folders are shown.</p>}
          </div>
        ) : null}
        {loading && listing && (
          <span className="flex items-center gap-2 text-[12.5px] text-soft">
            <Spinner size={14} /> Opening…
          </span>
        )}
      </div>
    </Dialog>
  );
}

/* ------------------------------------------------------------- status dot */

const DOT: Record<UpstreamLiveStateName | "unknown", { label: string; color: string; pulse?: boolean }> = {
  connected: { label: "Working", color: "var(--mark-allow)" },
  connecting: { label: "Starting", color: "var(--mark-approve)", pulse: true },
  failed: { label: "Not working", color: "var(--mark-deny)" },
  "needs-sign-in": { label: "Sign in again", color: "var(--mark-approve)" },
  stopped: { label: "Stopped", color: "var(--mark-unclassified)" },
  unknown: { label: "Not running yet", color: "var(--mark-unclassified)" }
};

/** A coloured dot plus words for a server's live state. */
export function StatusDot(props: { state: UpstreamLiveStateName | "unknown"; label?: ReactNode; className?: string }) {
  const d = DOT[props.state] ?? DOT.unknown;
  return (
    <span className={cx("inline-flex items-center gap-1.5 text-[13px] font-medium", props.className)}>
      <span aria-hidden className={cx("inline-block h-2.5 w-2.5 shrink-0 rounded-full", d.pulse && "animate-pulse")} style={{ background: d.color }} />
      {props.label ?? d.label}
    </span>
  );
}
