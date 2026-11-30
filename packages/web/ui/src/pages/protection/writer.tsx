import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ApiError,
  api,
  type LoosenAck,
  type PolicySettingPath,
} from "../../api";
import { Button, ConfirmLoosen, Dialog, useToast } from "../../kit";

/**
 * Everything a control on the Protection page needs to write policy safely.
 *
 * One place owns the digest every write must hand back, the loosening
 * confirmation and the stale-digest prompt, so no section can write with an
 * old digest or skip the acknowledgement the server asks for.
 */

/** The words on the "this lets more through" confirmation. */
export interface LoosenCopy {
  title: string;
  body: ReactNode;
  consequences: string[];
  confirmLabel: string;
}

export interface Writer {
  serverId: string;
  tenant: string | null;
  /** The policy file may be written from here at all. */
  canWrite: boolean;
  /** False under `policy_overrides: false`: tighten only. */
  canLoosen: boolean;
  /** The digest the next write must carry. Read at call time, never captured. */
  digest: () => string;
  /**
   * Run a write. `attempt` is called without an acknowledgement first (unless
   * `knownLoosens`), and again with `{loosens:true}` only after the person has
   * confirmed. Resolves true once something was written.
   */
  guarded: <T extends { digest: string; warning?: string | null }>(
    attempt: (ack?: LoosenAck) => Promise<T>,
    copy: LoosenCopy,
    options?: {
      knownLoosens?: boolean;
      restart?: boolean;
      done?: (result: T) => void;
    },
  ) => Promise<boolean>;
  saveSetting: (path: PolicySettingPath, value: unknown) => Promise<boolean>;
}

const Ctx = createContext<Writer | null>(null);

export function useWriter(): Writer {
  const w = useContext(Ctx);
  if (!w) throw new Error("useWriter outside the Protection page");
  return w;
}

/**
 * Settings the running gateway re-reads on its own. Everything else it takes
 * once, at startup (`LIVE_POLICY_FIELDS` in core's policy-source.ts).
 */
const LIVE_PATHS = new Set<string>([
  "enforcement",
  "defaults.mode",
  "defaults.on_unclassified",
  "approvals.mode",
  "approvals.ttl_seconds",
  "approvals.single_use",
]);
/** Every network limit is re-read too (`egress` is in core's live set), so none of them waits for a restart (UT5). */
const LIVE_PREFIXES = ["egress."];
export const appliesLive = (path: string) => LIVE_PATHS.has(path) || path === "egress" || LIVE_PREFIXES.some((p) => path.startsWith(p));

/**
 * A backend message, in the console's words.
 *
 * Refusals are written for the CLI and the log: they name YAML keys in
 * backticks and sometimes a command. The known ones are replaced outright; the
 * rest lose their command mentions and backticks.
 */
export function plainError(message: string): string {
  if (/policy_overrides/.test(message))
    return "This toolbox only lets the console make settings stricter, so this change has to be made in the settings file by whoever manages the toolbox.";
  if (/policy_writes/.test(message))
    return "This toolbox is set up to refuse changes from the console.";
  if (/written inline/.test(message))
    return "These settings live inside the toolbox's own configuration, so the console can show them but not change them.";
  if (/no tenant block/.test(message))
    return "This toolbox does not keep customers apart, so there is nothing to change here.";
  if (/already /.test(message) && /is already/.test(message))
    return "That is already the current setting.";
  let out = message
    .replace(/`?(?:npx\s+)?hmcp(?:-gateway|-web)?\s[^`.;)]*`?/g, "the console")
    .replace(/\s--[a-z][\w-]*/g, "")
    .replace(/`/g, "");
  out = out.charAt(0).toUpperCase() + out.slice(1);
  return out;
}

/** Setting paths as the page names them, for loosen reasons from the file editor. */
const SETTING_NAMES: Record<string, string> = {
  enforcement: "Protection mode",
  on_tool_change: "Changed tools",
  "defaults.mode": "How careful the toolbox is",
  "defaults.on_unclassified": "Unlabelled tools",
  "approvals.mode": "Where you're asked",
  "approvals.ttl_seconds": "How long a request waits",
  "approvals.single_use": "One approval per call",
  tool_budget: "The tool limit",
  "audit.enabled": "The activity log",
  "audit.hash_chain": "The tamper check",
  "audit.record_args": "Recording inputs",
  "audit.on_failure": "What happens if the log can't be written",
  "tenant.on_mismatch": "Wrong-customer handling",
  "tenant.required": "Requiring a customer"
};
const VALUE_NAMES: Record<string, string> = {
  "read-only": "Only let it look",
  "approve-writes": "Ask before changes",
  locked: "Lock everything",
  enforce: "Protecting",
  observe: "Watch-only"
};

