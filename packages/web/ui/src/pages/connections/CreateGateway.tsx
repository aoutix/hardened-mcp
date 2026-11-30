import { useState } from "react";
import { api, ApiError } from "../../api";
import { connectApi, type CreateGatewayResult, type NewUpstream } from "../../api/connect";
import { MODE, STANCE, type Stance } from "../../copy";
import { Banner, Button, Drawer, EmptyState, Field, Help, IconButton, Segmented, TextInput, useToast } from "../../kit";
import { go, pageHref } from "../../router";
import { usePage } from "../../shell/PageContext";
import { ServerEditor, draftProblem, emptyServer, upstreamFrom, type ServerDraft } from "./ServerEditor";
import { ChoiceCards, Path, SubHead } from "./shared";
import { AttachApp } from "./AttachApp";
import { errorText, sentence, plain } from "./words";

/**
 * A gateway from nothing: a name, how it starts, and at least one server.
 * A second tab adds a gateway file that already exists on this computer.
 */
/*
 * The result screen, kept outside React: creating a
 * gateway changes the gateway list, and the shell remounts the page when it
 * notices, which would otherwise lose it before it was read.
 */
const kept: { done: CreateGatewayResult | null; label: string } = { done: null, label: "" };

export function CreateGateway({ open, onClose: close }: { open: boolean; onClose: () => void }) {
  const { reload } = usePage();
  const onClose = () => {
    const created = !!kept.done;
    kept.done = null;
    close();
    if (created) reload();
  };
  const [how, setHow] = useState<"new" | "existing">("new");
  return (
    <Drawer open={open} onClose={onClose} title="Create a toolbox" subtitle="Set up a toolbox yourself, server by server." width={760}>
      {open && (
        <div className="flex flex-col gap-6">
          <Segmented
            label="How to add it"
            value={how}
            onChange={setHow}
            options={[
              { value: "new", label: "Start from nothing" },
              { value: "existing", label: "Use a toolbox settings file I have" }
            ]}
          />
          {how === "new" ? <NewGateway onClose={onClose} /> : <ExistingGateway onClose={onClose} />}
        </div>
      )}
    </Drawer>
  );
}

function NewGateway({ onClose }: { onClose: () => void }) {
  const { nav, reload } = usePage();
  const toast = useToast();
  const [name, setName] = useState("");
  const [label, setLabel] = useState("");
  const [mode, setMode] = useState<"observe" | "enforce">("observe");
  const [posture, setPosture] = useState<Stance>("approve-writes");
  const [onUnclassified, setOnUnclassified] = useState<"approve" | "deny">("approve");
  const [outDir, setOutDir] = useState("");
  const [servers, setServers] = useState<ServerDraft[]>([emptyServer()]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tried, setTried] = useState(false);
  const [done, setDone] = useState<CreateGatewayResult | null>(kept.done);

  const nameProblem = /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) ? null : "Use lower-case letters, digits, dashes and underscores, starting with a letter or digit.";
  const serverProblems = servers.map((s, i) => draftProblem(s, servers.filter((_, j) => j !== i).map((o) => o.name.trim())));
  const ok = !nameProblem && serverProblems.every((p) => !p);

  const create = () => {
    setTried(true);
    if (!ok) return;
    setBusy(true);
    setError(null);
    connectApi
      .createGateway({
        name,
        ...(label.trim() ? { label: label.trim() } : {}),
        mode,
        posture,
        onUnclassified,
        ...(outDir.trim() ? { outDir: outDir.trim() } : {}),
        upstreams: servers.map(upstreamFrom) as NewUpstream[]
      })
      .then((r) => {
        kept.done = r;
        kept.label = label.trim() || name;
        setDone(r);
        toast.show("ok", `${label.trim() || name} was created.`);
      })
      .catch((err) => {
        const d = (err as ApiError).detail as { path: string; message: string }[] | undefined;
        setError(errorText(err) + (Array.isArray(d) ? ` ${d.map((x) => sentence(plain(x.message))).join(" ")}` : ""));
      })
      .finally(() => setBusy(false));
  };

  if (done)
    return (
      <Created
        result={done}
        label={kept.label}
        onClose={onClose}
        onOpen={() => {
          onClose();
          go(pageHref(nav, "/", { server: done.id }));
        }}
      />
    );

  return (
    <div className="flex flex-col gap-7">
      <section className="grid gap-5 sm:grid-cols-2">
        <Field label="Name" technical="name" help="Also the name of its folder." error={tried ? nameProblem : null}>
          <TextInput value={name} onChange={setName} mono placeholder="work-tools" />
        </Field>
        <Field label="Label in the console" optional>
          <TextInput value={label} onChange={setLabel} placeholder="Work tools" />
        </Field>
      </section>

      <section>
        <SubHead>
          How it starts <Help term="watchOnly" />
        </SubHead>
        <ChoiceCards
          label="How it starts"
          value={mode}
          onChange={setMode}
          options={[
            { value: "observe", title: MODE.observe.label, body: "Recommended to begin with. Every call runs, and the log shows what would have been stopped." },
            { value: "enforce", title: MODE.enforce.label, body: MODE.enforce.explain }
          ]}
        />
      </section>
      <section>
        <SubHead>
          How careful the toolbox is <Help term="defaultStance" />
        </SubHead>
        <ChoiceCards
          label="How careful the toolbox is"
          columns={3}
          value={posture}
          onChange={setPosture}
          options={(Object.keys(STANCE) as Stance[]).map((s) => ({ value: s, title: STANCE[s].label, body: STANCE[s].explain }))}
        />
      </section>
      <section className="grid gap-5 sm:grid-cols-2">
        <Field label={<>Tools nobody has labelled yet <Help term="unknownTools" /></>}>
          <Segmented
            label="Tools nobody has labelled yet"
            value={onUnclassified}
            onChange={setOnUnclassified}
            options={[
              { value: "approve", label: "Ask me first" },
              { value: "deny", label: "Block them" }
            ]}
          />
        </Field>
        <Field label="Folder for its files" optional help="A full path. By default, a folder named after it in your home folder.">
          <TextInput value={outDir} onChange={setOutDir} mono placeholder="~/.hmcp/gateways/work-tools" />
        </Field>
      </section>

      <section className="flex flex-col gap-4">
        <SubHead sub="The servers this toolbox sits in front of. A toolbox needs at least one.">
          Connected servers <Help term="connectedServer" />
        </SubHead>
        {servers.map((s, i) => (
          <div key={i} className="rounded-[18px] border border-line p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <p className="text-[14.5px] font-semibold">Server {i + 1}</p>
              {servers.length > 1 && (
                <IconButton icon="trash" label={`Remove server ${i + 1}`} size={34} onClick={() => setServers(servers.filter((_, j) => j !== i))} />
              )}
            </div>
            <ServerEditor value={s} onChange={(d) => setServers(servers.map((o, j) => (j === i ? d : o)))} literalWarning />
            {tried && serverProblems[i] && <p role="alert" className="mt-3 text-[13px] font-medium text-bad">{serverProblems[i]}</p>}
          </div>
        ))}
        <div>
          <Button icon="plus" onClick={() => setServers([...servers, emptyServer()])}>
            Add another server
          </Button>
        </div>
      </section>

      {error && (
        <Banner tone="danger" role="alert" title="The toolbox wasn't created">
          {error}
        </Banner>
      )}
      <div className="flex flex-wrap justify-end gap-2 border-t border-faint pt-5">
        <Button variant="ghost" onClick={onClose} disabled={busy}>
          Cancel
        </Button>
        <Button variant="primary" icon="plus" onClick={create} loading={busy}>
          Create toolbox
        </Button>
      </div>
    </div>
  );
}

