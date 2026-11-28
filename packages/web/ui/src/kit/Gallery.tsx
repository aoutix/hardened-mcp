import { useState, type ReactNode } from "react";
import {
  Banner,
  Button,
  CapsuleBarChart,
  Card,
  Checkbox,
  CodeBlock,
  ConfirmLoosen,
  CountBadge,
  Dialog,
  DiffView,
  Drawer,
  DurationPicker,
  EffectIcon,
  EmptyState,
  Field,
  HalfGauge,
  Help,
  Icon,
  ICON_NAMES,
  IconButton,
  ListRow,
  LogView,
  NumberInput,
  PageHeader,
  Pill,
  Segmented,
  Select,
  Skeleton,
  StatCard,
  Table,
  Tabs,
  TagInput,
  TextInput,
  Toggle,
  useToast,
  VerdictPill,
  Wizard,
  YamlEditor
} from "./index";

/**
 * Every kit component, for review and screenshots (route /_kit).
 *
 * The sections render twice, once in a forced-light subtree and once in a
 * forced-dark one, so both themes can be checked on one page. Overlays are
 * portalled to <body> and so follow the page theme.
 */
export function Gallery() {
  return (
    <>
      <PageHeader
        title="Component kit"
        subtitle="Every building block of the console, in both themes."
        actions={
          <>
            <Button variant="primary" icon="plus">
              Add rule
            </Button>
            <Button>Run safety check</Button>
          </>
        }
      />
      <Overlays />
      <div className="mt-6 flex flex-col gap-8">
        <div className="theme-light rounded-[28px] p-4 sm:p-6">
          <p className="eyebrow mb-4">Light</p>
          <Sections />
        </div>
        <div className="theme-dark rounded-[28px] p-4 sm:p-6">
          <p className="eyebrow mb-4">Dark</p>
          <Sections />
        </div>
      </div>
    </>
  );
}

const YAML_A = `version: 1
defaults:
  mode: approve-writes
  on_unclassified: deny
rules:
  - id: read-files
    match: { tool: "fs.read_*" }
    decision: allow
audit:
  enabled: true
  hash_chain: true`;
const YAML_B = YAML_A.replace("on_unclassified: deny", "on_unclassified: approve").replace(
  "    decision: allow",
  "    decision: allow\n  - id: no-deletes\n    match: { tool: \"fs.delete_*\" }\n    decision: deny"
);

const WEEK = [
  { label: "Mon", allow: 30, approve: 4, deny: 2 },
  { label: "Tue", allow: 52, approve: 9, deny: 5 },
  { label: "Wed", allow: 41, approve: 3, deny: 1 },
  { label: "Thu" },
  { label: "Fri", allow: 64, approve: 12, deny: 7 },
  { label: "Sat", allow: 12, approve: 1, deny: 0 },
  { label: "Sun" }
];

