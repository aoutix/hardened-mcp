import { Banner, Field, Segmented, Select, TagInput, TextInput, Toggle } from "../../kit";
import type { InjectionMode, Upstream } from "../../api/runtime";
import { More, PairsEditor, fromPairs, toPairs } from "./shared";
import { INJECTION, isKeyName, parseLocked } from "./words";

/**
 * The form for one connected server, shaped like `UpstreamSchema` in the
 * gateway's config.ts: a program on this computer (stdio) or a remote server
 * (http). Used when creating a gateway and in a gateway's settings.
 */

export interface ServerDraft {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string[];
  env: [string, string][];
  passEnv: string[];
  cwd: string;
  url: string;
  headers: [string, string][];
  passthrough: boolean;
  passthroughHeader: string;
  passthroughRequired: boolean;
  onInjection: InjectionMode | "";
}

export const emptyServer = (): ServerDraft => ({
  name: "",
  transport: "stdio",
  command: "",
  args: [],
  env: [],
  passEnv: [],
  cwd: "",
  url: "",
  headers: [],
  passthrough: false,
  passthroughHeader: "authorization",
  passthroughRequired: false,
  onInjection: ""
});

export function draftFrom(u: Upstream): ServerDraft {
  const d = emptyServer();
  d.name = u.name;
  d.transport = u.transport;
  d.onInjection = u.on_injection ?? "";
  if (u.transport === "stdio") {
    d.command = u.command;
    d.args = u.args ?? [];
    d.env = toPairs(u.env);
    d.passEnv = u.pass_env ?? [];
    d.cwd = u.cwd ?? "";
  } else {
    d.url = u.url;
    d.headers = toPairs(u.headers);
    d.passthrough = !!u.credential_passthrough?.enabled;
    d.passthroughHeader = u.credential_passthrough?.header ?? "authorization";
    d.passthroughRequired = !!u.credential_passthrough?.required;
  }
  return d;
}

export function upstreamFrom(d: ServerDraft): Upstream {
  const injection = d.onInjection ? { on_injection: d.onInjection } : {};
  if (d.transport === "stdio") {
    return {
      name: d.name.trim(),
      transport: "stdio",
      ...injection,
      command: d.command.trim(),
      ...(d.args.length ? { args: d.args } : {}),
      ...(d.env.length ? { env: fromPairs(d.env) } : {}),
      ...(d.passEnv.length ? { pass_env: d.passEnv } : {}),
      ...(d.cwd.trim() ? { cwd: d.cwd.trim() } : {})
    };
  }
  return {
    name: d.name.trim(),
    transport: "http",
    ...injection,
    url: d.url.trim(),
    ...(d.headers.length ? { headers: fromPairs(d.headers) } : {}),
    ...(d.passthrough
      ? { credential_passthrough: { enabled: true, header: d.passthroughHeader.trim() || "authorization", required: d.passthroughRequired } }
      : {})
  };
}

/** What is wrong with a draft before it is sent, or null. */
export function draftProblem(d: ServerDraft, takenNames: string[] = []): string | null {
  if (!/^[a-z0-9_]+$/.test(d.name.trim())) return "Give the server a name of lower-case letters, digits and underscores.";
  if (takenNames.includes(d.name.trim())) return `Another connected server is already called “${d.name.trim()}”.`;
  if (d.transport === "stdio" && !d.command.trim()) return "Say which program starts the server.";
  if (d.transport === "http") {
    try {
      new URL(d.url.trim());
    } catch {
      return "Enter the server's full web address, starting with https://.";
    }
  }
  return null;
}

