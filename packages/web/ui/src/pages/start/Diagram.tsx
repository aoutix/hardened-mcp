import { useId, type ReactNode } from "react";

/*
 * Your AI app -> the toolbox -> your servers, as one picture.
 *
 * Colours come from the theme tokens through Tailwind's fill-/stroke-
 * utilities (or currentColor), so the same drawing works light and dark.
 * Two layouts of the same drawing: side by side from `sm` up, stacked on a
 * phone, where three boxes in a row would shrink the words to nothing.
 */

const VERDICTS: [string, string][] = [
  ["Runs freely", "fill-allow"],
  ["Asks you first", "fill-approve"],
  ["Blocked", "fill-deny"]
];
const SERVERS = ["Files", "GitHub", "Notion", "and more…"];

export function DiagramMcp() {
  const id = useId();
  const title = `${id}-t`;
  const desc = `${id}-d`;
  const a11y = (
    <>
      <title id={title}>How hardened-mcp fits in</title>
      <desc id={desc}>
        Your AI app talks to hardened-mcp, the toolbox. The toolbox checks every action: it runs freely, asks you first, or is
        blocked. Then it passes allowed actions on to your servers, such as files, GitHub and Notion.
      </desc>
    </>
  );
  return (
    <figure className="m-0 text-ink">
      <svg viewBox="0 0 760 236" role="img" aria-labelledby={`${title} ${desc}`} className="hidden h-auto w-full sm:block">
        {a11y}
        <Defs id={id} />
        <AppBox x={8} y={58} />
        <Arrow x1={190} y1={118} x2={250} y2={118} id={id} />
        <Toolbox x={258} y={20} />
        <Arrow x1={508} y1={118} x2={568} y2={118} id={id} />
        <Servers x={576} y={34} />
      </svg>
      <svg viewBox="0 0 320 560" role="img" aria-labelledby={`${title} ${desc}`} className="mx-auto block h-auto w-full max-w-[320px] sm:hidden">
        {a11y}
        <Defs id={id} />
        <AppBox x={68} y={4} />
        <Arrow x1={160} y1={126} x2={160} y2={160} id={id} />
        <Toolbox x={35} y={168} />
        <Arrow x1={160} y1={364} x2={160} y2={398} id={id} />
        <Servers x={68} y={406} compact />
      </svg>
    </figure>
  );
}

function Defs({ id }: { id: string }) {
  return (
    <defs>
      <marker id={`${id}-arrow`} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
        <path d="M1 1 9 5 1 9" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </marker>
    </defs>
  );
}

function Arrow({ x1, y1, x2, y2, id }: { x1: number; y1: number; x2: number; y2: number; id: string }) {
  return (
    <line x1={x1} y1={y1} x2={x2} y2={y2} className="stroke-soft text-soft" strokeWidth="2" strokeDasharray="5 5" markerEnd={`url(#${id}-arrow)`} />
  );
}

function Label({ x, y, children, size = 15, weight = 600, className = "fill-ink", anchor = "middle" }: {
  x: number;
  y: number;
  children: ReactNode;
  size?: number;
  weight?: number;
  className?: string;
  anchor?: "start" | "middle";
}) {
  return (
    <text x={x} y={y} textAnchor={anchor} fontSize={size} fontWeight={weight} className={className} style={{ fontFamily: "var(--font-sans)" }}>
      {children}
    </text>
  );
}

function AppBox({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="184" height="120" rx="22" className="fill-surface stroke-line" strokeWidth="1.5" />
      {/* a chat bubble */}
      <g transform="translate(76 18)" className="text-muted">
        <path
          d="M4 4h24a4 4 0 0 1 4 4v13a4 4 0 0 1-4 4H14l-7 6v-6H4a4 4 0 0 1-4-4V8a4 4 0 0 1 4-4z"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinejoin="round"
        />
        <circle cx="9" cy="14.5" r="1.8" fill="currentColor" />
        <circle cx="16" cy="14.5" r="1.8" fill="currentColor" />
        <circle cx="23" cy="14.5" r="1.8" fill="currentColor" />
      </g>
      <Label x={92} y={76}>
        Your AI app
      </Label>
      <Label x={92} y={98} size={14} weight={500} className="fill-soft">
        Claude, Cursor, VS Code…
      </Label>
    </g>
  );
}

function Toolbox({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="250" height="196" rx="26" className="fill-green-deep" />
      {/* a shield with a tick */}
      <g transform="translate(110 16)" className="text-white">
        <path d="M15 2 27 6.5v9.4c0 7-4.5 11.8-12 14.8C7.5 27.7 3 22.9 3 15.9V6.5z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        <path d="m9.5 16 4 4 7-8" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <Label x={125} y={68} size={17} weight={700} className="fill-white">
        hardened-mcp
      </Label>
      <Label x={125} y={88} size={14} weight={500} className="fill-on-hero-soft">
        the toolbox that checks every action
      </Label>
      {VERDICTS.map(([text, fill], i) => (
        <g key={text} transform={`translate(34 ${108 + i * 26})`}>
          <rect width="182" height="22" rx="11" fill="white" fillOpacity="0.12" />
          <circle cx="14" cy="11" r="5" className={fill} />
          <Label x={28} y={15.5} size={14} weight={600} className="fill-white" anchor="start">
            {text}
          </Label>
        </g>
      ))}
    </g>
  );
}

function Servers({ x, y, compact }: { x: number; y: number; compact?: boolean }) {
  return (
    <g transform={`translate(${x} ${y})`}>
      <rect width="176" height={compact ? 150 : 168} rx="22" className="fill-surface stroke-line" strokeWidth="1.5" />
      <Label x={88} y={28} size={14.5} weight={700} className="fill-soft">
        Your servers
      </Label>
      {SERVERS.map((name, i) => (
        <g key={name} transform={`translate(18 ${42 + i * (compact ? 26 : 30)})`}>
          <rect width="140" height="22" rx="7" className={i === SERVERS.length - 1 ? "fill-transparent" : "fill-sunken"} />
          {i < SERVERS.length - 1 && <circle cx="13" cy="11" r="3.5" className="fill-ok" />}
          <Label x={i < SERVERS.length - 1 ? 26 : 8} y={15.5} size={12.5} weight={500} className="fill-muted" anchor="start">
            {name}
          </Label>
        </g>
      ))}
    </g>
  );
}

/** `code` and **bold** inside a copy string, as elements. Nothing else is interpreted. */
export function Rich({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).filter(Boolean);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith("`") ? (
          <code key={i} className="mono rounded-md bg-sunken px-1.5 py-0.5 text-[12.5px] break-words text-ink">
            {p.slice(1, -1)}
          </code>
        ) : p.startsWith("**") ? (
          <strong key={i} className="font-semibold text-ink">
            {p.slice(2, -2)}
          </strong>
        ) : (
          <span key={i}>{p}</span>
        )
      )}
    </>
  );
}
