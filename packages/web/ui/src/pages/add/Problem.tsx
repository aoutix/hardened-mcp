import { useState, type ReactNode } from "react";
import type { Runtime, UpstreamProblem } from "../../api/onboarding";
import { INSTALL, problemWords, type FixAction, type ProblemContext } from "../../copy-onboarding";
import { Banner, Button, Icon, RichText, cx, type IconName } from "../../kit";
import { CopyButton } from "../connections/shared";
import { osKey } from "./model";

/*
 * A server's failure in plain words: what happened, why, one button that
 * fixes it, and the technical message under "Details" for whoever wants it.
 * Shared by Test it and the Connected servers tab.
 */

const FIX_ICON: Record<FixAction, IconName> = {
  "install-runtime": "download",
  "start-runtime": "play",
  "choose-folder": "search",
  "replace-key": "key",
  "sign-in": "user",
  "check-address": "edit",
  "allow-address": "shield",
  retry: "refresh",
  "show-details": "info"
};

export function ProblemCard({
  problem,
  onFix,
  fixBusy,
  extra,
  compact,
  context
}: {
  problem: UpstreamProblem;
  /** Does the fix. "show-details" and "install-runtime" are handled here when not given. */
  onFix?: (action: FixAction) => void;
  fixBusy?: boolean;
  /** More buttons beside the fix, e.g. "Try again". */
  extra?: ReactNode;
  compact?: boolean;
  /** What the setup screen knows that changes the words: a first sign-in, a desktop app, no folder field. */
  context?: ProblemContext;
}) {
  const words = problemWords(problem, context);
  const [details, setDetails] = useState(false);
  const [install, setInstall] = useState(false);
  const runtime = problem.detail?.runtime;
  const fix = words.fix;
  const doFix = () => {
    if (!fix) return;
    if (fix.action === "show-details") return setDetails(true);
    if ((fix.action === "install-runtime" || fix.action === "start-runtime") && runtimeKey(runtime)) setInstall(true);
    onFix?.(fix.action);
  };
  // npm's own "a new version is available" notices are noise here.
  const stderr = (problem.detail?.stderrTail ?? []).filter((l) => !/^npm (notice|warn)\b/i.test(l.trim()));
  return (
    <div role="alert" className={cx("flex flex-col gap-3 rounded-[18px] border-[1.5px] border-bad/40 bg-surface", compact ? "p-3.5" : "p-4")}>
      <div className="flex gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-bad-tint text-bad">
          <Icon name="warning" size={18} strokeWidth={2} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[15px] font-semibold">{words.title}</p>
          {words.explain && (
            <p className="mt-0.5 text-[13.5px] text-muted">
              <RichText text={words.explain} />
            </p>
          )}
          {problem.detail?.path && <p className="mt-1 text-[13px] text-soft">Folder: <code className="mono break-all">{problem.detail.path}</code></p>}
          {problem.detail?.host && <p className="mt-1 text-[13px] text-soft">Address: <code className="mono break-all">{problem.detail.host}</code></p>}
        </div>
      </div>
      <div className="flex flex-wrap gap-2 pl-12">
        {fix && fix.action !== "show-details" && (
          <Button size="sm" variant="primary" icon={FIX_ICON[fix.action]} onClick={doFix} loading={fixBusy}>
            {fix.label}
          </Button>
        )}
        {extra}
        <Button size="sm" variant="ghost" aria-expanded={details} onClick={() => setDetails(!details)}>
          {details ? "Hide technical details" : "Technical details"}
        </Button>
      </div>
      {install && runtimeKey(runtime) && (
        <div className="pl-12">
          <InstallSteps runtime={runtimeKey(runtime)!} />
        </div>
      )}
      {details && (
        <div className="ml-12 flex flex-col gap-2 rounded-2xl bg-sunken/60 p-3 text-[12.5px]">
          <p className="text-soft">For support: these are the words the server and your toolbox used.</p>
          {problem.code === "timeout" && (
            <p className="text-muted">It may be waiting for a password or a setting it wasn't given. Check the server's instructions, then try again.</p>
          )}
          <p>
            <span className="text-soft">What happened: </span>
            <code className="mono break-words">{problem.message}</code>
          </p>
          <p className="text-soft">
            Reason code <code className="mono">{problem.code}</code>
            {problem.detail?.status ? <> · answer <code className="mono">{problem.detail.status}</code></> : null}
            {problem.detail?.exitCode !== undefined && problem.detail.exitCode !== null ? <> · quit with <code className="mono">{problem.detail.exitCode}</code></> : null}
            {problem.detail?.command ? <> · program <code className="mono">{problem.detail.command}</code></> : null}
          </p>
          {stderr.length > 0 && (
            <>
              <p className="text-soft">The last lines it wrote:</p>
              <pre className="mono scrollbar-thin max-h-48 overflow-auto rounded-xl bg-surface p-2.5 text-[12px] whitespace-pre-wrap">{stderr.join("\n")}</pre>
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** The runtime a problem names, when it is one we have install steps for. */
export function runtimeKey(r: string | undefined): Runtime | null {
  if (!r) return null;
  if (r === "npx" || r === "node") return "node";
  if (r === "uvx" || r === "uv") return "uv";
  return r in INSTALL ? (r as Runtime) : null;
}

function guessPlatform(): string {
  const p = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return /Mac/i.test(p) ? "darwin" : /Win/i.test(p) ? "win32" : "linux";
}

/** How to install one runtime on this computer, step by step. */
export function InstallSteps({ runtime, platform, notRunning }: { runtime: Runtime; platform?: string; notRunning?: boolean }) {
  const words = INSTALL[runtime];
  const steps = words.steps[osKey(platform ?? guessPlatform())];
  return (
    <div className="rounded-2xl bg-sunken/60 p-4 text-[13.5px]">
      <p className="font-semibold">{notRunning ? `Start ${words.name}` : `Install ${words.name}`}</p>
      {words.why && <p className="mt-0.5 text-muted">{words.why}</p>}
      {notRunning ? (
        <p className="mt-2 text-muted">It is installed but not open. Open {words.name}, wait until it says it is running, then check again.</p>
      ) : steps.length === 0 ? (
        <p className="mt-2 text-muted">Install {words.name} from its website, then check again.</p>
      ) : (
        <ol className="mt-2 flex list-decimal flex-col gap-2 pl-5">
          {steps.map((s, i) => (
            <li key={i} className="text-muted">
              <RichText text={s.text} />
              {s.copy && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <code className="mono min-w-0 rounded-lg bg-surface px-2.5 py-1.5 text-[12.5px] break-all text-ink">{s.copy}</code>
                  <CopyButton text={s.copy} label="Copy" />
                </div>
              )}
              {s.link && /^https?:\/\//.test(s.link.url) && (
                <a href={s.link.url} target="_blank" rel="noreferrer noopener" className="btn btn-sm btn-secondary mt-1.5 ml-1">
                  <span>{s.link.label}</span>
                  <Icon name="external" size={16} strokeWidth={2} />
                  <span className="sr-only">(opens in a new tab)</span>
                </a>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** A banner for runtimes a server needs that this computer lacks. */
export function MissingBanner({
  missing,
  platform,
  onRecheck,
  checking
}: {
  missing: { runtime: Runtime; notRunning: boolean }[];
  platform?: string;
  onRecheck: () => void;
  checking?: boolean;
}) {
  if (missing.length === 0) return null;
  const names = missing.map((m) => INSTALL[m.runtime].name);
  const allNotRunning = missing.every((m) => m.notRunning);
  return (
    <Banner
      tone="warn"
      role="status"
      title={allNotRunning ? `${names.join(" and ")} ${names.length === 1 ? "isn't" : "aren't"} running` : `This server needs ${names.join(" and ")}`}
      actions={<Button size="sm" icon="refresh" onClick={onRecheck} loading={checking}>Check again</Button>}
    >
      <div className="mt-2 flex flex-col gap-2">
        {missing.map((m) => (
          <InstallSteps key={m.runtime} runtime={m.runtime} platform={platform} notRunning={m.notRunning} />
        ))}
      </div>
    </Banner>
  );
}