export function ServerEditor({
  value,
  onChange,
  nameLocked,
  secret,
  literalWarning
}: {
  value: ServerDraft;
  onChange: (d: ServerDraft) => void;
  /** Editing an existing server: its name cannot change. */
  nameLocked?: boolean;
  /** The "[kept secret]" marker, when editing a stored server. */
  secret?: string;
  /** Say that typed values are stored in the gateway file as written. */
  literalWarning?: boolean;
}) {
  const set = <K extends keyof ServerDraft>(k: K, v: ServerDraft[K]) => onChange({ ...value, [k]: v });
  // A value whose name says it is a key goes into the locked keys on save, so only the others are written as typed (UT5).
  const literal = ([k, v]: [string, string]) => !!v && v !== secret && !parseLocked(v) && !isKeyName(k);
  const hasLiterals = value.transport === "stdio" ? value.env.some(literal) : value.headers.some(literal);
  return (
    <div className="flex flex-col gap-5">
      <Field
        label="Name"
        technical="name"
        help={nameLocked ? "A server's name can't be changed. Remove it and add it again under a new name." : "Lower-case letters, digits and underscores. Its tools are shown to your AI app as name__tool."}
      >
        <TextInput value={value.name} onChange={(v) => set("name", v)} mono disabled={nameLocked} placeholder="files" />
      </Field>

      <div className="flex flex-col gap-2">
        <span className="text-[13px] font-semibold">Where it runs</span>
        <Segmented
          label="Where it runs"
          value={value.transport}
          onChange={(v) => set("transport", v)}
          options={[
            { value: "stdio", label: "Runs on this computer" },
            { value: "http", label: "Remote server" }
          ]}
        />
      </div>

      {value.transport === "stdio" ? (
        <>
          <Field label="Program to start" technical="command" help="The program the toolbox runs to start this server, such as npx or a full path.">
            <TextInput value={value.command} onChange={(v) => set("command", v)} mono placeholder="npx" />
          </Field>
          <Field label="What to pass the program" technical="args" optional help="One item at a time. Press Enter after each.">
            <TagInput value={value.args} onChange={(v) => set("args", v)} placeholder="-y, @modelcontextprotocol/server-filesystem" />
          </Field>
          <Field label="Values it is given" technical="env" optional help="Settings the server reads when it starts, such as an access key.">
            <PairsEditor
              value={value.env}
              onChange={(v) => set("env", v)}
              keyLabel="Name of value"
              valueLabel="Value"
              addLabel="Add a value"
              secret={secret}
              valueType="password"
              keyPlaceholder="API_KEY"
            />
          </Field>
          <Field
            label="Values passed on from the toolbox"
            technical="pass_env"
            optional
            help="Names of values the toolbox already has, given to this server as they are. Nothing else is passed on."
          >
            <TagInput value={value.passEnv} onChange={(v) => set("passEnv", v)} placeholder="GITHUB_TOKEN" />
          </Field>
        </>
      ) : (
        <>
          <Field label="Web address" technical="url">
            <TextInput value={value.url} onChange={(v) => set("url", v)} type="url" mono placeholder="https://mcp.example.com/mcp" />
          </Field>
          <Field label="Headers sent with every request" technical="headers" optional help="Such as an access key the server expects.">
            <PairsEditor
              value={value.headers}
              onChange={(v) => set("headers", v)}
              keyLabel="Header name"
              valueLabel="Header value"
              addLabel="Add a header"
              secret={secret}
              valueType="password"
              keyPlaceholder="authorization"
            />
          </Field>
        </>
      )}

      {literalWarning && hasLiterals && (
        <Banner tone="warn" title="These values are saved in the toolbox's settings file as typed">
          A value whose name says it is a key (a TOKEN, KEY, SECRET or PASSWORD) goes into your locked keys instead. If
          another one is a password or key, give it a name like that, or anyone who can read the file can read it.
        </Banner>
      )}

      <More title="More options">
        <Field label="Hidden instructions in its tool descriptions" technical="on_injection" help={value.onInjection ? INJECTION[value.onInjection].explain : "Uses the toolbox-wide setting."}>
          <Select
            value={value.onInjection}
            onChange={(v) => set("onInjection", v)}
            options={[
              { value: "", label: "Same as the toolbox" },
              { value: "strip", label: INJECTION.strip.label },
              { value: "deny", label: INJECTION.deny.label },
              { value: "annotate", label: INJECTION.annotate.label }
            ]}
          />
        </Field>
        {value.transport === "stdio" ? (
          <Field label="Folder it starts in" technical="cwd" optional>
            <TextInput value={value.cwd} onChange={(v) => set("cwd", v)} mono placeholder="/Users/me/project" />
          </Field>
        ) : (
          <>
            <Toggle
              checked={value.passthrough}
              onChange={(v) => set("passthrough", v)}
              label="Send each caller's own sign-in"
              description="Instead of one shared key, the toolbox passes on the key each AI app connects with. This sends that key to this server."
            />
            {value.passthrough && (
              <>
                <Field label="Header it goes in" technical="credential_passthrough.header">
                  <TextInput value={value.passthroughHeader} onChange={(v) => set("passthroughHeader", v)} mono />
                </Field>
                <Toggle
                  checked={value.passthroughRequired}
                  onChange={(v) => set("passthroughRequired", v)}
                  label="Refuse calls without a sign-in"
                  description="Otherwise a caller with no key of its own falls back to the headers above."
                />
              </>
            )}
          </>
        )}
      </More>
    </div>
  );
}
