/* Badge.tsx — the console's verdict, effect and severity pills.
   The label mapping is the product's own (packages/web/ui/src/components.tsx): a raw
   decision kind is never shown to a reader, and a null effect reads as the word
   "unclassified" rather than as an empty cell. */

type Tone =
  | "allow" | "approve" | "deny"
  | "read" | "write" | "destructive"
  | "high" | "medium" | "low"
  | "quiet";

export function Pill({ tone, children, title }: { tone: Tone; children: React.ReactNode; title?: string }) {
  return (
    <span className="hmcp-pill" data-tone={tone} title={title}>
      {children}
    </span>
  );
}

export type Verdict = "allow" | "approve" | "deny";

const VERDICT_LABEL: Record<Verdict, string> = {
  allow: "allowed",
  approve: "needs approval",
  deny: "refused"
};

export function VerdictBadge({ kind, title }: { kind: Verdict; title?: string }) {
  return <Pill tone={kind} title={title}>{VERDICT_LABEL[kind]}</Pill>;
}

export type Effect = "read" | "write" | "destructive" | null;

const EFFECT_LABEL: Record<string, string> = {
  read: "read",
  write: "write",
  destructive: "destructive"
};

export function EffectBadge({ effect, title }: { effect: Effect; title?: string }) {
  if (effect === null) return <Pill tone="low" title={title}>unclassified</Pill>;
  return <Pill tone={effect} title={title}>{EFFECT_LABEL[effect]}</Pill>;
}

export function SeverityBadge({ severity }: { severity: "high" | "medium" | "low" }) {
  return <Pill tone={severity}>{severity}</Pill>;
}

export function Tag({ children, tone = "quiet" }: { children: React.ReactNode; tone?: Tone }) {
  return <Pill tone={tone}>{children}</Pill>;
}

/* What classified a tool, and from what. The prose is the console's own EFFECT_SOURCE map. */
export const EFFECT_SOURCE: Record<string, string> = {
  policy: "a policy rule names this tool",
  annotation: "the upstream's own annotation, taken only when policy is silent",
  name: "inferred from the tool's name",
  unclassified: "nothing classified it, so the gateway refuses it"
};

/* The three postures, as the console's REACH table describes them. */
export const REACH: Record<string, { label: string; tone: Tone; title: string }> = {
  "read-only": {
    label: "Read only",
    tone: "allow",
    title: "Only read functions can run. Nothing the model calls here can change data upstream."
  },
  "approve-writes": {
    label: "Write",
    tone: "write",
    title: "Functions that change data are reachable — some outright, some only after an approval."
  },
  locked: {
    label: "Locked",
    tone: "deny",
    title: "Nothing is reachable: every advertised function is refused by policy or switched off here."
  }
};