function Sections() {
  const [tab, setTab] = useState<"all" | "read" | "write">("all");
  const [seg, setSeg] = useState<"1h" | "24h" | "7d" | "30d">("24h");
  const [text, setText] = useState("Nightly cleanup job");
  const [n, setN] = useState<number | null>(25);
  const [sel, setSel] = useState<"deny" | "approve">("approve");
  const [on, setOn] = useState(true);
  const [check, setCheck] = useState(false);
  const [hosts, setHosts] = useState(["api.github.com", "*.example.com"]);
  const [ttl, setTtl] = useState<number | null>(3600);
  const [yaml, setYaml] = useState(YAML_A);
  const [step, setStep] = useState(1);

  return (
    <div className="flex flex-col gap-5">
      <Group title="Stat cards">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <StatCard tone="hero" title="Allowed" value="1,284" delta={5} sub="More than last week" href="#" />
          <StatCard title="Waiting" value="3" sub="Oldest 4 min ago" href="#" />
          <StatCard title="Blocked" value="27" delta={-2} sub="Fewer than last week" href="#" />
          <StatCard title="Tools protected" value="18" sub="2 not labelled yet" href="#" loading />
        </div>
      </Group>

      <div className="grid gap-4 lg:grid-cols-[1.4fr_1fr]">
        <Card title="Calls this week" actions={<Segmented label="Time range" size="sm" value={seg} onChange={setSeg} options={[{ value: "1h", label: "1h" }, { value: "24h", label: "24h" }, { value: "7d", label: "7d" }, { value: "30d", label: "30d" }]} />}>
          <CapsuleBarChart data={WEEK} label="Calls per day, by decision" />
        </Card>
        <Card title="How your tools are set">
          <HalfGauge
            label="11 run freely, 5 ask first, 2 blocked"
            center="61%"
            caption="Run freely"
            segments={[
              { label: "Runs freely", value: 11, mark: "allow" },
              { label: "Asks you first", value: 5, mark: "approve" },
              { label: "Blocked", value: 2, mark: "deny" }
            ]}
          />
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Busiest tools">
          <CapsuleBarChart
            mode="single"
            height={140}
            label="Calls per tool"
            data={[
              { label: "read", value: 40 },
              { label: "list", value: 22 },
              { label: "write", value: 31 },
              { label: "move", value: 0 },
              { label: "del", value: 6 }
            ]}
          />
        </Card>
        <Card title="Tools" actions={<Button size="sm" icon="plus">Add rule</Button>}>
          <ListRow icon="eye" iconTone="ok" title={<span className="font-mono text-[13.5px]">fs.read_file</span>} sub="Looks only · Runs freely" trailing={<VerdictPill decision="allow" />} href="#" />
          <ListRow icon="edit" iconTone="warn" title={<span className="font-mono text-[13.5px]">fs.write_file</span>} sub="Makes changes · Asks you first" trailing={<VerdictPill decision="approve" />} href="#" />
          <ListRow icon="trash" iconTone="bad" title={<span className="font-mono text-[13.5px]">fs.delete_tree</span>} sub="Deletes · Blocked" trailing={<VerdictPill decision="deny" />} href="#" />
        </Card>
        <Card tone="hero" title="Toolbox status">
          <p className="display text-[34px]">Running</p>
          <p className="mt-1 text-[13px] text-on-hero-soft">Protecting · log intact · 0 changed tools</p>
          <div className="mt-5 flex gap-2">
            <IconButton icon="pause" label="Stop gateway" variant="hero" />
            <IconButton icon="refresh" label="Restart gateway" variant="hero" />
          </div>
        </Card>
      </div>

      <Group title="Buttons">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" icon="check">
            Approve call
          </Button>
          <Button variant="secondary">Run safety check</Button>
          <Button variant="ghost" icon="filter">
            Filter list
          </Button>
          <Button variant="danger" icon="power">
            Turn off tool
          </Button>
          <Button variant="primary" loading>
            Saving setting
          </Button>
          <Button size="sm">Small</Button>
          <Button size="lg" variant="primary">
            Large
          </Button>
          <Button disabled>Disabled</Button>
          <IconButton icon="arrow-up-right" label="Open" variant="outline" />
          <IconButton icon="bell" label="Waiting" variant="soft" badge={3} />
          <IconButton icon="settings" label="Settings" />
        </div>
      </Group>

      <Group title="Pills, effects and badges">
        <div className="flex flex-wrap items-center gap-3">
          <VerdictPill decision="allow" />
          <VerdictPill decision="approve" />
          <VerdictPill decision="deny" />
          <Pill>Not labelled yet</Pill>
          <Pill tone="ok" icon="check">
            Log intact
          </Pill>
          <EffectIcon effect="read" withLabel />
          <EffectIcon effect="write" withLabel />
          <EffectIcon effect="destructive" withLabel />
          <EffectIcon effect={null} withLabel />
          <CountBadge count={12} />
          <span className="inline-flex items-center gap-1.5 text-[14px]">
            Pre-approval <Help term="preApproval" />
          </span>
          <span className="inline-flex items-center gap-1.5 text-[14px]">
            HMCP005 <Help term="HMCP005" />
          </span>
        </div>
      </Group>

      <Group title="Banners">
        <div className="flex flex-col gap-3">
          <Banner tone="info" title="Restart needed">
            The toolbox reads this setting when it starts.
          </Banner>
          <Banner tone="warn" title="Gateway not running" actions={<Button size="sm">Start gateway</Button>}>
            Tool switches need a running gateway.
          </Banner>
          <Banner tone="danger" title="Watch-only mode. Nothing is being blocked." actions={<Button size="sm" variant="primary">Start protecting</Button>} />
          <Banner tone="ok" title="Log intact">
            1,402 entries checked.
          </Banner>
        </div>
      </Group>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Tabs and table" actions={<Toasts />}>
          <Tabs
            label="Tool filter"
            value={tab}
            onChange={setTab}
            items={[
              { id: "all", label: "All", count: 18 },
              { id: "read", label: "Looks only", count: 11 },
              { id: "write", label: "Makes changes", count: 7 }
            ]}
          />
          <div className="mt-4">
            <Table
              caption="Tools"
              rowKey={(r) => r.name}
              onRowClick={() => undefined}
              rows={[
                { name: "fs.read_file", effect: "read", d: "allow", n: 412 },
                { name: "fs.write_file", effect: "write", d: "approve", n: 37 },
                { name: "fs.delete_tree", effect: "destructive", d: "deny", n: 2 }
              ]}
              columns={[
                { key: "name", header: "Tool", cell: (r) => <span className="font-mono text-[13px]">{r.name}</span> },
                { key: "effect", header: "Does", cell: (r) => <EffectIcon effect={r.effect} withLabel /> },
                { key: "d", header: "Decision", cell: (r) => <VerdictPill decision={r.d} /> },
                { key: "n", header: "Calls", align: "right", cell: (r) => <span className="tnum">{r.n}</span> }
              ]}
            />
          </div>
        </Card>
        <Card title="Empty and loading">
          <EmptyState icon="inbox" title="Nothing waiting for you" compact actions={<Button size="sm">See history</Button>}>
            Calls that ask first will show up here.
          </EmptyState>
          <Skeleton lines={3} />
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Form fields">
          <div className="grid gap-5">
            <Field label="Reason" help="Shown in the activity log." technical="reason">
              <TextInput value={text} onChange={setText} />
            </Field>
            <Field label="Max results" error={n !== null && n > 100 ? "Use 100 or fewer." : null}>
              <NumberInput value={n} onChange={setN} unit="items" />
            </Field>
            <Field label="Tools not labelled yet" technical="defaults.on_unclassified">
              <Select value={sel} onChange={setSel} options={[{ value: "approve", label: "Ask me first" }, { value: "deny", label: "Block them" }]} />
            </Field>
            <Field label="Allowed hosts" help="Press Enter after each one.">
              <TagInput value={hosts} onChange={setHosts} />
            </Field>
            <Field label="Pre-approve for">
              <DurationPicker value={ttl} onChange={setTtl} max={7 * 86_400} />
            </Field>
            <Toggle checked={on} onChange={setOn} label="Record call inputs" description="Secrets are hidden before writing." />
            <Checkbox checked={check} onChange={setCheck} label="Only problems" description="Hide calls that ran normally." />
          </div>
        </Card>
        <Card title="Wizard">
          <Wizard steps={["Choose apps", "Review plan", "Options", "Done"]} step={step} onStep={setStep} finishLabel="Connect apps" onFinish={() => setStep(0)}>
            <p className="text-[14px] text-muted">Step {step + 1} body goes here.</p>
          </Wizard>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Policy file">
          <YamlEditor label="Policy file" value={yaml} onChange={setYaml} rows={12} />
        </Card>
        <Card title="Changes">
          <DiffView before={YAML_A} after={yaml === YAML_A ? YAML_B : yaml} context={2} />
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Code block">
          <CodeBlock copy>{`{\n  "path": "/home/me/notes.txt",\n  "token": "[redacted:secret]"\n}`}</CodeBlock>
        </Card>
        <Card title="Gateway log">
          <LogView height={200} lines={Array.from({ length: 30 }, (_, i) => `12:0${i % 10}:1${i % 6} gateway: tools/call fs.read_file allow (${i})`)} />
        </Card>
      </div>

      <Group title="Icons">
        <div className="flex flex-wrap gap-3 text-muted">
          {ICON_NAMES.map((name) => (
            <span key={name} title={name} className="grid h-11 w-11 place-items-center rounded-xl bg-surface">
              <Icon name={name} size={22} />
            </span>
          ))}
        </div>
      </Group>
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-[15px] font-semibold text-muted">{title}</h2>
      {children}
    </section>
  );
}

