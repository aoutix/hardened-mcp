import { useEffect, useState } from "react";
import type { CatalogEntry, CatalogField, DoctorResponse, DraftServer, FieldValues } from "../../api/onboarding";
import { Banner, FolderPicker, GuidePanel, Icon, Pill, RichText, SecretInput, Toggle, cx } from "../../kit";
import { ChoiceCards, More } from "../connections/shared";
import { MissingBanner } from "./Problem";
import { SignIn } from "./SignIn";
import {
  LOCAL_OK_VALUE,
  RUNTIME_LABEL,
  fillTemplate,
  missingRuntimes,
  nameProblem,
  signInSecretName,
  strangerLocalAddress,
  usesSignIn,
  validateField
} from "./model";

/** Something the failure screen asks the setup screen to do. */
export type FocusRequest = { kind: "field" | "folder" | "sign-in"; field?: string; nonce: number } | null;

/** The DOM id of a field's control, so a fix button can focus it. */
export const fieldDomId = (id: string) => `add-field-${id.replace(/[^\w-]/g, "_")}`;

/**
 * The setup screen: the guide on the left, the fields on the right (stacked on
 * a phone), a variant chooser when there is more than one way to run it, the
 * sign-in button for services that use one, and what this computer is missing.
 */
export function Setup({
  draft,
  entry,
  values,
  onValues,
  problems,
  tried,
  onVariant,
  name,
  onName,
  signedIn,
  onSignedIn,
  doctor,
  doctorBusy,
  onRecheck,
  focus
}: {
  draft: DraftServer;
  entry: CatalogEntry | null;
  values: FieldValues;
  onValues: (v: FieldValues) => void;
  /** From the server, after a Test it with bad values. */
  problems: Record<string, string>;
  /** Show every field's problem (after the first Test it). */
  tried: boolean;
  onVariant: (variantId: string) => void;
  name: string;
  onName: (v: string) => void;
  signedIn: boolean;
  onSignedIn: (ok: boolean) => void;
  doctor: DoctorResponse | null;
  doctorBusy: boolean;
  onRecheck: () => void;
  focus: FocusRequest;
}) {
  const [touched, setTouched] = useState<Record<string, boolean>>({});
  const set = (id: string, v: string | boolean | string[]) => onValues({ ...values, [id]: v });
  const variant = draft.source.kind === "catalog" ? draft.source.variant : null;
  const variants = entry?.variants ?? [];
  const missing = missingRuntimes(draft.requires, doctor);
  const signIn = usesSignIn(draft);
  const launchUrl = draft.launch.transport === "http" ? fillTemplate(draft.launch.url, values) : "";
  const local = strangerLocalAddress(draft, values);

  useEffect(() => {
    if (!focus || focus.kind !== "field" || !focus.field) return;
    const el = document.getElementById(fieldDomId(focus.field));
    el?.focus();
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [focus?.nonce]);

  const fieldError = (f: CatalogField) => problems[f.id] ?? (tried || touched[f.id] ? validateField(f, values[f.id]) : null);

  return (
    <div className="flex flex-col gap-5">
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-[20px] font-medium tracking-[-0.02em]">{draft.displayName}</h2>
          {entry?.publisher.official && (
            <Pill tone="ok" icon="shield-check">
              Official
            </Pill>
          )}
          {draft.source.kind === "registry" && <Pill tone="warn" icon="warning">From the public list — not checked by us</Pill>}
          {draft.source.kind === "paste" && <Pill>From what you pasted</Pill>}
          {draft.requires.map((r) => (
            <Pill key={r}>Needs {RUNTIME_LABEL[r] ?? r}</Pill>
          ))}
        </div>
        {(entry?.description ?? entry?.summary) && (
          <p className="text-[14px] text-muted">
            <RichText text={entry?.description ?? entry?.summary ?? ""} />
          </p>
        )}
      </header>

      {draft.warnings.length > 0 && (
        <Banner tone="warn" title="Before you go on">
          <ul className="mt-1 list-disc space-y-1 pl-5">
            {draft.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </Banner>
      )}

      {local && (
        <div className="flex flex-col gap-1.5 rounded-2xl bg-warn-tint px-4 py-3">
          <Toggle
            checked={values[LOCAL_OK_VALUE] === true}
            onChange={(v) => set(LOCAL_OK_VALUE, v)}
            label="This is on my own computer or network"
            description={
              local === "loopback"
                ? "This server's address is on this computer. Testing it lets the toolbox reach that address, just for the test. Only tick this if you started that program yourself."
                : "This server's address is on your own network (a router or another computer). Testing it lets the toolbox reach that address, just for the test. Only tick this if you know what is there."
            }
          />
          {problems[LOCAL_OK_VALUE] && values[LOCAL_OK_VALUE] !== true && (
            <p role="alert" className="flex items-center gap-1.5 text-[12.5px] font-medium text-bad">
              <Icon name="warning" size={14} strokeWidth={2} />
              Tick this first, or choose another server.
            </p>
          )}
        </div>
      )}

      <MissingBanner missing={missing} platform={doctor?.platform} onRecheck={onRecheck} checking={doctorBusy} />

      {variants.length > 1 && variant && (
        <section>
          <p className="mb-2 text-[13.5px] font-semibold">How to run it</p>
          <ChoiceCards
            label="How to run it"
            value={variant}
            onChange={onVariant}
            options={variants.map((v) => ({
              value: v.id,
              title: v.label,
              body: (
                <>
                  {v.summary ?? (v.launch.transport === "http" ? "Runs on the service's own computers. Nothing to install." : "Runs on this computer.")}
                  {(v.requires ?? []).length > 0 && <span className="mt-1 block">Needs {(v.requires ?? []).map((r) => RUNTIME_LABEL[r]).join(" and ")}.</span>}
                </>
              )
            }))}
          />
        </section>
      )}

      <div className={cx("grid gap-6", draft.guide.length > 0 && "md:grid-cols-2")}>
        {draft.guide.length > 0 && <GuidePanel steps={draft.guide} className="md:self-start" />}
        <section aria-label="Settings for this server" className="flex min-w-0 flex-col gap-5">
          {signIn && (
            <div className="flex flex-col gap-2">
              <p className="text-[13.5px] font-semibold">Sign in</p>
              <SignIn
                serverUrl={launchUrl}
                secretName={signInSecretName(name || draft.name)}
                name={draft.displayName}
                signedIn={signedIn}
                onSignedIn={onSignedIn}
                startNonce={focus?.kind === "sign-in" ? focus.nonce : undefined}
              />
            </div>
          )}
          {draft.fields.map((f) => (
            <FieldRow
              key={f.id}
              field={f}
              value={values[f.id]}
              storedAs={typeof values[`__saved.${f.id}`] === "string" ? (values[`__saved.${f.id}`] as string) : undefined}
              onChange={(v) => set(f.id, v)}
              onBlur={() => setTouched((t) => ({ ...t, [f.id]: true }))}
              error={fieldError(f)}
              openFolder={focus?.kind === "folder" && (!focus.field || focus.field === f.id) ? focus.nonce : undefined}
            />
          ))}
          {draft.fields.length === 0 && !signIn && (
            <p className="flex items-center gap-2 rounded-2xl bg-sunken/60 px-4 py-3 text-[13.5px] text-muted">
              <Icon name="check" size={17} className="text-ok" /> Nothing to fill in. Test it to see what it can do.
            </p>
          )}
          <More title="More options">
            <div className="flex flex-col gap-1.5">
              <span className="flex flex-wrap items-baseline gap-x-2">
                <label htmlFor="add-server-name" className="text-[13px] font-semibold">
                  Name in your toolbox
                </label>
                <code className="mono text-[11.5px] text-muted" aria-hidden>
                  name
                </code>
              </span>
              <input
                id="add-server-name"
                className="field font-mono text-[13px]"
                value={name}
                onChange={(e) => onName(e.target.value)}
                aria-describedby="add-server-name-help"
                aria-invalid={!!nameProblem(name) || undefined}
              />
              <p id="add-server-name-help" className={cx("text-[12.5px]", nameProblem(name) ? "font-medium text-bad" : "text-soft")}>
                {nameProblem(name) ?? `Your AI app sees its tools as ${name || "name"}__tool.`}
              </p>
            </div>
            <Technical draft={draft} />
          </More>
        </section>
      </div>
      {missing.length === 0 && draft.requires.length > 0 && doctor && (
        <p className="sr-only" role="status">
          This computer has everything this server needs.
        </p>
      )}
    </div>
  );
}

/** One typed field, with its label, help and inline problem. */
function FieldRow({
  field: f,
  value,
  onChange,
  onBlur,
  error,
  openFolder,
  storedAs
}: {
  field: CatalogField;
  value: string | boolean | string[] | undefined;
  /** A saved locked key already chosen for this field. */
  storedAs?: string;
  onChange: (v: string | boolean | string[]) => void;
  onBlur: () => void;
  error: string | null;
  openFolder?: number;
}) {
  const id = fieldDomId(f.id);
  const helpId = `${id}-help`;
  const errId = `${id}-err`;
  const describedBy = [f.help && !error ? helpId : null, error ? errId : null].filter(Boolean).join(" ") || undefined;
  if (f.kind === "toggle") return <Toggle checked={value === true} onChange={onChange} label={f.label} description={f.help} />;
  const str = typeof value === "string" ? value : "";
  const list = Array.isArray(value) ? value : typeof value === "string" && value ? [value] : [];
  // The technical name sits beside the label, not in it, so a screen reader hears "Brave API key", not "Brave API key BRAVE_API_KEY".
  const label = (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <label htmlFor={id} className="text-[13px] font-semibold text-ink">
        {f.label}
        {!f.required && f.kind !== "choice" && !/\boptional\b/i.test(f.label) && <span className="ml-2 font-normal text-muted">optional</span>}
      </label>
      {f.technical && (
        <code className="mono text-[11.5px] text-muted" aria-hidden>
          {f.technical}
        </code>
      )}
    </span>
  );
  let control;
  if (f.kind === "secret") {
    control = (
      <SecretInput id={id} value={str} onChange={onChange} storedAs={storedAs} placeholder={f.placeholder} aria-describedby={describedBy} invalid={!!error} />
    );
  } else if (f.kind === "folder" || f.kind === "folders") {
    control = (
      <FolderPicker
        id={id}
        value={list}
        multiple={f.kind === "folders"}
        onChange={(v) => {
          onChange(f.kind === "folders" ? v : (v[0] ?? ""));
          onBlur();
        }}
        openNonce={openFolder}
        aria-describedby={describedBy}
      />
    );
  } else if (f.kind === "choice") {
    control = (
      <span className="relative flex items-center">
        <select id={id} value={str} onChange={(e) => onChange(e.target.value)} onBlur={onBlur} aria-describedby={describedBy} aria-invalid={!!error || undefined} className="field appearance-none pr-9">
          {(f.choices ?? []).map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
        <Icon name="chevron" size={16} className="pointer-events-none absolute right-3 text-soft" />
      </span>
    );
  } else {
    control = (
      <input
        id={id}
        type={f.kind === "url" ? "url" : "text"}
        value={str}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        placeholder={f.placeholder ?? (f.kind === "url" ? "https://" : undefined)}
        spellCheck={false}
        aria-describedby={describedBy}
        aria-invalid={!!error || undefined}
        className={cx("field", f.kind === "url" && "font-mono text-[13px]")}
      />
    );
  }
  return (
    <div className="flex flex-col gap-1.5">
      {f.kind === "folder" || f.kind === "folders" ? (
        <span className="flex flex-wrap items-baseline gap-x-2 text-[13px] font-semibold text-ink">
          {f.label}
          {!f.required && !/\boptional\b/i.test(f.label) && <span className="font-normal text-soft">optional</span>}
        </span>
      ) : (
        label
      )}
      {control}
      {f.help && !error && (
        <p id={helpId} className="text-[12.5px] text-soft">
          <RichText text={f.help} />
        </p>
      )}
      {error && (
        <p id={errId} role="alert" className="flex items-center gap-1.5 text-[12.5px] font-medium text-bad">
          <Icon name="warning" size={14} strokeWidth={2} />
          {error}
        </p>
      )}
    </div>
  );
}

/** What will be started, for whoever wants to see it. */
function Technical({ draft }: { draft: DraftServer }) {
  const l = draft.launch;
  const show = (v: string | { field: string; prefix?: string }) => (typeof v === "string" ? v : `${v.prefix ?? ""}<locked key: ${v.field}>`);
  return (
    <div className="flex flex-col gap-1 text-[12.5px]">
      <p className="font-semibold">What it runs</p>
      {l.transport === "stdio" ? (
        <>
          <code className="mono rounded-xl bg-sunken px-3 py-2 break-all">{[l.command, ...(l.args ?? [])].join(" ")}</code>
          {Object.entries(l.env ?? {}).map(([k, v]) => (
            <code key={k} className="mono text-soft break-all">
              {k}={show(v)}
            </code>
          ))}
        </>
      ) : (
        <>
          <code className="mono rounded-xl bg-sunken px-3 py-2 break-all">{l.url}</code>
          {Object.entries(l.headers ?? {}).map(([k, v]) => (
            <code key={k} className="mono text-soft break-all">
              {k}: {show(v)}
            </code>
          ))}
        </>
      )}
    </div>
  );
}

