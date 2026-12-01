/* Panel.tsx — the console's panel, field and button primitives. */

export function Panel({
  title,
  subtitle,
  actions,
  children,
  flush
}: {
  title?: string;
  subtitle?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  flush?: boolean;
}) {
  return (
    <section className="hmcp-panel">
      {(title || actions) && (
        <header>
          {title && <h3>{title}</h3>}
          {actions && <div style={{ marginLeft: "auto", display: "flex", gap: 6 }}>{actions}</div>}
          {subtitle && <p>{subtitle}</p>}
        </header>
      )}
      {flush ? children : <div className="body">{children}</div>}
    </section>
  );
}

export function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <div className="label">{label}</div>
      <div style={{ marginTop: 2 }}>{children}</div>
    </div>
  );
}

export function Mono({ children }: { children: React.ReactNode }) {
  return <span className="mono">{children}</span>;
}

export function Button({
  tone,
  children,
  onClick,
  disabled,
  title
}: {
  tone?: "primary" | "approve" | "deny";
  children: React.ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  title?: string;
}) {
  return (
    <button type="button" className="hmcp-btn" data-tone={tone} onClick={onClick} disabled={disabled} title={title}>
      {children}
    </button>
  );
}

export function Banner({
  tone,
  children
}: {
  tone: "ok" | "warn" | "bad" | "info";
  children: React.ReactNode;
}) {
  return (
    <div className="hmcp-banner" data-tone={tone}>
      <span aria-hidden="true" style={{ fontWeight: 600 }}>
        {tone === "bad" ? "!" : tone === "warn" ? "!" : tone === "ok" ? "✓" : "i"}
      </span>
      <span>{children}</span>
    </div>
  );
}

export function Empty({ children }: { children: React.ReactNode }) {
  return (
    <p className="soft" style={{ margin: 0, fontSize: 12, padding: "10px 0" }}>
      {children}
    </p>
  );
}

/* Arguments as recorded. Keys, strings and numbers are tinted, but the text carries
   itself — this is the same block the Approvals page shows above Accept and Deny. */
export function Args({ args }: { args: Record<string, unknown> }) {
  const entries = Object.entries(args);
  if (!entries.length) return <pre className="hmcp-args">{"{}"}</pre>;
  return (
    <pre className="hmcp-args">
      {"{\n"}
      {entries.map(([k, v], i) => (
        <span key={k}>
          {"  "}
          <span className="k">{JSON.stringify(k)}</span>
          {": "}
          <span className={typeof v === "number" ? "n" : "s"}>{JSON.stringify(v)}</span>
          {i < entries.length - 1 ? "," : ""}
          {"\n"}
        </span>
      ))}
      {"}"}
    </pre>
  );
}