function Toasts() {
  const toast = useToast();
  return (
    <Button size="sm" onClick={() => toast.show("ok", "Tool turned off. Your AI apps can no longer call it.")}>
      Show toast
    </Button>
  );
}

function Overlays() {
  const [drawer, setDrawer] = useState(false);
  const [dialog, setDialog] = useState(false);
  const [loosen, setLoosen] = useState(false);
  return (
    <div className="flex flex-wrap gap-2">
      <Button onClick={() => setDrawer(true)} icon="arrow-left">
        Open drawer
      </Button>
      <Button onClick={() => setDialog(true)}>Open dialog</Button>
      <Button variant="danger" onClick={() => setLoosen(true)}>
        Switch to watch-only
      </Button>
      <Drawer
        open={drawer}
        onClose={() => setDrawer(false)}
        title={<span className="font-mono">fs.write_file</span>}
        subtitle="Makes changes · from filesystem"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDrawer(false)}>
              Close panel
            </Button>
            <Button variant="danger" icon="power">
              Turn off tool
            </Button>
          </>
        }
      >
        <p className="text-[14px] text-muted">Writes a file inside the allowed folders.</p>
      </Drawer>
      <Dialog
        open={dialog}
        onClose={() => setDialog(false)}
        title="Ask before this tool runs?"
        description="Every call to fs.write_file will wait for you."
        footer={
          <>
            <Button onClick={() => setDialog(false)}>Cancel</Button>
            <Button variant="primary" onClick={() => setDialog(false)}>
              Save rule
            </Button>
          </>
        }
      />
      <ConfirmLoosen
        open={loosen}
        onCancel={() => setLoosen(false)}
        onConfirm={() => setLoosen(false)}
        title="Switch to watch-only?"
        confirmLabel="Switch to watch-only"
        consequences={["Blocked calls will run.", "Nothing will wait for your approval."]}
      >
        Your rules stay in place but stop being applied. The activity log keeps noting what would have happened.
      </ConfirmLoosen>
    </div>
  );
}