function Created({ result, label, onClose, onOpen }: { result: CreateGatewayResult; label: string; onClose: () => void; onOpen: () => void }) {
  return (
    <div className="flex flex-col gap-5">
      <EmptyState
        icon="check"
        title={`${label} is ready`}
        actions={
          <>
            <Button variant="secondary" icon="arrow-right" onClick={onOpen}>
              Open this toolbox
            </Button>
            <Button variant="ghost" onClick={onClose}>
              Close
            </Button>
          </>
        }
      >
        Its protection settings start the way you chose. Connect your AI app to it next: one click, then restart the app once.
      </EmptyState>
      <section>
        <SubHead>Connect your AI app</SubHead>
        <AttachApp gatewayId={result.id} onDone={() => undefined} />
      </section>
      <div className="flex flex-col gap-1 rounded-[18px] bg-sunken/60 p-4 text-[13px]">
        <p>
          Settings file: <Path>{result.configPath}</Path>
        </p>
        <p>
          Protection settings: <Path>{result.policyPath}</Path>
        </p>
      </div>
      {result.warnings.map((w) => (
        <Banner key={w} tone="warn">
          {sentence(plain(w))} If one is a password or key, keep that file private.
        </Banner>
      ))}
      {result.warning && <Banner tone="warn">{sentence(plain(result.warning))}</Banner>}
    </div>
  );
}

function ExistingGateway({ onClose }: { onClose: () => void }) {
  const { nav, reload } = usePage();
  const toast = useToast();
  const [label, setLabel] = useState("");
  const [path, setPath] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const add = () => {
    setBusy(true);
    setError(null);
    api
      // No label means the console names it after the toolbox, not after the file's path.
      .addServer({ kind: "gateway", ...(label.trim() ? { label: label.trim() } : {}), config_path: path.trim() })
      .then((r) => {
        reload();
        toast.show("ok", `${label.trim() || "The toolbox"} was added to the console.`);
        onClose();
        go(pageHref(nav, "/", { server: r.id }));
      })
      .catch((err) => setError(errorText(err)))
      .finally(() => setBusy(false));
  };
  return (
    <div className="flex flex-col gap-5">
      <p className="text-[14px] text-muted">
        For a toolbox you already set up. The console reads its settings file and nothing else: it doesn't start the toolbox or change the file.
      </p>
      <Field label="Label in the console" optional help="Left empty, it's named after the toolbox.">
        <TextInput value={label} onChange={setLabel} placeholder="Work tools" />
      </Field>
      <Field label="Settings file" technical="gateway.yaml" help="The full path to its settings file.">
        <TextInput value={path} onChange={setPath} mono placeholder="/Users/me/.hmcp/gateways/work/gateway.yaml" onEnter={add} />
      </Field>
      {error && (
        <Banner tone="danger" role="alert">
          {error}
        </Banner>
      )}
      <div className="flex justify-end gap-2 border-t border-faint pt-5">
        <Button variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button variant="primary" icon="plus" onClick={add} loading={busy} disabled={!path.trim()}>
          Add toolbox
        </Button>
      </div>
    </div>
  );
}