/** A reason a change loosens policy, with the plain decision and effect words. */
export function plainReason(reason: string): string {
  const setting = /^([\w.]+) goes from (.+) to (.+)$/.exec(reason);
  // Only setting paths: a tool name ("notes__create_note goes from …") falls through.
  if (setting && (SETTING_NAMES[setting[1]!] || /^(egress|results|audit)\./.test(setting[1]!))) {
    const name = SETTING_NAMES[setting[1]!] ?? `The setting ${setting[1]}`;
    const v = (x: string) => {
      const raw = x.replace(/^"|"$/g, "");
      return VALUE_NAMES[raw] ?? raw;
    };
    return `${name} goes from ${v(setting[2]!)} to ${v(setting[3]!)}`;
  }
  return reason
    .replace(/\bfrom allow\b/g, "from Runs freely")
    .replace(/\bfrom approve\b/g, "from Asks you first")
    .replace(/\bfrom deny\b/g, "from Blocked")
    .replace(/\bto allow\b/g, "to Runs freely")
    .replace(/\bto approve\b/g, "to Asks you first")
    .replace(/\bto deny\b/g, "to Blocked")
    .replace(/\bsays allow\b/g, "lets tools run freely")
    .replace(/\bsays approve\b/g, "asks you first")
    .replace(/\bsaid allow\b/g, "let tools run freely")
    .replace(/\bsaid approve\b/g, "asked you first")
    .replace(/\bsaid deny\b/g, "blocked them")
    .replace(/\ba write tool\b/g, "a tool that makes changes")
    .replace(/\ba destructive tool\b/g, "a tool that deletes")
    .replace(/\ba read tool\b/g, "a tool that only looks")
    .replace(/argument bounds/g, "input limits")
    .replace(/within bounds/g, "within limits")
    .replace(/the tenant block/g, "customers")
    .replace(/`/g, "");
}

interface Pending {
  copy: LoosenCopy;
  run: () => Promise<void>;
  resolve: (written: boolean) => void;
}

/**
 * Provides the writer, and renders the two dialogs it may need: the loosening
 * confirmation and the "this changed since you opened it" prompt.
 */
export function WriterProvider({
  serverId,
  tenant,
  canWrite,
  canLoosen,
  digestRef,
  reloadsLive,
  onWritten,
  onReload,
  children,
}: {
  serverId: string;
  tenant: string | null;
  canWrite: boolean;
  canLoosen: boolean;
  digestRef: { current: string };
  /** False under `policy_reload: false`: nothing applies until a restart. */
  reloadsLive: boolean;
  /** After a write: the page refetches. */
  onWritten: () => void;
  /** The stale prompt's reload. */
  onReload: () => void;
  children: ReactNode;
}) {
  const toast = useToast();
  const [pending, setPending] = useState<Pending | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const onWrittenRef = useRef(onWritten);
  onWrittenRef.current = onWritten;

  const finish = useCallback(
    (result: { digest: string; warning?: string | null }, restart: boolean) => {
      digestRef.current = result.digest;
      toast.show(
        "ok",
        restart || !reloadsLive
          ? "Saved. The toolbox applies it the next time it starts."
          : "Saved. The toolbox applies it within a second.",
      );
      if (result.warning) toast.show("warn", plainError(result.warning));
      onWrittenRef.current();
    },
    [digestRef, reloadsLive, toast],
  );

  const guarded: Writer["guarded"] = useCallback(
    async (attempt, copy, options = {}) => {
      const confirmThen = () =>
        new Promise<boolean>((resolve) => {
          setError(null);
          setPending({
            copy,
            resolve,
            run: async () => {
              const result = await attempt({ loosens: true });
              options.done?.(result);
              finish(result, options.restart ?? false);
            },
          });
        });
      if (options.knownLoosens) {
        if (!canLoosen) {
          toast.show("bad", plainError("policy_overrides"));
          return false;
        }
        return confirmThen();
      }
      try {
        const result = await attempt();
        options.done?.(result);
        finish(result, options.restart ?? false);
        return true;
      } catch (err) {
        if (err instanceof ApiError && err.needsLoosenAck) return confirmThen();
        if (err instanceof ApiError && err.status === 409) {
          setStale(true);
          return false;
        }
        toast.show("bad", plainError((err as Error).message));
        return false;
      }
    },
    [canLoosen, finish, toast],
  );

  const saveSetting: Writer["saveSetting"] = useCallback(
    (path, value) =>
      guarded(
        (ack) =>
          api.setPolicySetting(
            serverId,
            path,
            value,
            digestRef.current,
            ack,
            tenant,
          ),
        loosenCopy(path, value),
        { restart: !appliesLive(path) },
      ),
    [digestRef, guarded, serverId, tenant],
  );

  const confirm = async () => {
    if (!pending) return;
    setBusy(true);
    try {
      await pending.run();
      pending.resolve(true);
      setPending(null);
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        pending.resolve(false);
        setPending(null);
        setStale(true);
      } else setError(plainError((err as Error).message));
    } finally {
      setBusy(false);
    }
  };

  const writer: Writer = {
    serverId,
    tenant,
    canWrite,
    canLoosen,
    digest: () => digestRef.current,
    guarded,
    saveSetting,
  };

  return (
    <Ctx.Provider value={writer}>
      {children}
      <ConfirmLoosen
        open={pending !== null}
        title={pending?.copy.title ?? ""}
        consequences={pending?.copy.consequences ?? []}
        confirmLabel={pending?.copy.confirmLabel ?? "Save setting"}
        busy={busy}
        error={error}
        onCancel={() => {
          pending?.resolve(false);
          setPending(null);
        }}
        onConfirm={confirm}
      >
        {pending?.copy.body}
      </ConfirmLoosen>
      <Dialog
        open={stale}
        onClose={() => setStale(false)}
        title="These settings changed since you opened them"
        description="This changed since you opened it. Reload and try again. Someone else, or the settings file itself, made a change in the meantime, and saving now could undo it."
        footer={
          <>
            <Button variant="secondary" onClick={() => setStale(false)}>
              Close
            </Button>
            <Button
              variant="primary"
              icon="refresh"
              onClick={() => {
                setStale(false);
                onReload();
              }}
            >
              Reload settings
            </Button>
          </>
        }
      />
    </Ctx.Provider>
  );
}

/* ---------------------------------------------------- loosening, in plain words */

const list = (items: unknown) =>
  Array.isArray(items) ? items.join(", ") : String(items);

/**
 * What a loosening change does, for the confirmation. Only consulted when the
 * server says the change loosens, so each entry describes the wider direction.
 */
export function loosenCopy(
  path: PolicySettingPath,
  value: unknown,
): LoosenCopy {
  const generic = (
    title: string,
    consequence: string,
    confirmLabel = "Save setting",
  ): LoosenCopy => ({
    title,
    body: "This lets more through than your settings do now.",
    consequences: [consequence],
    confirmLabel,
  });
  switch (path) {
    case "enforcement":
      return {
        title: "Switch to watch-only?",
        body: "Your rules stop being applied. The activity log keeps noting what they would have done, so you can review it later.",
        consequences: [
          "Every call runs, including calls your rules block.",
          "Nothing waits for your approval.",
          "Tools you turned off stay off.",
        ],
        confirmLabel: "Switch to watch-only",
      };
    case "on_tool_change":
      return generic(
        "Keep serving changed tools?",
        "A tool whose description or inputs change keeps working before anyone reviews it.",
        "Keep serving changed tools",
      );
    case "defaults.mode":
      return generic(
        "Change how careful the toolbox is?",
        value === "approve-writes"
          ? "Tools no rule mentions can make changes and delete things, once you approve each call."
          : "Tools no rule mentions can look at information without asking.",
        "Change how careful it is",
      );
    case "defaults.on_unclassified":
      return generic(
        "Ask about unlabelled tools instead of blocking them?",
        "A tool nobody has labelled can run once you approve the call.",
        "Ask me instead",
      );
    case "results.on_injection":
      return generic(
        "Let more tool answers through?",
        value === "allow"
          ? "Answers that contain hidden instructions reach your AI app with no warning attached."
          : "Answers that contain hidden instructions reach your AI app, marked as untrusted.",
        "Change what happens",
      );
    case "results.on_secret":
      return generic(
        "Let more tool answers through?",
        value === "allow"
          ? "Answers that contain a password or key reach your AI app, and nothing is noted in the log."
          : "Answers that contain a password or key reach your AI app. The log notes each one.",
        "Change what happens",
      );
    case "approvals.mode":
      return generic(
        "Change how you're asked?",
        value === "cli"
          ? "Calls that need approval can run once someone approves them in the console, instead of being blocked."
          : "Requests can be answered from inside the AI app, which is a window the AI app itself controls.",
        "Change how you're asked",
      );
    case "approvals.ttl_seconds":
      return generic(
        "Let requests wait longer?",
        "A request stays open longer, so a call can be approved later than before.",
      );
    case "approvals.single_use":
      return generic(
        "Let one approval cover several calls?",
        "One approval can release more than one identical call.",
        "Allow repeat use",
      );
    case "tool_budget":
      return generic(
        "Raise the tool limit?",
        "Your AI app can be shown more tools at once, which makes them harder to review.",
        "Raise tool limit",
      );
    case "egress.allow":
      return generic(
        "Allow more websites?",
        `Connected servers can reach more of the internet. The list becomes: ${list(value) || "none"}.`,
        "Allow these websites",
      );
    case "egress.methods":
      return generic(
        "Allow more request types?",
        `Connected servers can send these request types: ${list(value)}. Types other than GET and HEAD can change things on other websites.`,
        "Allow these request types",
      );
    case "egress.max_body_bytes":
      return generic(
        "Allow bigger answers?",
        "Connected servers can receive larger answers from websites.",
      );
    case "egress.max_request_body_bytes":
      return generic(
        "Allow bigger requests?",
        "Connected servers can send more data out to websites.",
      );
    case "egress.timeout_ms":
      return generic(
        "Wait longer for websites?",
        "A slow website can hold a call open for longer.",
      );
    case "egress.max_redirects":
      return generic(
        "Follow more redirects?",
        "A website can send a request on to another address, which is then checked against your list again.",
      );
    case "egress.block_private_ips":
      return generic(
        "Allow your private network?",
        "Connected servers can reach this computer and other devices on your own network.",
        "Allow private network",
      );
    case "egress.allow_http":
      return generic(
        "Allow unencrypted requests?",
        "Connected servers can send requests that anyone on the network path can read or alter.",
        "Allow unencrypted requests",
      );
    case "egress.allow_ip_literals":
      return generic(
        "Allow raw IP addresses?",
        "Connected servers can reach an address written as numbers, such as 203.0.113.5, rather than a website name.",
        "Allow IP addresses",
      );
    case "audit.enabled":
      return generic(
        "Turn off the activity log?",
        "Calls stop being recorded, so you could not see or prove what your AI did.",
        "Turn off activity log",
      );
    case "audit.hash_chain":
      return generic(
        "Turn off the tamper check?",
        "If someone edits or removes a log entry, nothing would show it.",
        "Turn off tamper check",
      );
    case "audit.record_args":
      return generic(
        "Stop recording inputs?",
        "The log no longer shows what each call was asked to do.",
        "Stop recording inputs",
      );
    case "audit.redact":
      return generic(
        "Stop hiding these inputs?",
        "Inputs with the names you removed are written to the log as they are, which may include secrets.",
        "Stop hiding them",
      );
    case "audit.on_failure":
      return generic(
        "Run calls the log can't record?",
        "If the log can't be written, calls still run, and nothing records them.",
        "Run them anyway",
      );
    case "tenant.on_mismatch":
      return generic(
        "Replace the wrong customer instead of blocking?",
        "A call that names the wrong customer is quietly corrected rather than stopped, so you won't see the attempt as a block.",
        "Replace instead",
      );
    case "tenant.required":
      return generic(
        "Let the toolbox start without a customer?",
        "The toolbox can start, and serve calls, without knowing which customer it is for.",
        "Allow it",
      );
  }
}
